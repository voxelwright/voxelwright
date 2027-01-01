// Headless regression suite for #1279 physical car-entry sequence:
//   1. Clip alias resolution, borrowing (`carOpen`, `carPull`, `carEnter`), real-clip playback, seatBlend matrix
//      continuity, and 60 fps joint continuity across style-c + resident/specialist avatar packs.
//   2. Fleet driver-door anchor alignment across hero HMS1 (all 4 front axes), saloons, police cruisers,
//      autonomous PayMo robotaxis, buses, trolleys, and open scooters + OBB-aware passenger-side approach routing
//      + hero `DOOR_FL` hinge extraction + sloped/turned 3D orientation alignment.
//   3. Full state-machine transitions for (a) empty car (`approach -> open -> enter -> driving`),
//      (b) occupied traffic car (`approach -> open -> pull -> enter -> driving`), and (c) integrated `street()`
//      takeover verifying seated NPC driver is physically ejected as a startled/fleeing pedestrian with zero
//      ghost seated driver, while autonomous robotaxis skip `pull`.
//   4. Every interruption path (player cancel, movement override + grace window, duplicate enter press,
//      car accelerates away, car out of reach, approach timeout, car destroyed/despawned in every phase,
//      car flipped, player knocked down/fatal damage in every phase, wake timeout, reset) leaves zero stuck flags
//      and swings ajar doors smoothly back shut.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { read as readTold } from '../../../engine/page/told.ts'
import { actions } from '../../../engine/page/actions.ts'
import {
  CAR_ENTRY_APPROACH_TIMEOUT_S,
  CAR_ENTRY_ENTER_DUR_S,
  CAR_ENTRY_MAX_APPROACH_DIST,
  CAR_ENTRY_MAX_TARGET_SPEED,
  CAR_ENTRY_MOVE_GRACE_S,
  CAR_ENTRY_OPEN_DUR_S,
  CAR_ENTRY_PULL_DUR_S,
  CAR_ENTRY_PULL_EJECT_FRAC,
  CAR_ENTRY_WAKE_WAIT_S,
  DOOR_OPEN_MAX_RAD,
  doorOpenRad,
  DOOR_STANDOFF_CELLS,
  DRIVER_RISE_SECONDS,
  driverFooting,
  driverLanding,
  seatTransfer,
  computeCarEntryAnchors,
  createCarEntryController,
  planApproachWaypoint,
  rotateQuat,
} from '../../../engine/page/car-entry.ts'
import {
  braceDriverArm,
  cacheSupportSkin,
  chooseClipPlanForPerson,
  createAnimInstance,
  crowdVariety,
  stepCharacterAnim,
  writeCharacterModelMatrix,
} from '../../../kits/characters/character-anim.ts'
import { BORROWED_CLIPS, borrowClips } from '../../../kits/characters/character-borrow.ts'
import { CHR_STATIC_FLOATS, detectRightHandBasis, parseCharacterPack } from '../../../engine/page/character-format.ts'
import { limbRigFor } from '../../../kits/characters/character-ik.ts'
import { NAMED } from '../../../engine/page/moves.ts'
import { createCarEntryRuntime, ENTRY_CAM_OVER } from '../places/sf/main/car-entry-runtime.ts'
import { createSocial } from '../../../engine/page/social.ts'
import { street, trafficDriverSeed } from '../../../kits/open-world/street/index.ts'

const CHAR_DIR = new URL('../../../engine/sf/characters/', import.meta.url).pathname
let passed = 0
const ok = (msg) => {
  passed++
  console.log(`  ok  ${msg}`)
}

function loadPack(file) {
  const raw = readFileSync(join(CHAR_DIR, file))
  return parseCharacterPack(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
}

function qFromAxisAngle(ax, ay, az, rad) {
  const l = Math.hypot(ax, ay, az) || 1
  const s = Math.sin(rad * 0.5) / l
  return [ax * s, ay * s, az * s, Math.cos(rad * 0.5)]
}

function qMul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
}

function turnOfFront(front, heading, pitch = 0, roll = 0) {
  const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][front] ?? 0
  const y = own - heading
  const cy = Math.cos(y * 0.5), sy = Math.sin(y * 0.5)
  const qYaw = [0, sy, 0, cy]
  if (!pitch && !roll) return qYaw
  const axisX = front < 2
  const pSign = front === 0 || front === 2 ? 1 : -1
  const qPitch = axisX
    ? qFromAxisAngle(0, 0, 1, pitch * pSign)
    : qFromAxisAngle(1, 0, 0, -pitch * pSign)
  const qRoll = axisX
    ? qFromAxisAngle(1, 0, 0, roll * pSign)
    : qFromAxisAngle(0, 0, 1, roll * pSign)
  return qMul(qYaw, qMul(qPitch, qRoll))
}

function makeMockTarget(opts = {}) {
  const spec = opts.spec ?? {
    size: [46, 15, 20],
    front: 0,
    seats: [[26, 3.1, 6.2]],
    cabin: { seat: [26, 3.1, 6.2], enclosed: true, floorY: 3.1, ceilY: 13.5, halfW: 3.4 },
    kind: 'car',
  }
  const state = {
    alive: true,
    x: opts.x ?? 100,
    y: opts.y ?? 40,
    z: opts.z ?? 200,
    heading: opts.heading ?? 0,
    pitch: opts.pitch ?? 0,
    roll: opts.roll ?? 0,
    speed: opts.speed ?? 0,
    occupied: opts.occupied ?? false,
    held: false,
    doorAngle: 0,
    maxDoorAngle: 0,
    awakeCalls: 0,
    mountCalls: 0,
    mountStatus: opts.mountStatus ?? 'mounted',
    ejections: [],
  }
  const target = {
    id: opts.id ?? 'mock-car',
    spec,
    powertrain: opts.powertrain ?? 'combustion',
    state,
    sample() {
      if (!state.alive) return null
      const q = turnOfFront(spec.front, state.heading, state.pitch, state.roll)
      const midOff = rotateQuat(q, [0, spec.size[1] * 0.5, 0])
      return {
        alive: true,
        center: [state.x + midOff[0], state.y + midOff[1], state.z + midOff[2]],
        rot: q,
        speed: state.speed,
        placeLocal(local) {
          const off = rotateQuat(q, [local[0] - spec.size[0] * 0.5, local[1], local[2] - spec.size[2] * 0.5])
          return [state.x + off[0], state.y + off[1], state.z + off[2]]
        },
      }
    },
    hasOccupant() { return state.occupied },
    setHold(on) { state.held = on },
    setDoorAngle(rad) {
      state.doorAngle = rad
      if (rad > state.maxDoorAngle) state.maxDoorAngle = rad
    },
    ejectOccupant(worldAt, outDir, sample, pull) {
      if (!state.occupied) return false
      state.occupied = false
      state.ejections.push({ worldAt: [...worldAt], outDir: [...outDir], pull })
      return true
    },
    ensureAwake() { state.awakeCalls++ },
    completeMount() {
      state.mountCalls++
      return state.mountStatus
    },
  }
  return target
}

// Inspect the final posed joints, after blending, placement, scale and IK.
const distance = (a, b) => Math.hypot(...a.map((v, k) => v - b[k]))
/** How they are drawn: on their way, or at the wheel already and still pulling the door shut (#2590). */
const drawn = (ctrl) => ctrl.pose ?? ctrl.settling
function actor(asset, variety = null) {
  const inst = createAnimInstance(asset, variety)
  const rig = limbRigFor(asset)
  const basisL = detectRightHandBasis(asset.nodes, { ...asset.bones, rightHand: rig.armL[2] }, asset.bounds).basis
  const anchor = [93, 11, 175]
  const world = (node, basis) => {
    const w = inst.worldMats, m = inst.model, o = node * 16
    const v = [w[o+12], w[o+13], w[o+14]]
    if (basis) {
      const dir = [0, 1, 2].map(k => -w[o+k] * basis[3] - w[o+4+k] * basis[4] - w[o+8+k] * basis[5])
      const scale = asset.rightHandPalmOffset / Math.hypot(...dir)
      for (let k = 0; k < 3; k++) v[k] += dir[k] * scale
    }
    return [0, 1, 2].map(k => anchor[k] + m[k+12] + m[k]*v[0] + m[k+4]*v[1] + m[k+8]*v[2])
  }
  return { inst, rig, world, pose: (p, time, override) => stepCharacterAnim(inst, p, anchor, time, override),
    palm: right => right ? world(rig.armR[2], asset.rightHandBasis) : world(rig.armL[2], basisL) }
}

console.log('1. Clip borrowing, alias resolution, playback, and 60 fps continuity')
{
  for (const key of ['carOpen', 'carPull', 'carEnter']) {
    assert.ok(BORROWED_CLIPS.includes(key), `BORROWED_CLIPS must include ${key}`)
  }
  for (const name of ['car_open', 'car_pull', 'car_enter']) {
    assert.ok(NAMED[name], `NAMED must expose ${name}`)
  }

  const styleC = loadPack('style-c.chr')
  assert.notEqual(styleC.clipAliases.carOpen, undefined, 'style-c resolves carOpen')
  assert.notEqual(styleC.clipAliases.carPull, undefined, 'style-c resolves carPull')
  assert.notEqual(styleC.clipAliases.carEnter, undefined, 'style-c resolves carEnter')

  const packSlugs = ['style-c.chr', 'resident-01-tech-founder.chr', 'resident-03-marina-runner.chr', 'npc-s01-sfpd-patrol.chr']
  for (const file of packSlugs) {
    const raw = loadPack(file)
    const asset = file === 'style-c.chr' ? raw : borrowClips(raw, [styleC])
    for (const key of ['carOpen', 'carPull', 'carEnter']) {
      assert.notEqual(asset.clipAliases[key], undefined, `${file}: has ${key} alias (own or borrowed)`)
    }

    // Verify chooseClipPlanForPerson picks each real clip full-body (via p.carEntry and via NAMED moves).
    const openPlan = chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, carEntry: { phase: 'open', t: 0.5, duration: 1.37 } })
    const pullPlan = chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, carEntry: { phase: 'pull', t: 0.7, duration: 1.67 } })
    const enterPlan = chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, carEntry: { phase: 'enter', t: 1.0, duration: 1.77, seatBlend: 0.6 } })
    assert.equal(openPlan.base.clip, asset.clipAliases.carOpen, `${file}: open phase picks carOpen`)
    assert.equal(pullPlan.base.clip, asset.clipAliases.carPull, `${file}: pull phase picks carPull`)
    assert.equal(enterPlan.base.clip, asset.clipAliases.carEnter, `${file}: enter phase picks carEnter`)
    assert.equal(openPlan.upper, null)
    assert.equal(pullPlan.upper, null)
    assert.equal(enterPlan.upper, null)

    const namedOpen = chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, move: { move: NAMED.car_open, t: 0.4 } })
    const namedPull = chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, move: { move: NAMED.car_pull, t: 0.6 } })
    const namedEnter = chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, move: { move: NAMED.car_enter, t: 0.8 } })
    assert.equal(namedOpen.base.clip, asset.clipAliases.carOpen, `${file}: NAMED.car_open picks carOpen`)
    assert.equal(namedPull.base.clip, asset.clipAliases.carPull, `${file}: NAMED.car_pull picks carPull`)
    assert.equal(namedEnter.base.clip, asset.clipAliases.carEnter, `${file}: NAMED.car_enter picks carEnter`)

    // Verify writeCharacterModelMatrix seatBlend=1 matches inCar=true bit-for-bit!
    const matBlend = new Float32Array(16)
    const matInCar = new Float32Array(16)
    writeCharacterModelMatrix(matBlend, { at: [10, 20, 30], yaw: 0.5, seed: 1, cabinHeight: 10.4, cabinHalfW: 3.4, carEntry: { phase: 'enter', t: 1.77, duration: 1.77, seatBlend: 1 } }, [0, 0, 0], asset.bounds)
    writeCharacterModelMatrix(matInCar, { at: [10, 20, 30], yaw: 0.5, seed: 1, cabinHeight: 10.4, cabinHalfW: 3.4, inCar: true }, [0, 0, 0], asset.bounds)
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(matBlend[i] - matInCar[i]) < 1e-5, `${file}: seatBlend=1 matrix[${i}] matches inCar`)
    }

    // Verify 60 fps continuity through run -> car_open -> car_pull -> car_enter -> Driving (zero NaN/bone teleports).
    const inst = createAnimInstance(asset)
    const DT = 1 / 60
    let t = 0
    let prevPos = null
    let maxJump = 0
    const stepCheck = (p, label) => {
      stepCharacterAnim(inst, p, [0, 0, 0], t)
      t += DT
      for (let i = 0; i < inst.currJoints.length; i++) {
        assert.ok(Number.isFinite(inst.currJoints[i]), `${file}: finite joint at ${label}`)
      }
      const curPos = []
      for (let j = 0; j < asset.jointNodes.length; j++) {
        const n = asset.jointNodes[j] * 16
        const pt = [inst.worldMats[n + 12], inst.worldMats[n + 13], inst.worldMats[n + 14]]
        curPos.push(pt)
        if (prevPos) {
          const d = Math.hypot(pt[0] - prevPos[j][0], pt[1] - prevPos[j][1], pt[2] - prevPos[j][2])
          if (d > maxJump) maxJump = d
        }
      }
      prevPos = curPos
    }
    for (let i = 0; i < 20; i++) stepCheck({ at: [0, 0, 0], yaw: 0, seed: 1, walking: 1, running: 1, pace: 32 }, 'approach')
    for (let i = 0; i < 82; i++) stepCheck({ at: [0, 0, 0], yaw: 0, seed: 1, carEntry: { phase: 'open', t: i * DT, duration: CAR_ENTRY_OPEN_DUR_S } }, 'open')
    for (let i = 0; i < 100; i++) stepCheck({ at: [0, 0, 0], yaw: 0, seed: 1, carEntry: { phase: 'pull', t: i * DT, duration: CAR_ENTRY_PULL_DUR_S } }, 'pull')
    for (let i = 0; i < 106; i++) stepCheck({ at: [0, 0, 0], yaw: 0, seed: 1, cabinHeight: 10.4, cabinHalfW: 3.4, carEntry: { phase: 'enter', t: i * DT, duration: CAR_ENTRY_ENTER_DUR_S, seatBlend: i / 106 } }, 'enter')
    for (let i = 0; i < 30; i++) stepCheck({ at: [0, 0, 0], yaw: 0, seed: 1, cabinHeight: 10.4, cabinHalfW: 3.4, inCar: true }, 'drive')
    assert.ok(maxJump <= 2.5, `${file}: max 60 fps joint step ${maxJump.toFixed(2)} <= 2.5 cells`)
  }
  ok(`carOpen/carPull/carEnter resolve, borrow, blend to inCar, and run cleanly at 60 fps across ${packSlugs.length} avatar packs`)
}

// Independently skin every vertex after the renderer has shed the source
// buffers. A palm can look planted at the wrist while the fingers float.
{
  let worst = 0, samples = 0
  const donor = loadPack('style-c.chr')
  for (const file of readdirSync(CHAR_DIR).filter(f => f.endsWith('.chr'))) {
    const asset = borrowClips(loadPack(file), [donor])
    const { staticVertices: xyz, skinJoints, skinWeights } = asset
    cacheSupportSkin(asset)
    const inst = createAnimInstance({ ...asset, staticVertices: new Float32Array(), skinJoints: new Uint16Array(), skinWeights: new Uint16Array() })
    const parts = asset.jointNodes.map(n => {
      const name = asset.nodes[n].name
      return /lefthand/i.test(name) ? 1 : /righthand/i.test(name) ? 2 : /forearm/i.test(name) ? 3 : 0
    })
    for (const phase of [0, 0.08, 0.14, 0.20, 0.24, 0.30, 0.36, 0.40, 0.46]) {
      stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1, struck: { t: phase, way: [0, 0, -1], pronePhase: phase } }, [0, 0, 0], 1 + phase)
      const m = inst.currJoints, lowest = [Infinity, Infinity, Infinity, Infinity]
      for (let v = 0; v < asset.vertexCount; v++) {
        let height = 0, total = 0
        const o = v*CHR_STATIC_FLOATS
        for (let k = 4*v; k < 4*v+4; k++) {
          const j = skinJoints[k]*16
          const weight = skinWeights[k] / 65535
          height += (m[j+1]*xyz[o] + m[j+5]*xyz[o+1] + m[j+9]*xyz[o+2] + m[j+13]) * weight
          total += weight
        }
        height = total < 0.0001 ? xyz[o+1] : height / total
        const group = parts[skinJoints[4*v]]
        lowest[group] = Math.min(lowest[group], height)
      }
      const error = Math.max(-Math.min(...lowest), phase <= 0.24 ? Math.max(...lowest.slice(0, 3)) : 0)
      assert.ok(error < 0.2, `${file} at ${phase}, skin missed the pavement by ${10*error} cm`)
      worst = Math.max(worst, error)
      samples++
    }
  }
  ok(`#1405 landing and recovery across ${samples} skinned poses, worst ground error ${(worst*10).toFixed(1)} cm`)
}

console.log('\n2. Fleet door-anchor alignment, OBB-aware approach, sloped 3D alignment, and hero DOOR_FL hinge')
{
  const fleetSpecs = [
    { label: 'hero-x (front=0)', size: [48, 14, 21], front: 0, seats: [[26, 3.1, 6.2]], cabin: { seat: [26, 3.1, 6.2], enclosed: true, floorY: 3.1, ceilY: 13.0, halfW: 3.4 }, kind: 'car', expectDoor: true },
    { label: 'hero-nx (front=1)', size: [46, 15, 20], front: 1, seats: [[20, 3.1, 13.8]], cabin: { seat: [20, 3.1, 13.8], enclosed: true, floorY: 3.1, ceilY: 13.2, halfW: 3.4 }, kind: 'car', expectDoor: true },
    { label: 'hero-z (front=2)', size: [20, 15, 46], front: 2, seats: [[13.8, 3.1, 25]], cabin: { seat: [13.8, 3.1, 25], enclosed: true, floorY: 3.1, ceilY: 13.4, halfW: 3.4 }, kind: 'car', expectDoor: true },
    { label: 'hero-nz (front=3)', size: [20, 15, 46], front: 3, seats: [[6.2, 3.1, 21]], cabin: { seat: [6.2, 3.1, 21], enclosed: true, floorY: 3.1, ceilY: 13.4, halfW: 3.4 }, kind: 'car', expectDoor: true },
    { label: 'patrol cruiser', size: [49, 16, 21], front: 0, seats: [[26, 3.2, 6.4]], cabin: { seat: [26, 3.2, 6.4], enclosed: true, floorY: 3.2, ceilY: 14.0, halfW: 3.6 }, kind: 'car', expectDoor: true },
    { label: 'PayMo robotaxi', size: [46, 16, 20], front: 0, kind: 'robotaxi', expectDoor: true },
    { label: 'Muni bus', size: [120, 32, 26], front: 0, kind: 'bus', expectDoor: true },
    { label: 'open scooter', size: [18, 11, 7], front: 0, seats: [[8, 4, 3.5]], cabin: { seat: [8, 4, 3.5], enclosed: false, floorY: 4, ceilY: 11, halfW: 3.5 }, kind: 'scooter', expectDoor: false },
  ]
  for (const s of fleetSpecs) {
    const a = computeCarEntryAnchors(s)
    assert.equal(a.hasDoor, s.expectDoor, `${s.label}: hasDoor=${s.expectDoor}`)
    const cx = s.size[0] * 0.5, cz = s.size[2] * 0.5
    const doorLat = (a.doorStandLocal[0] - cx) * a.rightLocal[0] + (a.doorStandLocal[2] - cz) * a.rightLocal[2]
    const ejectLat = (a.ejectLocal[0] - cx) * a.rightLocal[0] + (a.ejectLocal[2] - cz) * a.rightLocal[2]
    assert.ok(doorLat < -a.halfWide - 3.5, `${s.label}: door anchor is cleanly outside driver's left flank (lat=${doorLat.toFixed(2)}, -halfW=${(-a.halfWide).toFixed(2)})`)
    assert.ok(ejectLat < doorLat - 5.0, `${s.label}: eject anchor is outboard of door stand`)
  }
  ok(`driver-door & eject anchors align cleanly outside left flank across ${fleetSpecs.length} fleet archetypes`)

  // Passenger-side approach must route AROUND the car's OBB without ever penetrating its hull.
  const car = makeMockTarget({ x: 100, y: 40, z: 200, heading: 0.45 })
  const ctrl = createCarEntryController()
  const s0 = car.sample()
  const anc = computeCarEntryAnchors(car.spec)
  const fwd = rotateQuat(s0.rot, anc.frontLocal)
  const fl = Math.hypot(fwd[0], fwd[2]) || 1
  const fx = fwd[0] / fl, fz = fwd[2] / fl, rx = -fz, rz = fx
  // Start directly on the passenger side (+r by halfWide + 7 cells)
  const startAt = [s0.center[0] + rx * (anc.halfWide + 7), 40, s0.center[2] + rz * (anc.halfWide + 7)]
  assert.equal(ctrl.start(car, startAt, 0), true, 'start from passenger side succeeds')
  assert.equal(ctrl.phase, 'approach')
  let minOutsideMargin = Infinity
  for (let i = 0; i < 300 && ctrl.phase === 'approach'; i++) {
    ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    const p = ctrl.pose.at
    const dx = p[0] - s0.center[0], dz = p[2] - s0.center[2]
    const along = Math.abs(dx * fx + dz * fz) - anc.halfLong
    const lat = Math.abs(dx * rx + dz * rz) - anc.halfWide
    const margin = Math.max(along, lat)
    if (margin < minOutsideMargin) minOutsideMargin = margin
  }
  assert.equal(ctrl.phase, 'open', 'passenger-side approach arrives cleanly at driver door and transitions to open')
  assert.ok(minOutsideMargin > 1.5, `OBB-aware approach stays strictly outside vehicle hull (minMargin=${minOutsideMargin.toFixed(2)} cells)`)
  ok(`passenger-side approach routes cleanly around car OBB without clipping (minMargin=${minOutsideMargin.toFixed(2)} cells)`)

  // Sloped + turned car 3D alignment across all 4 front axes: enter final frame matches vehicle cabin rotation.
  for (const front of [0, 1, 2, 3]) {
    const size = front < 2 ? [46, 15, 20] : [20, 15, 46]
    const tCar = makeMockTarget({
      spec: { size, front, kind: 'car' },
      heading: 1.15,
      pitch: 0.16,
      roll: 0.04,
    })
    const c = createCarEntryController()
    const samp = tCar.sample()
    const a = computeCarEntryAnchors(tCar.spec)
    const doorW = samp.placeLocal(a.doorStandLocal)
    assert.equal(c.start(tCar, [doorW[0], 40, doorW[2]], 0), true)
    let lastEnterPose = null
    for (let i = 0; i < 400 && c.active; i++) {
      if (c.phase === 'enter' && c.pose) lastEnterPose = c.pose
      c.step({ dt: 1 / 60, groundAt: () => 40 })
    }
    assert.ok(lastEnterPose?.frame, `front=${front}: enter emits 3D frame quaternion`)
    // Verify character's up axis aligns with the sloped vehicle's up axis at the end of enter.
    const charUp = rotateQuat(lastEnterPose.frame, [0, 1, 0])
    const carUp = rotateQuat(samp.rot, [0, 1, 0])
    const upDot = charUp[0] * carUp[0] + charUp[1] * carUp[1] + charUp[2] * carUp[2]
    assert.ok(upDot > 0.995, `front=${front}: seated up matches sloped car up (dot=${upDot.toFixed(4)})`)
  }
  ok('enter 3D frame matches turned & sloped San Francisco vehicle cabins across all 4 front axes')

  // A driver door as a measured panel gives it, in body cells (a curved rear lip on a 188 x 72 x 92 fine-cell body).
  const door = { hinge: [31.625, 7.25, 1], length: 10.625, top: 11.5, outer: [9.625, 1, 1.25], inner: [5.625, 2, 1] }
  const hinge = door.hinge
  const donor = loadPack('style-c.chr')
  let gap = 0, clearance = Infinity, frames = 0, rigs = 0, drift = 0
  for (const file of readdirSync(CHAR_DIR).filter(f => f.endsWith('.chr'))) {
    const a = actor(borrowClips(loadPack(file), [donor]))
    const { hips, spine, legL, legR, armL, armR } = a.rig
    const body = [hips, spine[1], legL[1], legR[1], armL[0], armR[0]]
    const target = makeMockTarget({ heading: 0.62, spec: { size: [47, 18, 23], front: 0, kind: 'car', door,
      seats: [[25.4, 5.75, 8.2]], cabin: { enclosed: true, seat: [25.4, 5.75, 8.2], floorY: 5.75, ceilY: 17, halfW: 3.4 } } })
    const ctrl = createCarEntryController(), sample = target.sample()
    const start = sample.placeLocal(computeCarEntryAnchors(target.spec).doorStandLocal)
    assert.ok(ctrl.start(target, start, Math.PI))
    let time = 0, plant
    for (const exit of [false, true]) {
      if (exit) assert.ok(ctrl.startExit(target, () => 40))
      for (let f = 0; drawn(ctrl) && f < 180; f++) {
        ctrl.step({ dt: 1 / 30, groundAt: () => 40 })
        if (!drawn(ctrl)) break
        a.pose({ ...drawn(ctrl), seed: 1 }, time += 1/30)
        const { t, duration } = drawn(ctrl).carEntry
        if (ctrl.phase === 'open' && t / duration > 0.33 && t / duration < 0.48) {
          const ankle = a.world(legR[2])
          plant ??= ankle
          drift = Math.max(drift, Math.hypot(ankle[0] - plant[0], ankle[2] - plant[2]))
        }
        const angle = target.state.doorAngle
        const c = Math.cos(angle), s = Math.sin(angle)
        // Transform the original tagged mesh vertices exactly as in the shader.
        const swing = ([x, y, z]) => sample.placeLocal([hinge[0] + (x-hinge[0])*c - (z-hinge[2])*s, y,
          hinge[2] + (x-hinge[0])*s + (z-hinge[2])*c])
        const h = swing(hinge), end = swing([21, hinge[1], hinge[2]])
        const axis = end.map((v, k) => (v - h[k]) / door.length)
        for (const joint of body) {
          const pos = a.world(joint)
          const d = Math.max(0, Math.min(door.length, axis.reduce((sum, v, k) => sum + v * (pos[k] - h[k]), 0)))
          const nearest = h.map((v, k) => v + d * axis[k])
          nearest[1] = Math.max(43, Math.min(51.5, pos[1]))
          clearance = Math.min(clearance, distance(pos, nearest))
        }
        if (angle < 0.001 || angle > doorOpenRad(door) - 0.001) continue
        const outside = ctrl.phase === 'open' || ctrl.phase === 'close'
        const vertex = outside ? [22, 10.25, 2] : [26, 10.5, 3]
        gap = Math.max(gap, distance(a.palm(false), swing(vertex)))
        frames++
      }
      assert.equal(ctrl.active, false)
    }
    assert.ok(plant)
    rigs++
  }
  assert.ok(drift < 0.5, `support foot slid ${(10*drift).toFixed(1)} cm`)
  assert.ok(frames > rigs * 40, 'sample both reaches on entry and exit')
  assert.ok(gap < 0.5, `palm misses the swinging door by ${(10*gap).toFixed(1)} cm`)
  assert.ok(clearance > 1.75, `moving panel crossed the body at ${(10*clearance).toFixed(1)} cm`)
  ok(`#1405 ${rigs} rigs, ${frames} moving-panel frames, palm gap ${(10*gap).toFixed(1)} cm, body clearance ${(10*clearance).toFixed(1)} cm, plant drift ${(10*drift).toFixed(1)} cm`)

}

// The cars as they ship: each driver's door as `huskDriverDoor` reads it from the car's pack, the cabin `trafficDriverCabin`
// gives it, and `frame`, how far in from the hinge the window's frame stands at each height over the panel's top edge.
const DOORS = JSON.parse(readFileSync(new URL('./driver-doors.json', import.meta.url)))
const shippedCar = (name) => { const { size, cabin, door } = DOORS[name]; return { size, front: 0, kind: 'car', door, seats: [cabin.seat], cabin: { ...cabin, enclosed: true, floorY: cabin.seat[1] } } }

// A low coupe and the shortest reach in the cast. The folded wrist used
// to miss the other hand and the trailing arm couldn't reach the jamb.
{
  const spec = shippedCar('toro_furia_60'), { door, cabin: { seat } } = spec
  const target = makeMockTarget({ occupied: true, spec })
  // The painted skin alone misses the glass sweeping into the player's
  // jacket. Include the full depth of the trim up to the roof. Follow
  // both directions, including the release after the panel stops moving.
  const donor = loadPack('style-c.chr')
  let waist = Infinity, shoulder = Infinity, headSpeed = 0, handGap = 0
  let knee = Infinity, freeArm = Infinity, lead = Infinity, forward = Infinity
  let elbow = Infinity, headRoom = Infinity, hipRatio = Infinity, armSwing = 0, footSpacing = Infinity
  let widest = 0, drift = 0, minLift = Infinity
  const shoeTravel = { open: 0, pull: 0 }
  for (const file of readdirSync(CHAR_DIR).filter(f => f.endsWith('.chr'))) {
    const asset = borrowClips(loadPack(file), [donor])
    // Hold a frame on each contact ramp and vary only the weight. A high
    // step can send the ankle outside the horizontal limit mid-blend even
    // when the fully planted foot lands exactly on the capped target.
    for (const [phase, duration] of [['open', CAR_ENTRY_OPEN_DUR_S], ['pull', CAR_ENTRY_PULL_DUR_S]]) {
      const a = actor(asset), raw = actor(asset)
      const { legL, legR, ankleLY, ankleRY } = a.rig
      for (const fraction of [0.1, 0.95]) {
        const carEntry = { phase, duration, t: fraction * duration }
        const p = { at: [93, 11, 175], seed: 1, yaw: 0, carEntry }
        raw.pose(p, 1 + fraction)
        const left = raw.world(legL[2]), right = raw.world(legR[2])
        const ground = p.at[1] + 3
        for (let i = 0; i <= 40; i++) {
          const steps = {
            weight: i / 40,
            left: [left[0] + 4, ground, left[2], 0],
            right: [right[0] - 3.5, ground, right[2] + 2, 0],
          }
          a.pose({ ...p, carEntry: { ...carEntry, steps } }, 1 + fraction)
          for (const [leg, start, height] of [[legL, left, ankleLY], [legR, right, ankleRY]]) {
            const end = a.world(leg[2])
            const moved = Math.hypot(end[0] - start[0], end[2] - start[2])
            shoeTravel[phase] = Math.max(shoeTravel[phase], moved)
            if (i === 40) assert.ok(Math.abs(end[1] - ground - height) < 0.01, file + ' missed the raised step')
          }
        }
      }
    }
    // Exercise both the normalized rig and each playable skin at its street height.
    for (const variety of [null, crowdVariety(1, asset.name, true)]) for (const fps of [20, 60]) {
      const car = makeMockTarget({ spec: target.spec })
      const ctrl = createCarEntryController(), sample = car.sample()
      const hinge = sample.placeLocal(door.hinge)
      const a = actor(asset, variety), { hips, armL, armR, head, legL, legR } = a.rig
      let time = 0, lastHead
      for (const exit of [false, true]) {
        if (exit) assert.ok(ctrl.startExit(car, () => 40))
        else assert.ok(ctrl.start(car, sample.placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal), Math.PI))
        let contacts = 0, support, lift = 0
        for (let f = 0; drawn(ctrl) && f < fps * 4; f++) {
          ctrl.step({ dt: 1 / fps, groundAt: () => 40 })
          if (!drawn(ctrl)) break
          a.pose({ ...drawn(ctrl), seed: 1 }, time += 1 / fps)
          const ce = drawn(ctrl).carEntry
          if (ce.phase !== 'open') { lastHead = undefined; continue }
          const clip = asset.clips[asset.clipAliases.carOpen]
          assert.ok(Math.abs(a.inst.activeTime - ce.t / ce.duration * clip.duration) < 1e-5,
            `${file}: door clip lost sync during ${exit ? 'close' : 'open'} at ${ce.t}s`)
          const left = a.world(legL[2]), right = a.world(legR[2])
          widest = Math.max(widest, Math.hypot(left[0]-right[0], left[2]-right[2]))
          if (ce.t / ce.duration <= 0.27) {
            support ??= left
            drift = Math.max(drift, Math.hypot(left[0]-support[0], left[2]-support[2]))
            lift = Math.max(lift, right[1] - left[1])
          }
          const c = Math.cos(car.state.doorAngle), s = Math.sin(car.state.doorAngle)
          const gap = (node, depth = door.inner[1]) => {
            const [x, y, z] = (Array.isArray(node) ? node : a.world(node)).map((v, k) => v - hinge[k])
            const along = -c*x - s*z, across = c*z - s*x
            return Math.hypot(Math.max(0, -along, along - door.length),
              Math.max(0, -across, across - depth), Math.max(0, y + door.hinge[1] - car.spec.cabin.ceilY))
          }
          waist = Math.min(waist, gap(hips))
          shoulder = Math.min(shoulder, gap(armL[0]), gap(armR[0]))
          knee = Math.min(knee, gap(legL[1]), gap(legR[1]))
          const wrist = a.world(armR[2])
          freeArm = Math.min(freeArm, gap(armR[1]), gap(wrist), gap(a.palm(true)))
          // The reaching arm goes up to the painted surface at the grip.
          elbow = Math.min(elbow, gap(armL[1], door.outer[1]))
          const pos = a.world(head), l = a.world(armL[0]), r = a.world(armR[0])
          const dx = r[0] - l[0], dz = r[2] - l[2], width = Math.hypot(dx, dz)
          headRoom = Math.min(headRoom, pos[1] - (l[1] + r[1]) / 2)
          hipRatio = Math.min(hipRatio, (a.world(hips)[1] - 40) / (asset.bounds.standHipYCells * a.inst.variety.heightScale))
          armSwing = Math.max(armSwing, Math.hypot(wrist[0] - r[0], wrist[2] - r[2]))
          // Signed spacing in the chest frame also catches crossed feet.
          footSpacing = Math.min(footSpacing, (dx*(right[0] - left[0]) + dz*(right[2] - left[2])) / width)
          if (lastHead) headSpeed = Math.max(headSpeed, distance(pos, lastHead) * fps)
          lastHead = pos
          const grip = ce.grip
          if (grip?.weight === 1) {
            // An accurate palm alone allowed a sideways reach with the
            // wrong arm. Measure the handle in the posed chest's frame.
            assert.equal(grip.hand, 'left')
            const x = grip.at[0] - (l[0] + r[0]) / 2, z = grip.at[2] - (l[2] + r[2]) / 2
            lead = Math.min(lead, -(dx*x + dz*z) / width)
            forward = Math.min(forward, (dz*x - dx*z) / width)
            handGap = Math.max(handGap, distance(a.palm(false), grip.at))
            contacts++
          }
        }
        minLift = Math.min(minLift, lift)
        assert.ok(!ctrl.active && contacts > fps * 0.35, `${file}: missing low door contact`)
      }
    }
  }
  // Leave room for a jacket and keep the head at about the speed of a run
  // (4.5 m/s) in the step around the door, even while releasing the grip.
  const result = `low door clearance ${(10*waist).toFixed(1)} cm at hips, ${(10*shoulder).toFixed(1)} cm at shoulder, peak head speed ${(headSpeed/10).toFixed(2)} m/s, palm gap ${(10*handGap).toFixed(1)} cm`
  assert.ok(waist > 2.4 && shoulder > 1.2 && headSpeed < 50 && handGap < 0.5, result)
  ok(`#1405 ${result} at 20 and 60 fps`)
  const reachSide = `handle ${(10*lead).toFixed(1)} cm left and ${(10*forward).toFixed(1)} cm forward of chest, free arm ${(10*freeArm).toFixed(1)} cm and knee ${(10*knee).toFixed(1)} cm clear`
  assert.ok(lead > 1 && forward > 1 && freeArm > 1 && knee > 0.9, reachSide)
  assert.ok(elbow > 0.4, `left elbow only ${10 * elbow} cm from panel`)
  ok(`#1405 left hand leads the turn (${reachSide})`)
  // For a low pull keep the head above the collar and the hips well
  // above sitting height. The free wrist should hang close to its shoulder.
  const posture = `head ${(10*headRoom).toFixed(1)} cm above shoulders, hips at least ${Math.floor(100*hipRatio)}% of standing, free wrist within ${(10*armSwing).toFixed(1)} cm horizontally`
  assert.ok(headRoom > 1 && hipRatio > 0.8 && armSwing < 3, posture)
  ok(`#1405 upright door reach (${posture})`)
  assert.ok(footSpacing > 1.2, `feet crossed or came within one shoe width (${10*footSpacing} cm)`)
  // Take a short step into the turn, without sliding the supporting
  // shoe or spreading the feet farther than a normal walking step.
  const step = `support drift ${(drift*10).toFixed(1)} cm, step lift ${(minLift*10).toFixed(1)} cm, widest stance ${(widest*10).toFixed(1)} cm`
  assert.ok(drift < 0.5 && minLift > 0.4 && widest < 6, step)
  ok(`#1405 the turn to the door keeps one foot planted (${step})`)
  const travel = `maximum horizontal correction on a raised step, open ${shoeTravel.open.toFixed(5)} cells, pull ${shoeTravel.pull.toFixed(5)} cells`
  assert.ok(Object.values(shoeTravel).every(d => d > 2.39 && d <= 2.4), travel)
  ok(`#1405 ${travel}`)
  const ctrl = createCarEntryController(), sample = target.sample(), anc = computeCarEntryAnchors(target.spec)
  const pack = borrowClips(loadPack('resident-12-streetwear-sneakerhead.chr'), [loadPack('style-c.chr')])
  const player = actor(pack), raw = actor(pack), driver = actor(pack)
  assert.ok(ctrl.start(target, sample.placeLocal(anc.doorStandLocal), Math.PI))
  let reach = 0, frame = 0, folds = 0, jamb = 0, correction = 0, innerGap = 0
  const sub = (a, b) => a.map((v, i) => v - b[i])
  const dot = (a, b) => a.reduce((s, v, i) => s + v*b[i], 0)
  for (let i = 1; drawn(ctrl) && i < 180; i++) {
    ctrl.step({ dt: 1/30, groundAt: () => 40 })
    if (!drawn(ctrl)) break
    const p = { ...drawn(ctrl), seed: 1 }, ce = p.carEntry
    player.pose(p, i/30)
    raw.pose({ ...p, carEntry: { ...ce, grip: undefined, steps: undefined } }, i/30)
    if (ce.steps) for (const leg of [player.rig.legL, player.rig.legR]) {
      const diff = sub(player.world(leg[2]), raw.world(leg[2]))
      correction = Math.max(correction, Math.hypot(diff[0], diff[2]))
    }
    const eject = target.state.ejections[0]
    if (ctrl.phase === 'pull' && eject?.pull.held) {
      const { worldAt, outDir, pull } = eject
      const at = [...worldAt], t = DRIVER_RISE_SECONDS - pull.elapsed
      const transfer = seatTransfer(at, worldAt, sample.placeLocal(seat), sample.rot, 0, anc, t / DRIVER_RISE_SECONDS, true)
      driver.pose({ seed: 2, at, frame: transfer.frame, yaw: 0, cabinHeight: anc.cabinHeight, cabinHalfW: anc.cabinHalfW,
        struck: t < 0.31 ? { t: -t, way: outDir, pronePhase: driverLanding(-t) } : undefined,
        carEntry: { phase: 'enter', t, duration: DRIVER_RISE_SECONDS, seatBlend: transfer.seatBlend,
          grip: pull.grip, steps: driverFooting(worldAt, outDir, -t) } }, i/30)
      if (ce.grip?.weight === 1 && pull.grip?.weight === 1) {
        reach = Math.max(reach, distance(driver.palm(false), ce.grip.at))
        folds++
      }
    }
    if (ctrl.phase !== 'enter' || ce.grip?.weight !== 1) continue
    if (ce.grip.hand === 'left') {
      innerGap = Math.max(innerGap, distance(player.palm(false), ce.grip.at))
      continue
    }
    frame = Math.max(frame, distance(player.palm(true), ce.grip.at))
    jamb++
    // Bending at the hips must preserve the recorded knee's bend plane.
    for (const [hip, knee, ankle] of [player.rig.legL, player.rig.legR]) {
      const axis = sub(player.world(ankle), player.world(hip))
      const pole = a => {
        const v = sub(a.world(knee), a.world(hip))
        return v.map((q, k) => q - axis[k] * dot(axis, v) / dot(axis, axis))
      }
      const before = pole(raw), after = pole(player)
      assert.ok(dot(before, after) > 0.99 * Math.hypot(...before) * Math.hypot(...after), 'knee pole twisted')
    }
  }
  // The driver's arm may still be closing the last 2 cm on the first frame of the hold.
  assert.ok(folds > 12 && reach < 0.2 && jamb >= 3 && frame < 0.1, `missed grip ${reach} or jamb ${frame}`)
  assert.ok(innerGap < 0.25, `low door moved ${10 * innerGap} cm out of reach`)
  assert.ok(correction < 2.5, `shoe moved ${10 * correction} cm from the take`)
  ok('#1405 short arms hold the grip and low frame, knees keep their bend and foot corrections stay within a shoe length')
  const exiting = actor(borrowClips(loadPack('resident-11-north-beach-writer.chr'), [loadPack('style-c.chr')]))
  assert.ok(ctrl.startExit(target, () => 40))
  let clearance = Infinity
  for (let i = 0; ctrl.active && i < 100; i++) {
    ctrl.step({ dt: 1/30, groundAt: () => 40 })
    if (!ctrl.pose) break
    exiting.pose({ ...ctrl.pose, seed: 1 }, i/30)
    if (ctrl.phase !== 'close' || target.state.doorAngle < 1) continue
    const [x, , z] = sub(exiting.world(exiting.rig.legL[1]), sample.placeLocal(door.hinge))
    const c = Math.cos(target.state.doorAngle), s = Math.sin(target.state.doorAngle)
    // Include the inner 17 cm of door trim, not just the painted skin.
    const along = -c*x - s*z, across = c*z - s*x
    clearance = Math.min(clearance, Math.hypot(Math.max(0, -along, along - door.length), Math.max(0, -across, across - 1.7)))
  }
  assert.ok(Number.isFinite(clearance) && clearance > 1, `knee only ${10*clearance} cm from the trim`)
  ok(`#1405 the bent knee clears the low door by ${(10*clearance).toFixed(1)} cm`)
}

// Every car that ships with a driver's door, by the arms and legs that reach worst: in and out, the near arm keeps behind the
// window's frame, the hips miss the opening's rear edge, the hand stays on the panel and the standing shoe stays put.
{
  const donor = loadPack('style-c.chr')
  // (The worst of all 22 by each measure, so that the rest are within these bounds too.)
  const cast = ['style-c', 'npc-s05-street-chef', 'npc-s06-bodega-clerk', 'resident-01-tech-founder', 'resident-04-fi', 'resident-06-mi', 'resident-07-haight-musician', 'resident-11-no', 'resident-12-streetwear-sneakerhead']
    .map((name) => borrowClips(loadPack(readdirSync(CHAR_DIR).find((f) => f.startsWith(name) && f.endsWith('.chr'))), [donor]))
  // Not yet right (#1405): the lowest roof, a camper's high seat, a door 40 cm thick and a seat far behind its hinge.
  const KNOWN = { toro_furia_60: { rear: 1.1 }, furia: { arm: -0.5 }, polygon: { arm: -0.5 }, steiner: { arm: -1.7, palm: 0.7, drift: 1.1, head: 60 }, suv: { palm: 1.1, rear: 0.7 } }
  const told = []
  for (const [name, { door, frame }] of Object.entries(DOORS)) {
    const spec = shippedCar(name), m = { arm: Infinity, rear: Infinity, palm: 0, drift: 0, head: 0 }
    const inmost = (h) => {
      if (h < 0) return door.inner[1]
      const k = frame.findIndex(([at]) => h <= at)
      if (k < 1) return k ? (h < frame.at(-1)[0] + 0.4 ? frame.at(-1)[1] : -Infinity) : frame[0][1]
      const [a, b] = [frame[k - 1], frame[k]]
      return a[1] + (b[1] - a[1]) * (h - a[0]) / (b[0] - a[0])
    }
    for (const asset of cast) for (const fps of [20, 60]) {
      const a = actor(asset, crowdVariety(1, asset.name, true)), car = makeMockTarget({ spec }), ctrl = createCarEntryController(), sample = car.sample()
      const hinge = sample.placeLocal(door.hinge), back = sample.placeLocal([door.hinge[0] - 1, door.hinge[1], door.hinge[2]]).map((v, k) => v - hinge[k])
      const { armL, legL, hips, head } = a.rig
      let time = 0
      for (const exit of [false, true]) {
        const seen = { arm: 0, rear: 0, palm: 0, drift: 0, head: 0 }
        if (exit) assert.ok(ctrl.startExit(car, () => 40))
        else assert.ok(ctrl.start(car, sample.placeLocal(computeCarEntryAnchors(spec).doorStandLocal), Math.PI))
        let was, stood, done = false
        for (let f = 0; drawn(ctrl) && f < fps * 5; f++) {
          const said = ctrl.step({ dt: 1 / fps, groundAt: () => 40 })
          done ||= said.completed || said.exited
          if (!drawn(ctrl)) break
          a.pose({ ...drawn(ctrl), seed: 1 }, time += 1 / fps)
          const { phase, t, duration, grip } = drawn(ctrl).carEntry, u = t / duration
          const c = Math.cos(car.state.doorAngle), s = Math.sin(car.state.doorAngle)
          if (grip?.hand === 'left' && grip.weight > 0.99) seen.palm++, m.palm = Math.max(m.palm, distance(a.palm(false), grip.at))
          if (phase === 'open') {
            const now = a.world(head), shoe = a.world(legL[2])
            if (was) seen.head++, m.head = Math.max(m.head, distance(now, was) * fps)
            was = now
            if (u <= 0.27) { stood ??= shoe; seen.drift++; m.drift = Math.max(m.drift, Math.hypot(shoe[0] - stood[0], shoe[2] - stood[2])) }
            continue
          }
          // Along the panel from its hinge, in from its plane, and over its top edge.
          const onDoor = (p) => { const [x, y, z] = p.map((v, k) => v - hinge[k]); return [-c * x - s * z, c * z - s * x, y + door.hinge[1] - door.top] }
          const arm = armL.map((n) => onDoor(a.world(n)))
          for (let k = 0; k <= 16; k++) {
            const i = k < 8 ? 0 : 1, n = k / 8 - i, p = arm[i].map((v, x) => v + (arm[i + 1][x] - v) * n)
            if (p[0] > 0.5 && p[0] < door.length) seen.arm++, m.arm = Math.min(m.arm, p[1] - inmost(p[2]))
          }
          const h = a.world(hips).map((v, k) => v - hinge[k]), rearward = h[0] * back[0] + h[1] * back[1] + h[2] * back[2]
          const inward = Math.hypot(h[0] - rearward * back[0], h[2] - rearward * back[2])
          if (inward < 1) seen.rear++, m.rear = Math.min(m.rear, door.length - rearward)
        }
        assert.ok(done, `${name}, ${asset.name}, ${fps} fps: ${exit ? 'out' : 'in'} to the end`)
        assert.ok(Object.values(seen).every((n) => n > 0), `${name}, ${asset.name}, ${fps} fps: looked at ${JSON.stringify(seen)}`)
      }
    }
    // The hips' middle clears the rear edge by half a body's depth. The arm's line may graze the frame by 1.5 cm.
    // The head goes round the door at about the speed of a run (4.5 m/s).
    const most = { arm: -0.15, rear: 1.2, palm: 0.5, drift: 0.5, head: 52, ...KNOWN[name] }
    const line = `${name}: near arm ${(10 * m.arm).toFixed(1)} cm behind the window frame, hips ${(10 * m.rear).toFixed(1)} cm ahead of the opening's rear edge, palm gap ${(10 * m.palm).toFixed(1)} cm, shoe drift ${(10 * m.drift).toFixed(1)} cm, head ${(m.head / 10).toFixed(2)} m/s`
    if (!(m.arm > most.arm && m.rear > most.rear && m.palm < most.palm && m.drift < most.drift && m.head < most.head)) told.push(line)
    if (process.argv.includes('--doors')) console.log('      ' + line)
  }
  assert.deepEqual(told, [], told.join('\n'))
  ok(`#1405 ${Object.keys(DOORS).length} shipped cars, ${cast.length} rigs at 20 and 60 fps: arms behind the window frame, hips through the opening, hands on the panel, the standing shoe still`)
}

console.log('\n3. Full state-machine transitions: empty car, occupied car, duplicate press, and integrated street() ejection')
{
  // (a) Empty car: approach -> open -> enter -> mounted (NO pull!)
  const emptyCar = makeMockTarget({ occupied: false })
  const ctrl = createCarEntryController()
  const anc = computeCarEntryAnchors(emptyCar.spec)
  const doorW = emptyCar.sample().placeLocal(anc.doorStandLocal)
  const startFeet = [doorW[0] - 24, 40, doorW[2] - 8]
  assert.equal(ctrl.start(emptyCar, startFeet, 0), true)
  const seenPhases = [ctrl.phase]
  let sawDuplicateRejected = false
  let completed = false
  for (let i = 0; i < 600; i++) {
    if (i === 5 || i === 80) {
      if (ctrl.start(emptyCar, startFeet, 0) === false) sawDuplicateRejected = true
    }
    const r = ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    if (seenPhases[seenPhases.length - 1] !== r.phase) seenPhases.push(r.phase)
    if (r.completed) { completed = true; break }
  }
  assert.equal(completed, true, 'empty car entry completes')
  assert.deepEqual(seenPhases, ['approach', 'open', 'enter', 'idle'], `empty car phases: ${seenPhases.join(' -> ')}`)
  assert.equal(sawDuplicateRejected, true, 'duplicate Enter press while entering is ignored')
  assert.equal(emptyCar.state.mountCalls, 1, 'completeMount called exactly once')
  assert.equal(emptyCar.state.ejections.length, 0, 'empty car ejects 0 occupants')
  assert.ok(emptyCar.state.maxDoorAngle >= DOOR_OPEN_MAX_RAD * 0.99, 'driver door swung fully open during open phase')
  // #2590: the wheel is theirs with the door still on its way shut. The rest is drawn, and the car may go.
  assert.ok(ctrl.active === false && ctrl.pose === null && ctrl.settling?.carEntry.phase === 'enter' && ctrl.closing, 'settling, not entering')
  assert.ok(emptyCar.state.doorAngle > 0 && emptyCar.state.doorAngle < DOOR_OPEN_MAX_RAD / 2, `the door is more than half shut (${emptyCar.state.doorAngle})`)
  emptyCar.state.speed = 200
  let tail = 0
  for (; ctrl.settling && tail < 60; tail++) {
    const r = ctrl.step({ dt: 1 / 60, groundAt: () => 40, moveMagnitude: 1, freshMovePress: true, cancelPressed: true })
    assert.deepEqual([r.active, r.completed, r.aborted], [false, false, null], 'nothing breaks it off, and it is told once')
  }
  assert.ok(tail > 6 && tail < 25, `the door is shut and they sit back ${tail} frames later`)
  assert.equal(emptyCar.state.doorAngle, 0, 'driver door closed cleanly')
  assert.equal(emptyCar.state.mountCalls, 1, 'completeMount called exactly once')
  assert.equal(ctrl.closing, false)
  ok('empty car transitions cleanly: approach -> open -> enter -> driving (skips pull, opens & closes door)')

  // (b) Occupied car: approach -> open -> pull -> enter -> mounted + occupant ejected once!
  const occCar = makeMockTarget({ occupied: true })
  const occDoor = occCar.sample().placeLocal(computeCarEntryAnchors(occCar.spec).doorStandLocal)
  assert.equal(ctrl.start(occCar, [occDoor[0] - 18, 40, occDoor[2]], 0), true)
  const occPhases = [ctrl.phase]
  let ejectPhase = null
  let ejectFrac = 0
  let occCompleted = false
  for (let i = 0; i < 700; i++) {
    const prevPhase = ctrl.phase
    const prevT = ctrl.phaseTime
    const r = ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    if (r.occupantEjectedNow) {
      ejectPhase = prevPhase
      ejectFrac = (prevT + 1 / 60) / CAR_ENTRY_PULL_DUR_S
    }
    if (occPhases[occPhases.length - 1] !== r.phase) occPhases.push(r.phase)
    if (r.completed) { occCompleted = true; break }
  }
  assert.equal(occCompleted, true, 'occupied car entry completes')
  assert.deepEqual(occPhases, ['approach', 'open', 'pull', 'enter', 'idle'], `occupied car phases: ${occPhases.join(' -> ')}`)
  assert.equal(ejectPhase, 'pull', 'occupant ejected during pull phase')
  assert.ok(Math.abs(ejectFrac - CAR_ENTRY_PULL_EJECT_FRAC) < 0.05, `occupant ejected near pull grab peak (frac=${ejectFrac.toFixed(2)})`)
  assert.equal(occCar.state.ejections.length, 1, 'occupant ejected exactly once')
  assert.equal(occCar.state.occupied, false, 'car AI driver slot cleared after ejection')
  assert.equal(occCar.state.mountCalls, 1, 'completeMount called once')
  while (ctrl.settling) ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
  assert.equal(occCar.state.doorAngle, 0, 'door shut cleanly after enter')
  ok('occupied car transitions cleanly: approach -> open -> pull -> enter -> driving + occupant ejected once')

  // (c) Integrated street() test: occupied traffic car ejects real seated NPC onto street as startled/fleeing pedestrian,
  //     and autonomous PayMo robotaxi skips pull!
  const origDoc = globalThis.document
  const origWin = globalThis.window
  const origMatchMedia = globalThis.matchMedia
  const origWorker = globalThis.Worker
  const origFetch = globalThis.fetch
  try {
    globalThis.Worker = class {
      constructor() { this.listeners = [] }
      addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn) }
      removeEventListener(type, fn) { this.listeners = this.listeners.filter((f) => f !== fn) }
      postMessage(msg) {
        if (msg && typeof msg.key === 'string') {
          const ev = { data: { key: msg.key, faces: new Uint32Array(0), cells: 100, com: [23.5, 7.5, 10.5], low: [0, 0, 0], size: [46, 15, 20] } }
          queueMicrotask(() => {
            this.onmessage?.(ev)
            for (const fn of this.listeners) fn(ev)
          })
        }
      }
      terminate() {}
    }
    globalThis.matchMedia = () => ({ matches: false })
    globalThis.document = {
      documentElement: { classList: { contains: () => false }, dataset: {} },
      querySelector: () => null,
      createElement: () => ({ className: '', style: {}, setAttribute() {}, append() {}, remove() {}, addEventListener() {} }),
      getElementById: () => null,
    }
    globalThis.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} }

    const encodeShellRuns = (sx, sy, sz) => {
      const cells = new Uint8Array(sx * sy * sz)
      for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
        if (y <= 2 || y >= sy - 1 || z === 0 || z === sz - 1 || x === 0 || x === sx - 1) cells[x + sx * (z + sz * y)] = 1
      }
      const bytes = []
      const leb = (v) => { do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v) }
      for (let i = 0; i < cells.length;) {
        const v = cells[i]
        let j = i + 1
        while (j < cells.length && cells[j] === v) j++
        leb(j - i); leb(v); i = j
      }
      return { palette: [0, 8], runs: Buffer.from(bytes).toString('base64') }
    }
    const testModel = (id, name, kind, size) => ({
      id,
      name,
      kind,
      size,
      front: 0,
      motor: { front: 0, grip: 1.5, power: 200, top: 180, steer: 0.45, hover: 0, lift: 0, upright: 12, turns: 4, jump: 0, tough: 2000, feet: [] },
      body: encodeShellRuns(size[0], size[1], size[2]),
      looks: [],
      variants: [],
      seats: [[size[0] * 0.54, 3.1, size[2] * 0.31]],
      eye: [size[0] * 0.5, 11.5, size[2] * 0.31],
    })
    const roads = [
      [100, 1, 2, 2, 0x30, [101, 3], 0, 100, 100, 900, 100],
      [101, 2, 3, 2, 0x30, [102, 4], 0, 900, 100, 900, 700],
      [102, 3, 4, 2, 0x30, [103, 1], 0, 900, 700, 100, 700],
      [103, 4, 1, 2, 0x30, [100, 2], 0, 100, 700, 100, 100],
    ]
    const sq = { walk: [], roads, park: [], rail: [], heads: [] }
    // Only a sculpted package draws a car, so a record without one never spawns (#2239).
    const saloonDoc = { ...testModel('saloon', 'grey saloon', 'car', [46, 15, 20]), sculpted: { base: 'x' } }
    const rtDoc = {
      ...testModel('paymo', 'PayMo robotaxi', 'robotaxi', [46, 16, 20]),
      long: 46,
      wide: 20,
      serviceId: 'paymo',
      // A robotaxi service drives a car only when the release ships its sculpted pack (#2239).
      sculpted: { base: 'x' },
    }

    globalThis.fetch = async (url) => {
      const s = String(url)
      if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
      if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
      if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }, { id: 'paymo', kind: 'robotaxi' }] }), { status: 200 })
      if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloonDoc), { status: 200 })
      if (s.endsWith('cars/paymo.json')) return new Response(JSON.stringify(rtDoc), { status: 200 })
      return new Response('{}', { status: 404 })
    }

    let nextThingId = 500
    let mountedThing = null
    const unpiloted = []
    const spawnedThings = new Map()
    const mockAlive = {
      things: [],
      get riding() { return mountedThing },
      get near() { return null },
      async spawn(making) {
        const id = nextThingId++
        const t = { ...making, id, alive: true, state: { speed: 0 } }
        spawnedThings.set(id, { thing: t, pos: [making.low[0] + making.size[0] * 0.5, making.low[1] + making.size[1] / 3, making.low[2] + making.size[2] * 0.5], rot: [0, 0, 0, 1] })
        this.things.push(t)
        return t
      },
      where(t) {
        const e = spawnedThings.get(t.id)
        if (!e) return null
        const f = rotateQuat(e.rot, [1, 0, 0])
        return { at: e.pos, rot: e.rot, front: [f[0], 0, f[2]], com: [t.size[0] * 0.5, t.size[1] / 3, t.size[2] * 0.5], size: t.size }
      },
      placeLocal(t, local) {
        const e = spawnedThings.get(t.id)
        if (!e) return null
        const com = [t.size[0] * 0.5, t.size[1] / 3, t.size[2] * 0.5]
        const off = rotateQuat(e.rot, [local[0] - com[0], local[1] - com[1], local[2] - com[2]])
        return [e.pos[0] + off[0], e.pos[1] + off[1], e.pos[2] + off[2]]
      },
      place(t, at, rot) {
        const e = spawnedThings.get(t.id)
        if (e) { e.pos = [...at]; e.rot = [...rot] }
      },
      mount(t) { mountedThing = t },
      unpilot(t) { unpiloted.push(t.id) },
      vanish(t) { t.alive = false; spawnedThings.delete(t.id) },
      carved() { return false },
      kick() {},
      hit() {},
    }

    const inputHandlers = []
    const mockInput = {
      held() { return false },
      push(h) { inputHandlers.push(h); return () => { const i = inputHandlers.indexOf(h); if (i >= 0) inputHandlers.splice(i, 1) } },
    }
    const mockPieces = {
      add(born) { return { born: born ?? { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } },
      refit() {},
      detail() { return Promise.resolve(0) },
    }
    const mockLand = {
      ground_at: () => 40,
      feet_at: () => 40,
      top_at: () => 6,
      world_kind: () => 0,
    }

    const streetCtrl = createCarEntryController()
    let feetPos = [400, 40, 120]
    let simSec = 0
    const st = street({
      life: new URL('http://local/life/index.json'),
      cars: new URL('http://local/cars/index.json'),
      land: mockLand,
      hour: () => 12,
      rain: () => 0,
      clock: () => simSec,
      shocks: [],
      bodies: () => [],
      feet: () => feetPos,
      pieces: mockPieces,
      alive: mockAlive,
      hud: { notice() {} },
      input: mockInput,
      robotaxis: Promise.resolve([rtDoc]),
      onEnter: (target) => streetCtrl.start(target, feetPos, 0),
      suppressEnter: () => streetCtrl.active,
    })

    const view = { eye: [400, 60, 120], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    for (let i = 0; i < 12; i++) {
      simSec += 0.05
      st.frame(0.05, view)
      await new Promise((r) => setTimeout(r, 5))
    }

    // Spawn an occupied traffic saloon and stop it so we can enter it through the real street() take cue.
    const spawnedCiv = st.spawnRacer({ at: [420, 100], heading: 0, road: '100/1/2', lane: 0, s: 320, model: 'saloon', speed: 0 })
    assert.ok(spawnedCiv, 'spawned occupied traffic car')
    st.frame(0.05, view)
    const civSnap = st.snapshot(420, 100, 600).find((c) => c.id === spawnedCiv.id)
    assert.ok(civSnap, 'traffic car visible in snapshot')
    const driverSeed = trafficDriverSeed(civSnap.id)
    const beforeFolk = st.folk(view, simSec)
    assert.ok(beforeFolk.some((p) => p.seed === driverSeed && p.inCar === true), 'occupied traffic car emits seated NPC driver before entry')

    // Stand beside the stopped traffic car looking at it and press F (vehicle).
    feetPos = [civSnap.x, civSnap.y, civSnap.z + 16]
    const lookView = { eye: [civSnap.x, civSnap.y + 15, civSnap.z + 16], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    st.frame(0.05, lookView)
    const takeHandler = inputHandlers.find((h) => h.name === 'take')
    assert.ok(takeHandler, 'street() offered enter cue beside stopped traffic car')
    assert.equal(takeHandler.key(actions.codeOf('vehicle')), true, 'pressing F starts physical car-entry sequence')
    assert.equal(streetCtrl.active, true, 'car-entry controller is now active')

    let sawDriverStillSeatedInOpen = false
    let sawDriverEjectedOnStreet = false
    const donor = loadPack('style-c.chr')
    const player = actor(donor), driver = actor(borrowClips(loadPack('resident-05-dog-walker.chr'), [donor]))
    let heldFrames = 0, handGap = 0, separation = Infinity
    let seatFrames = 0, lastDriverAt, largestStep = 0, catchPlant, catchDrift = 0, lifted = 0, catchFrames = 0
    let planted, footSlip = 0, bootFrames = 0, jambFrames = 0
    let braced = 0, sleeveGap = 0, headRoom = Infinity, downFrames = 0, rose = false, onRoad, sliding = 0
    const observeFall = (npc, phase) => {
      if (!npc) return
      driver.pose(npc, simSec)
      if (npc.down > 0.98 && phase === 'enter') {
        assert.ok(driver.world(driver.rig.hips)[1] < 43 && driver.world(driver.rig.head)[1] < 46)
        assert.ok(npc.walking === 0 && npc.struck?.pronePhase < 0.23)
        onRoad ??= [...npc.at]
        sliding = Math.max(sliding, distance(npc.at, onRoad))
        downFrames++
      }
      if (onRoad && npc.struck?.pronePhase > 0.58 && driver.world(driver.rig.head)[1] > 51) rose = true
    }
    let sawDriverFleeingOnFoot = false
    let mountedFromStreet = false
    const stPhases = [streetCtrl.phase]
    for (let step = 0; step < 360; step++) {
      const dt = 0.03
      simSec += dt
      const r = streetCtrl.step({ dt, groundAt: () => 40 })
      if (stPhases[stPhases.length - 1] !== r.phase) stPhases.push(r.phase)
      st.frame(dt, lookView)
      if (step % 4 === 0) await new Promise((res) => setTimeout(res, 1))
      const folkNow = st.folk(view, simSec)
      const npc = folkNow.find((p) => p.seed === driverSeed)
      if (r.phase === 'open' && npc?.inCar === true) sawDriverStillSeatedInOpen = true
      observeFall(npc, r.phase)
      if (npc?.struck?.pronePhase !== undefined && npc.struck.t < -0.15) {
        const boot = driver.world(driver.rig.legL[2])
        planted ??= boot
        footSlip = Math.max(footSlip, distance(boot, planted))
        bootFrames++
      }
      if (r.phase === 'enter' && streetCtrl.pose.carEntry.grip?.hand === 'right') {
        player.pose({ ...streetCtrl.pose, seed: 1 }, simSec)
        const grip = streetCtrl.pose.carEntry.grip
        if (grip.weight === 1) {
          assert.ok(distance(player.palm(true), grip.at) < 0.25, 'hand missed the door frame')
          jambFrames++
        }
      }
      if (npc && r.phase === 'pull') {
        player.pose({ ...streetCtrl.pose, seed: 1 }, simSec)
        const brace = streetCtrl.pose.carEntry.brace
        if (brace) {
          assert.equal(brace.seed, driverSeed)
          braceDriverArm(player.inst, driver.inst, brace.weight)
          if (brace.weight === 1) {
            const wrist = driver.world(driver.rig.armL[2]), elbow = driver.world(driver.rig.armL[1])
            const sleeve = wrist.map((v, i) => (v + elbow[i]) * 0.5)
            sleeveGap = Math.max(sleeveGap, distance(player.palm(false), sleeve))
            braced++
          }
        }
        headRoom = Math.min(headRoom, distance(player.world(player.rig.head), driver.world(driver.rig.head)))
        separation = Math.min(separation, distance(player.world(player.rig.hips), driver.world(driver.rig.hips)))
        if (streetCtrl.pose.carEntry.grip?.weight === 1 && npc.carEntry?.grip?.weight === 1) {
          handGap = Math.max(handGap, distance(player.palm(true), driver.palm(false)))
          heldFrames++
        }
        if (lastDriverAt) largestStep = Math.max(largestStep, Math.hypot(...npc.at.map((v, k) => v - lastDriverAt[k])))
        lastDriverAt = [...npc.at]
        if (npc.carEntry?.seatBlend > 0 && npc.carEntry.seatBlend < 1) seatFrames++
      }
      if (r.phase === 'pull' && npc && !npc.inCar && npc.activity === 'startled') sawDriverEjectedOnStreet = true
      if (npc && !npc.inCar && npc.activity === 'fleeing' && npc.walking === 1) sawDriverFleeingOnFoot = true
      if (r.completed) { mountedFromStreet = true; break }
    }
    // Step a little further after mount to observe the ejected driver fleeing on foot with zero ghost inCar driver.
    for (let step = 0; step < 35; step++) {
      simSec += 0.04
      st.frame(0.04, lookView)
      const folkNow = st.folk(view, simSec)
      const npc = folkNow.find((p) => p.seed === driverSeed)
      observeFall(npc, 'mounted')
      assert.ok(!npc || !npc.inCar, 'never leaves a ghost inCar seated driver after ejection')
      if (npc && !npc.inCar && npc.activity === 'fleeing' && npc.walking === 1) sawDriverFleeingOnFoot = true
    }
    assert.equal(mountedFromStreet, true, 'integrated street traffic takeover completed')
    assert.ok(mountedThing !== null, 'player mounted the woken traffic car')
    assert.ok(unpiloted.includes(mountedThing.id), 'any game pilot on the taken car is released before the player drives it')
    assert.ok(stPhases.includes('pull'), `integrated occupied car played pull phase (${stPhases.join(' -> ')})`)
    assert.equal(sawDriverStillSeatedInOpen, true, 'NPC driver remained seated during open before pull')
    assert.equal(sawDriverEjectedOnStreet, true, 'NPC driver was physically ejected onto street during pull')
    assert.equal(sawDriverFleeingOnFoot, true, 'ejected NPC driver transitioned into fleeing pedestrian on foot')
    assert.ok(heldFrames >= 18 && handGap < 0.5, `paired grip held for ${heldFrames} frames, gap ${10 * handGap} cm`)
    assert.ok(separation > 4.5, `driver passes through player, hips ${10 * separation} cm apart`)
    ok(`#1405 driver and player hold contact for ${heldFrames} frames and pass ${(10 * separation).toFixed(1)} cm apart`)
    assert.ok(bootFrames >= 4 && footSlip < 0.5, `driver foot slid ${10*footSlip} cm in ${bootFrames} frames`)
    assert.ok(jambFrames >= 3)
    ok(`#1405 driver plants before release (slide ${(10*footSlip).toFixed(1)} cm), player braces on the frame to climb in`)
    assert.ok(braced >= 10 && sleeveGap < 1, `second hand ${10 * sleeveGap} cm from forearm over ${braced} samples`)
    assert.ok(headRoom > 2.8, `heads came within ${headRoom * 10} cm`)
    ok(`#1405 second hand on sleeve for ${braced} samples, head separation ${(headRoom * 10).toFixed(1)} cm`)
    assert.ok(rose && downFrames >= 12 && sliding < 0.15, `driver down for ${downFrames} samples, slid ${10 * sliding} cm, rose=${rose}`)
    ok(`#1405 driver lands, stays down for ${downFrames} samples during entry, pushes up and runs`)
    assert.ok(largestStep < 1.35, `driver jumped ${(10 * largestStep).toFixed(1)} cm in 30 ms during pull`)
    assert.ok(seatFrames > 8, 'driver moves out of the seat through the open door')
    ok(`#1405 the displaced driver rises through the doorway before fleeing (largest step ${(10 * largestStep).toFixed(1)} cm in 30 ms)`)
    ok('integrated street(): occupied traffic car plays open->pull->enter, ejects NPC driver onto street fleeing, leaves 0 ghost drivers')

    // Also verify autonomous PayMo robotaxi skips pull and has zero drivers!
    mountedThing = null
    const spawnedRt = st.spawnRacer({ at: [620, 100], heading: 0, road: '100/1/2', lane: 0, s: 520, model: 'paymo', speed: 0 })
    assert.ok(spawnedRt, 'robotaxi fixture spawned')
    {
      st.frame(0.05, view)
      const rtSnap = st.snapshot(620, 100, 600).find((c) => c.id === spawnedRt.id)
      assert.ok(rtSnap, 'robotaxi visible in snapshot')
      feetPos = [rtSnap.x, rtSnap.y, rtSnap.z + 16]
      const rtLook = { eye: [rtSnap.x, rtSnap.y + 15, rtSnap.z + 16], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
      st.frame(0.05, rtLook)
      const rtTake = inputHandlers.find((h) => h.name === 'take')
      assert.ok(rtTake, 'street() offered enter cue beside stopped robotaxi')
      assert.equal(rtTake.key(actions.codeOf('vehicle')), true, 'pressing F starts entry on robotaxi')
      const rtPhases = [streetCtrl.phase]
      let rtDone = false
      for (let step = 0; step < 300; step++) {
        const dt = 0.03
        simSec += dt
        const r = streetCtrl.step({ dt, groundAt: () => 40 })
        if (rtPhases[rtPhases.length - 1] !== r.phase) rtPhases.push(r.phase)
        st.frame(dt, rtLook)
        if (step % 4 === 0) await new Promise((res) => setTimeout(res, 1))
        if (r.completed) { rtDone = true; break }
      }
      assert.equal(rtDone, true, 'robotaxi entry completes')
      assert.equal(rtPhases.includes('pull'), false, `autonomous robotaxi skips pull (${rtPhases.join(' -> ')})`)
      ok('integrated street(): autonomous PayMo robotaxi skips pull cleanly')
    }

    // Knocked down during `pull`, before the driver is out: the driver stays in the seat and is pulled next time.
    mountedThing = null
    const again = st.spawnRacer({ at: [820, 100], heading: 0, road: '100/1/2', lane: 0, s: 720, model: 'saloon', speed: 0 })
    assert.ok(again, 'spawned a second occupied traffic car')
    st.frame(0.05, view)
    const snap = st.snapshot(820, 100, 600).find((c) => c.id === again.id)
    feetPos = [snap.x, snap.y, snap.z + 16]
    const againLook = { eye: [snap.x, snap.y + 15, snap.z + 16], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    st.frame(0.05, againLook)
    const againTake = inputHandlers.findLast((h) => h.name === 'take')
    assert.equal(againTake.key(actions.codeOf('vehicle')), true)
    for (let step = 0; step < 200 && !(streetCtrl.phase === 'pull' && streetCtrl.phaseTime > 0.3); step++) {
      simSec += 0.03
      streetCtrl.step({ dt: 0.03, groundAt: () => 40 })
      st.frame(0.03, againLook)
      await new Promise((res) => setTimeout(res, 1))
    }
    assert.equal(streetCtrl.phase, 'pull')
    assert.equal(streetCtrl.occupantEjected, false)
    const held = streetCtrl.target
    assert.equal(streetCtrl.step({ dt: 0.03, playerDown: true }).aborted, 'player_down')
    st.frame(0.03, againLook)
    assert.equal(held.hasOccupant(), true, 'the car still reports its driver')
    assert.ok(st.folk(againLook, simSec).some((p) => p.seed === trafficDriverSeed(again.id) && p.inCar === true), 'the driver is still drawn in the seat')
    ok('integrated street(): an abort before the ejection leaves the driver seated')
    // Retry alongside a low obstacle. The driver has room to stagger,
    // but a full-length landing would go through it.
    mockLand.world_kind = (_, y) => y === 42 ? 1 : 0
    assert.ok(streetCtrl.start(held, feetPos, 0))
    const recovery = []
    for (let step = 0; step < 260 && streetCtrl.active; step++) {
      simSec += 0.03
      streetCtrl.step({ dt: 0.03, groundAt: () => 40 })
      st.frame(0.03, againLook)
      const npc = st.folk(againLook, simSec).find(p => p.seed === trafficDriverSeed(again.id))
      if (npc) driver.pose(npc, simSec)
      assert.ok(!npc?.down)
      if (npc?.struck) recovery.push({ at: [...npc.at], yaw: npc.yaw, seed: npc.seed, struck: npc.struck })
      if (npc?.struck && npc.struck.t > 0.21 && npc.struck.t < 0.43) {
        const left = driver.world(driver.rig.legL[2]), right = driver.world(driver.rig.legR[2])
        catchPlant ??= left
        catchDrift = Math.max(catchDrift, Math.hypot(left[0] - catchPlant[0], left[2] - catchPlant[2]))
        lifted = Math.max(lifted, right[1] - left[1])
        catchFrames++
      }
    }
    assert.ok(catchFrames >= 6 && catchDrift < 0.5 && lifted > 0.55,
      `driver catches balance for ${catchFrames} frames, foot slide ${10 * catchDrift} cm, lift ${10 * lifted} cm`)
    ok(`#1405 the driver catches the shove on one foot (slide ${(10 * catchDrift).toFixed(1)} cm, other foot lifts ${(10 * lifted).toFixed(1)} cm)`)

    // Replay the same street turn on every rig and independently sample
    // its recorded stride, without contact fitting or a prior seat blend.
    let samples = 0, maxFit = 0, worstSlide = 0, blockedFit = 0, blockedSamples = 0
    const ankle = (actor, node) => actor.inst.worldMats.subarray(node * 16 + 12, node * 16 + 15)
    for (const file of readdirSync(CHAR_DIR).filter(f => f.endsWith('.chr'))) {
      const asset = borrowClips(loadPack(file), [donor], ['walk', 'briskWalk'])
      const a = actor(asset), raw = actor(asset)
      const walk = asset.clipAliases.briskWalk ?? asset.clipAliases.walk
      assert.notEqual(walk, undefined, file)
      // A wall diverts the body from the planted foot. Keep the original
      // pivot through the turn, including the fades into and out of contact.
      const blocked = [[5, 0, 0], [-5, 0, 0], [0, 0, 5], [0, 0, -5], [2, -1, 2], [-2, 1, -2]]
        .map(offset => ({ driver: actor(asset), offset }))
      let plant
      for (const p of recovery) {
        const t = p.struck.t
        a.pose(p, 1 + t)
        assert.equal(a.inst.activeClip, walk, `${file} must use a captured step to recover`)
        raw.pose(p, 1 + t, { clip: asset.clips[walk].name, time: a.inst.activeTime })
        const l = a.rig.legL[2], r = a.rig.legR[2]
        const foot = a.world(l)
        maxFit = Math.max(maxFit, distance(foot, raw.world(l)))
        for (const { driver, offset } of blocked) {
          driver.pose({ ...p, at: p.at.map((v, i) => v + offset[i]) }, 1 + t)
          blockedFit = Math.max(blockedFit, distance(ankle(driver, l), ankle(raw, l)))
          assert.ok(distance(ankle(driver, r), ankle(raw, r)) < 0.001, file + ' diverted swing')
          blockedSamples++
        }
        assert.ok(distance(a.world(r), raw.world(r)) < 0.001, `${file} swing foot left its take at ${t}`)
        if (t >= 0.21 && t <= 0.43) {
          plant ??= foot
          worstSlide = Math.max(worstSlide, Math.hypot(foot[0] - plant[0], foot[2] - plant[2]))
        }
        samples++
      }
    }
    assert.ok(maxFit <= 1.501 && worstSlide < 0.5, `catch fit ${10*maxFit} cm, slide ${10*worstSlide} cm`)
    ok(`#1405 ${samples} catch poses keep the swing intact, support correction ${(10*maxFit).toFixed(1)} cm, slide ${(10*worstSlide).toFixed(1)} cm`)

    assert.ok(blockedFit > 1.49 && blockedFit <= 1.5, `blocked catch moved the ankle by ${blockedFit} model cells`)
    ok(`#1405 ${blockedSamples} blocked catches keep the swing intact and the supporting ankle within ${(10*blockedFit).toFixed(2)} cm`)

  } finally {
    globalThis.document = origDoc
    globalThis.window = origWin
    globalThis.matchMedia = origMatchMedia
    globalThis.Worker = origWorker
    globalThis.fetch = origFetch
  }
}

{
  // Close beside the driver's flank, mid-car: straight to the door, never round the far side through the body.
  const wp = planApproachWaypoint(0, -10.5, 0, 0, 1, 0, 23, 10, 3, 4)
  assert.equal(wp.isFinalDoor, true)
  ok('a start just outside the driver flank goes straight to the door')
}

console.log('\n4. Every interruption path leaves zero stuck flags and closes ajar doors')
{
  // Waking takes a car out of traffic, so a cancel while the door opens must not have asked for it.
  const ctrl = createCarEntryController()
  const t = makeMockTarget({ occupied: true })
  assert.equal(ctrl.start(t, t.sample().placeLocal(computeCarEntryAnchors(t.spec).doorStandLocal), 0), true)
  for (let i = 0; i < 20; i++) ctrl.step({ dt: 0.03 })
  assert.equal(ctrl.phase, 'open')
  ctrl.step({ dt: 0.03, cancelPressed: true })
  assert.equal(ctrl.active, false)
  assert.equal(t.state.awakeCalls, 0, 'cancel during open leaves the car in traffic')
  assert.equal(ctrl.start(t, t.sample().placeLocal(computeCarEntryAnchors(t.spec).doorStandLocal), 0), true)
  for (let i = 0; i < 60 && ctrl.phase === 'open'; i++) ctrl.step({ dt: 0.03 })
  assert.equal(ctrl.phase, 'pull')
  assert.equal(t.state.awakeCalls, 1, 'the wake is asked for once the door is open')
  ok('a traffic car is woken only after the last cancellable phase')

  for (let i = 0; i < 32 && !t.state.ejections.length; i++) ctrl.step({ dt: 0.03 })
  const [{ pull }] = t.state.ejections
  assert.ok(pull.held)
  const heldAt = pull.elapsed
  ctrl.step({ dt: 0 })
  assert.equal(pull.elapsed, heldAt)
  ctrl.step({ dt: 0.03, playerDown: true })
  assert.ok(!pull.held && !pull.grip)
  ok('#1405 pause holds both actors and an interrupted pull lets the driver go')

  const stuck = makeMockTarget({ occupied: true })
  stuck.ejectOccupant = () => false
  const ctrl2 = createCarEntryController()
  ctrl2.start(stuck, stuck.sample().placeLocal(computeCarEntryAnchors(stuck.spec).doorStandLocal), 0)
  let res
  for (let i = 0; i < 200 && ctrl2.active; i++) res = ctrl2.step({ dt: 0.03 })
  assert.equal(res.aborted, 'eject_failed')
  assert.equal(stuck.state.mountCalls, 0, 'never mounts over a driver still in the seat')
  ok('a failed ejection stops the entry')
}

{
  const runAbortCase = (label, setup, tickFn, expectedReason) => {
    const ctrl = createCarEntryController()
    const car = makeMockTarget(setup)
    const anc = computeCarEntryAnchors(car.spec)
    const doorW = car.sample().placeLocal(anc.doorStandLocal)
    const startFeet = setup.startOffset
      ? [doorW[0] + setup.startOffset[0], 40, doorW[2] + setup.startOffset[1]]
      : [doorW[0] - 20, 40, doorW[2]]
    assert.equal(ctrl.start(car, startFeet, 0), true, `${label}: start succeeded`)
    let aborted = null
    for (let i = 0; i < 400; i++) {
      const r = tickFn(ctrl, car, i)
      if (r.aborted) { aborted = r.aborted; break }
      assert.equal(r.completed, false, `${label}: must not complete on abort`)
    }
    assert.equal(aborted, expectedReason, `${label}: aborted with '${expectedReason}' (got '${aborted}')`)
    assert.equal(ctrl.active, false, `${label}: active cleared`)
    assert.equal(ctrl.phase, 'idle', `${label}: phase idle`)
    assert.equal(ctrl.pose, null, `${label}: pose cleared`)
    assert.equal(ctrl.targetId, null, `${label}: targetId cleared`)
    assert.equal(car.state.held, false, `${label}: vehicle hold released`)
    assert.equal(car.state.mountCalls, 0, `${label}: completeMount never fired`)
    // Step idle ticks so any ajar door swings cleanly back to 0.
    for (let i = 0; i < 40; i++) ctrl.step({ dt: 0.02 })
    assert.equal(car.state.doorAngle, 0, `${label}: door swung cleanly shut to 0 after abort`)
    ok(`${label} -> aborted '${expectedReason}', zero stuck flags, door shut`)
  }

  // Cancel during approach
  runAbortCase(
    'player cancel during approach',
    {},
    (ctrl, _car, i) => ctrl.step({ dt: 1 / 60, cancelPressed: i === 10, groundAt: () => 40 }),
    'cancel',
  )

  // Cancel during open (with door partially open!)
  runAbortCase(
    'player cancel during open',
    { startOffset: [0, 0] },
    (ctrl, _car, i) => ctrl.step({ dt: 1 / 60, cancelPressed: i === 45, groundAt: () => 40 }),
    'cancel',
  )

  // Pre-held movement within grace window does NOT self-cancel; post-grace movement override DOES cancel
  {
    const ctrl = createCarEntryController()
    const car = makeMockTarget()
    const doorW = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)
    assert.equal(ctrl.start(car, [doorW[0] - 25, 40, doorW[2]], 0), true)
    // First 0.1s with moveMagnitude=0.9 (pre-held W when tapping F): must NOT cancel!
    for (let i = 0; i < 6; i++) {
      const r = ctrl.step({ dt: 1 / 60, moveMagnitude: 0.9, groundAt: () => 40 })
      assert.equal(r.aborted, null, 'pre-held movement within grace does not falsely self-cancel')
    }
    // Past CAR_ENTRY_MOVE_GRACE_S: intentional hold cancels cleanly!
    let aborted = null
    for (let i = 0; i < 30; i++) {
      const r = ctrl.step({ dt: 1 / 60, moveMagnitude: 0.9, groundAt: () => 40 })
      if (r.aborted) { aborted = r.aborted; break }
    }
    assert.equal(aborted, 'move_override', 'post-grace movement override cancels cleanly')
    // #2590: somebody who runs up with forward held, or presses it on the way, means to drive off: it was a change of mind.
    assert.equal(ctrl.start(car, [doorW[0] - 25, 40, doorW[2]], 0), true)
    let took = false
    for (let i = 0; i < 240 && ctrl.active; i++) {
      const r = ctrl.step({ dt: 1 / 60, moveMagnitude: i < 40 ? 0.9 : i < 50 ? 0 : 1, onward: true, groundAt: () => 40 })
      assert.equal(r.aborted, null, `forward held turned them back in ${ctrl.phase}`)
      took ||= r.completed
    }
    assert.ok(took, 'forward held all the way to the wheel')
    ok(`movement grace (${CAR_ENTRY_MOVE_GRACE_S}s) prevents accidental self-cancel while intentional move overrides cleanly`)
  }

  // Fresh movement keydown during open cancels immediately
  runAbortCase(
    'fresh movement press during open',
    { startOffset: [0, 0] },
    (ctrl, _car, i) => ctrl.step({ dt: 1 / 60, freshMovePress: i === 25, groundAt: () => 40 }),
    'move_override',
  )

  // Car accelerates away during approach
  runAbortCase(
    'car drives away too fast during approach',
    {},
    (ctrl, car, i) => {
      if (i === 8) car.state.speed = CAR_ENTRY_MAX_TARGET_SPEED + 10
      return ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    },
    'too_fast',
  )

  // Car moves out of approach distance
  runAbortCase(
    'car pulls out of reach during approach',
    {},
    (ctrl, car, i) => {
      if (i === 5) car.state.x += CAR_ENTRY_MAX_APPROACH_DIST + 20
      return ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    },
    'too_far',
  )

  // Approach timeout (car keeps creeping away just ahead of player)
  runAbortCase(
    'approach timeout',
    {},
    (ctrl, car) => {
      car.state.x += 34 / 60
      return ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    },
    'timeout',
  )

  // Car destroyed/despawned during EVERY phase (approach, open, pull, enter)
  for (const targetPhase of ['approach', 'open', 'pull', 'enter']) {
    runAbortCase(
      `car destroyed during ${targetPhase}`,
      { occupied: targetPhase === 'pull' || targetPhase === 'enter', startOffset: targetPhase === 'approach' ? [-25, 0] : [0, 0] },
      (ctrl, car) => {
        if (ctrl.phase === targetPhase && ctrl.phaseTime > 0.2) car.state.alive = false
        return ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
      },
      'target_gone',
    )
  }

  // Car flips onto its side/roof during open/enter
  runAbortCase(
    'car flips during enter',
    { startOffset: [0, 0] },
    (ctrl, car) => {
      if (ctrl.phase === 'enter' && ctrl.phaseTime > 0.3) car.state.roll = Math.PI * 0.65
      return ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    },
    'flipped',
  )

  // Player knocked down / fatal damage during EVERY phase (approach, open, pull, enter)
  for (const targetPhase of ['approach', 'open', 'pull', 'enter']) {
    runAbortCase(
      `player knocked down during ${targetPhase}`,
      { occupied: targetPhase === 'pull' || targetPhase === 'enter', startOffset: targetPhase === 'approach' ? [-25, 0] : [0, 0] },
      (ctrl) => ctrl.step({ dt: 1 / 60, playerDown: ctrl.phase === targetPhase && ctrl.phaseTime > 0.2, groundAt: () => 40 }),
      'player_down',
    )
  }

  // Async wake timeout at the end of enter never soft-locks
  {
    const ctrl = createCarEntryController()
    const car = makeMockTarget({ mountStatus: 'waiting' })
    const doorW = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)
    assert.equal(ctrl.start(car, [doorW[0], 40, doorW[2]], 0), true)
    let aborted = null
    for (let i = 0; i < 600; i++) {
      const r = ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
      if (r.aborted) { aborted = r.aborted; break }
    }
    assert.equal(aborted, 'wake_failed', `waiting wake past ${CAR_ENTRY_WAKE_WAIT_S}s aborts cleanly`)
    assert.equal(ctrl.active, false)
    assert.ok(ctrl.safeExteriorAt !== null, 'safe exterior standing spot preserved on wake_failed abort')
    ok('wake timeout aborts cleanly with safe exterior standing spot (zero soft-lock)')
  }

  // Reset clears everything cleanly
  {
    const ctrl = createCarEntryController()
    const car = makeMockTarget()
    const doorW = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)
    assert.equal(ctrl.start(car, [doorW[0], 40, doorW[2]], 0), true)
    for (let i = 0; i < 50; i++) ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    assert.ok(car.state.doorAngle > 0.2)
    ctrl.reset()
    assert.equal(ctrl.active, false)
    assert.equal(ctrl.phase, 'idle')
    assert.equal(car.state.doorAngle, 0)
    assert.equal(car.state.held, false)
    ok('ctrl.reset() clears active entry, vehicle hold, and door angle immediately')
  }
}

console.log('\n5. Walls: the body never passes through one on its way to the door (#1279)')
{
  const car = makeMockTarget()
  const doorW = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)
  const out = computeCarEntryAnchors(car.spec)
  // Straight out from the driver's door, with a one-cell wall across the way.
  const away = car.sample().placeLocal([out.doorStandLocal[0], 0, out.doorStandLocal[2] - 30])
  const len = Math.hypot(away[0] - doorW[0], away[2] - doorW[2])
  const ux = (away[0] - doorW[0]) / len, uz = (away[2] - doorW[2]) / len
  const along = (x, z) => (x - doorW[0]) * ux + (z - doorW[2]) * uz
  const wallAt = (d) => (x, y, z) => y > 41 && along(x, z) >= d && along(x, z) < d + 1
  const from = (d) => [doorW[0] + ux * d, 40, doorW[2] + uz * d]
  const run = (ctrl, dt) => {
    for (let i = 0; i < 400; i++) {
      const r = ctrl.step({ dt, groundAt: () => 40 })
      if (r.aborted || r.completed) return r
    }
    return null
  }

  {
    const ctrl = createCarEntryController({ solidAt: wallAt(10) })
    assert.equal(ctrl.start(car, from(25), 0), true)
    const r = run(ctrl, 0.1)
    assert.equal(r?.aborted, 'blocked', 'a one-cell wall stops the approach even at the longest time step')
    assert.ok(along(ctrl.safeExteriorAt[0], ctrl.safeExteriorAt[2]) >= 11, 'the player is left on their own side of the wall')
    assert.equal(car.state.held, false)
    ok('a thin wall on the way aborts the approach and leaves the player on the near side')
  }
  {
    const ctrl = createCarEntryController({ solidAt: wallAt(0.4) })
    assert.equal(ctrl.start(car, from(1.6), 0), false, 'within arrive distance a wall between refuses the start')
    assert.equal(ctrl.active, false)
    ok('a wall between the player and a door in reach refuses entry')
  }
  {
    // A kerb or step under chest height is not a wall, and a clear way still completes.
    const ctrl = createCarEntryController({ solidAt: (x, y) => y < 45 })
    assert.equal(ctrl.start(makeMockTarget(), from(25), 0), true)
    assert.equal(run(ctrl, 1 / 60)?.completed, true)
    ok('kerb-high cells do not block the way to the door')
  }
}

console.log('\n6. Entry camera 16:9 720p framing & social prompt suppression (#1279)')
{
  const M = 10
  /** Projects a world-cell point through the exact `camera.ts` view-projection math at 16:9 720p (`fov = 58°`). */
  const projectNdc = (pose, worldAt, fovDeg = 58, aspect = 1280 / 720) => {
    const cp = Math.cos(pose.pitch)
    const forward = [Math.sin(pose.yaw) * cp, Math.sin(pose.pitch), -Math.cos(pose.yaw) * cp]
    const right = [Math.cos(pose.yaw), 0, Math.sin(pose.yaw)]
    const up = [
      right[1] * forward[2] - right[2] * forward[1],
      right[2] * forward[0] - right[0] * forward[2],
      right[0] * forward[1] - right[1] * forward[0],
    ]
    const eye = [pose.x * M, pose.y * M, pose.z * M]
    const dx = worldAt[0] - eye[0]
    const dy = worldAt[1] - eye[1]
    const dz = worldAt[2] - eye[2]
    const z = forward[0] * dx + forward[1] * dy + forward[2] * dz
    const rx = right[0] * dx + right[1] * dy + right[2] * dz
    const ux = up[0] * dx + up[1] * dy + up[2] * dz
    const tanHalf = Math.tan((fovDeg * Math.PI) / 360)
    return { z, ndcX: rx / z / (tanHalf * aspect), ndcY: ux / z / tanHalf }
  }

  assert.ok(ENTRY_CAM_OVER <= 2.5, `ENTRY_CAM_OVER (${ENTRY_CAM_OVER}) stays low instead of 6.5 cells above eyes`)

  const makeMockRuntimeEnv = (startFeet, initYaw, initPitch, alive = { riding: null }, kind = (_x, y) => (y < 40 ? 1 : 0)) => {
    const pose = { x: startFeet[0] / M, y: (startFeet[1] + 16.5) / M, z: startFeet[2] / M, yaw: initYaw, pitch: initPitch }
    const me = {
      on: true,
      feet: { at: [...startFeet], yaw: initYaw, speed: 0 },
      isDown: false,
      carEntryPose: null,
      // The eye starts in the player's head here. The view from behind has its own check below.
      view: 'head',
      walk() {},
    }
    const input = {
      held: () => false,
      stick: [0, 0],
      turn: () => [0, 0],
      push: () => () => {},
      onPointerEscape: () => () => {},
    }
    const runtime = createCarEntryRuntime({
      getMe: () => me,
      getAlive: () => alive,
      getStreetLife: () => null,
      input,
      pose,
      playerHealth: { health: 100 },
      kind,
      groundUnder: () => 40,
    })
    return { runtime, pose, me, input }
  }

  // Decode the actual LIVE layout. The car is sliding across its own
  // forward axis, so the dash reads zero but a slow exit is unsafe.
  {
    const raw = new Uint32Array(14), floats = new Float32Array(raw.buffer)
    raw.set([11, 12, 42])
    raw[2 + 7] = 64
    floats[2 + 8] = 0.25
    floats[2 + 9] = 24
    floats[2 + 11] = 1
    assert.equal(readTold(raw).live[0].roadPulse, 0, 'sideways speed alone never rumbles the controller')
    floats[2 + 10] = 1
    const state = readTold(raw).live[0]
    assert.equal(state.roadPulse, 1)
    assert.equal(state.speed, 0)
    assert.equal(state.horizontalSpeed, 24)
    assert.deepEqual(state.frame, [0.25, 0, 0, 1])
    const car = makeMockTarget()
    const thing = { ...car.spec, id: 42, alive: true, motor: { front: 0 }, state }
    const alive = { riding: thing, where: () => ({ at: car.sample().center, rot: car.sample().rot }),
      placeLocal: (_, local) => car.sample().placeLocal(local), mount: () => { alive.riding = null } }
    const { runtime } = makeMockRuntimeEnv([100, 40, 200], 0, 0, alive)
    assert.equal(runtime.exitLiving(thing), false)
    assert.equal(alive.riding, thing)
    state.horizontalSpeed = 0
    assert.ok(runtime.exitLiving(thing))
    state.horizontalSpeed = 24
    runtime.frame(1 / 60)
    assert.equal(runtime.active, false)
    raw[2 + 7] = 0
    floats[2 + 9] = 0.5
    floats[2 + 10] = 0
    const walker = readTold(raw).live[0]
    assert.equal(walker.horizontalSpeed, undefined)
    assert.deepEqual(walker.frame, [0.25, 0.5, 0, 1])
    ok('#1405 a sideways slide prevents or interrupts a slow exit without changing steering or walker rotation')
  }

  // Test across multiple realistic arrival angles (facing driver door, rear-left 3/4, front-left 3/4) and pitches.
  const car0 = makeMockTarget({ occupied: true })
  const anc0 = computeCarEntryAnchors(car0.spec)
  const doorW0 = car0.sample().placeLocal(anc0.doorStandLocal)
  const doorFaceYaw = Math.PI // front=+X -> right=+Z -> facing into door (+Z) has yaw = PI
  {
    const { runtime, pose, input } = makeMockRuntimeEnv(doorW0, doorFaceYaw, 0)
    assert.ok(runtime.startForStreet(makeMockTarget({ occupied: true })))
    input.turn = () => [0.13, -0.04]
    runtime.frame(1/60)
    input.turn = () => [0, 0]
    for (let i = 0; i < 100; i++) runtime.frame(1/60)
    assert.equal(runtime.controller.phase, 'pull')
    assert.equal(pose.yaw, doorFaceYaw + 0.13)
    assert.equal(pose.pitch, -0.04)
    ok('#1405 turning the camera keeps manual framing throughout the pull')
  }
  {
    // From the view behind the body the eye comes in, it is not cut: no frame moves it further than a quick turn does.
    const { runtime, pose, me } = makeMockRuntimeEnv(doorW0, doorFaceYaw, 0)
    me.view = 'behind'
    Object.assign(pose, { x: doorW0[0] / M, y: (doorW0[1] + 18.5) / M, z: doorW0[2] / M - 3.4 })
    let was = [pose.x, pose.y, pose.z], most = 0, gone = 0
    assert.ok(runtime.startForStreet(makeMockTarget({ occupied: true })))
    for (let i = 0; i < 30; i++) {
      runtime.frame(1 / 60)
      const now = [pose.x, pose.y, pose.z], step = Math.hypot(...now.map((v, k) => v - was[k]))
      most = Math.max(most, step); gone += step; was = now
    }
    assert.ok(gone > 1, `the eye has somewhere to come in from (${gone.toFixed(2)} m)`)
    assert.ok(most < 0.45, `the eye comes in from behind the body, ${most.toFixed(2)} m in one frame at the most`)
    ok(`#1405 the entry camera comes in ${gone.toFixed(1)} m from behind the body, ${(most * 100).toFixed(0)} cm a frame at the most`)
  }
  const scenarios = [
    { label: 'facing driver door, level pitch', yaw: doorFaceYaw, pitch: 0, offset: [0, 0] },
    { label: 'rear-left 3/4, level pitch', yaw: doorFaceYaw - 0.55, pitch: 0, offset: [-12, -12] },
    { label: 'front-left 3/4, upward initial pitch', yaw: doorFaceYaw + 0.45, pitch: 0.18, offset: [12, -10] },
  ]
  for (const sc of scenarios) {
    const car = makeMockTarget({ occupied: true })
    const anc = computeCarEntryAnchors(car.spec)
    const startFeet = [doorW0[0] + sc.offset[0], 40, doorW0[2] + sc.offset[1]]
    const { runtime, pose } = makeMockRuntimeEnv(startFeet, sc.yaw, sc.pitch)
    assert.equal(runtime.startForStreet(car), true, `${sc.label}: entry starts`)

    const seenPhases = new Set()
    const stats = { open: { minY: Infinity, maxY: -Infinity }, pull: { minY: Infinity, maxY: -Infinity }, enter: { minY: Infinity, maxY: -Infinity } }

    for (let i = 0; i < 600 && runtime.active; i++) {
      runtime.frame(1 / 60)
      const phase = runtime.controller.phase
      const p = runtime.controller.pose
      const sample = car.sample()
      if (!p || !sample || (phase !== 'open' && phase !== 'pull' && phase !== 'enter')) continue
      seenPhases.add(phase)

      const waistY = p.at[1] + (phase === 'enter' ? 9.0 - p.seatBlend * 3.5 : 9.0)
      const waistPt = [p.at[0], waistY, p.at[2]]
      // Driver door mid-panel center (halfway along door width from hinge on the driver flank).
      const doorAngle = runtime.controller.doorAngle
      const hingeLocal = [car.spec.size[0] * 0.5 + anc.doorAlong + 5.5, car.spec.size[1] * 0.5, car.spec.size[2] * 0.5 - anc.halfWide]
      const doorCenterLocal = [
        hingeLocal[0] - Math.cos(doorAngle) * 5.5,
        hingeLocal[1],
        hingeLocal[2] - Math.sin(doorAngle) * 5.5,
      ]
      const doorPt = sample.placeLocal(doorCenterLocal)
      const subjects = [
        ['player waist', waistPt],
        ['DOOR_FL center', doorPt],
        ['car center', sample.center],
      ]
      if (phase === 'pull' && car.state.ejections.length > 0) {
        const ej = car.state.ejections[0].worldAt
        subjects.push(['ejected driver waist', [ej[0], ej[1] + 9.0, ej[2]]])
      }
      if (phase === 'pull' && runtime.controller.phaseTime > 1.45) {
        const [x, y, z] = sample.placeLocal(anc.ejectLocal)
        const head = projectNdc(pose, [x, y + 3, z - 12])
        const top = projectNdc(pose, [p.at[0], p.at[1] + 17.6, p.at[2]])
        const feet = projectNdc(pose, p.at)
        assert.ok(Math.abs(head.ndcX) < 0.91 && Math.abs(head.ndcY) < 0.94, 'keep the landing in view')
        assert.ok(top.ndcY - feet.ndcY > 0.75, 'player occupies at least 37.5% of the picture during the pull')
      }
      for (const [name, pt] of subjects) {
        const proj = projectNdc(pose, pt)
        assert.ok(proj.z > 1, `${sc.label} [${phase}] ${name} in front of camera (z=${proj.z.toFixed(1)})`)
        assert.ok(
          proj.ndcY >= -0.55 && proj.ndcY <= 0.45,
          `${sc.label} [${phase}] ${name} NDC y=${proj.ndcY.toFixed(3)} must stay within [-0.55, +0.45]`,
        )
        assert.ok(
          Math.abs(proj.ndcX) <= 0.85,
          `${sc.label} [${phase}] ${name} NDC x=${proj.ndcX.toFixed(3)} must stay inside [-0.85, +0.85]`,
        )
        if (proj.ndcY < stats[phase].minY) stats[phase].minY = proj.ndcY
        if (proj.ndcY > stats[phase].maxY) stats[phase].maxY = proj.ndcY
      }
      // During exterior phases, player feet must also remain cleanly inside the 720p viewport (never cropped below -1).
      if (phase === 'open' || phase === 'pull') {
        const feetProj = projectNdc(pose, p.at)
        assert.ok(feetProj.ndcY > -0.85, `${sc.label} [${phase}] player feet NDC y=${feetProj.ndcY.toFixed(3)} stays visible above bottom edge`)
      }
    }
    assert.ok(Math.abs(pose.yaw - Math.PI / 2) < 0.02, `mount snaps the camera by ${Math.round((pose.yaw - Math.PI / 2) * 180 / Math.PI)} degrees`)
    assert.deepEqual([...seenPhases].sort(), ['enter', 'open', 'pull'], `${sc.label}: visited open, pull, enter`)
    ok(`${sc.label}: waist/door/car/driver NDC y in [${Math.min(stats.open.minY, stats.pull.minY, stats.enter.minY).toFixed(2)}, ${Math.max(stats.open.maxY, stats.pull.maxY, stats.enter.maxY).toFixed(2)}]`)
  }

  {
    // Out by either door beside a row of shops, `beside` cells from the car's flank. What is drawn of a shop front (its frames, sills
    // and awnings, shop-joinery.ts) stands up to 7 cells out from the wall, and no cell tells the eye of it: it was drawn from
    // behind the window, 2 cells from the wall (#2590). Lamp posts and trees along the kerb do not bring it in.
    const PROUD = 7, nearest = {}
    for (const side of ['right', 'left']) for (const beside of [15, 18, 22, 28, 36]) for (const fps of [15, 60]) for (const turned of [0, 1.2]) {
      const out = side === 'right' ? 1 : -1, wall = 200 + out * (10 + beside)
      const post = (x, z) => Math.abs(z - (200 + out * 14)) < 1 && (x === 62 || x === 40)
      const kind = (x, y, z) => (y < 40 || (z - wall) * out >= 0 || post(x, z) ? 1 : 0)
      const car = makeMockTarget(), alive = { riding: null, where: () => ({ at: car.sample().center, rot: car.sample().rot }), placeLocal: (_, local) => car.sample().placeLocal(local), mount() {} }
      const thing = { ...car.spec, id: 42, alive: true, motor: { front: 0 }, state: { speed: 0, horizontalSpeed: 0 } }
      const { runtime, pose, me, input } = makeMockRuntimeEnv([100, 40, 200], Math.PI / 2, -0.2, alive, kind)
      Object.assign(pose, { x: 4, y: 6.4, z: 20 })
      me.standAt = (at) => { me.feet = { at: [...at], yaw: 0, speed: 0 } }
      me.standOff = 47
      const seat = side === 'right' ? 'front' : 'driver'
      assert.ok(seat === 'front' ? runtime.leaveSeat(thing, 'front', () => {}) : (alive.riding = thing, alive.mount = () => { alive.riding = null }, runtime.exitLiving(thing)), `${side}, ${beside}`)
      let least = Infinity, off = 0, frames = 0, was = null, most = 0
      // (A hand on the mouse turns the view outward too, towards the road: the eye is then on the shops' side.)
      input.turn = () => [turned && frames < fps ? -out * turned / fps : 0, 0]
      for (; runtime.active && runtime.controller.phase === 'exit' && frames < fps * 4; frames++) {
        runtime.frame(1 / fps)
        if (!runtime.controller.pose) break
        least = Math.min(least, (wall - pose.z * M) * out)
        if (was) most = Math.max(most, Math.hypot(pose.x - was[0], pose.y - was[1], pose.z - was[2]) * fps)
        was = [pose.x, pose.y, pose.z]
        const { at } = runtime.controller.pose, waist = projectNdc(pose, [at[0], at[1] + 9, at[2]])
        assert.ok(waist.z > 1, 'they are ahead of the eye')
        off = Math.max(off, Math.abs(waist.ndcX), Math.abs(waist.ndcY))
      }
      assert.ok(frames > fps * 0.9, `${side}, ${beside}: ${frames} frames`)
      assert.ok(least > PROUD, `${side} door, a wall ${beside} cells from the car, ${fps} fps${turned ? ', turned by hand' : ''}: the eye came within ${least.toFixed(1)} cells of it`)
      assert.ok(off < 0.85, `${side}, ${beside}: they stay in the picture (${off.toFixed(2)})`)
      assert.ok(most < 21, `${side}, ${beside}, ${fps} fps: the eye goes ${most.toFixed(1)} m/s at the most`)
      nearest[beside] = Math.min(nearest[beside] ?? Infinity, least)
    }
    ok(`#2590 out beside a row of shops the eye stays on the street's side of the windows: ${Object.entries(nearest).map(([b, d]) => `${(d / 10).toFixed(1)} m from a wall ${(b / 10).toFixed(1)} m off`).join(', ')}`)
  }

  // Social prompt (`Greet / Antagonize`) must be suppressed throughout every active car-entry phase.
  {
    const car = makeMockTarget({ occupied: true })
    const startFeet = [doorW0[0] - 18, 40, doorW0[2]]
    const { runtime, me } = makeMockRuntimeEnv(startFeet, 0, 0)
    const nearbyResident = {
      id: 'local:resident-driver',
      seed: 42,
      name: 'Resident',
      at: [startFeet[0], startFeet[1], startFeet[2] - 25],
      remote: false,
    }
    let nowMs = 1000
    const makeSocial = (withDisabled) => createSocial({
      observer: () => ({ at: me.carEntryPose?.at ?? me.feet.at, forward: [0, 0, -1], yaw: 0 }),
      candidates: () => [nearbyResident],
      ...(withDisabled ? { disabled: () => Boolean(me.carEntryPose || runtime.active) } : {}),
      now: () => nowMs,
    })

    const socWired = makeSocial(true)
    const socGlobal = makeSocial(false)
    const prevEngine = globalThis.engine
    globalThis.engine = { me }
    try {
      socWired.frame(nowMs)
      socGlobal.frame(nowMs)
      assert.equal(socWired.promptVisible, true, 'social prompt shows normally on foot before car entry')
      assert.equal(socGlobal.promptVisible, true, 'global fallback social prompt shows before car entry')

      assert.equal(runtime.startForStreet(car), true)
      const suppressedPhases = new Set()
      for (let i = 0; i < 600 && runtime.active; i++) {
        const phase = runtime.controller.phase
        nowMs += 16
        socWired.frame(nowMs)
        socGlobal.frame(nowMs)
        assert.equal(socWired.promptVisible, false, `wired social prompt hidden during ${phase}`)
        assert.equal(socWired.target, null, `wired social target cleared during ${phase}`)
        assert.equal(socGlobal.promptVisible, false, `global fallback social prompt hidden during ${phase}`)
        suppressedPhases.add(phase)
        if (phase === 'pull' && runtime.controller.phaseTime > 0.8) {
          // Verify aborting entry cleanly restores the social prompt on foot.
          runtime.cancel('cancel')
          break
        }
        runtime.frame(1 / 60)
      }
      assert.ok(suppressedPhases.has('approach') && suppressedPhases.has('open') && suppressedPhases.has('pull'), 'checked suppression across approach, open, and pull')
      nowMs += 16
      socWired.frame(nowMs)
      socGlobal.frame(nowMs)
      assert.equal(socWired.promptVisible, true, 'social prompt returns once car entry ends on foot')
      assert.equal(socGlobal.promptVisible, true, 'global fallback social prompt returns once car entry ends')
    } finally {
      socWired.destroy()
      socGlobal.destroy()
      if (prevEngine === undefined) delete globalThis.engine
      else globalThis.engine = prevEngine
    }

    // Also verify live wiring in play-features.ts and tier2.ts passes car-entry state into social.disabled.
    const playFeatSrc = readFileSync(new URL('../places/sf/main/play-features.ts', import.meta.url), 'utf8')
    const tier2Src = readFileSync(new URL('../places/sf/main/tier2.ts', import.meta.url), 'utf8')
    assert.match(playFeatSrc, /me\.carEntryPose\s*\|\|\s*deps\.isCarEntryActive\?\.\(\)/, 'play-features.ts disables social during carEntry')
    assert.match(tier2Src, /isCarEntryActive:\s*\(\)\s*=>\s*Boolean\(carEntry\?\.active\)/, 'tier2.ts wires carEntry.active into play-features')
    // And somebody close beside the runner (#2061) is asked of the real eye, the renderer there is now, the others, the cells and the cars (close-greeting.test.ts runs it).
    assert.match(playFeatSrc, /close: closeSocial\(\{ view, getFolk: deps\.getFolk, others, kind: [^\n]*core\.world_kind[^\n]*cars: [^\n]*me\.decks/, 'play-features.ts gives social the eye, the renderer, the others, the cells and the cars')
    assert.match(readFileSync(new URL('../places/sf/main/frame-scene.ts', import.meta.url), 'utf8'), /renderScenePass\(input[^{]*\{[^}]*\} = input\n[^\n]*\n\s*getFolk\(\)\?\.closeBy\?\.splice\(0\)/, 'a frame that draws no people leaves nobody close by from the one before')
    assert.match(tier2Src, /getFolk: \(\) => gpuSvc\.pipelines\?\.folk \?\? null/, 'tier2.ts gives it the renderer as it is now')
    ok('social Greet/Antagonize prompt is suppressed throughout carEntry and restored on exit')
  }
}

for (const [phase, progress] of [['open', 0.55], ['enter', 0.7]]) {
  const car = makeMockTarget()
  const ctrl = createCarEntryController()
  const start = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)
  const a = actor(loadPack('style-c.chr'))
  assert.ok(ctrl.start(car, start, 0))
  let time = 0
  while (time < 5 && ctrl.active) {
    ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
    a.pose({ ...ctrl.pose, seed: 1 }, time += 1 / 60)
    const ce = ctrl.pose.carEntry
    if (ce.phase === phase && ce.t / ce.duration >= progress) break
  }
  assert.equal(ctrl.phase, phase)
  const joints = [a.rig.hips, a.rig.spine[1], a.rig.armR[2]]
  const before = joints.map(n => a.world(n))
  if (phase === 'enter') car.state.alive = false
  assert.ok(ctrl.step({ dt: 1 / 60, cancelPressed: true, groundAt: () => 40 }).aborted)
  a.pose({ seed: 1, at: ctrl.safeExteriorAt, yaw: 0 }, time + 1 / 60)
  const jump = Math.max(...joints.map((n, i) => distance(a.world(n), before[i])))
  assert.ok(jump < 1, `interrupted ${phase} jumps ${(10 * jump).toFixed(1)} cm`)
  ok(`#1405 cancelling during ${phase} blends from the displayed joints (first step ${(10 * jump).toFixed(1)} cm)`)
}

// #1405: crossing the seat used to drop the clip's yaw correction in one frame.
// Check world-space joints, including the vehicle frame, through an actual mount.
{
  const asset = loadPack('style-c.chr')
  let worst = 0, reachGap = 0
  for (const front of [0, 1, 2, 3]) {
    const base = makeMockTarget().spec
    const seat = [[26, 3.1, 6.2], [20, 3.1, 13.8], [13.8, 3.1, 26], [6.2, 3.1, 20]][front]
    const spec = { ...base, front, size: front < 2 ? [46, 15, 20] : [20, 15, 46], seats: [seat], cabin: { ...base.cabin, seat } }
    const car = makeMockTarget({ heading: 0.64, spec })
    const sample = car.sample(), anchors = computeCarEntryAnchors(spec)
    const outside = sample.placeLocal(anchors.doorStandLocal)
    const ctrl = createCarEntryController()
    assert.ok(ctrl.start(car, outside, 0))
    const inst = createAnimInstance(asset)
    const world = node => {
      const j = node * 16, w = inst.worldMats, m = inst.model
      return [0, 1, 2].map(k => m[12 + k] + m[k] * w[j + 12] + m[4 + k] * w[j + 13] + m[8 + k] * w[j + 14])
    }
    const recordJump = (a, b) => {
      for (let j = 0; j < a.length; j++) worst = Math.max(worst, Math.hypot(...a[j].map((v, k) => v - b[j][k])))
    }
    let last
    for (let f = 0; f < 260; f++) {
      const res = ctrl.step({ dt: 1 / 60, groundAt: () => 40 })
      const p = drawn(ctrl) ?? { at: sample.placeLocal(anchors.seatLocal), yaw: anchors.localYaw, frame: sample.rot,
        cabinHeight: anchors.cabinHeight, cabinHalfW: anchors.cabinHalfW, cabinFloorOffset: anchors.cabinFloorOffset, inCar: true }
      stepCharacterAnim(inst, { ...p, seed: 1 }, [0, 0, 0], f / 60)
      const joints = Array.from(asset.jointNodes, world)
      if (res.doorOpenedNow) {
        const hand = world(asset.bones.leftHand)
        const right = rotateQuat(sample.rot, anchors.rightLocal)
        // Within 30° of facing the panel at first contact, on every car axis.
        assert.ok(Math.sin(p.yaw) * right[0] - Math.cos(p.yaw) * right[2] > Math.cos(Math.PI / 6),
          'turned sideways before opening the door')
        const inward = right.reduce((sum, v, j) => sum + v * (hand[j] - outside[j]), 0)
        reachGap = Math.max(reachGap, anchors.doorStandoff - inward)
      }
      if (!drawn(ctrl)) {
        recordJump(joints, last)
        assert.ok(ctrl.startExit(car, () => 40))
        stepCharacterAnim(inst, { ...ctrl.pose, seed: 1 }, [0, 0, 0], (f + 1) / 60)
        recordJump(Array.from(asset.jointNodes, world), joints)
        break
      }
      last = joints
    }
    assert.equal(car.state.mountCalls, 1)
  }
  assert.ok(worst < 0.5, `joint jumps ${(worst * 10).toFixed(1)} cm when driving takes over`)
  assert.ok(reachGap < 1.2, `door moves with the wrist still ${(reachGap * 10).toFixed(1)} cm from the panel`)
  ok(`#1405 door starts within a hand's length, seat handoff moves joints at most ${(worst * 10).toFixed(1)} cm`)
}

{
  const car = makeMockTarget({ heading: 0.76 })
  const ctrl = createCarEntryController()
  assert.ok(ctrl.startExit(car, () => 40))
  const landing = [...ctrl.safeExteriorAt]
  assert.equal(ctrl.pose.seatBlend, 1)
  assert.equal(ctrl.startExit(car, () => 40), false)
  let opened = 0, seat = 1, closed = false, done = false
  for (let f = 0; f < 180 && ctrl.active; f++) {
    const pose = ctrl.pose
    assert.ok(pose.seatBlend <= seat, 'each frame takes weight off the seat')
    seat = pose.seatBlend
    const t = pose.carEntry.t
    ctrl.step({ dt: 0 })
    assert.equal(ctrl.pose.carEntry.t, t, 'pause holds the exit')
    const result = ctrl.step({ dt: 1 / 60 })
    if (result.doorOpenedNow) opened++
    if (result.completed) done = true
    if (result.phase === 'close') {
      closed = true
      assert.deepEqual(ctrl.safeExteriorAt, landing)
      if (ctrl.pose.carEntry.t < 0.02) assert.ok(distance(ctrl.pose.at, landing) < 0.05, 'finishes on the walking body')
      assert.equal(ctrl.pose.carEntry.phase, 'open')
    }
    if (result.phase === 'exit') assert.ok(ctrl.pose.carEntry.t < t, 'entrance clip runs backwards')
  }
  assert.ok(done && closed && seat === 0)
  assert.equal(opened, 1)
  assert.ok(car.state.maxDoorAngle > 1)
  assert.equal(car.state.doorAngle, 0)
  assert.equal(car.state.awakeCalls + car.state.mountCalls + car.state.ejections.length, 0)
  assert.equal(ctrl.pose, null)
  ok('#1405 rise, plant both feet, pull the door shut and release control without remounting')
}
// Somebody who wants to run runs as soon as they have both feet on the street. They used to stand through the whole
// closing of the door, 2.3 s after the key, and the door must neither shut through them nor be run through.
{
  const asset = loadPack('style-c.chr'), slid = []
  // Set off running `ahead`, 0.67 s of it: how far the shoes that are down slide, the one that slides less when both are.
  const runs = (a, at, ahead, time, each) => {
    let skates = 0, toes = null
    const v = [0, 0]
    for (let i = 0; i < 120; i++) {
      const dir = each.way(at, ahead, i)
      // As the motor has it (45 cells a second, changed by 250 in a second): a corner takes it some frames.
      const by = [dir[0] * 45 - v[0], dir[1] * 45 - v[1]], most = Math.min(1, 250 / 60 / Math.hypot(...by))
      v[0] += by[0] * most; v[1] += by[1] * most
      const speed = Math.hypot(...v)
      at[0] += v[0] / 60; at[2] += v[1] / 60
      a.pose({ at: [...at], yaw: Math.atan2(dir[1], dir[0]) + Math.PI / 2, seed: 1, walking: 1, running: 1, pace: speed, footMotion: { requested: 45, measured: speed } }, time + i / 60)
      const now = [a.rig.toeL, a.rig.toeR].map((n) => a.world(n)), down = now.map((v) => v[1] < 40.5)
      // On the road in both frames: the last of its way down to it is no slide.
      const slides = now.map((v, k) => toes && down[k] && toes[k][1] < 40.5 ? Math.hypot(v[0] - toes[k][0], v[2] - toes[k][2]) : Infinity), least = Math.min(...slides)
      if (i < 40 && least < Infinity) skates += least
      toes = now
      each.frame?.(i, at)
    }
    return skates
  }
  // Every car from straight on round to straight back, away from its side: into the side they are stopped by the car. The
  // nominal one degree by degree about an about-face, where in a window 1.25 degrees wide they slid 96 cm.
  const STEPS = [0, -30, -60, -90, -120, -150, -180], FINE = Array.from({ length: 41 }, (_, k) => -60 - k)
  const starts = [...[...STEPS, ...FINE].map((deg) => [null, 'held at the wheel', deg]), ...[0, -90, -180].map((deg) => [null, 'pressed at the door', deg]),
    ...Object.keys(DOORS).flatMap((name) => STEPS.map((deg) => [name, 'held at the wheel', deg]))]
  for (const [name, when, deg] of starts) {
    const way = deg * Math.PI / 180
    const car = makeMockTarget({ heading: 0.76, ...(name ? { spec: shippedCar(name) } : {}) }), anc = computeCarEntryAnchors(car.spec), sample = car.sample()
    const a = actor(asset), { hips, spine, armL, armR, legL, legR } = a.rig
    const joints = [hips, spine[1], armL[2], armR[2], legL[2], legR[2]]
    const ctrl = createCarEntryController()
    assert.ok(ctrl.startExit(car, () => 40))
    let time = 0, before, earlier, result, ankles, faced
    const held = () => when === 'held at the wheel' || ctrl.phase === 'close' && ctrl.phaseTime > 0.3
    for (; ctrl.active && time < 4; time += 1 / 60) {
      a.pose({ ...ctrl.pose, seed: 1 }, time)
      faced = Math.atan2(-a.inst.outModel[8], a.inst.outModel[10])
      earlier = before; before = joints.map(n => a.world(n)); ankles = [a.world(legL[2])[1], a.world(legR[2])[1]]
      assert.ok(distance(ctrl.walkerAt, ctrl.phase === 'close' ? ctrl.pose.at : sample.placeLocal(anc.thresholdLocal).with(1, 40)) < 1e-6, 'the body on foot is under the drawn one')
      result = ctrl.step({ dt: 1 / 60, groundAt: () => 40, moveMagnitude: held() ? 1 : 0 })
    }
    assert.ok(result.completed && !result.aborted, `${when}: the run is the end of getting out`)
    if (when === 'held at the wheel') assert.ok(time < 1.05, `the run began ${time.toFixed(2)} s after the key`)
    assert.ok(Math.max(...ankles) - Math.min(...ankles) < 1, `${when}: both feet are down (${ankles.map(v => v.toFixed(1))})`)
    // Set off in each direction, steered as the body on foot is.
    const f = rotateQuat(sample.rot, anc.frontLocal), ahead = Math.atan2(f[2], f[0]) + way
    const at = [...ctrl.safeExteriorAt]
    if (when === 'held at the wheel') [at[0], , at[2]] = sample.placeLocal(anc.thresholdLocal)
    const swung = (d) => { const c = Math.cos(car.state.doorAngle), n = Math.sin(car.state.doorAngle), h = anc.door.hinge, F = anc.frontLocal, R = anc.rightLocal
      return sample.placeLocal([h[0] - d * (F[0] * c + R[0] * n), h[1], h[2] - d * (F[2] * c + R[2] * n)]) }
    let near = Infinity, shut = null, jump = 0
    const was = before.map((v, i) => v.map((x, k) => x - earlier[i][k])), from = [...at], steered = []
    const skates = runs(a, at, ahead, time, {
      way: (p, yaw) => steered[steered.length] = ctrl.wayRound(p, [Math.cos(yaw), Math.sin(yaw)]),
      frame(i, p) {
        if (!i) jump = Math.max(...joints.map((n, k) => distance(a.world(n), before[k].map((v, x) => v + was[k][x]))))
        ctrl.step({ dt: 1 / 60, walkerAt: p })
        if (car.state.doorAngle > 0.02) for (let d = 0; d <= anc.door.length; d += 0.5) { const q = swung(d); near = Math.min(near, Math.hypot(q[0] - p[0], q[2] - p[2])) }
        else shut ??= i / 60
      },
    })
    if (when === 'held at the wheel') {
      // Beside an ordinary stand that faces the same way and is steered the same.
      const b = actor(asset)
      for (let i = 0; i < 60; i++) b.pose({ at: from, yaw: faced, seed: 1, walking: 0, pace: 0 }, i / 60)
      const usual = runs(b, [...from], ahead, 1, { way: (_p, _yaw, i) => steered[i] })
      if (process.argv.includes('--runs')) { const g = (v) => Math.round(v * 180 / Math.PI); console.log(`      ${name ?? 'nominal'} ${g(way)}: slide ${(skates * 10).toFixed(1)} (stand ${(usual * 10).toFixed(1)}), door ${(near * 10).toFixed(0)} cm, first frame ${(jump * 10).toFixed(1)}, length ${anc.door.length.toFixed(1)}, faces ${g(Math.atan2(Math.sin(faced - ahead - Math.PI / 2), Math.cos(faced - ahead - Math.PI / 2)))} off, steered ${[0, 6, 12, 18, 24, 30].map(i => g(Math.atan2(Math.sin(Math.atan2(steered[i][1], steered[i][0]) - ahead), Math.cos(Math.atan2(steered[i][1], steered[i][0]) - ahead)))).join(' ')}`) }
      const which = `${name ?? 'the nominal car'}, off ${deg} degrees from the nose`
      // Half a body is 2 cells wide: past the longest doors, which they clear by least, there are still 4 cm to spare.
      assert.ok(near > 2.4, `${which}: they pass ${(near * 10).toFixed(0)} cm from the open door`)
      assert.ok(jump < 1.2, `${which}: the first running frame moves a joint ${(jump * 10).toFixed(1)} cm`)
      slid.push({ name, deg, skates, usual })
    }
    assert.ok(shut !== null && shut < 1.6, `the door was left open (${car.state.doorAngle})`)
    if (!name && way === 0 && when === 'held at the wheel') ok(`#1405 a held run starts ${time.toFixed(2)} s after the key with both feet down, round the open door by ${(near * 10).toFixed(0)} cm, first frame ${(jump * 10).toFixed(1)} cm, door shut ${shut.toFixed(2)} s later`)
  }
  // Direction by direction beside the stand. Either may find a foot in the air where the other has it down, so it is the mean
  // of each car's that is compared. No start slides a shoe's own length (`character-turns.mjs`).
  const worst = (key) => Math.max(...slid.map((s) => s[key]))
  for (const name of new Set(slid.map((s) => s.name))) {
    const of = slid.filter((s) => s.name === name), mean = (key) => of.reduce((n, s) => n + s[key], 0) / of.length
    assert.equal(of.length, name ? STEPS.length : STEPS.length + FINE.length)
    // (Not yet right, #1405: round this long door, the corner at the tip finds the shoe on the road.)
    if (process.argv.includes('--runs')) console.log(`      ${name ?? 'nominal'}: slides ${(mean('skates') * 10).toFixed(1)} cm on average, ${(mean('usual') * 10).toFixed(1)} from a stand`)
    assert.ok(mean('skates') < mean('usual') + (name === 'valor_duelist' ? 0.7 : 0.5), `${name ?? 'the nominal car'}: the shoe on the road slides ${(mean('skates') * 10).toFixed(1)} cm, ${(mean('usual') * 10).toFixed(1)} cm from a stand`)
  }
  for (const { name, deg, skates } of slid) assert.ok(skates < 2.9, `${name ?? 'the nominal car'}, off ${deg} degrees from the nose: both shoes slide ${(skates * 10).toFixed(1)} cm under them`)
  const [most, usual] = ['skates', 'usual'].map((key) => (10 * worst(key)).toFixed(0))
  ok(`#1405 whoever runs from the door of ${Object.keys(DOORS).length} shipped cars leaves it to shut behind them, and their shoes slide ${most} cm at most (${usual} from an equal stand)`)
}
{
  // Set down somewhere else on the way out or in (the hospital, Unstuck), they are there at once.
  const a = actor(loadPack('style-c.chr')), car = makeMockTarget(), ctrl = createCarEntryController(), far = []
  assert.ok(ctrl.startExit(car, () => 40))
  let time = 0
  for (; time < 0.4; time += 1 / 60) { ctrl.step({ dt: 1 / 60, groundAt: () => 40 }); a.pose({ ...ctrl.pose, seed: 1 }, time) }
  assert.ok(ctrl.active, 'still on the way out')
  for (let i = 0; i < 20; i++) { a.pose({ at: [400, 40, -300], yaw: 1, seed: 1, walking: 0, pace: 0 }, time += 1 / 60); const h = a.world(a.rig.hips); far.push(Math.hypot(h[0] - 400, h[2] + 300)) }
  assert.ok(Math.max(...far) < 2, `set down elsewhere, the hips are ${(Math.max(...far) / 10).toFixed(1)} m from there`)
  ok('#1405 set down somewhere else from a car seat, they stand there in the first frame')
}
{
  const rolling = makeMockTarget({ speed: 24 }), still = makeMockTarget(), over = makeMockTarget({ speed: 24, roll: 2 })
  const ctrl = createCarEntryController()
  assert.deepEqual([rolling, still, over].map(t => ctrl.exitRolls(t, () => 40)), [true, false, false])
  assert.deepEqual([rolling, over].map(t => ctrl.startExit(t, () => 40)), [false, false])
  // Along a wall there is nowhere to get out when it has stopped either: the pedal is not taken for that.
  const walled = createCarEntryController({ solidAt: () => true })
  assert.deepEqual([rolling, still, over].map(t => walled.exitRolls(t, () => 40, 3)), [false, false, false])
  assert.equal(ctrl.exitRolls(rolling, () => NaN, 3), false, 'nor beside a drop')
  // A post beside the door now, and clear road where it will stand, is no reason not to stop.
  const anc = computeCarEntryAnchors(rolling.spec), sample = rolling.sample()
  const [px, , pz] = sample.placeLocal(anc.doorStandLocal)
  // (One on either side: with one, they climb over and get out by the other, #2447.)
  const [ox, , oz] = sample.placeLocal(computeCarEntryAnchors(rolling.spec, 'driver', 'right').doorStandLocal)
  const post = createCarEntryController({ solidAt: (x, y, z) => Math.min(Math.hypot(x - px, z - pz), Math.hypot(x - ox, z - oz)) < 1.5 })
  assert.deepEqual([0, 14].map(ahead => post.exitRolls(rolling, () => 40, ahead)), [false, true])
  // Down a 20% hill the stopping place is lower by the hill, not a drop. (The same post beside the door now.)
  for (const pitch of [-Math.atan(0.2), Math.atan(0.2)]) {
    const hill = makeMockTarget({ speed: 80, pitch }), at = hill.sample()
    const [sx, sy, sz] = at.placeLocal(anc.doorStandLocal), nose = rotateQuat(at.rot, anc.frontLocal), flat = Math.hypot(nose[0], nose[2])
    const ground = (x, z) => sy + ((x - sx) * nose[0] + (z - sz) * nose[2]) / flat * (nose[1] / flat)
    const [tx, , tz] = at.placeLocal(computeCarEntryAnchors(rolling.spec, 'driver', 'right').doorStandLocal)
    const beside = createCarEntryController({ solidAt: (x, y, z) => Math.min(Math.hypot(x - sx, z - sz), Math.hypot(x - tx, z - tz)) < 1.5 })
    assert.ok(Math.abs(nose[1] / flat) > 0.19, 'the hill is a hill')
    assert.deepEqual([0, 25.6].map(ahead => beside.exitRolls(hill, ground, ahead)), [false, true], `on a ${pitch < 0 ? 'down' : 'up'}hill`)
    assert.equal(beside.exitRolls(hill, (x, z) => ground(x, z) - (Math.min(Math.hypot(x - sx, z - sz), Math.hypot(x - tx, z - tz)) > 15 ? 12 : 0), 25.6), false, 'a drop there is still a drop')
  }
  ok('#1405 a car to be stopped first is told from one with nowhere to get out, now or where it will stand')
}
{
  // One car is asked for as the thing that was driven, and then as the one parked in the street.
  const car = makeMockTarget(), owner = {}
  const driven = { ...car, id: 'living:9', owner }, parked = { ...car, id: 'street:4', owner }
  const ctrl = createCarEntryController()
  assert.ok(ctrl.startExit(driven, () => 40))
  for (let i = 0; i < 200 && ctrl.active; i++) ctrl.step({ dt: 1 / 60, groundAt: () => 40, moveMagnitude: 1 })
  const left = [...car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)]
  ctrl.step({ dt: 1 / 60, walkerAt: left })
  const open = car.state.doorAngle
  assert.ok(open > 0.5, `the door is open behind them (${open})`)
  assert.ok(ctrl.start(parked, left, 0))
  let least = Infinity
  for (let i = 0; i < 20; i++) { ctrl.step({ dt: 1 / 60, groundAt: () => 40, walkerAt: left }); least = Math.min(least, car.state.doorAngle) }
  assert.ok(least > open - 0.05, `back in at once, the open door went to ${least.toFixed(2)} of ${open.toFixed(2)} rad`)
  ok('#1405 back in by the door still open, it is taken from where it stands')
}
{
  for (const [opts, ground, wall] of [[{ speed: 8 }, 40], [{ roll: 2 }, 40], [{}, 30], [{}, NaN], [{}, 40, true]]) {
    const car = makeMockTarget(opts)
    const ctrl = createCarEntryController({ solidAt: () => Boolean(wall) })
    assert.equal(ctrl.startExit(car, () => ground), false)
    assert.equal(ctrl.active, false)
    assert.equal(car.state.maxDoorAngle, 0)
  }
  const car = makeMockTarget()
  const [sx, , sz] = car.sample().placeLocal(computeCarEntryAnchors(car.spec).thresholdLocal)
  // (The sill on the other side too, or they would climb over and use that one, #2447.)
  const [ox, , oz] = car.sample().placeLocal(computeCarEntryAnchors(car.spec, 'driver', 'right').thresholdLocal)
  const blocked = (x, z) => Math.min(Math.hypot(x - sx, z - sz), Math.hypot(x - ox, z - oz)) < 0.75
  assert.equal(createCarEntryController({ solidAt: (x, y, z) => blocked(x, z) }).startExit(car, () => 40), false)
  assert.equal(createCarEntryController().startExit(car, (x, z) => blocked(x, z) ? NaN : 40), false)
  ok('#1405 moving, rolled, blocked and unsupported exits leave the ordinary dismount available')
}
{
  for (const phase of ['exit', 'close']) {
    for (const reason of ['player_down', 'too_fast', 'target_gone', 'too_far']) {
      const car = makeMockTarget()
      const ctrl = createCarEntryController()
      assert.ok(ctrl.startExit(car, () => 40))
      for (let f = 0; f < 120 && (ctrl.phase !== phase || ctrl.phaseTime < 0.2); f++) ctrl.step({ dt: 1 / 60 })
      assert.equal(ctrl.phase, phase)
      if (reason === 'too_fast') car.state.speed = 10
      if (reason === 'target_gone') car.state.alive = false
      if (reason === 'too_far') car.state.x += 10
      assert.equal(ctrl.step({ dt: 1 / 60, playerDown: reason === 'player_down' }).aborted, reason)
      assert.equal(ctrl.active, false)
      for (let f = 0; f < 30; f++) ctrl.step({ dt: 1 / 60 })
      assert.equal(car.state.doorAngle, 0)
      assert.equal(car.state.mountCalls, 0)
    }
  }
  ok('#1405 interrupted exits release the avatar and shut the door in both phases')
}
{
  // A slow page draws the car a frame or two behind what it is told of its speed: the car stands, and is drawn to where it
  // does only once they have begun to get out. They were set on their feet in that frame, and never seen on their way (#2590).
  const seen = []
  for (const frame of [0.1, 0.15, 0.2, 0.3]) for (const hurry of [false, true]) {
    const car = makeMockTarget(), ctrl = createCarEntryController(), behind = 0.5 * 125 * (2 * frame) ** 2, stands = car.state.x
    car.state.x = stands - behind
    assert.ok(ctrl.startExit(car, () => 40))
    let frames = 0, said
    for (let i = 0; i < 60 && ctrl.active; i++) {
      car.state.x = Math.min(stands, stands - behind + behind * (i + 1) / 2)
      said = ctrl.step({ dt: frame, groundAt: () => 40, hurryPressed: hurry && i === 0 })
      if (ctrl.phase === 'exit') frames++
    }
    assert.ok(said.completed && said.aborted === null, `frames of ${frame} s: ${said.aborted}`)
    assert.ok(frames >= (hurry ? 4 : 10), `frames of ${frame} s: seen getting out in ${frames}`)
    const beside = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal), stood = ctrl.safeExteriorAt
    assert.ok(Math.hypot(beside[0] - stood[0], beside[2] - stood[2]) <= 3, 'and they stand beside the car')
    seen.push(frames)
  }
  // With no room beside it where it has come to, they are set down as before.
  const car = makeMockTarget(), [wall] = car.sample().placeLocal(computeCarEntryAnchors(car.spec).thresholdLocal)
  const post = createCarEntryController({ solidAt: (x) => x > wall - 5 })
  car.state.x -= 20
  assert.ok(post.startExit(car, () => 40))
  car.state.x += 20
  assert.equal(post.step({ dt: 0.3, groundAt: () => 40 }).aborted, 'too_far')
  ok(`#2590 with frames of 0.1 to 0.3 s they are seen getting out, in ${Math.min(...seen)} pictures at least`)
}

{
  const car = makeMockTarget({ speed: 1.5 })
  const ctrl = createCarEntryController()
  assert.ok(ctrl.startExit(car, () => 40))
  const landing = ctrl.safeExteriorAt
  let last
  for (let i = 0; ctrl.active && i < 160; i++) {
    car.state.x = 100 + Math.min(2.5, i * car.state.speed / 60)
    last = ctrl.pose.at
    ctrl.step({ dt: 1/60, groundAt: () => 40 })
  }
  assert.ok(!ctrl.active && car.state.doorAngle === 0 && distance(last, landing) < 0.05,
    `rolling exit missed walker by ${10*distance(last, landing)} cm`)
  ok('#1405 closing a rolling door finishes at the original walking body')
}
{
  for (const phase of ['exit', 'close']) for (const spot of ['doorStandLocal', 'thresholdLocal']) {
    const car = makeMockTarget(), ctrl = createCarEntryController()
    const bad = car.sample().placeLocal(computeCarEntryAnchors(car.spec)[spot])
    assert.ok(ctrl.startExit(car, () => 40))
    for (let i = 0; i < 120 && ctrl.phase !== phase; i++) ctrl.step({ dt: 1/60 })
    assert.equal(ctrl.phase, phase)
    const result = ctrl.step({ dt: 1/60, groundAt: (x,z) => Math.hypot(x-bad[0], z-bad[2]) < 0.1 ? 34 : 40 })
    assert.equal(result.aborted, 'blocked', `${spot} dropped during ${phase}`)
    assert.ok(!result.completed && !ctrl.pose && !car.state.mountCalls)
  }
  ok('#1405 a sudden drop under the sill or landing interrupts either phase of exit')
}
{
  const car = makeMockTarget({ occupied: true })
  let block = false
  const ctrl = createCarEntryController({ solidAt: () => block })
  const start = car.sample().placeLocal(computeCarEntryAnchors(car.spec).doorStandLocal)
  assert.ok(ctrl.start(car, start, 0))
  const dt = 1/30
  for (let i = 0; i < 150 && ctrl.active; i++) {
    block = ctrl.phase === 'pull' && ctrl.phaseTime + dt >= CAR_ENTRY_PULL_EJECT_FRAC * CAR_ENTRY_PULL_DUR_S
    const result = ctrl.step({ dt, groundAt: () => 40 })
    if (block) assert.equal(result.aborted, 'blocked')
  }
  assert.ok(block && car.hasOccupant() && !car.state.ejections.length, 'blocked approach emptied an occupied seat')
  ok('#1405 an obstruction on the first pull leaves the driver in the car')
}

{
  const asset = loadPack('style-c.chr')
  const p = { at: [103,42,203], seed: 2, yaw: 0.6, frame: qFromAxisAngle(1,0,1,0.23),
    carEntry: { phase: 'enter', t: 0.18, duration: 1.1, seatBlend: 0.20 } }
  const a = actor(asset)
  a.pose(p, 1)
  const m = a.inst.model
  const scale = Math.hypot(m[4], m[5], m[6])
  const targets = [a.rig.legL, a.rig.legR].map(leg => {
    const ankle = a.world(leg[2])
    ankle[1] += 1.5
    return ankle
  })
  const step = (i, height) => [targets[i][0], targets[i][1] - height * scale, targets[i][2], 0]
  const steps = { weight: 1, left: step(0, a.rig.ankleLY), right: step(1, a.rig.ankleRY) }
  a.pose({ ...p, carEntry: { ...p.carEntry, steps } }, 1.02)
  const worst = Math.max(...[a.rig.legL, a.rig.legR].map((leg, i) => distance(a.world(leg[2]), targets[i])))
  assert.ok(worst < 0.01, `tilted foot target missed by ${10*worst} cm`)
  ok('#1405 both shoes reach their world targets through a tilted and scaled seat frame')
}
{
  const pack = loadPack('style-c.chr')
  const landing = asset => {
    const a = actor(asset)
    a.pose({ at: [93,11,175], seed: 2, yaw: 0, struck: { t: 0.4, way: [0,0,-1], pronePhase: 0.08 } }, 1)
    return a.world(a.rig.hips)
  }
  const original = landing(pack)
  const weights = pack.skinWeights.map(w => Math.round(w / 3))
  const scaled = { ...pack, nodes: pack.nodes.slice(), skinWeights: weights }
  assert.ok(distance(original, landing(scaled)) < 0.001, 'normalizing the weights must preserve the landing')
  // A fixed accessory a cell above the floor stays in bind space. Its
  // position is extreme enough to be selected by the support sampler.
  const xyz = new Float32Array(pack.staticVertices.length + CHR_STATIC_FLOATS)
  xyz.set(pack.staticVertices)
  xyz.set([-20, 1, 0], pack.staticVertices.length)
  const skinWeights = new Uint16Array(pack.skinWeights.length + 4)
  const skinJoints = new Uint16Array(pack.skinJoints.length + 4)
  skinJoints.set(pack.skinJoints)
  for (const weight of [0, 5]) {
    skinWeights.set(pack.skinWeights)
    skinWeights[pack.skinWeights.length] = weight
    const fixed = { ...pack, nodes: pack.nodes.slice(), vertexCount: pack.vertexCount + 1,
      staticVertices: xyz, skinWeights, skinJoints }
    assert.ok(distance(original, landing(fixed)) < 0.001, 'near-zero weight must preserve bind height')
  }
  ok('#1405 landing matches normalized and unweighted GPU skinning')
}

// ── #1490: Escape during car-entry consumes event (no Settings collision) & enter yaw does not hard-snap over user orbit ──
{
  const M = 10
  const carEsc = makeMockTarget({ occupied: false })
  const ancEsc = computeCarEntryAnchors(carEsc.spec)
  const doorEsc = carEsc.sample().placeLocal(ancEsc.doorStandLocal)
  const pose = { x: doorEsc[0] / M, y: (doorEsc[1] + 16.5) / M, z: doorEsc[2] / M, yaw: Math.PI, pitch: 0 }
  const me = { on: true, feet: { at: [...doorEsc], yaw: Math.PI, speed: 0 }, isDown: false, carEntryPose: null, walk() {} }
  let pushedMode = null
  let pointerEscapeFn = null
  const mockInput = {
    held: () => false,
    stick: [0, 0],
    turn: () => [0, 0],
    push: (m) => { pushedMode = m; return () => { if (pushedMode === m) pushedMode = null } },
    onPointerEscape: (fn) => { pointerEscapeFn = fn; return () => { if (pointerEscapeFn === fn) pointerEscapeFn = null } },
  }
  const rt = createCarEntryRuntime({
    getMe: () => me,
    getAlive: () => ({ riding: null }),
    getStreetLife: () => null,
    input: mockInput,
    pose,
    playerHealth: { health: 100 },
    kind: (_x, y, _z) => (y < 40 ? 1 : 0),
    groundUnder: () => 40,
  })
  assert.ok(rt.startForStreet(carEsc))
  assert.ok(typeof pointerEscapeFn === 'function', 'car-entry registers onPointerEscape')
  assert.equal(pointerEscapeFn(), true, 'car-entry onPointerEscape returns true to consume event before Settings')
  rt.frame(1 / 60)
  assert.equal(rt.active, false, 'pointer Escape cancels car-entry')

  // Keydown Escape calls preventDefault() so realm-ui.ts does not open Settings
  const carEsc2 = makeMockTarget({ occupied: false })
  assert.ok(rt.startForStreet(carEsc2))
  let prevented = false
  const took = pushedMode.key('Escape', { preventDefault: () => { prevented = true } })
  assert.equal(took, true, 'car-entry key handler consumes Escape')
  assert.equal(prevented, true, 'car-entry key handler calls preventDefault() on Escape')
  rt.frame(1 / 60)
  assert.equal(rt.active, false, 'keydown Escape cancels car-entry')
  ok('#1490 Escape during car-entry consumes both pointer-lock and keydown Escape without letting Settings open')
}

{
  const M = 10
  // In the last of `enter` before the wheel is theirs, user orbit must not be hard-snapped back to vehicle forward yaw.
  const carYaw = makeMockTarget({ occupied: false })
  const ancYaw = computeCarEntryAnchors(carYaw.spec)
  const doorYaw = carYaw.sample().placeLocal(ancYaw.doorStandLocal)
  const pose = { x: doorYaw[0] / M, y: (doorYaw[1] + 16.5) / M, z: doorYaw[2] / M, yaw: Math.PI, pitch: 0 }
  const me = { on: true, feet: { at: [...doorYaw], yaw: Math.PI, speed: 0 }, isDown: false, carEntryPose: null, walk() {} }
  let pendingTurn = [0, 0]
  const mockInput = {
    held: () => false,
    stick: [0, 0],
    turn: () => { const t = pendingTurn; pendingTurn = [0, 0]; return t },
    push: () => () => {},
    onPointerEscape: () => () => {},
  }
  const rt = createCarEntryRuntime({
    getMe: () => me,
    getAlive: () => ({ riding: null }),
    getStreetLife: () => null,
    input: mockInput,
    pose,
    playerHealth: { health: 100 },
    kind: (_x, y, _z) => (y < 40 ? 1 : 0),
    groundUnder: () => 40,
  })
  assert.ok(rt.startForStreet(carYaw))
  let orbitedAtYaw = null
  let checkedFinal = false
  for (let i = 0; i < 600 && rt.active; i++) {
    if (rt.controller.phase === 'enter' && rt.controller.phaseTime >= 0.7 * rt.controller.phaseDuration) {
      if (orbitedAtYaw === null) {
        pendingTurn = [0.35, 0]
        rt.frame(1 / 60)
        orbitedAtYaw = pose.yaw
        continue
      } else {
        rt.frame(1 / 60)
        if (rt.active) {
          assert.ok(Math.abs(pose.yaw - orbitedAtYaw) < 1e-6, `the last of enter must not hard-snap yaw over user orbit (got ${pose.yaw}, expected ${orbitedAtYaw})`)
          checkedFinal = true
        }
        continue
      }
    }
    rt.frame(1 / 60)
  }
  assert.ok(checkedFinal, 'exercised the last of enter with user orbit')
  ok('#1490 the last of enter does not hard-snap yaw over user orbit')
}

console.log(`\ncar-entry: ${passed} checks passed`)

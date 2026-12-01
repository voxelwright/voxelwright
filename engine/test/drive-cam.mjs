// Unit tests for the driving camera suite (engine/page/drive-cam.ts): verifies close chase low stance
// without pitch-height compounding, far/hood/bumper/cinema contrast, dynamic drift swing + lateral blur,
// speed energy ramping, elastic longitudinal pull/lean-in, and strict prefers-reduced-motion compliance.
import { createDriveCam, DRIVE_CAM_MODES, nextDriveCam } from '../page/drive-cam.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

globalThis.innerWidth = 1280
globalThis.innerHeight = 720

const baseCtx = (over = {}) => ({
  dt: 1 / 60,
  at: [1000, 7.5, 1000],
  rot: [0, 0, 0, 1],
  front: [0, 0, -1],
  size: [19, 13, 45],
  visualBox: [0, 0, 0, 19.2, 12.8, 45],
  frontAxis: 3,
  topSpeed: 590,
  place: (local) => [1000 + local[0] - 9.5, 7.5 + local[1] - 6.5, 1000 + local[2] - 22.5],
  vel: [0, 0, 0],
  fwdSpeed: 0,
  latSpeed: 0,
  horizSpeed: 0,
  longAcc: 0,
  steer: 0,
  drifting: false,
  feet: 4,
  turn: [0, 0],
  lookBack: false,
  reducedMotion: false,
  ...over,
})

const makeHarness = (ground = () => 0) => {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  let lens = { fovAdd: 0, rollAdd: 0, energy: 0, driftBlur: 0 }
  const cam = createDriveCam({
    pose,
    ground,
    stands: () => false,
    lens: (fovAdd, rollAdd, energy, driftBlur = 0) => { lens = { fovAdd, rollAdd, energy, driftBlur } },
  })
  cam.sync(0, 0, true)
  return { cam, pose, lens: () => lens }
}

/** Projects a world point (metres) to normalized vertical screen coord (-1 bottom..+1 top) for yaw=0 camera facing -Z. */
const projectNdcY = (pose, fovDeg, ptY, ptZ) => {
  const dy = ptY - pose.y, dz = ptZ - pose.z
  const fwd = -dz * Math.cos(pose.pitch) + dy * Math.sin(pose.pitch)
  const up = dz * Math.sin(pose.pitch) + dy * Math.cos(pose.pitch)
  return (up / fwd) / Math.tan((fovDeg * Math.PI / 180) / 2)
}

/** Pitch quaternion around +X for a car facing -Z (frontAxis = 3): negative pitch = nose down (downhill). */
const pitchQuat = (pitchRad) => [Math.sin(pitchRad / 2), 0, 0, Math.cos(pitchRad / 2)]

// 1. Close chase low heroic stance (no pitch-compounding drone height)
{
  const { cam, pose } = makeHarness()
  for (let i = 0; i < 60; i++) cam.frame(baseCtx())
  const carY = 0.75, roofY = carY + 0.65
  const distBehindCenter = pose.z - 100
  const eyeAboveRoof = pose.y - roofY
  check(eyeAboveRoof > 0.70 && eyeAboveRoof < 1.10, `close chase eye sits low just over the roofline (${eyeAboveRoof.toFixed(2)} m above roof, eye y=${pose.y.toFixed(2)} m)`)
  check(distBehindCenter > 6.0 && distBehindCenter < 7.0, `close chase sits tight behind the car (${distBehindCenter.toFixed(2)} m behind center, ${(distBehindCenter - 2.25).toFixed(2)} m behind bumper)`)
  check(pose.pitch < -0.08 && pose.pitch > -0.13, `close chase keeps a nearly level forward sightline over the roof (pitch=${pose.pitch.toFixed(3)} rad)`)

  // Far chase gives clear wider & higher contrast
  cam.setMode('far')
  for (let i = 0; i < 90; i++) cam.frame(baseCtx())
  const farDist = pose.z - 100
  const farAboveRoof = pose.y - roofY
  check(farDist > distBehindCenter + 0.6 && farAboveRoof > eyeAboveRoof + 0.12, `far chase gives clear wider & higher contrast (dist=${farDist.toFixed(2)} m, +${farAboveRoof.toFixed(2)} m over roof)`)
}

// 2. Portrait phone framing pulls back & pitches to protect bottom-right touch keypad clearance
{
  globalThis.innerWidth = 390
  globalThis.innerHeight = 844
  const { cam, pose } = makeHarness()
  for (let i = 0; i < 60; i++) cam.frame(baseCtx())
  const portDist = pose.z - 100
  check(portDist > 7.8 && portDist < 9.0 && pose.pitch < -0.10, `portrait phone close chase scales back cleanly (dist=${portDist.toFixed(2)} m, pitch=${pose.pitch.toFixed(3)} rad)`)
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// 2b. A phone on its side (iPhone 17 Pro Max, 956x440) brings the chase in, so the car keeps a 16:9 desktop's share of the width
{
  const { cam, pose } = makeHarness()
  for (let i = 0; i < 60; i++) cam.frame(baseCtx())
  const deskDist = pose.z - 100
  globalThis.innerWidth = 956
  globalThis.innerHeight = 440
  const wide = makeHarness()
  for (let i = 0; i < 60; i++) wide.cam.frame(baseCtx())
  const wideDist = wide.pose.z - 100
  check(wideDist < deskDist - 0.6 && wideDist > deskDist * 0.75, `landscape phone close chase sits closer than desktop (${wideDist.toFixed(2)} m vs ${deskDist.toFixed(2)} m)`)
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// 3. Elastic accel pull-back & brake lean-in + speed energy threshold (~35 km/h)
{
  const { cam, pose, lens } = makeHarness()
  for (let i = 0; i < 40; i++) cam.frame(baseCtx())
  const restDist = pose.z - 100

  // Hard acceleration at 50 km/h (139 cells/s) — should already produce speed energy (> 0) and pull back
  for (let i = 0; i < 60; i++) cam.frame(baseCtx({ vel: [0, 0, -140], fwdSpeed: 140, horizSpeed: 140, longAcc: 120 }))
  const accelDist = pose.z - 100
  const e50 = lens().energy
  check(accelDist > restDist + 0.35, `hard acceleration pulls close chase back (+${(accelDist - restDist).toFixed(2)} m)`)
  check(e50 > 0.08 && lens().fovAdd > 1.0, `50 km/h cruising already ramps speed energy (${e50.toFixed(2)}) and FOV (+${lens().fovAdd.toFixed(1)} deg)`)

  // Hard braking leans camera subtly closer
  for (let i = 0; i < 60; i++) cam.frame(baseCtx({ vel: [0, 0, -60], fwdSpeed: 60, horizSpeed: 60, longAcc: -140 }))
  const brakeDist = pose.z - 100
  check(brakeDist < restDist - 0.15, `hard braking leans close chase subtly closer (${(brakeDist - restDist).toFixed(2)} m)`)
}

// 3b. Low-speed driving (<= 28 km/h) never triggers speed energy or drift blur
{
  const { cam, lens } = makeHarness()
  for (let i = 0; i < 60; i++) {
    cam.frame(baseCtx({
      fwdSpeed: 44.4, // 16 km/h
      latSpeed: -30,
      horizSpeed: 44.4,
      steer: 1,
      drifting: true,
    }))
  }
  const l = lens()
  check(l.energy === 0 && Math.abs(l.driftBlur) === 0, `low-speed driving (16 km/h) keeps energy and drift blur strictly zero (${JSON.stringify(l)})`)
}

// 4. Dynamic drift swing & tangential drift motion blur
{
  const { cam, pose, lens } = makeHarness()
  for (let i = 0; i < 30; i++) cam.frame(baseCtx({ vel: [0, 0, -250], fwdSpeed: 250, horizSpeed: 250 }))
  // Active right drift: car heading right (+0.35 rad) while sliding left-lateral
  const driftYaw = 0.35
  for (let i = 0; i < 60; i++) {
    cam.frame(baseCtx({
      front: [Math.sin(driftYaw), 0, -Math.cos(driftYaw)],
      vel: [Math.sin(0.05) * 260, 0, -Math.cos(0.05) * 260],
      fwdSpeed: 245,
      latSpeed: -82,
      horizSpeed: 260,
      steer: 0.9,
      drifting: true,
    }))
  }
  const ex = pose.x - 100, ez = pose.z - 100
  const carRightX = Math.cos(driftYaw), carRightZ = Math.sin(driftYaw)
  const camRightX = Math.cos(pose.yaw), camRightZ = Math.sin(pose.yaw)
  const flankReveal = ex * carRightX + ez * carRightZ
  const carScreenShift = (-ex) * camRightX + (-ez) * camRightZ
  const driftBlur = Math.abs(lens().driftBlur)
  check(flankReveal > 1.2 && carScreenShift < -0.4, `active drift reveals car rear-quarter flank (+${flankReveal.toFixed(2)} m) and opens turn ahead (car shifted ${carScreenShift.toFixed(2)} m)`)
  check(driftBlur > 0.35, `active drift drives strong tangential drift motion blur (|driftBlur|=${driftBlur.toFixed(2)})`)
}

// 5. prefers-reduced-motion strictly zeroes speed streaks, drift blur, and dynamic FOV
{
  const { cam, lens } = makeHarness()
  for (let i = 0; i < 60; i++) {
    cam.frame(baseCtx({
      vel: [-60, 0, -400],
      fwdSpeed: 400,
      latSpeed: -80,
      horizSpeed: 405,
      longAcc: 140,
      steer: 1,
      drifting: true,
      reducedMotion: true,
    }))
  }
  const l = lens()
  check(l.energy === 0 && l.driftBlur === 0 && l.fovAdd === 0 && l.rollAdd === 0, `prefers-reduced-motion strictly zeroes motion blur & dynamic lens (${JSON.stringify(l)})`)
}

// 6. Mode cycle order includes all 6 modes and wraps cleanly
{
  const seen = []
  let m = DRIVE_CAM_MODES[0]
  for (let i = 0; i < DRIVE_CAM_MODES.length; i++) { seen.push(m); m = nextDriveCam(m) }
  check(seen.join() === DRIVE_CAM_MODES.join() && m === DRIVE_CAM_MODES[0], `mode cycle covers all 6 modes cleanly (${seen.join(' -> ')})`)
}

// 7. Immediate first-frame wall anti-clipping (direct wall + inner-shoulder frustum clearance)
{
  const wallX = 994
  const standsWall = (x) => x <= wallX
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const cam = createDriveCam({ pose, ground: () => 0, stands: standsWall })
  cam.sync(0, 0.25, true)
  cam.frame(baseCtx())
  const eyeX = pose.x * 10
  check(eyeX > wallX + 2.5 && !standsWall(eyeX, pose.y * 10, pose.z * 10), `left-flank wall clamps camera on very first frame (eyeX=${eyeX.toFixed(2)} > ${wallX + 2.5})`)

  // Shoulder-only graze: car center at x=1000, tiny left swing leaves center ray clear (x≈997.4 > 996) while inner shoulder (3.2) hits x<=996
  const shoulderWallX = 996
  const standsShoulder = (x) => x <= shoulderWallX
  const pose2 = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const cam2 = createDriveCam({ pose: pose2, ground: () => 0, stands: standsShoulder })
  cam2.sync(0, 0.04, true)
  cam2.frame(baseCtx())
  const pullDist = pose2.z - 100
  check(pullDist < 4.5 && !standsShoulder(pose2.x * 10, pose2.y * 10, pose2.z * 10), `inner-shoulder frustum ray clamps immediately on frame 1 (dist=${pullDist.toFixed(2)} m)`)
}

// 8. Downhill SF slope (-15 deg): camera lifts along the rear arc and angles down so the road ahead stays visible over the roofline
{
  const slope = 15 * Math.PI / 180
  const downhillGround = (_x, z) => (z - 100) * Math.tan(slope)
  const speed = 190 // ~68 km/h
  const downCtx = () => baseCtx({
    at: [1000, 7.5, 1000],
    rot: pitchQuat(-slope),
    vel: [0, -Math.sin(slope) * speed, -Math.cos(slope) * speed],
    fwdSpeed: Math.cos(slope) * speed,
    horizSpeed: Math.cos(slope) * speed,
  })
  const rearRoofY = 0.75 + 0.65 * Math.cos(slope) + 1.1 * Math.sin(slope)
  const rearRoofZ = 100 + 1.1

  for (const [label, w, h, fov] of [
    ['portrait phone', 390, 844, 80],
    ['desktop 16:9', 1280, 720, 58],
  ]) {
    globalThis.innerWidth = w
    globalThis.innerHeight = h
    const { cam, pose } = makeHarness(downhillGround)
    for (let i = 0; i < 60; i++) cam.frame(downCtx())
    const groundBehind = downhillGround(pose.x, pose.z)
    const eyeAboveGround = pose.y - groundBehind
    const roofNdc = projectNdcY(pose, fov, rearRoofY, rearRoofZ)
    const road15Ndc = projectNdcY(pose, fov, downhillGround(100, 85), 85)
    const road30Ndc = projectNdcY(pose, fov, downhillGround(100, 70), 70)
    check(
      pose.pitch < -0.32 && eyeAboveGround > 2.0 && road15Ndc > roofNdc + 0.04 && road30Ndc > road15Ndc,
      `downhill -15 deg (${label}) clears roofline & keeps road ahead visible (pitch=${pose.pitch.toFixed(3)}, eyeH=${eyeAboveGround.toFixed(2)} m, roof=${roofNdc.toFixed(3)}, r15=${road15Ndc.toFixed(3)}, r30=${road30Ndc.toFixed(3)})`,
    )
  }
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// 9. Cresting a steep hill (car still level while road ahead drops -15 deg): terrain look-ahead reveals the road ahead
{
  globalThis.innerWidth = 390
  globalThis.innerHeight = 844
  const slope = 15 * Math.PI / 180
  const crestGround = (_x, z) => (z >= 98 ? 0 : (z - 98) * Math.tan(slope))
  const { cam, pose } = makeHarness(crestGround)
  for (let i = 0; i < 60; i++) {
    cam.frame(baseCtx({
      vel: [0, 0, -190],
      fwdSpeed: 190,
      horizSpeed: 190,
    }))
  }
  const roofNdc = projectNdcY(pose, 80, 1.40, 101.1)
  const road15Ndc = projectNdcY(pose, 80, crestGround(100, 85), 85)
  const road30Ndc = projectNdcY(pose, 80, crestGround(100, 70), 70)
  check(
    pose.pitch < -0.32 && pose.y > 4.0 && road15Ndc > roofNdc + 0.04 && road30Ndc > road15Ndc,
    `hill crest look-ahead reveals downhill road before car noses down (pitch=${pose.pitch.toFixed(3)}, eyeY=${pose.y.toFixed(2)} m, roof=${roofNdc.toFixed(3)}, r15=${road15Ndc.toFixed(3)}, r30=${road30Ndc.toFixed(3)})`,
  )
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// 10. Airborne downward descent (after >0.5s air-cam activation): tilts down to show landing road instead of tilting up at sky
{
  const { cam, pose } = makeHarness(() => 0)
  for (let i = 0; i < 60; i++) {
    cam.frame(baseCtx({
      at: [1000, 35, 1000], // 3.5 m airborne above flat landing road
      vel: [0, -60, -180],  // moving downward (-6 m/s) and forward (18 m/s)
      fwdSpeed: 180,
      horizSpeed: 180,
      feet: 0,
    }))
  }
  const roofNdc = projectNdcY(pose, 58, 3.5 + 0.65, 101.1)
  const landingRoadNdc = projectNdcY(pose, 58, 0, 85)
  check(
    pose.pitch < -0.35 && pose.y > 6.5 && landingRoadNdc > roofNdc + 0.02,
    `airborne downward descent angles down onto the landing road (pitch=${pose.pitch.toFixed(3)}, eyeY=${pose.y.toFixed(2)} m, roof=${roofNdc.toFixed(3)}, landing=${landingRoadNdc.toFixed(3)})`,
  )
}

// 11. Guardrails: uphill never drops below roof, elevated bridge ignores ground far below, reversing downhill respects view direction
{
  const upSlope = 14 * Math.PI / 180
  const uphillGround = (_x, z) => (100 - z) * Math.tan(upSlope)
  const up = makeHarness(uphillGround)
  for (let i = 0; i < 60; i++) {
    up.cam.frame(baseCtx({
      rot: pitchQuat(upSlope),
      vel: [0, Math.sin(upSlope) * 140, -Math.cos(upSlope) * 140],
      fwdSpeed: 140,
      horizSpeed: 140,
    }))
  }
  check(up.pose.y > 2.1 && up.pose.pitch > -0.02, `uphill +14 deg keeps eye above roof and pitches gently up (eyeY=${up.pose.y.toFixed(2)} m, pitch=${up.pose.pitch.toFixed(3)})`)

  // Elevated bridge/roof 20 m above flat terrain: grounded far above ground(x,z) must keep normal flat pitch
  const bridge = makeHarness(() => 0)
  for (let i = 0; i < 60; i++) {
    bridge.cam.frame(baseCtx({
      at: [1000, 207.5, 1000],
      vel: [0, 0, -140],
      fwdSpeed: 140,
      horizSpeed: 140,
      feet: 4,
    }))
  }
  check(bridge.pose.pitch > -0.13 && bridge.pose.pitch < -0.08, `elevated bridge keeps flat-road pitch (pitch=${bridge.pose.pitch.toFixed(3)})`)

  // Reversing downhill with nose pointed uphill: forward view stays pitched uphill; lookBack angles down the slope behind
  const rev = makeHarness(uphillGround)
  for (let i = 0; i < 60; i++) {
    rev.cam.frame(baseCtx({
      rot: pitchQuat(upSlope),
      vel: [0, -Math.sin(upSlope) * 60, Math.cos(upSlope) * 60],
      fwdSpeed: -60,
      horizSpeed: 60,
      lookBack: false,
    }))
  }
  check(rev.pose.pitch > -0.02, `reversing downhill without look-back stays pitched uphill (pitch=${rev.pose.pitch.toFixed(3)})`)
  for (let i = 0; i < 60; i++) {
    rev.cam.frame(baseCtx({
      rot: pitchQuat(upSlope),
      vel: [0, -Math.sin(upSlope) * 60, Math.cos(upSlope) * 60],
      fwdSpeed: -60,
      horizSpeed: 60,
      lookBack: true,
    }))
  }
  check(rev.pose.pitch < -0.30, `reversing downhill with look-back angles down to see the road behind (pitch=${rev.pose.pitch.toFixed(3)})`)
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('drive-cam: ok')

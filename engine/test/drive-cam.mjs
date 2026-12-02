// Unit tests for the driving camera suite (engine/page/drive-cam.ts): verifies close chase low stance
// without pitch-height compounding, far/hood/bumper/cinema contrast, dynamic drift swing + lateral blur,
// speed energy ramping, elastic longitudinal pull/lean-in, and strict prefers-reduced-motion compliance.
import * as driveCam from '../page/drive-cam.ts'
const { createDriveCam, DRIVE_CAM_MODES, nextDriveCam } = driveCam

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

// 12. #333: an outer-shoulder graze eases the eye in; it is not clamped to in the same frame.
{
  // A pole the outer shoulder rays (5.5 cells either side) cross on their way back and the center and inner (3.2) rays do not.
  let pole = false
  const stands = (x, y, z) => pole && x >= 1004 && x < 1005.5 && z >= 1050 && z < 1062
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const cam = createDriveCam({ pose, ground: () => 0, stands })
  cam.sync(0, 0, true)
  for (let i = 0; i < 30; i++) cam.frame(baseCtx())
  const steady = Math.hypot(pose.x * 10 - 1000, pose.z * 10 - 1000)
  pole = true
  let worst = 0, last = steady, final = steady
  for (let i = 0; i < 60; i++) {
    cam.frame(baseCtx())
    const d = Math.hypot(pose.x * 10 - 1000, pose.z * 10 - 1000)
    worst = Math.max(worst, last - d); last = d; final = d
  }
  check(final < steady - 3, `the pole the outer shoulder grazes brings the eye in (${steady.toFixed(1)} -> ${final.toFixed(1)} cells)`)
  check(worst < 4, `and it comes in over frames, not in one (worst step ${worst.toFixed(2)} cells)`)
}

// 13. #333: the look ahead still sees what the eye will meet at 90 km/h (250 cells a second), not only below 65 km/h.
{
  // A low deck over the road ahead: the eye behind the car is clear of it now, and will not be a third of a second on.
  const z0 = 1000, v = 250
  const stands = (x, y, z) => y >= 20.5 && y < 60 && z < z0 - 60
  const run = (speed) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    const cam = createDriveCam({ pose, ground: () => 0, stands: speed ? stands : () => false })
    cam.sync(0, 0, true)
    let z = z0
    for (let i = 0; i < 4; i++) {
      z -= v / 60
      cam.frame(baseCtx({ at: [1000, 7.5, z], place: (l) => [1000 + l[0] - 9.5, 7.5 + l[1] - 6.5, z + l[2] - 22.5], vel: [0, 0, -v], fwdSpeed: v, horizSpeed: v }))
    }
    return Math.hypot(pose.x * 10 - 1000, pose.z * 10 - z)
  }
  const open = run(false), under = run(true)
  check(under < open - 1, `at 90 km/h the eye starts in before the deck passes over (back ${open.toFixed(1)} -> ${under.toFixed(1)} cells)`)
}

// 14. #333: Hood to Bumper glides down the nose; it is not a one-frame cut.
{
  const { cam, pose } = makeHarness()
  cam.setMode('hood')
  for (let i = 0; i < 60; i++) cam.frame(baseCtx())
  cam.setMode('bumper')
  let worst = 0, was = [pose.x, pose.y, pose.z]
  for (let i = 0; i < 40; i++) {
    cam.frame(baseCtx())
    worst = Math.max(worst, Math.hypot(pose.x - was[0], pose.y - was[1], pose.z - was[2]))
    was = [pose.x, pose.y, pose.z]
  }
  const want = baseCtx().place([9.6, 12.8 * 0.30, 45 * 0.5 - 0.55 * 45])
  check(Math.hypot(pose.x * 10 - want[0], pose.z * 10 - want[2]) < 0.5, `it ends on the bumper (${(pose.z * 10).toFixed(2)} vs ${want[2].toFixed(2)})`)
  check(worst < 0.5, `it moves at most ${worst.toFixed(2)} m in a frame`)
}

// 14b. #333: the glide between Hood and Bumper goes round the nose, not through the bonnet, on the shipped car looks.
{
  const { buildDeliveryVehicle, defaultUpgrades } = await import('../page/delivery-vehicles.ts')
  const { sculptCoupe } = await import('../page/car-sculpt.ts')
  const { FINE_CAR_SPEC } = await import('../page/living.ts')
  const c = sculptCoupe(FINE_CAR_SPEC)
  const looks = { prius: buildDeliveryVehicle('prius', defaultUpgrades()).fine[0], turbo: buildDeliveryVehicle('turbo', defaultUpgrades()).fine[0], coupe: { cells: c.cells, size: c.size } }
  for (const [name, f] of Object.entries(looks)) {
    // Its look in body cells (10 to a metre) with its low corner at the origin, front +x; the camera is kept off the ground only.
    const [w, h, d] = f.size, per = w / 44.6 > 3 ? 4 : 1, cells = f.cells
    const solid = (x, y, z) => { const i = Math.floor(x * per), j = Math.floor(y * per), k = Math.floor(z * per); return i >= 0 && j >= 0 && k >= 0 && i < w && j < h && k < d && !!cells[(j * d + k) * w + i] }
    let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1
    for (let j = 0; j < h; j++) for (let k = 0; k < d; k++) for (let i = 0; i < w; i++) if (cells[(j * d + k) * w + i]) { x0 = Math.min(x0, i); x1 = Math.max(x1, i); y0 = Math.min(y0, j); y1 = Math.max(y1, j) }
    const box = [x0 / per, y0 / per, 0, (x1 + 1) / per, (y1 + 1) / per, d / per]
    const size = [w / per, h / per, d / per]
    const ctx = (over = {}) => baseCtx({ at: [size[0] / 2, size[1] / 2, size[2] / 2], front: [1, 0, 0], frontAxis: 0, size, visualBox: box, place: (l) => [l[0], l[1], l[2]], ...over })
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    const cam = createDriveCam({ pose, ground: () => -100, stands: () => false })
    cam.sync(Math.PI / 2, 0, true)
    cam.setMode('hood')
    for (let i = 0; i < 60; i++) cam.frame(ctx())
    const inside = []
    for (const to of ['bumper', 'hood']) {
      cam.setMode(to)
      for (let i = 0; i < 40; i++) { cam.frame(ctx()); if (solid(pose.x * 10, pose.y * 10, pose.z * 10)) inside.push(`${to} ${i}`) }
    }
    check(inside.length === 0, `the ${name}: hood to bumper and back, no frame inside the body (${inside.join(', ') || 'none'})`)
  }
}

// 15. #333: letting go of Look-Back in Bumper cuts back to the front; it does not pan into the boot from the rear.
{
  const { cam, pose } = makeHarness()
  cam.setMode('bumper')
  for (let i = 0; i < 40; i++) cam.frame(baseCtx())
  for (let i = 0; i < 20; i++) cam.frame(baseCtx({ lookBack: true }))
  const behind = pose.z * 10
  cam.frame(baseCtx())
  const yawOff = Math.abs(Math.atan2(Math.sin(pose.yaw), Math.cos(pose.yaw)))
  check(behind > 1000 && pose.z * 10 < 1000 && yawOff < 0.05, `the first frame after letting go looks ahead from the front bumper (z ${behind.toFixed(1)} -> ${(pose.z * 10).toFixed(1)} cells, ${(yawOff * 180 / Math.PI).toFixed(1)} deg off ahead)`)
}

// 16. #333: Hood and Bumper turn with the car, at any frame rate.
{
  for (const hz of [60, 20]) {
    const { cam, pose } = makeHarness()
    cam.setMode('hood')
    let yaw = 0
    for (let i = 0; i < hz * 2; i++) {
      yaw += 2.5 / hz
      const q = [0, Math.sin(-yaw / 2), 0, Math.cos(-yaw / 2)]
      const front = [Math.sin(yaw), 0, -Math.cos(yaw)]
      cam.frame(baseCtx({ dt: 1 / hz, rot: q, front, fwdSpeed: 120, horizSpeed: 120, vel: [front[0] * 120, 0, front[2] * 120] }))
    }
    const lag = Math.abs(Math.atan2(Math.sin(yaw - pose.yaw), Math.cos(yaw - pose.yaw)))
    check(lag < 0.01, `at ${hz} Hz turning 2.5 rad/s the hood eye faces where the car does (${(lag * 180 / Math.PI).toFixed(2)} deg behind)`)
  }
}

// 17. #333: going into Cinema, the way from the chase eye to the shot is kept out of walls too.
{
  const run = (stands) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    const cam = createDriveCam({ pose, ground: () => 0, stands })
    cam.sync(0, 0, true)
    for (let i = 0; i < 30; i++) cam.frame(baseCtx())
    cam.setMode('cinema')
    const path = []
    for (let i = 0; i < 20; i++) { cam.frame(baseCtx()); path.push([pose.x * 10, pose.y * 10, pose.z * 10]) }
    return path
  }
  // A post where the open blend passes a few frames in, away from the chase eye, the shot, and the way from the car to either.
  const open = run(() => false), mid = open[2]
  const post = (x, y, z) => Math.abs(x - mid[0]) < 2.5 && Math.abs(z - mid[2]) < 2.5 && y > mid[1] - 6 && y < mid[1] + 6
  const walled = run(post)
  const inside = walled.filter((p) => post(p[0], p[1], p[2])).length
  check(Math.hypot(open[19][0] - mid[0], open[19][2] - mid[2]) > 8, `the post stands clear of the shot (${Math.hypot(open[19][0] - mid[0], open[19][2] - mid[2]).toFixed(1)} cells)`)
  check(inside === 0, `no frame of the entry blend is inside the post (${inside} of 20)`)
}

// 18. #333: an overturned car resting/sliding on its roof (feet === 0, touches > 0) must not trigger air-cam;
// only a genuine jump (feet === 0, touches === 0) engages it.
{
  const runAir = (feet, touches) => {
    const { cam, pose } = makeHarness(() => 0)
    for (let i = 0; i < 60; i++) {
      cam.frame(baseCtx({
        at: [1000, 7.5, 1000],
        vel: [0, 0, -180],
        fwdSpeed: 180,
        horizSpeed: 180,
        feet,
        touches,
      }))
    }
    return { back: pose.z - 100, fov: cam.fovAdd, pitch: pose.pitch }
  }
  const grounded = runAir(4, 0)
  const roof = runAir(0, 4)
  const jump = runAir(0, 0)
  check(
    Math.abs(roof.back - grounded.back) < 0.05 && Math.abs(roof.fov - grounded.fov) < 0.05 && jump.back > roof.back + 1.5 && jump.fov > roof.fov + 3.0,
    `overturned car with hull touches stays out of air-cam (roof back=${roof.back.toFixed(2)} m fov=+${roof.fov.toFixed(1)} vs grounded ${grounded.back.toFixed(2)} m/+${grounded.fov.toFixed(1)} vs jump ${jump.back.toFixed(2)} m/+${jump.fov.toFixed(1)})`,
  )
}

// 19. #333: wrap() is closed-form O(1) and safe on ±Infinity, NaN, ±3π, and huge finite angles.
{
  const w = driveCam.wrap
  check(typeof w === 'function', `drive-cam exports closed-form wrap()`)
  if (typeof w === 'function') {
    check(w(Infinity) === 0 && w(-Infinity) === 0 && w(NaN) === 0, `wrap(±Infinity, NaN) returns 0 (${w(Infinity)}, ${w(-Infinity)}, ${w(NaN)})`)
    check(
      Math.abs(Math.abs(w(3 * Math.PI)) - Math.PI) < 1e-12 && Math.abs(Math.abs(w(-3 * Math.PI)) - Math.PI) < 1e-12,
      `wrap(±3π) lands on ±π (${w(3 * Math.PI)}, ${w(-3 * Math.PI)})`,
    )
    const big = w(1e9)
    const expected = 1e9 - 2 * Math.PI * Math.round(1e9 / (2 * Math.PI))
    check(Number.isFinite(big) && Math.abs(big) <= Math.PI && Math.abs(big - expected) < 1e-9, `wrap(1e9) returns in [-π, π] without looping (${big.toFixed(6)})`)
    // Passing non-finite look turn into cam.frame must not hang or poison pose.yaw.
    const { cam, pose } = makeHarness()
    cam.frame(baseCtx({ turn: [Infinity, 0] }))
    check(Number.isFinite(pose.yaw), `cam.frame with turn=[Infinity, 0] keeps finite pose.yaw (${pose.yaw})`)
  }
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('drive-cam: ok')

// Unit tests for the driving camera suite (kits/vehicles/drive-cam.ts): verifies close chase low stance
// without pitch-height compounding, far/hood/bumper/cinema contrast, dynamic drift swing + lateral blur,
// speed energy ramping, elastic longitudinal pull/lean-in, and strict prefers-reduced-motion compliance.
import * as driveCam from '../vehicles/drive-cam.ts'
import { appendDeckOccluder, appendPieceOccluders, rayObbHit } from '../../engine/page/camera-occluders.ts'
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

const makeHarness = (ground = () => 0, tune = undefined) => {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  let lens = { fovAdd: 0, rollAdd: 0, energy: 0, driftBlur: 0 }
  const cam = createDriveCam({
    pose,
    ground,
    stands: () => false,
    lens: (fovAdd, rollAdd, energy, driftBlur = 0) => { lens = { fovAdd, rollAdd, energy, driftBlur } },
    tune,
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
  check(portDist > 5.4 && portDist < 6.5 && pose.pitch < -0.10, `portrait phone close chase frames tightly without drifting far (dist=${portDist.toFixed(2)} m, pitch=${pose.pitch.toFixed(3)} rad)`)

  globalThis.innerWidth = 600
  globalThis.innerHeight = 900
  const tallWide = makeHarness()
  for (let i = 0; i < 60; i++) tallWide.cam.frame(baseCtx())
  const tallWideDist = tallWide.pose.z - 100
  check(tallWideDist > 4.4 && tallWideDist < 5.4 && tallWideDist < portDist, `wide/tall mobile portrait pulls closer instead of zooming far out (dist=${tallWideDist.toFixed(2)} m)`)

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

/**
 * A drive in a straight line down -z at `fps`, and the furthest the eye went, against the car, from where its last velocity
 * put it (metres): what a player sees as a jerk. (The car goes `speed` cells a second, backwards under 0, its height `rise(z)`, and stops dead at `end`.)
 */
const driveAt = ({ stands, speed, end, fps = 30, seconds = 3, rise = () => 7.5, start = 1000, each = () => {} }) => {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const cam = createDriveCam({ pose, ground: (x, z) => (rise(z * 10) - 7.5) / 10, stands, lens: () => {} })
  cam.sync(0, 0, true)
  const eyes = []
  let room = 1, z = start, worst = 0, inside = 0
  for (let i = 0; i < seconds * fps; i++) {
    const was = z
    z = speed > 0 ? Math.max(end, z - speed / fps) : Math.min(end, z - speed / fps)
    const v = (was - z) * fps, y = rise(z)
    each()
    cam.frame(baseCtx({ dt: 1 / fps, at: [1000, y, z], place: (l) => [1000 + l[0] - 9.5, y + l[1] - 6.5, z + l[2] - 22.5], vel: [0, (y - rise(was)) * fps, -v], fwdSpeed: v, horizSpeed: Math.abs(v), topSpeed: 900 }))
    eyes.push([pose.x - 100, pose.y - y / 10, pose.z - z / 10])
    if (stands(pose.x * 10, pose.y * 10, pose.z * 10)) inside++
    room = Math.min(room, cam.room ?? 1)
    const n = eyes.length
    if (n > fps / 2) worst = Math.max(worst, Math.hypot(...[0, 1, 2].map((a) => eyes[n - 1][a] - 2 * eyes[n - 2][a] + eyes[n - 3][a])))
  }
  return { worst, room, inside, back: Math.hypot(...eyes.at(-1)), least: Math.min(...eyes.slice(fps / 2).map((e) => Math.hypot(...e))) }
}

// 7b. #1924: driving fast at a house, the eye stays behind the car. The look ahead began inside the house, found its wall
// on the way back, and called the whole way blocked: the eye fell into the car, 1.94 m in one frame.
{
  const house = (x, y, z) => z <= 400
  for (const fps of [30, 60]) {
    const open = driveAt({ stands: () => false, speed: 380, end: 425, fps })
    const at = driveAt({ stands: house, speed: 380, end: 425, fps })
    check(at.least > open.least - 0.6, `at a house at 137 km/h and ${fps} fps the eye stays behind the car (${at.least.toFixed(2)} m at the nearest; ${open.least.toFixed(2)} m with no house)`)
    check(at.worst < open.worst + 0.05, `and never jerks for it (${at.worst.toFixed(3)} m a frame at the most; ${open.worst.toFixed(3)} m with no house)`)
  }
  // Up a steep street the road itself is ahead of a car that looks level.
  const hill = (z) => 7.5 + Math.max(0, 900 - z) * 0.25
  const up = driveAt({ stands: (x, y, z) => y < hill(z) - 7.5, speed: 250, end: -1e9, rise: hill })
  check(up.room > 0.9, `up a one-in-four street the road ahead does not bring the eye in (room ${up.room.toFixed(2)} at the least)`)
}

// 7c. #1924: backing up to a wall, the eye comes in for it before it gets there, from rest, with no step.
{
  const wall = (x, y, z) => z >= 1200
  for (const fps of [30, 60]) {
    const r = driveAt({ stands: wall, speed: -60, end: 1170, fps, seconds: 4 })
    check(r.room < 0.6 && r.inside === 0, `backed up to a wall at 22 km/h and ${fps} fps the eye comes in (room ${r.room.toFixed(2)}) and is never in it`)
    check(r.worst < 0.08, `with no jerk (${r.worst.toFixed(3)} m a frame at the most)`)
  }
}

// 7c2. #1924: nosing in under an awning, or up against an overhanging wall, the eye stays behind the car. The point over the
// roof that it looks back from was inside the awning, which left it no way back: it fell 6.8 m into the car in one frame.
{
  const awning = (x, y, z) => y >= 17 && z <= 950
  for (const fps of [30, 60]) {
    const r = driveAt({ stands: awning, speed: 25, end: 935, fps, seconds: 5 })
    check(r.least > 5 && r.inside === 0, `nosing 1.5 m under an awning at ${fps} fps the eye stays behind the car (${r.least.toFixed(2)} m at the nearest) and out of it`)
    check(r.worst < 0.08, `with no jerk (${r.worst.toFixed(3)} m a frame at the most)`)
    // Deeper in, the car itself goes out of sight under the edge, and the eye has to come in under it: quickly, not in one cut.
    const deep = driveAt({ stands: awning, speed: 25, end: 900, fps, seconds: 6 })
    check(deep.inside === 0 && deep.worst < 0.5, `5 m under, the eye comes in below the edge with no step over 0.5 m (${deep.worst.toFixed(3)} m)`)
  }
}

// 7c2a. #2590: scraping along a row of shops, the car is under their awnings and so was the eye, 4.6 m back and low, with the
// underside of one over half the picture. It goes out on the street's side, stays out from one awning to the next, and comes back after.
{
  const shops = (deep, low, end = -1e9) => (x, y, z) => x <= 990 || (z > end && x <= 990 + deep && y >= low && y <= low + 6 && ((z % 60) + 60) % 60 < 45)
  const along = (stands, fps, speed = 100, seconds = 4) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, cam = createDriveCam({ pose, ground: () => 0, stands, lens: () => {} })
    cam.sync(0, 0, true)
    const eyes = []
    let worst = 0, inside = 0, back = 0
    for (let i = 0, z = 1000; i < seconds * fps; i++) {
      z -= speed / fps
      cam.frame(baseCtx({ dt: 1 / fps, at: [1000, 7.5, z], place: (l) => [1000 + l[0] - 9.5, 7.5 + l[1] - 6.5, z + l[2] - 22.5], vel: [0, 0, -speed], fwdSpeed: speed, horizSpeed: speed, topSpeed: 900 }))
      const n = eyes.push([pose.x - 100, pose.y - 0.75, pose.z - z / 10])
      if (stands(pose.x * 10, pose.y * 10, pose.z * 10)) inside++
      if (n > 3) worst = Math.max(worst, Math.hypot(...[0, 1, 2].map((a) => eyes[n - 1][a] - 2 * eyes[n - 2][a] + eyes[n - 3][a])))
      // (Out, it does not turn back in a gap between two awnings.)
      if (n > fps * 1.5) back = Math.max(back, eyes[n - 2][0] - eyes[n - 1][0])
    }
    return { worst, inside, back, end: eyes.at(-1), far: Math.hypot(...eyes.at(-1)), least: Math.min(...eyes.map((e) => Math.hypot(...e))) }
  }
  const open = along((x) => x <= 990, 60)
  for (const fps of [30, 60]) for (const [deep, low] of [[10, 22], [14, 22], [20, 22], [14, 26]]) {
    const r = along(shops(deep, low), fps)
    check(r.far > open.far - 0.6 && r.end[0] > 0.4 && r.end[0] < 1.8, `under awnings ${deep / 10} m deep and ${low / 10} m up at ${fps} fps the eye goes ${r.end[0].toFixed(1)} m out to the street and is ${r.far.toFixed(1)} m back (${open.far.toFixed(1)} m with none)`)
    check(r.inside === 0 && r.least > 4.1 && r.worst < 0.08 && r.back < 0.002, `on its way it is never in one nor nearer than ${r.least.toFixed(1)} m, with no jerk (${r.worst.toFixed(3)} m a frame at the most), and stays out between them`)
  }
  const after = along(shops(14, 22, 800), 60, 100, 6)
  check(Math.abs(after.end[0]) < 0.05 && after.worst < 0.08, `past the last shop it goes back behind the car (${after.end[0].toFixed(2)} m aside)`)
  // Under a roof with no open side it stays where it was.
  const roofed = along((x, y) => y >= 22, 60)
  check(Math.abs(roofed.end[0]) < 0.01, `with no side open it stays behind the car (${roofed.end[0].toFixed(2)} m aside)`)
}

// 7c2b. #1924: driving through what the page still says stands (the car broke it, and the page has not heard), the eye stays
// where it is. With no way back from anywhere on the car it fell 6.9 m into it, and sat there for half a second.
{
  for (const fps of [30, 60]) {
    let frame = 0
    // (Half a second of it: 4 m of wall round a car at 36 km/h, then gone.)
    const unheard = (x, y, z) => frame < fps * 1.5 && y < 60 && z >= 820 && z <= 870
    const r = driveAt({ stands: unheard, speed: 100, end: 700, fps, seconds: 3, each: () => frame++ })
    const inIt = driveAt({ stands: () => false, speed: 100, end: 700, fps, seconds: 3 })
    check(r.least > inIt.least - 0.1 && r.worst < 0.08, `through what is broken and not heard of at ${fps} fps the eye stays behind the car (${r.least.toFixed(2)} m at the nearest) with no jerk (${r.worst.toFixed(3)} m)`)
  }
}

// ... and when the car comes out of it first, so that it stands between them, the eye comes in over some frames.
{
  for (const fps of [30, 60]) {
    let frame = 0
    const between = (x, y, z) => frame < fps * 1.5 && y < 60 && z >= 860 && z <= 870
    const r = driveAt({ stands: between, speed: 100, end: 700, fps, seconds: 3, each: () => frame++ })
    check(r.worst < 0.5 && r.inside === 0, `out of it, with it still standing between, at ${fps} fps the eye comes in with no step over half a metre (${r.worst.toFixed(3)} m) and is never in it`)
  }
}

// ... and one that goes on standing is crossed once, by its own thickness: the eye is drawn on either side of it, never in it.
for (const fps of [30, 60]) for (const thick of [10, 50]) {
  const r = driveAt({ stands: (x, y, z) => y < 60 && z >= 870 - thick && z <= 870, speed: 100, end: 700, fps, seconds: 3.5 })
  check(r.inside === 0 && r.worst < thick / 10 + 0.8, `a wall of ${thick / 10} m that goes on standing between them at ${fps} fps is crossed in one step of ${r.worst.toFixed(2)} m, and the eye is never in it`)
}

// ... nor is an eye in anything that is still gliding in from where it was handed over, with the car in what it broke.
for (const fps of [30, 60]) {
  const { pose, cam } = (() => { const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }; return { pose, cam: createDriveCam({ pose, ground: () => 0, stands: (x, y, z) => solid(x, y, z), lens: () => {} }) } })()
  const solid = (fx, y, fz) => { const x = Math.floor(fx), z = Math.floor(fz); return (z >= 995 && z <= 996) || (x >= 1003 && x <= 1004 && z >= 1057 && z <= 1059) }
  cam.sync(0, 0, true)
  cam.handOver({ x: 101.5, y: 3, z: 106.2, yaw: 0, pitch: -0.1 })
  let inside = 0
  for (let i = 0; i < fps; i++) {
    const z = 995 - 30 * i / fps
    cam.frame(baseCtx({ dt: 1 / fps, at: [1000, 7.5, z], place: (l) => [1000 + l[0] - 9.5, 7.5 + l[1] - 6.5, z + l[2] - 22.5], vel: [0, 0, -30], fwdSpeed: 30, horizSpeed: 30 }))
    if (solid(pose.x * 10, pose.y * 10, pose.z * 10)) inside++
  }
  check(inside === 0, `the eye gliding in after getting into a car at ${fps} fps is never inside a post on its way (${inside} frames)`)
}

// 7c2c. #1924: with a wall close behind, a beam that takes the view from over the roof moves the eye down to another, not in a
// step: what it looks back from dropped 0.6 m in a frame, and the eye with it.
{
  for (const fps of [30, 60]) {
    const { pose, cam } = (() => { const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }; let beam = false
      const cam = createDriveCam({ pose, ground: () => 0, stands: (x, y, z) => z >= 1028 || (beam && y >= 17 && y <= 23 && z >= 1006 && z <= 1007), lens: () => {} })
      cam.sync(0, 0, true)
      return { pose, cam: { frame: (i) => { beam = i >= fps * 2 && i < fps * 3; cam.frame(baseCtx({ dt: 1 / fps })) } } } })()
    const eyes = []
    for (let i = 0; i < fps * 4; i++) { cam.frame(i); eyes.push(pose.y) }
    const high = eyes[fps * 2 - 1], low = eyes[fps * 3 - 1]
    let worst = 0
    for (let i = fps; i < eyes.length; i++) worst = Math.max(worst, Math.abs(eyes[i] - 2 * eyes[i - 1] + eyes[i - 2]))
    check(high - low > 0.2 && worst < 0.1, `a beam over the roof at ${fps} fps brings the eye down ${(high - low).toFixed(2)} m and lets it up again with no jerk (${worst.toFixed(3)} m a frame at the most)`)
  }
}

// 7c2d. #1924: getting in hands the eye over to a view behind the car only. To a mounted view it went through the car, and a
// cinema shot kept the place it was handed for the next look back, which drew the eye 50 m from the car.
for (const mode of ['cinema', 'hood', 'bumper']) {
  const { cam, pose } = makeHarness()
  cam.setMode(mode)
  cam.sync(0, 0, true)
  cam.handOver({ x: 101.5, y: 3, z: 106.2, yaw: 0, pitch: -0.1 })
  let z = 1000, far = 0
  for (let i = 0; i < 330; i++) {
    z -= 2
    cam.frame(baseCtx({ at: [1000, 7.5, z], place: (l) => [1000 + l[0] - 9.5, 7.5 + l[1] - 6.5, z + l[2] - 22.5], vel: [0, 0, -120], fwdSpeed: 120, horizSpeed: 120, lookBack: i >= 300 }))
    if (mode !== 'cinema' || i >= 300) far = Math.max(far, Math.hypot(pose.x - 100, pose.z - z / 10))
  }
  check(far < (mode === 'cinema' ? 12 : 3), `handed over in ${mode} view, the eye is never far from its car (${far.toFixed(2)} m at the most)`)
}

// 7c3. #1924: a drift's end, and falling below the speed that looks into a slide, turn the view smoothly. Each changed how
// fast the view swings in one frame: 0.3 m of jerk at the eye, as a crash ran out at 7 km/h.
{
  const jerkOf = (fps, after) => {
    const { cam, pose } = makeHarness()
    const car = { dt: 1 / fps, vel: [26, 0, -30], fwdSpeed: 30, latSpeed: 26, horizSpeed: 40, drifting: true }
    const eyes = []
    for (let i = 0; i < fps * 2; i++) {
      // Turning as it slides, so that the view is still behind its turn when the slide ends.
      const a = Math.min(i / fps, 1) * 1.4
      const turning = { front: [Math.sin(a), 0, -Math.cos(a)] }
      cam.frame(baseCtx({ ...car, ...turning, ...(i >= fps * 0.8 ? after : {}) }))
      eyes.push([pose.x, pose.y, pose.z])
    }
    let worst = 0
    for (let i = fps >> 1; i < eyes.length; i++) worst = Math.max(worst, Math.hypot(...eyes[i].map((v, k) => v - 2 * eyes[i - 1][k] + eyes[i - 2][k])))
    return worst
  }
  for (const fps of [30, 60]) {
    const slide = jerkOf(fps, { drifting: false }), slow = jerkOf(fps, { drifting: false, vel: [12, 0, -14], fwdSpeed: 14, latSpeed: 12, horizSpeed: 18 })
    check(slide < 0.1 && slow < 0.1, `a slide that ends at ${fps} fps turns the view with no jerk (${slide.toFixed(3)} m; ${slow.toFixed(3)} m with the speed gone too)`)
  }
}

// 7c3b. #1924: a car that brakes to a stop while it slides. The look into the slide was dropped whole at 7 km/h: 0.17 m at the eye.
for (const fps of [30, 60]) for (const drifting of [false, true]) {
  const { cam, pose } = makeHarness()
  const eyes = []
  for (let i = 0; i < fps * 2; i++) {
    const speed = Math.max(0, 120 - 100 * i / fps)
    cam.frame(baseCtx({ dt: 1 / fps, vel: [speed * Math.SQRT1_2, 0, -speed * Math.SQRT1_2], fwdSpeed: speed * Math.SQRT1_2, latSpeed: speed * Math.SQRT1_2, horizSpeed: speed, drifting }))
    eyes.push([pose.x, pose.y, pose.z])
  }
  let worst = 0
  for (let i = fps >> 1; i < eyes.length; i++) worst = Math.max(worst, Math.hypot(...eyes[i].map((v, k) => v - 2 * eyes[i - 1][k] + eyes[i - 2][k])))
  check(worst < 0.06, `braking to a stop in a ${drifting ? 'drift' : 'slide'} at ${fps} fps turns the view back with no jerk (${worst.toFixed(3)} m)`)
}

// 7c4. #1924: behind a car in a steady turn the view hangs back by the same angle whatever the frames: taken as if the car had
// turned at each frame's start, it hung back less in a long one, and the eye jerked 0.2 m in the open at every dropped frame.
{
  const rate = 135 * Math.PI / 180
  const hangs = (dts) => {
    const { cam, pose } = makeHarness()
    let yaw = 0
    const by = []
    for (let i = 0; i < 80; i++) {
      const dt = dts[i % dts.length]
      yaw += rate * dt
      cam.frame(baseCtx({ dt, rot: [0, Math.sin(-yaw / 2), 0, Math.cos(-yaw / 2)], front: [Math.sin(yaw), 0, -Math.cos(yaw)] }))
      if (i >= 50) by.push(driveCam.wrap(yaw - pose.yaw))
    }
    return by
  }
  const uneven = hangs([1 / 30, 1 / 30, 1 / 12, 1 / 30, 1 / 10, 1 / 60]), even = hangs([1 / 60])
  const off = Math.max(...uneven.map((v) => Math.abs(v - even.at(-1)))) * 6.5
  const still = makeHarness()
  still.cam.sync(0, 0, true)
  still.cam.frame(baseCtx({ dt: 0, rot: [0, Math.sin(-0.25), 0, Math.cos(-0.25)], front: [Math.sin(0.5), 0, -Math.cos(0.5)] }))
  still.cam.frame(baseCtx({ dt: 0, rot: [0, Math.sin(-0.5), 0, Math.cos(-0.5)], front: [Math.sin(1), 0, -Math.cos(1)] }))
  const was = still.pose.yaw
  still.cam.frame(baseCtx({ dt: 0, rot: [0, Math.sin(-0.75), 0, Math.cos(-0.75)], front: [Math.sin(1.5), 0, -Math.cos(1.5)] }))
  check(Math.abs(still.pose.yaw - was) < 1e-9, `a frame of no time turns the view by nothing (${(still.pose.yaw - was).toFixed(3)} rad)`)
  check(off < 0.01, `in a turn of 135 degrees a second, frames of 17 to 100 ms leave the eye where even ones do (${off.toFixed(3)} m off at the most)`)
}

// 7c4b. #1924: at the wheel of a parked car the eye eases out past something low that stands just under its way. Kept off it in
// whole cells each frame, it hopped 0.1 and 0.2 m to and fro (14 times in a second, on the Ally) while its room grew by a hair.
for (const fps of [30, 60]) {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  let shut = true
  const low = (x, y, z) => y <= 19 && z >= 1036 && z <= 1046
  const stands = (x, y, z) => (shut && z >= 1030) || low(Math.floor(x), Math.floor(y), Math.floor(z))
  const cam = createDriveCam({ pose, ground: () => 0, stands, lens: () => {} })
  cam.sync(0, 0, true)
  for (let i = 0; i < fps * 2; i++) cam.frame(baseCtx({ dt: 1 / fps }))
  shut = false
  const eyes = []
  let inside = 0, hops = 0
  for (let i = 0; i < fps * 3; i++) {
    // (It settles on its springs against what it stands by, and its contacts come and go.)
    const stir = 0.02 * Math.sin(i * 2.1)
    cam.frame(baseCtx({ dt: 1 / fps, at: [1000 + stir, 7.5, 1000 + stir], feet: i % 7 ? 4 : 0, touches: [2, 1, 0][i % 3] }))
    if (stands(pose.x * 10, pose.y * 10, pose.z * 10)) inside++
    eyes.push([pose.x, pose.y, pose.z])
  }
  const worst = Math.max(...eyes.slice(2).map((e, i) => Math.hypot(...e.map((v, a) => v - 2 * eyes[i + 1][a] + eyes[i][a]))))
  for (let i = 1; i < eyes.length; i++) if (eyes[i][2] < eyes[i - 1][2] - 0.03) hops++
  check(worst < 0.05 && hops === 0 && inside === 0 && cam.room > 0.95, `parked, the eye eases out over a low wall at ${fps} fps with no hop (${worst.toFixed(3)} m a frame at the most, ${hops} back)`)
}

// And past a post a cell wide that its way back only brushes, at any angle and place: never into it.
for (const fps of [30, 60]) {
  let inside = 0, runs = 0
  for (let n = 0; n < 16 * 26; n++) {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, yaw = 0.15, px = 985 + (n % 16), pz = 1036 + Math.floor(n / 16)
    let shut = true
    const stands = (x, y, z) => (shut && z >= 1028) || (Math.floor(x) === px && Math.floor(z) === pz)
    const cam = createDriveCam({ pose, ground: () => 0, stands, lens: () => {} })
    const ctx = baseCtx({ dt: 1 / fps, at: [1000, 7.5, 1000], rot: [0, Math.sin(-yaw / 2), 0, Math.cos(-yaw / 2)], front: [Math.sin(yaw), 0, -Math.cos(yaw)] })
    cam.sync(0, yaw, true)
    cam.frame(ctx)
    shut = false
    for (let i = 0; i < fps * 2; i++) { cam.frame(ctx); if (stands(pose.x * 10, pose.y * 10, pose.z * 10)) inside++ }
    runs++
  }
  check(inside === 0, `easing out past a thin post at ${fps} fps the eye is never in it (${inside} frames in ${runs} drives)`)
}

// 7c4c. #1924: a hard turn at 44 km/h past the end of a wall. The eye swings behind it, and has a third of a second to come in:
// it left its place by 0.53 m in one frame of 50 ms, all the push of its spring being there at once. Two walls: one it comes in
// for in good time, and one whose corner it only grazes at the widest of its swing. (The playtest allows 0.5 m a frame along the way
// to the car, which is nearly all of this; a quarter of that for a wall seen in good time.)
for (const [wallX, wallZ, most] of [[1016, 948, 0.12], [1014, 930, 0.4]]) for (const dts of [[1 / 20], [1 / 30], [1 / 20, 1 / 30]]) {
  const drive = (stands) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    const cam = createDriveCam({ pose, ground: () => 0, stands, lens: () => {} })
    cam.sync(0, 0, true)
    const eyes = []
    let x = 1000, z = 1000, yaw = 0, t = 0, room = 1, inside = 0
    for (let i = 0; t < 2.4; i++) {
      const dt = dts[i % dts.length], was = [x, z]
      for (let k = 0; k < 20; k++) { t += dt / 20; yaw -= 2.2 * Math.min(1, Math.max(0, (t - 0.6) / 0.3)) * Math.max(0, Math.min(1, (2 - t) / 0.3)) * dt / 20; x += Math.sin(yaw) * 122 * dt / 20; z -= Math.cos(yaw) * 122 * dt / 20 }
      cam.frame(baseCtx({ dt, at: [x, 7.5, z], rot: [0, Math.sin(-yaw / 2), 0, Math.cos(-yaw / 2)], front: [Math.sin(yaw), 0, -Math.cos(yaw)], vel: [(x - was[0]) / dt, 0, (z - was[1]) / dt], fwdSpeed: 122, horizSpeed: 122 }))
      if (stands(pose.x * 10, pose.y * 10, pose.z * 10)) inside++
      room = Math.min(room, cam.room)
      eyes.push([pose.x, pose.y, pose.z])
    }
    return { eyes, room, inside }
  }
  const open = drive(() => false), past = drive((x, y, z) => x >= wallX && z < wallZ)
  // (Against the same drive in the open: what the wall alone does to the eye.)
  const by = past.eyes.map((e, i) => e.map((v, a) => v - open.eyes[i][a]))
  let worst = 0
  for (let i = 2; i < by.length; i++) { const k = dts[i % dts.length] / dts[(i - 1) % dts.length]; worst = Math.max(worst, Math.hypot(...by[i].map((v, a) => v - by[i - 1][a] - (by[i - 1][a] - by[i - 2][a]) * k))) }
  const ms = dts.map((v) => Math.round(v * 1000)).join(' and ')
  check(past.room < 0.95 && past.inside === 0, `a hard turn past ${most < 0.2 ? 'a wall' : 'the corner of a wall'} in frames of ${ms} ms brings the eye in (room ${past.room.toFixed(2)}), never into it (${past.inside})`)
  check(worst < most, `with no lurch (${worst.toFixed(3)} m a frame at the most)`)
}

// 7c4d. #1924: something in the way for a tenth of a second brings the eye in no further than it had to. On the slow spring out,
// the eye kept the speed it came in with: pinned to a wall at 0.6 km/h it went all the way into the car.
for (const fps of [20, 30, 60]) {
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  let there = false
  const cam = createDriveCam({ pose, ground: () => 0, stands: (x, _y, z) => there && x >= 1002.6 && x < 1006 && z > 1026 && z < 1042, lens: () => {} })
  cam.sync(0, 0, true)
  for (let i = 0; i < fps; i++) cam.frame(baseCtx({ dt: 1 / fps }))
  there = true
  for (let i = 0; i < fps / 10; i++) cam.frame(baseCtx({ dt: 1 / fps }))
  there = false
  let least = cam.room
  for (let i = 0; i < fps; i++) { cam.frame(baseCtx({ dt: 1 / fps })); least = Math.min(least, cam.room) }
  check(least > 0.35, `something in the way for a tenth of a second at ${fps} fps does not take the eye into the car (room ${least.toFixed(2)} at the least)`)
}

// 7c4e. #1924: the eye leans in as the car brakes, from rest: it had its whole speed at once, 0.14 m off its way in a frame of 83 ms.
// (The playtest allows an eye 0.08 m.)
{
  const { cam, pose } = makeHarness()
  const eyes = []
  for (let i = 0; i < 60; i++) {
    const dt = i % 3 === 2 ? 1 / 12 : 1 / 30
    cam.frame(baseCtx({ dt, fwdSpeed: 110, horizSpeed: 110, longAcc: i < 41 ? 90 : -140 }))
    eyes.push([pose.x, pose.y, pose.z, dt])
  }
  let worst = 0
  for (let i = 32; i < eyes.length; i++) { const k = eyes[i][3] / eyes[i - 1][3]; worst = Math.max(worst, Math.hypot(...[0, 1, 2].map((a) => eyes[i][a] - eyes[i - 1][a] - (eyes[i - 1][a] - eyes[i - 2][a]) * k))) }
  check(worst < 0.08, `the eye leans in as the car brakes with no jerk, through a frame of 83 ms too (${worst.toFixed(3)} m)`)
}

// 7c4f. #1924: coming out from under a thin awning, the eye never jumps and the awning never cuts into the picture. The height it
// looks back to the car from was chosen by its upper ray alone: that one went clear over the top, the eye changed over, and its
// other rays met the awning: 0.83 m in a frame at 34 km/h in the city's own streets, up to 6 m here. And what is one cell
// thick fell between the places looked at two cells from the eye.
{
  /** Drives under an awning from `z0` back by `long`, `y` cells up and `thick`, turning off at `turn` radians a second, down a slope of `down`. */
  const under = ({ y, thick, z0, long, x0 = 900, speed, down = 0, turn = 0, fps }) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    const stands = (fx, fy, fz) => { const x = Math.floor(fx), cy = Math.floor(fy), z = Math.floor(fz); return cy >= y && cy < y + thick && z >= z0 - long && z < z0 && x >= x0 && x < 1100 }
    const cam = createDriveCam({ pose, ground: () => 0, stands, lens: () => {} })
    cam.sync(0, 0, true)
    const eyes = [], dt = 1 / fps
    let x = 1000, z = 1000, yaw = 0, clipped = 0, worst = 0
    for (let i = 0; i < 4 * fps; i++) {
      const was = [x, z]
      yaw += (i * dt > 0.8 ? turn : 0) * dt; x += Math.sin(yaw) * speed * dt; z -= Math.cos(yaw) * speed * dt
      const a = -yaw / 2, b = -down / 2
      cam.frame(baseCtx({ dt, at: [x, 7.5, z], rot: [Math.cos(a) * Math.sin(b), Math.sin(a) * Math.cos(b), -Math.sin(a) * Math.sin(b), Math.cos(a) * Math.cos(b)], front: [Math.sin(yaw), 0, -Math.cos(yaw)], vel: [(x - was[0]) / dt, 0, (z - was[1]) / dt], fwdSpeed: speed, horizSpeed: speed }))
      // (In it, or with the picture's near edge in it.)
      if ([[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some((d) => stands(pose.x * 10 + d[0], pose.y * 10 + d[1], pose.z * 10 + d[2]))) clipped++
      eyes.push([pose.x - x / 10, pose.y, pose.z - z / 10])
      const n = eyes.length
      if (n > 15) worst = Math.max(worst, Math.hypot(...[0, 1, 2].map((k) => eyes[n - 1][k] - 2 * eyes[n - 2][k] + eyes[n - 3][k])))
    }
    return { worst, clipped }
  }
  for (const [what, scene] of [
    ['turning out from under one at 34 km/h, downhill, 30 fps', { y: 21, thick: 1, z0: 940, long: 60, x0: 1000, speed: 95, down: 0.2, turn: -0.5, fps: 30 }],
    ['turning out from under a narrow one at 34 km/h, downhill, 60 fps', { y: 24, thick: 1, z0: 940, long: 12, x0: 1000, speed: 95, down: 0.2, turn: -0.5, fps: 60 }],
    ['turning past one over the eye at 34 km/h, 30 fps', { y: 25, thick: 2, z0: 940, long: 12, x0: 1000, speed: 95, turn: -0.5, fps: 30 }],
    ['straight under one at 22 km/h, 30 fps', { y: 21, thick: 1, z0: 850, long: 60, speed: 60, fps: 30 }],
  ]) {
    const r = under(scene)
    check(r.worst <= 0.08 && r.clipped === 0, `${what}: no jerk (${r.worst.toFixed(3)} m a frame at the most) and ${r.clipped} frames cut into`)
  }
  // Every height, depth, slope and speed, at both frame rates. Some hang so low that the eye has to duck: quickly, 0.2 m in a frame at the middle drive's worst, where it was 1.1.
  let drives = 0, clipped = 0, worst = 0, where = ''
  for (const y of [21, 22, 23, 24, 25]) for (const thick of [1, 2]) for (const long of [12, 60]) for (const down of [0, 0.1, 0.2]) for (const speed of [60, 95, 140]) for (const [x0, z0, turn] of [[900, 850, 0], [1000, 940, -0.5]]) for (const fps of [30, 60]) {
    const r = under({ y, thick, z0, long, x0, speed, down, turn, fps })
    drives++; clipped += r.clipped
    if (r.worst > worst) { worst = r.worst; where = `${y} cells up, ${thick} thick, ${long} deep, slope ${down}, ${Math.round(speed * 0.36)} km/h, ${fps} fps` }
  }
  check(clipped === 0 && worst < 0.7, `${drives} drives under awnings: ${clipped} frames cut into, ${worst.toFixed(2)} m a frame at the most (${where})`)
}

// 7c4g. #1924: among awnings, walls and posts put anywhere, with the view changed on the way, the eye is never in anything and every
// frame ends. A review found both by hand: with the eye all but at its full distance one scan of heights went on for ever, and
// gliding from the bumper to behind the car the picture's near edge went through an awning.
{
  const endless = new Error('endless')
  const drive = ({ boxes, path, fps, frames, views = {}, lookBack = () => false, down = 0, y0 = 7.5 }) => {
    let asks = 0, clipped = 0, worst = 0
    const stood = (fx, fy, fz) => { const x = Math.floor(fx), y = Math.floor(fy), z = Math.floor(fz); return boxes.some((b) => x >= b[0] && x < b[3] && y >= b[1] && y < b[4] && z >= b[2] && z < b[5]) }
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, eyes = [], dt = 1 / fps
    const cam = createDriveCam({ pose, ground: () => 0, stands: (x, y, z) => { if (++asks > 400000) throw endless; return stood(x, y, z) }, lens: () => {} })
    cam.sync(0, 0, true)
    for (let i = 0, was = null, changed = -9; i < frames; i++) {
      if (views[i]) { cam.setMode(views[i]); changed = i }
      const { x, z, yaw, v } = path(i * dt), a = -yaw / 2, b = -down / 2
      asks = 0
      try {
        cam.frame(baseCtx({ dt, at: [x, y0, z], rot: [Math.cos(a) * Math.sin(b), Math.sin(a) * Math.cos(b), -Math.sin(a) * Math.sin(b), Math.cos(a) * Math.cos(b)], front: [Math.sin(yaw), 0, -Math.cos(yaw)], vel: was ? [(x - was[0]) / dt, 0, (z - was[1]) / dt] : [0, 0, 0], fwdSpeed: v, horizSpeed: v, lookBack: lookBack(i * dt),
          place: (l) => { const r = l[0] - 9.5, f = 22.5 - l[2]; return [x + Math.cos(yaw) * r + Math.sin(yaw) * f, y0 + l[1] - 6.5, z + Math.sin(yaw) * r - Math.cos(yaw) * f] } }))
      } catch (e) { if (e !== endless) throw e; return { clipped, worst, ends: false } }
      was = [x, z]
      const eye = [pose.x * 10, pose.y * 10, pose.z * 10], n = eyes.push([pose.x - x / 10, pose.y, pose.z - z / 10])
      if (i > 3 && [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some((d) => stood(...eye.map((q, k) => q + d[k])))) clipped++
      if (n > 15 && i - changed > 2) worst = Math.max(worst, Math.hypot(...[0, 1, 2].map((k) => eyes[n - 1][k] - 2 * eyes[n - 2][k] + eyes[n - 3][k])))
    }
    return { clipped, worst, ends: true }
  }
  const stopped = drive({ boxes: [[0, 0, 1040, 2000, 300, 1100], [0, 197, 960, 2000, 199, 968]], path: (t) => ({ x: 1000, z: Math.max(960, 1000 - 40 * t), yaw: 0, v: t < 1 ? 40 : 0 }), fps: 60, frames: 960, lookBack: (t) => t > 15, y0: 185.5 })
  check(stopped.ends && stopped.clipped === 0, 'stopped under an awning for 15 seconds and looking back, every frame ends')
  const glided = drive({ boxes: [[0, 22, 1030, 2000, 23, 1050]], path: () => ({ x: 1000, z: 1000, yaw: 0, v: 0 }), fps: 30, frames: 90, views: { 20: 'bumper', 40: 'close' } })
  check(glided.ends && glided.clipped === 0, `from the bumper to behind the car under an awning: ${glided.clipped} frames cut into`)

  let seed = 11
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647, of = (a, b) => a + next() * (b - a), whole = (a, b) => Math.floor(of(a, b + 1))
  const all = []
  for (let k = 0; k < 800; k++) {
    const boxes = Array.from({ length: whole(1, 4) }, () => { const x = whole(900, 1060), z = whole(820, 1060), y = whole(19, 30); return next() < 0.5 ? [x, y, z, x + whole(8, 90), y + whole(1, 3), z + whole(6, 60)] : [x, 0, z, x + whole(1, 60), whole(10, 80), z + whole(1, 50)] })
    const speed = of(0, 160), turn = next() < 0.4 ? 0 : of(-1.3, 1.3), stop = next() < 0.4 ? of(0.5, 2) : 99, way = [[1000, 1000, 0, speed]]
    for (let i = 0; i < 4.1 * 240; i++) { const [x, z, yaw, v] = way[i], goes = i / 240 > stop ? Math.max(0, v - 90 / 240) : v, to = yaw + (i / 240 > 0.8 && goes > 5 ? turn / 240 : 0); way.push([x + Math.sin(to) * goes / 240, z - Math.cos(to) * goes / 240, to, goes]) }
    const path = (t) => { const [x, z, yaw, v] = way[Math.round(t * 240)]; return { x, z, yaw, v } }
    const fps = [20, 30, 60][whole(0, 2)], first = whole(20, 50), views = next() < 0.5 ? { [first]: ['far', 'hood', 'bumper'][whole(0, 2)], [first + whole(8, 40)]: 'close' } : {}, down = next() < 0.5 ? 0 : of(0, 0.2)
    // (Not one that drives through something: the page still shows what the car has broken, and the eye has its own rule for that.)
    let through = false
    for (let t = 0; t < 4 && !through; t += 0.02) { const { x, z, yaw } = path(t); for (let u = -22; u <= 22; u += 4) for (const w of [-9, 0, 9]) { const px = x + Math.sin(yaw) * u + Math.cos(yaw) * w, pz = z - Math.cos(yaw) * u + Math.sin(yaw) * w; if (boxes.some((b) => b[1] <= 17 && px >= b[0] - 1 && px < b[3] + 1 && pz >= b[2] - 1 && pz < b[5] + 1)) through = true } }
    if (!through) all.push({ ...drive({ boxes, path, fps, frames: fps * 4, views, down }), glides: !!views[first] })
  }
  const cut = all.reduce((n, r) => n + r.clipped, 0), jerks = all.filter((r) => !r.glides).map((r) => r.worst).sort((a, b) => a - b), at = (f) => jerks[Math.floor((jerks.length - 1) * f)]
  check(all.length > 500 && all.every((r) => r.ends) && cut === 0, `${all.length} drives among awnings, walls and posts: every frame ends, ${cut} cut into`)
  // (A ceiling, not smoothness: that is 0.08. Something thin turned in on fast, across the way to the car, still cuts the eye in by up to a metre.
  // Before #1924 these were 0.26, 3.3 and 6.5.)
  check(at(0.9) <= 0.15 && at(0.99) <= 0.5 && at(1) <= 0.8, `and the eye jumps ${at(0.9).toFixed(2)} m in a frame at the most in nine of ten with the view left alone, ${at(0.99).toFixed(2)} in 99 of 100 and ${at(1).toFixed(2)} in any`)
}

// 7c4h. #1924: a car backs up at 4 km/h over something in its way, with a ledge close over the eye. The ledge takes the view from over
// the roof, the eye looks back from lower on the car and glides there, and the glide was halved until nothing stood two cells from
// the eye, and whole again a frame later: 0.3 m down and 0.3 m back. The car's own 30 frames as the playtest recorded them;
// what stands round it is made up, so that the old camera's eye goes by the recorded heights to 2 cm.
{
  // (Cells at 30 a second: x, y less 600, z, the way it faces, hull contacts.)
  const backing = [
    [632.31, 36.95, 339.5, 0.8988, 0.4384, 1], [632.25, 36.95, 339.5, 0.8993, 0.4374, 1], [632.16, 36.94, 339.37, 0.8997, 0.4365, 0], [632.03, 36.93, 339.44, 0.9001, 0.4358, 0], [631.94, 36.92, 339.31, 0.9004, 0.4351, 0],
    [631.78, 36.91, 339.25, 0.9006, 0.4346, 0], [631.53, 36.91, 339.06, 0.9008, 0.4341, 0], [631.41, 36.9, 339.06, 0.901, 0.4338, 0], [631.13, 36.9, 338.88, 0.9011, 0.4335, 0], [630.85, 36.89, 338.75, 0.9012, 0.4333, 0],
    [630.59, 36.89, 338.62, 0.9013, 0.4332, 0], [630.28, 36.89, 338.5, 0.9013, 0.4332, 0], [629.87, 36.89, 338.25, 0.9013, 0.4332, 0], [629.53, 36.92, 338.19, 0.9013, 0.4332, 0], [629.13, 37, 337.94, 0.9013, 0.4331, 0],
    [628.75, 37.18, 336.94, 0.9012, 0.4335, 1], [628.32, 37.53, 336.04, 0.9036, 0.4284, 3], [628, 37.9, 336.22, 0.9078, 0.4194, 3], [627.67, 38.42, 336.45, 0.9112, 0.4121, 3], [627.34, 39.08, 336.72, 0.9139, 0.4058, 3],
    [627.05, 39.71, 336.04, 0.9162, 0.4008, 7], [626.75, 40.48, 336.25, 0.9177, 0.3973, 4], [626.44, 41.25, 336.37, 0.9184, 0.3955, 4], [626.06, 42.07, 336.44, 0.9184, 0.3956, 4], [625.72, 42.93, 336.5, 0.9178, 0.3971, 4],
    [625.44, 43.62, 336.44, 0.917, 0.3989, 1], [625.13, 44.2, 336.81, 0.915, 0.4036, 1], [624.96, 45.53, 337.19, 0.9129, 0.4082, 3], [624.55, 46.04, 337.1, 0.9106, 0.4134, 2], [624.25, 46.26, 337.01, 0.908, 0.4191, 2],
  ]
  const back = (boxes, per) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, dt = 1 / 30 / per, [x0, y0, z0, fx0, fz0] = backing[0]
    const stands = (fx, fy, fz) => { const x = Math.floor(fx), y = Math.floor(fy), z = Math.floor(fz); return boxes.some((b) => x >= b[0] && x < b[3] && y >= b[1] && y < b[4] && z >= b[2] && z < b[5]) }
    // (The street falls away ahead by 4.4 degrees, and the view with it.)
    const cam = createDriveCam({ pose, ground: (x, z) => y0 / 10 + 59.35 - ((x - x0 / 10) * fx0 + (z - z0 / 10) * fz0) * 0.0768, stands, lens: () => {} })
    cam.sync(Math.atan2(fx0, -fz0), 0, true)
    const eyes = []
    let worst = 0, clipped = 0, bob = 0, hop = 0, was = [x0, y0 + 600, z0]
    for (let i = 1 - per * 30; i <= (backing.length - 1) * per; i++) {
      const t = Math.max(0, i / per), k = Math.min(backing.length - 2, Math.floor(t)), [x, y, z, fx, fz] = backing[k].map((v, a) => v + (backing[k + 1][a] - v) * (t - k)), touches = backing[k][5]
      const at = [x, y + 600, z], vel = at.map((v, a) => (v - was[a]) / dt), yaw = Math.atan2(fx, -fz)
      was = at
      cam.frame(baseCtx({ dt, at, rot: [0, Math.sin(-yaw / 2), 0, Math.cos(-yaw / 2)], front: [fx, 0, fz], vel, fwdSpeed: vel[0] * fx + vel[2] * fz, horizSpeed: Math.hypot(vel[0], vel[2]), touches, feet: touches > 2 ? 0 : 2, place: () => null }))
      if ([[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some((d) => stands(pose.x * 10 + d[0], pose.y * 10 + d[1], pose.z * 10 + d[2]))) clipped++
      const n = eyes.push([pose.x - x / 10, pose.y - at[1] / 10, pose.z - z / 10])
      if (i < 2) continue
      const [p, a, b] = eyes.slice(n - 3)
      worst = Math.max(worst, Math.hypot(...b.map((v, q) => v - 2 * a[q] + p[q])))
      hop = Math.max(hop, Math.abs(b[1] - a[1]))
      // (Down in one frame and up in the next, or the other way round: by the smaller of the two.)
      if ((a[1] - p[1]) * (b[1] - a[1]) < 0) bob = Math.max(bob, Math.min(Math.abs(a[1] - p[1]), Math.abs(b[1] - a[1])))
    }
    return { worst, clipped, bob, hop }
  }
  const scenes = [
    ['a ledge over the eye', [[575, 640, 297, 590, 654, 346], [602, 650, 318, 605, 656, 322]]],
    ['a ledge over the eye and a post close by', [[575, 640, 297, 590, 654, 346], [602, 650, 318, 605, 656, 322], [603, 653, 325, 604, 654, 326]]],
    // One cell in the glide's way for a frame: past it is 0.07 m, and kept under it the eye dipped 0.04 m and came back.
    ['a wall and one cell in the way', [[584, 626, 310, 603, 696, 345], [609, 652, 324, 610, 653, 330]]],
    // In these what stands does cut the glide, and what it takes off stays off: let spring back, the eye jerked 0.19 and 0.13 m.
    ['a ledge that cuts the glide', [[550, 640, 309, 577, 667, 367], [620, 643, 319, 628, 651, 331], [587, 661, 317, 588, 664, 324]]],
    ['a lintel that cuts the glide', [[584, 626, 310, 603, 696, 345], [608, 654, 327, 622, 657, 331], [602, 665, 312, 612, 674, 316], [597, 657, 318, 601, 660, 319]]],
  ]
  for (const [what, boxes] of scenes) for (const per of [1, 2]) {
    const r = back(boxes, per)
    // (The playtest allows an eye 0.08 m.)
    check(r.worst <= 0.08 && r.bob < 0.02 && r.clipped === 0, `backing up with ${what} at ${30 * per} fps: no jerk (${r.worst.toFixed(3)} m a frame at the most), no drop and return (${r.bob.toFixed(3)} m), ${r.clipped} frames cut into`)
  }
  // Under a lintel a cell thick the eye stays on its own side of it: the first clear place of its glide was over the top, 0.3 m up in
  // a frame. (Its height against the car's alone: the same lintel, between it and the car, brings the eye in as well.)
  for (const per of [1, 2]) {
    const r = back([[584, 626, 310, 603, 696, 345], [608, 654, 327, 622, 655, 331]], per)
    check(r.hop < 0.15 && r.bob < 0.02 && r.clipped === 0, `backing up under a thin lintel at ${30 * per} fps the eye does not hop over it (${r.hop.toFixed(3)} m of height a frame at the most, ${r.bob.toFixed(3)} m there and back), ${r.clipped} frames cut into`)
  }
}

// 7c5. #1924: a car wedged and sinking as it crushes is not going downhill: the eye comes down with it.
{
  for (const fps of [30, 60]) {
    const { cam, pose } = makeHarness()
    const off = []
    let y = 37.5
    for (let i = 0; i < fps * 2.5; i++) {
      const sinks = i >= fps && i < fps * 1.5
      if (sinks) y -= 20 / fps
      cam.frame(baseCtx({ dt: 1 / fps, at: [1000, y, 1000], place: (l) => [1000 + l[0] - 9.5, y + l[1] - 6.5, 1000 + l[2] - 22.5], vel: [0, sinks ? -20 : 0, sinks ? -14 : 0], fwdSpeed: sinks ? 14 : 0, horizSpeed: sinks ? 14 : 0, feet: 2, touches: 1 }))
      off.push([pose.x, pose.y - y / 10, pose.z])
    }
    let worst = 0
    for (let i = fps >> 1; i < off.length; i++) worst = Math.max(worst, Math.hypot(...off[i].map((v, k) => v - 2 * off[i - 1][k] + off[i - 2][k])))
    check(worst < 0.08, `a wedged car that sinks 1 m at ${fps} fps takes the eye down with no jerk (${worst.toFixed(3)} m a frame at the most)`)
  }
}

// 7d. #1924: the camera says how far its shake moves the eye and how much room it has; an eye near the car hands over with no cut.
{
  const { cam, pose } = makeHarness()
  for (let i = 0; i < 60; i++) cam.frame(baseCtx())
  check(cam.shakeM === 0 && cam.room === 1, `at rest in the open: no shake, all the room (${cam.shakeM}, ${cam.room})`)
  const still = [pose.x, pose.y, pose.z]
  cam.shake(0.02)
  let off = 0, told = 0
  for (let i = 0; i < 12; i++) {
    cam.frame(baseCtx())
    const d = Math.hypot(pose.x - still[0], pose.y - still[1], pose.z - still[2])
    off = Math.max(off, d); told = Math.max(told, cam.shakeM)
    if (d > cam.shakeM * 1.5 + 1e-3) { off = Infinity }
  }
  check(off > 0.005 && told > 0.005 && Number.isFinite(off), `a knock moves the eye, never by more than it says (${off.toFixed(3)} m, told ${told.toFixed(3)} m)`)
  const from = { x: pose.x + 1.5, y: pose.y + 0.4, z: pose.z - 1, yaw: 0.3, pitch: -0.2 }
  cam.sync(0, 0, true)
  cam.handOver(from)
  cam.frame(baseCtx({ dt: 1 / 30 }))
  const first = Math.hypot(pose.x - from.x, pose.y - from.y, pose.z - from.z)
  for (let i = 0; i < 60; i++) cam.frame(baseCtx({ dt: 1 / 30 }))
  const left = Math.hypot(pose.x - still[0], pose.y - still[1], pose.z - still[2])
  check(first < 0.7 && left < 0.05, `handed over, the eye leaves from where it was (${first.toFixed(2)} m in the first frame) and ends in its own place (${left.toFixed(2)} m off)`)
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
      pose.pitch < (w > h ? -0.22 : -0.32) && eyeAboveGround > 2.0 && road15Ndc > roofNdc + 0.04 && road30Ndc > road15Ndc,
      `downhill -15 deg (${label}) clears roofline & keeps road ahead visible (pitch=${pose.pitch.toFixed(3)}, eyeH=${eyeAboveGround.toFixed(2)} m, roof=${roofNdc.toFixed(3)}, r15=${road15Ndc.toFixed(3)}, r30=${road30Ndc.toFixed(3)})`,
    )
  }
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// 8b. #2504: down an ordinary SF hill a wide screen keeps the skyline: it looks down by less than the slope, from the
// same eye, so the road ahead shows over the roof by as much as on the flat and the whole car stays in the picture.
{
  const down = (degrees, lookBack = false, mode = 'close') => {
    const slope = degrees * Math.PI / 180, speed = 190
    const ground = (_x, z) => (z - 100) * Math.tan(slope)
    const { cam, pose, lens } = makeHarness(ground)
    cam.setMode(mode)
    for (let i = 0; i < 90; i++) cam.frame(baseCtx({
      at: [1000, 7.5, 1000], rot: pitchQuat(-slope), lookBack,
      vel: [0, -Math.sin(slope) * speed, -Math.cos(slope) * speed], fwdSpeed: Math.cos(slope) * speed, horizSpeed: Math.cos(slope) * speed,
    }))
    const fov = 58 + lens().fovAdd
    const onCar = (up, back) => projectNdcY(pose, fov, 0.75 + up * Math.cos(slope) + back * Math.sin(slope), 100 + back * Math.cos(slope) - up * Math.sin(slope))
    return { pitch: pose.pitch, sky: pose.pitch * 180 / Math.PI + fov / 2, over: projectNdcY(pose, fov, ground(100, 85), 85) - onCar(0.65, 1.1), bumper: onCar(-0.6, 2.25), eye: pose.y - ground(0, pose.z) }
  }
  for (const mode of ['close', 'far']) {
    const flat = down(0, false, mode)
    for (const degrees of [3, 5, 8, 10, 15, 20]) {
      const r = down(degrees, false, mode)
      const least = flat.sky - 0.3 * degrees - Math.max(0, 0.7 * degrees - 6.9) - 0.3
      check(r.sky > least && r.over > flat.over - 0.03 && r.bumper > -0.9 && r.eye > 2.0,
        `down ${degrees} deg (${mode}) sees ${r.sky.toFixed(1)} deg up (flat ${flat.sky.toFixed(1)}), road at 15 m ${r.over.toFixed(3)} over the roof (flat ${flat.over.toFixed(3)}), bumper at ${r.bumper.toFixed(2)}`)
    }
  }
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
    pose.pitch < -0.32 && pose.y > 3.6 && road15Ndc > roofNdc + 0.04 && road30Ndc > road15Ndc,
    `hill crest look-ahead reveals downhill road before car noses down (pitch=${pose.pitch.toFixed(3)}, eyeY=${pose.y.toFixed(2)} m, roof=${roofNdc.toFixed(3)}, r15=${road15Ndc.toFixed(3)}, r30=${road30Ndc.toFixed(3)})`,
  )
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// The North Beach jump lasts about 0.6 s. The landing needs a wider
// view by the start of descent, while a kerb hop should leave it alone.
{
  const arc = (frames, reducedMotion = false) => {
    const { cam, pose } = makeHarness()
    for (let i = 0; i < 60; i++) cam.frame(baseCtx({ reducedMotion, vel: [0, 0, -153], horizSpeed: 153, fwdSpeed: 153 }))
    const before = pose.z
    for (let i = 1; i <= frames; i++) {
      const t = i / 60
      cam.frame(baseCtx({ at: [1000, 20 + 21 * t - 49 * t * t, 1000], vel: [0, 21 - 98 * t, -153],
        horizSpeed: 153, fwdSpeed: 153, feet: 0, touches: 0, reducedMotion }))
    }
    return pose.z - before
  }
  const short = arc(25), kerb = arc(4), calm = arc(25, true)
  check(short > 0.6 && Math.abs(kerb) < 0.12 && Math.abs(calm) < 0.12,
    `ramp opens the view before landing, kerbs and reduced motion stay still (jump +${short.toFixed(2)}m, kerb +${kerb.toFixed(2)}m, reduced +${calm.toFixed(2)}m)`)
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
    // (Eight frames, as it starts in gently: the car itself is under the deck after 14.)
    for (let i = 0; i < 8; i++) {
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
  const { FINE_CAR_SPEC, sculptCoupeScript: sculptCoupe } = await import('../../engine/test/fixtures/coupe-shell.ts')
  const c = sculptCoupe(FINE_CAR_SPEC)
  // (The other valet cars are meshes now (#1895), with no fine cells to test the eye against.)
  const looks = { coupe: { cells: c.cells, size: c.size } }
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

// 20. #333: in a J-turn the car drives back through the tyre smoke it laid, and the close chase eye rode in that cloud
// (the car was lost from view). With the rear tyres smoking the eye swings up its back arc, pitched down, and the
// car's roof line is seen over the cloud through all 3 s; it eases in and out, never a jump. The cloud is laid as
// puffs.ts `tireSmoke` lays it (lane E's numbers: size, growth, life, rise, drag, cover, body profile; living.ts's
// rate of 18 + 38 slip puffs a second a rear wheel); on main the roof line was 8-27 % visible from 1.5 s to 2.25 s.
{
  const smooth = (lo, hi, v) => { const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo))); return t * t * (3 - 2 * t) }
  let seed = 7
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  const puffs = []
  const tireSmoke = (t, at, vel, k) => puffs.push({
    t, p0: [at[0] + (rnd() - 0.5) * 1.8, at[1] + 0.25 + rnd() * 0.55, at[2] + (rnd() - 0.5) * 1.8],
    v0: [vel[0] * 0.28 + (rnd() - 0.5) * 8.5, 2.6 + 5.2 * k + rnd() * 3.2, vel[2] * 0.28 + (rnd() - 0.5) * 8.5],
    size0: 2.1 + 2.5 * k + rnd() * 1.2, grow: 6.2 + 5.5 * k, life: 0.85 + 0.95 * k + rnd() * 0.45, rise: 3.4 + 2.8 * k, drag: 2.4, a: 0.28 + 0.36 * k,
  })
  /** How much of a point (cells) the eye sees through the puffs: each a disc facing the eye, with the shader's body profile and fade. */
  const seen = (eye, pt, now) => {
    const dx = pt[0] - eye[0], dy = pt[1] - eye[1], dz = pt[2] - eye[2], L = Math.hypot(dx, dy, dz), u = [dx / L, dy / L, dz / L]
    let T = 1
    for (const q of puffs) {
      const age = now - q.t
      if (age < 0 || age >= q.life) continue
      const e = Math.exp(-q.drag * age), k1 = (1 - e) / q.drag, k2 = (age - k1) / q.drag
      const wx = q.p0[0] + q.v0[0] * k1 + 6 * k2 - eye[0], wy = q.p0[1] + q.v0[1] * k1 + q.rise * k2 - eye[1], wz = q.p0[2] + q.v0[2] * k1 - eye[2]
      const along = wx * u[0] + wy * u[1] + wz * u[2]
      if (along <= 1 || along >= L) continue
      const r = Math.hypot(wx - u[0] * along, wy - u[1] * along, wz - u[2] * along) / (q.size0 + q.grow * age)
      if (r < 1) T *= 1 - q.a * (1 - smooth(0.42, 0.96, r)) * (1 - r * r * r) * (1 - smooth(0.55, 1, age / q.life))
    }
    return T
  }
  const { cam, pose } = makeHarness()
  // 1 s straight at 43 km/h, then the handbrake: the car turns round in 1.2 s while it slides on, slowing, and drives
  // back the way it came with the rear tyres still spinning.
  let x = 1000, z = 1000, now = 0, vyaw = 0, cyaw = 0, speed = 120, acc = 0, worst = 1, worstAt = 0, offFrame = 0, smokeIn = []
  for (let i = 0; i < 60 * 4; i++) {
    const t = (i - 60) / 60
    let k = 0
    if (t >= 0 && t < 1.2) { cyaw = -Math.PI * t / 1.2; speed = 120 - 80 * t / 1.2; k = 1 }
    else if (t >= 1.2) { cyaw = vyaw = -Math.PI; speed = Math.min(90, 40 + 40 * (t - 1.2)); k = Math.max(0.3, 1 - (t - 1.2)) }
    const vel = [Math.sin(vyaw) * speed, 0, -Math.cos(vyaw) * speed]
    x += vel[0] / 60; z += vel[2] / 60; now += 1 / 60
    const front = [Math.sin(cyaw), 0, -Math.cos(cyaw)], right = [Math.cos(cyaw), 0, Math.sin(cyaw)]
    acc += k > 0.13 ? (18 + 38 * k) / 60 : 0
    for (; acc >= 1; acc--) for (const side of [-1, 1]) tireSmoke(now, [x - front[0] * 15 + right[0] * side * 8, 1, z - front[2] * 15 + right[2] * side * 8], [-vel[0] * 0.16, 13, -vel[2] * 0.16], k)
    const fwdSpeed = vel[0] * front[0] + vel[2] * front[2], latSpeed = vel[0] * right[0] + vel[2] * right[2]
    cam.frame(baseCtx({ at: [x, 7.5, z], front, vel, fwdSpeed, latSpeed, horizSpeed: speed, steer: t >= 0 ? -0.9 : 0, drifting: k > 0.5 && speed > 26, smoke: k > 0.13 ? k : 0,
      place: (local) => [x + local[0] - 9.5, 7.5 + local[1] - 6.5, z + local[2] - 22.5] }))
    if (t < 0 || (i - 60) % 15 !== 14) continue
    // The roof line: over the middle of the roof and 1.5 m fore and aft of it.
    const eye = [pose.x * 10, pose.y * 10, pose.z * 10]
    const roof = [0, 15, -15].map((c) => seen(eye, [x + front[0] * c, 13, z + front[2] * c], now))
    const mean = (roof[0] + roof[1] + roof[2]) / 3
    if (mean < worst) { worst = mean; worstAt = t + 1 / 60 }
    // And the car stays in the picture: the middle of the car within the middle 80 % of the frame's height.
    const dx = x / 10 - pose.x, dy = 0.75 - pose.y, dz = z / 10 - pose.z, cp = Math.cos(pose.pitch), sp = Math.sin(pose.pitch)
    const ahead = (Math.sin(pose.yaw) * dx - Math.cos(pose.yaw) * dz) * cp + dy * sp, up = dy * cp - (Math.sin(pose.yaw) * dx - Math.cos(pose.yaw) * dz) * sp
    if (Math.abs(up / ahead / Math.tan(30 * Math.PI / 180)) > 0.8) offFrame++
    smokeIn.push(mean.toFixed(2))
  }
  check(worst >= 0.5, `in a J-turn the close chase eye sees the car's roof line over its tyre smoke every quarter second for 3 s (worst ${worst.toFixed(2)} at ${worstAt.toFixed(2)} s; ${smokeIn.join(' ')})`)
  check(offFrame === 0, `the car stays in the middle of the picture while the eye is over the smoke (${offFrame} samples off)`)

  // The rise eases in and out, from rest and back to rest (no step in its speed), with or without reduced motion.
  for (const reducedMotion of [false, true]) {
    const h = makeHarness()
    for (let i = 0; i < 60; i++) h.cam.frame(baseCtx({ reducedMotion }))
    const low = h.pose.y
    let step = 0, jerk = 0, was = [h.pose.x, h.pose.y, h.pose.z], wasStep = 0, high = low, by = 0
    for (let i = 0; i < 240; i++) {
      h.cam.frame(baseCtx({ smoke: i < 90 ? 1 : 0, reducedMotion }))
      const moved = Math.hypot(h.pose.x - was[0], h.pose.y - was[1], h.pose.z - was[2])
      step = Math.max(step, moved); jerk = Math.max(jerk, Math.abs(moved - wasStep))
      was = [h.pose.x, h.pose.y, h.pose.z]; wasStep = moved
      high = Math.max(high, h.pose.y)
      if (i === (reducedMotion ? 41 : 23)) by = h.pose.y
    }
    const rise = high - low, back = h.pose.y - low
    check(rise > 1.5 && (by - low) / rise > 0.85 && step < 0.12 && jerk < 0.025 && back < 0.05,
      `${reducedMotion ? 'with reduced motion ' : ''}the eye rises ${rise.toFixed(2)} m over smoke, ${Math.round((by - low) / rise * 100)} % of it by ${reducedMotion ? 0.7 : 0.4} s, at most ${step.toFixed(3)} m a frame, its speed changing at most ${jerk.toFixed(3)} m a frame, and comes back down (${back.toFixed(3)} m left after 2.5 s)`)
  }
  // No smoke, no change: the stance is the one without the input at all.
  const a = makeHarness(), b = makeHarness()
  for (let i = 0; i < 60; i++) { a.cam.frame(baseCtx()); b.cam.frame(baseCtx({ smoke: 0 })) }
  check(a.pose.y === b.pose.y && a.pose.z === b.pose.z && a.pose.pitch === b.pose.pitch, `with no tyre smoke the close chase stance is unchanged (y=${b.pose.y.toFixed(3)} m, pitch=${b.pose.pitch.toFixed(3)})`)
}

// 13. Wide desktop monitors keep normal 16:9 chase framing; chaseDistance/chaseHeight/chasePitch tune chase views only
{
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
  const desk = makeHarness()
  for (let i = 0; i < 60; i++) desk.cam.frame(baseCtx())
  globalThis.innerWidth = 3440
  globalThis.innerHeight = 1440
  const ultrawide = makeHarness()
  for (let i = 0; i < 60; i++) ultrawide.cam.frame(baseCtx())
  check(Math.abs(ultrawide.pose.z - desk.pose.z) < 0.01 && Math.abs(ultrawide.pose.y - desk.pose.y) < 0.01,
    `wide desktop monitor (3440x1440) keeps 16:9 chase framing (dist=${(ultrawide.pose.z - 100).toFixed(2)} m vs ${(desk.pose.z - 100).toFixed(2)} m)`)
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720

  const tune = { chaseSpring: 1, chaseFov: 0, chaseDistance: 1.5, chaseHeight: 0.8, chasePitch: 5 }
  const tuned = makeHarness(undefined, tune)
  for (let i = 0; i < 60; i++) tuned.cam.frame(baseCtx())
  check(tuned.pose.z > desk.pose.z + 2.5, `chaseDistance=1.5 pulls close chase back (${(tuned.pose.z - 100).toFixed(2)} m vs ${(desk.pose.z - 100).toFixed(2)} m)`)
  check(Math.abs(tuned.pose.y - desk.pose.y - 0.8) < 0.05, `chaseHeight=0.8 raises close chase by 0.8 m (${tuned.pose.y.toFixed(2)} m vs ${desk.pose.y.toFixed(2)} m)`)
  check(tuned.pose.pitch > desk.pose.pitch + 0.07, `chasePitch=5 tilts close chase up (${tuned.pose.pitch.toFixed(3)} vs ${desk.pose.pitch.toFixed(3)})`)

  // Hood and bumper cameras ignore chaseDistance/chaseHeight/chasePitch.
  const hoodBase = makeHarness(), hoodTuned = makeHarness(undefined, tune)
  hoodBase.cam.setMode('hood'); hoodTuned.cam.setMode('hood')
  for (let i = 0; i < 60; i++) { hoodBase.cam.frame(baseCtx()); hoodTuned.cam.frame(baseCtx()) }
  check(Math.abs(hoodBase.pose.z - hoodTuned.pose.z) < 1e-4 && Math.abs(hoodBase.pose.y - hoodTuned.pose.y) < 1e-4 && Math.abs(hoodBase.pose.pitch - hoodTuned.pose.pitch) < 1e-4,
    'hood camera ignores chaseDistance, chaseHeight, and chasePitch')
}

// 14. #2017: a crash and a landing throw the eye the way its own weight takes it. It only shook, the same whichever side the
// car was hit on, and stopped dead in the frame the car did.
{
  const KMH = 0.36
  /** A car going ahead (-z) at `kmh`, and `aside` at so much (cells a second), whose speed changes by `by` (cells a second) at once, half a second in. Where the eye is from its place for that, frame by frame. */
  const crashed = (by, { kmh = 80, fps = 60, seconds = 1.5, mode = 'close', tune, told = true, reducedMotion = false, stands = () => false, aside = 0 } = {}) => {
    const run = (hit) => {
      const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, out = []
      let roll = 0
      const cam = createDriveCam({ pose, ground: () => 0, stands, lens: (_f, r) => { roll = r }, tune })
      cam.setMode(mode)
      cam.sync(0, 0, true)
      const at = [1000 - aside / 2, 7.5, 1000], vel = [aside, 0, -kmh / KMH], dt = 1 / fps, when = Math.round(fps / 2)
      for (let i = 0; i < when + seconds * fps; i++) {
        if (i === when) { for (let a = 0; a < 3; a++) vel[a] += by[a]; if (hit) cam.jolt(by) }
        for (let a = 0; a < 3; a++) at[a] += vel[a] * dt
        cam.frame(baseCtx({ dt, at: [...at], vel: [...vel], fwdSpeed: -vel[2], latSpeed: vel[0], horizSpeed: Math.hypot(vel[0], vel[2]), reducedMotion,
          place: (l) => [at[0] + l[0] - 9.5, at[1] + l[1] - 6.5, at[2] + l[2] - 22.5] }))
        out.push({ at: [pose.x, pose.y, pose.z], pitch: pose.pitch, roll, shakeM: cam.shakeM })
      }
      return out.slice(when - 2)
    }
    const a = run(told), b = run(false)
    const off = a.map((f, i) => f.at.map((v, k) => v - b[i].at[k])), far = off.map((o) => Math.hypot(...o)), most = Math.max(...far)
    const jerk = (rows) => Math.max(...rows.slice(2).map((f, i) => Math.hypot(...f.at.map((v, k) => v - 2 * rows[i + 1].at[k] + rows[i].at[k]))))
    return { a, b, off, far, most, peak: off[far.indexOf(most)], when: (far.indexOf(most) - 1) / fps, jerk: jerk(a), stiff: jerk(b) }
  }
  const stop = 80 / KMH
  const wall = crashed([0, 0, stop]), right = crashed([-60, 0, 0]), left = crashed([60, 0, 0]), behind = crashed([0, 0, -60])
  check(wall.peak[2] < -0.3 && Math.abs(wall.peak[0]) < 0.02, `into a wall at 80 km/h the eye goes on ahead, ${(-wall.peak[2]).toFixed(2)} m at the most`)
  check(right.peak[0] > 0.1 && left.peak[0] < -0.1 && Math.abs(right.peak[0] + left.peak[0]) < 1e-6, `hit from the right it goes to the right, from the left to the left (${right.peak[0].toFixed(2)} m, ${left.peak[0].toFixed(2)} m)`)
  check(behind.peak[2] > 0.1, `hit from behind it is left behind (${behind.peak[2].toFixed(2)} m)`)
  const down = crashed([0, 40, 0])
  check(down.peak[1] < -0.05 && Math.abs(down.peak[0]) + Math.abs(down.peak[2]) < 0.02, `a landing takes it down (${down.peak[1].toFixed(2)} m)`)
  check(wall.jerk < 0.6 * wall.stiff && right.jerk < 0.6 * right.stiff, `so it stops less suddenly than the car: ${wall.jerk.toFixed(2)} m a frame of it at the wall, ${wall.stiff.toFixed(2)} before`)
  const fence = crashed([0, 0, 15]), clip = crashed([0, 0, 45])
  check(fence.most < 0.08 && fence.most > 0.02 && clip.most > 2 * fence.most && wall.most > 2 * clip.most, `a fence, a clipped car and a wall are ${[fence, clip, wall].map((r) => r.most.toFixed(2)).join(', ')} m`)
  for (const r of [wall, right]) check(r.far.at(-1) < 0.002 && r.far[2 + 30] < 0.15 * r.most && r.when > 0.04 && r.when < 0.15 && r.off.every((o) => o[0] * r.peak[0] + o[2] * r.peak[2] > -1e-4), `it is furthest after ${r.when.toFixed(2)} s, all but back in half a second, and never swings past`)
  const rates = [30, 60, 120].map((fps) => crashed([-60, 0, 0], { fps })), atQuarter = rates.map((r, i) => r.far[1 + [30, 60, 120][i] * 0.2])
  check(Math.max(...atQuarter) - Math.min(...atQuarter) < 0.002, `at 30, 60 and 120 fps alike (${atQuarter.map((v) => v.toFixed(3)).join(', ')} m after a fifth of a second)`)
  check(wall.a.every((f, i) => f.shakeM >= wall.far[i] - 1e-6), 'it never goes further than the camera says it does')
  // A row of cars, a tenth of a second apart: no longer way each time.
  {
    const { cam, pose } = makeHarness()
    for (let i = 0; i < 60; i++) cam.frame(baseCtx())
    const from = pose.z
    let most = 0
    for (let i = 0; i < 90; i++) { if (i % 6 === 0 && i < 60) cam.jolt([0, 0, 120]); cam.frame(baseCtx()); most = Math.max(most, from - pose.z) }
    check(most > 0.4 && most < 0.62, `ten crashes in a second take it ${most.toFixed(2)} m, as one hard one does`)
    cam.jolt([0, 0, 120]); cam.sync(0, 0, true); cam.frame(baseCtx())
    check(Math.abs(pose.z - from) < 1e-6, 'and a car got into, or put back, starts with none of it')
  }
  // Hit from the front with a wall right behind: the eye is thrown at the car. Hit from behind, at the wall, which holds it.
  const back = (z) => z > 1000 + 62
  const kept = crashed([0, 0, -200], { kmh: 0, seconds: 1, stands: (_x, _y, z) => back(z) })
  check(kept.a.every((f) => !back(f.at[2] * 10)), 'it is never thrown into a wall behind it')
  const calm = crashed([0, 0, stop], { reducedMotion: true }), off = crashed([0, 0, stop], { tune: { chaseSpring: 1, chaseFov: 0, chaseJolt: 0 } })
  check(calm.most === 0 && off.most === 0, 'with reduced motion it does not move for it, nor with the tuner at 0')
  // The edge of a wall beside the way the eye is thrown: it does not jump past it, nor further than it says (#2033 review: 3.2 m in a frame).
  {
    const edge = { kmh: 0, seconds: 1, stands: (x, _y, z) => x >= 1003 && z >= 1031 && z < 1035 }
    // (Off the same car without it: the car is pushed along and past the wall as well.)
    const jump = (off) => Math.max(...off.slice(1).map((o, i) => Math.hypot(...o.map((v, k) => v - off[i][k]))))
    for (const by of [[-200, 0, 0], [200, 0, 0], [-200, 0, 100], [0, 0, 200]]) {
      const r = crashed(by, edge)
      check(jump(r.off) < 0.35 && r.most < 0.6 && r.a.every((f, i) => f.shakeM >= r.far[i] - 1e-3), `past the edge of a wall, pushed ${by}: ${jump(r.off).toFixed(2)} m in a frame at the most, ${r.most.toFixed(2)} m in all`)
    }
  }
  for (const much of [1, 2]) for (const by of [[0, 0, 220], [300, 0, 300]]) {
    const r = crashed(by, { tune: { chaseSpring: 1, chaseFov: 0, chaseJolt: much } })
    check(r.most > 0.5 && r.most < 0.605, `with the tuner at ${much} a crash of ${Math.hypot(...by).toFixed(0)} cells/s takes it ${r.most.toFixed(2)} m, and no further than it may`)
  }
  // Under something low the eye is close behind the car already: thrown ahead, it does not come into the car (2.25 m to its tail, 0.65 m to its roof).
  for (const by of [[0, 0, 200], [0, 0, 100], [0, 60, 200]]) {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, cam = createDriveCam({ pose, ground: () => 0, stands: (_x, y) => y >= 16 && y < 21, lens() {} })
    cam.sync(0, 0, true)
    for (let i = 0; i < 90; i++) cam.frame(baseCtx())
    const inside = () => Math.abs(pose.x * 10 - 1000) < 9.5 && Math.abs(pose.y * 10 - 7.5) < 6.5 && Math.abs(pose.z * 10 - 1000) < 22.5, was = inside()
    let into = 0
    cam.jolt(by)
    for (let i = 0; i < 60; i++) { cam.frame(baseCtx()); into += inside() ? 1 : 0 }
    check(!was && into === 0, `under a low roof, pushed ${by}: the eye stays out of the car (${into} frames in it)`)
  }
  {
    // What comes in one frame is one push, whichever is told first.
    const both = (pushes) => { const { cam, pose } = makeHarness(); for (let i = 0; i < 60; i++) cam.frame(baseCtx()); for (const by of pushes) cam.jolt(by); const z = []; for (let i = 0; i < 20; i++) { cam.frame(baseCtx()); z.push(pose.z) } return z }
    const [none, one, other] = [both([]), both([[0, 0, 200], [0, 0, -200]]), both([[0, 0, -200], [0, 0, 200]])]
    check(none.every((v, i) => Math.abs(v - one[i]) < 1e-9 && Math.abs(v - other[i]) < 1e-9), 'two equal pushes against each other in a frame are none, whichever comes first')
  }
  {
    // The tuner at 0 ends one that is under way.
    const tune = { chaseSpring: 1, chaseFov: 0, chaseJolt: 1 }, pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, cam = createDriveCam({ pose, ground: () => 0, stands: () => false, lens() {}, tune })
    cam.sync(0, 0, true)
    for (let i = 0; i < 60; i++) cam.frame(baseCtx())
    const from = pose.z
    cam.jolt([0, 0, 200]); cam.frame(baseCtx()); cam.frame(baseCtx())
    const out = from - pose.z
    tune.chaseJolt = 0; cam.frame(baseCtx())
    check(out > 0.1 && Math.abs(pose.z - from) < 1e-6, 'and the tuner put to 0 ends one that is under way')
  }
  {
    // Into another view with a jolt under way: what is left of it in the picture is told.
    for (const to of ['cinema', 'hood', 'far']) {
      const run = (hit) => {
        const { cam, pose } = makeHarness(), out = []
        cam.setMode('close'); cam.sync(0, 0, true)
        for (let i = 0; i < 60; i++) cam.frame(baseCtx())
        if (hit) cam.jolt([0, 0, 220])
        for (let i = 0; i < 4; i++) cam.frame(baseCtx())
        cam.setMode(to)
        for (let i = 0; i < 40; i++) { cam.frame(baseCtx()); out.push([pose.x, pose.y, pose.z, cam.shakeM]) }
        return out
      }
      const [hit, calm] = [run(true), run(false)], over = Math.max(...hit.map((f, i) => Math.hypot(f[0] - calm[i][0], f[1] - calm[i][1], f[2] - calm[i][2]) - f[3]))
      check(over < 0.01, `changed to ${to} with a jolt under way, the eye is ${over.toFixed(3)} m further off than it says at the most`)
    }
  }
  {
    // Slow motion slows it with the car it is thrown from, and a world that stands still holds it.
    const at = (rate, frames) => { const { cam, pose } = makeHarness(); for (let i = 0; i < 60; i++) cam.frame(baseCtx()); const from = pose.z; cam.jolt([0, 0, 120]); for (let i = 0; i < frames; i++) cam.frame(baseCtx({ dt: 1 / 60, worldDt: rate / 60 })); return from - pose.z }
    check(Math.abs(at(1, 6) - at(0.1, 60)) < 1e-6 && at(1, 6) > 0.2, `at a tenth of the speed it takes ten times as long (${at(1, 6).toFixed(3)} and ${at(0.1, 60).toFixed(3)} m)`)
    check(at(0, 30) === 0, 'and while the world stands still it does not move')
  }
  {
    // Sliding, and stopped from sliding, beside something low over the road: thrown at it, the eye is drawn back before it is there (#2033 review: 0.48 m of it went in one frame).
    for (const kmh of [40, 80, 140, 220]) for (const side of [-1, 1]) {
      let jump = 0, held = 0
      for (let along = 0; along < 90; along += 6) {
        const from = 1000 + 62 - kmh / KMH * 0.5 - along
        const r = crashed([-side * 200, 0, 0], { kmh, aside: side * 200, seconds: 0.7, stands: (x, y, z) => (side > 0 ? x >= 992 : x <= 1008) && y >= 18 && z >= from - 4 && z < from })
        // (From its seventh frame: before that it is on its way out, as fast as that goes.)
        jump = Math.max(jump, ...r.off.slice(1).map((o, i) => Math.hypot(...o.map((v, k) => v - r.off[i][k]))).slice(8))
        if (r.most < 0.4) held++
      }
      check(jump < 0.15 && held > 0 && held < 15, `past a beam at ${kmh} km/h, thrown ${side > 0 ? 'right' : 'left'} at it: ${jump.toFixed(2)} m of it goes in a frame at the most (${held} of 15 places held it back)`)
    }
  }
  {
    // Into a shot with a wall beside the way there, and the jolt ended on the way: nothing of it is left in the glide, and what is in the picture is told.
    const glide = (by, { wall = () => false, end } = {}) => {
      const tune = { chaseSpring: 1, chaseFov: 0, chaseJolt: 1 }, pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, cam = createDriveCam({ pose, ground: () => 0, stands: wall, lens() {}, tune }), out = []
      cam.sync(0, 0, true)
      for (let i = 0; i < 60; i++) cam.frame(baseCtx())
      if (by) cam.jolt(by)
      for (let i = 0; i < 4; i++) cam.frame(baseCtx())
      cam.setMode('cinema'); cam.frame(baseCtx())
      if (end === 'settle') cam.settle(); else if (end) tune.chaseJolt = 0
      for (let i = 0; i < 40; i++) { cam.frame(baseCtx()); out.push([pose.x, pose.y, pose.z, cam.shakeM]) }
      return out
    }
    const over = (a, b) => Math.max(...a.map((f, i) => Math.hypot(f[0] - b[i][0], f[1] - b[i][1], f[2] - b[i][2]) - f[3]))
    const wall = (x, _y, z) => x <= 993 && z >= 1051 && z < 1055
    for (const by of [[200, 0, 0], [-200, 0, 0], [0, 0, 220]]) check(over(glide(by, { wall }), glide(null, { wall })) < 0.01, `into a shot beside a wall, pushed ${by}, the eye is no further off than it says (${over(glide(by, { wall }), glide(null, { wall })).toFixed(3)} m)`)
    for (const end of ['settle', 'tuner']) check(over(glide([0, 0, 220], { end }), glide(null)) < 1e-6, `and ended by the ${end} on the way it is gone from the glide (${over(glide([0, 0, 220], { end }), glide(null)).toFixed(3)} m left)`)
    // Hit while a shot is on, it is not seen, nor as the view comes back.
    const back = (hit) => { const { cam, pose } = makeHarness(), out = []; cam.setMode('cinema'); cam.sync(0, 0, true); for (let i = 0; i < 30; i++) cam.frame(baseCtx()); if (hit) cam.jolt([0, 0, 220]); for (let i = 0; i < 4; i++) cam.frame(baseCtx()); cam.setMode('close'); for (let i = 0; i < 40; i++) { cam.frame(baseCtx()); out.push([pose.x, pose.y, pose.z]) } return out }
    const rnd = Math.random; Math.random = () => 0.4
    const [hit, calm] = [back(true), back(false)]; Math.random = rnd
    const off = hit.map((f, i) => Math.hypot(...f.map((v, k) => v - calm[i][k])))
    check(Math.max(off[0], ...off.slice(1).map((v, i) => v - off[i])) < 0.12, `hit in a shot and back behind the car at once, it comes in over frames (${Math.max(off[0], ...off.slice(1).map((v, i) => v - off[i])).toFixed(3)} m in one at the most)`)
  }
  const nod = crashed([0, 0, stop], { mode: 'hood' }), lean = crashed([-60, 0, 0], { mode: 'hood' })
  const pitched = Math.min(...nod.a.map((f, i) => f.pitch - nod.b[i].pitch)), rolled = Math.min(...lean.a.map((f, i) => f.roll - lean.b[i].roll))
  check(nod.most < 1e-6 && pitched < -0.02 && pitched > -0.06 && rolled < -0.005, `on the bonnet it stays put and nods (${(pitched * 180 / Math.PI).toFixed(1)} degrees), and leans to the side it is thrown to (${(rolled * 180 / Math.PI).toFixed(1)})`)
}

// 15. #2017: upright portrait (440x755) wide slide (±35° slip at 54 km/h) in valor_duelist keeps both rear corners inside the frame
// and the road ahead visible, while straight driving (0° slip) and landscape (1280x720) framing stay unchanged.
{
  const valorCtx = (slipDeg, over = {}) => {
    const slipRad = slipDeg * Math.PI / 180
    const speed = 150 // 54 km/h (150 cells/s)
    const q = [0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]
    const vel = [Math.sin(slipRad) * speed, 0, -Math.cos(slipRad) * speed]
    return baseCtx({
      at: [1000, 8.5, 1000],
      rot: q,
      front: [0, 0, -1],
      size: [48, 17, 21],
      visualBox: [0, 0, 0, 48, 17, 21],
      frontAxis: 0,
      topSpeed: 565,
      place: (l) => [1000 + (l[2] - 10.5), 8.5 + (l[1] - 8.5), 1000 - (l[0] - 24)],
      vel,
      fwdSpeed: -vel[2],
      latSpeed: vel[0],
      horizSpeed: speed,
      steer: slipDeg === 0 ? 0 : -Math.sign(slipDeg) * 0.8,
      drifting: Math.abs(slipDeg) >= 10,
      ...over,
    })
  }
  const projectPt = (pose, fovDeg, aspect, pt) => {
    const cp = Math.cos(pose.pitch), sp = Math.sin(pose.pitch)
    const fwd = [Math.sin(pose.yaw) * cp, sp, -Math.cos(pose.yaw) * cp]
    const right = [Math.cos(pose.yaw), 0, Math.sin(pose.yaw)]
    const up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]]
    const dx = pt[0] - pose.x, dy = pt[1] - pose.y, dz = pt[2] - pose.z
    const z = dx * fwd[0] + dy * fwd[1] + dz * fwd[2]
    const rx = dx * right[0] + dy * right[1] + dz * right[2]
    const ux = dx * up[0] + dy * up[1] + dz * up[2]
    const tanHalfV = Math.tan((fovDeg * Math.PI) / 360)
    return { x: rx / (z * tanHalfV * aspect), y: ux / (z * tanHalfV), z }
  }
  const runSlide = (w, h, mode, slipDeg, frames = 180, over = {}) => {
    globalThis.innerWidth = w
    globalThis.innerHeight = h
    const harn = makeHarness()
    harn.cam.setMode(mode)
    for (let i = 0; i < frames; i++) harn.cam.frame(valorCtx(slipDeg, over))
    const fov = (h > w ? 80 : 58) + harn.lens().fovAdd
    const aspect = w / h
    const rear = []
    for (const ly of [0, 17]) for (const lz of [0, 21]) {
      rear.push(projectPt(harn.pose, fov, aspect, [100 + (lz - 10.5) / 10, 0.85 + (ly - 8.5) / 10, 100 + 2.4]))
    }
    const slipRad = slipDeg * Math.PI / 180
    const roadAhead = projectPt(harn.pose, fov, aspect, [100 + Math.sin(slipRad) * 25, 0, 100 - Math.cos(slipRad) * 25])
    const roof = projectPt(harn.pose, fov, aspect, [100, 1.7, 100])
    const dist = Math.hypot(harn.pose.x - 100, harn.pose.z - 100)
    return { rear, roadAhead, roof, dist, pose: harn.pose }
  }

  // Portrait 440x755 straight driving (0° slip) and tiny lane correction (2° slip) keep baseline tight distance (~4.98 m close, ~5.69 m far).
  const portStraightClose = runSlide(440, 755, 'close', 0)
  const portStraightFar = runSlide(440, 755, 'far', 0)
  const portTinySlip = runSlide(440, 755, 'close', 2)
  check(portStraightClose.dist > 4.8 && portStraightClose.dist < 5.15, `portrait 440x755 straight close chase framing unchanged (${portStraightClose.dist.toFixed(2)} m)`)
  check(portStraightFar.dist > 5.5 && portStraightFar.dist < 5.9, `portrait 440x755 straight far chase framing unchanged (${portStraightFar.dist.toFixed(2)} m)`)
  check(Math.abs(portTinySlip.dist - portStraightClose.dist) < 0.05, `portrait 440x755 minor 2° steering leaves straight framing untouched (${portTinySlip.dist.toFixed(2)} m vs ${portStraightClose.dist.toFixed(2)} m)`)

  // Portrait 440x755 wide ±35° slides keep BOTH rear corners inside NDC [-1, 1] and road ahead visible.
  for (const mode of ['close', 'far']) {
    for (const slipDeg of [35, -35]) {
      const r = runSlide(440, 755, mode, slipDeg)
      const maxRearX = Math.max(...r.rear.map((p) => Math.abs(p.x)))
      const maxRearY = Math.max(...r.rear.map((p) => Math.abs(p.y)))
      const rearInFront = r.rear.every((p) => p.z > 0.5)
      const roadVisible = r.roadAhead.z > 5 && Math.abs(r.roadAhead.x) < 0.8 && Math.abs(r.roadAhead.y) < 0.8 && r.roadAhead.y > r.roof.y
      check(
        rearInFront && maxRearX <= 0.96 && maxRearY <= 0.98,
        `portrait 440x755 ${mode} ${slipDeg > 0 ? '+' : ''}${slipDeg}° slide keeps both rear corners in frame (maxRearX=${maxRearX.toFixed(3)}, maxRearY=${maxRearY.toFixed(3)})`,
      )
      check(
        roadVisible,
        `portrait 440x755 ${mode} ${slipDeg > 0 ? '+' : ''}${slipDeg}° slide keeps road ahead visible (road=(${r.roadAhead.x.toFixed(2)}, ${r.roadAhead.y.toFixed(2)}) above roof=${r.roof.y.toFixed(2)})`,
      )
    }
  }
  const calmSlide = runSlide(440, 755, 'close', 35, 180, { reducedMotion: true })
  const calmRearX = Math.max(...calmSlide.rear.map((p) => Math.abs(p.x)))
  check(calmSlide.rear.every((p) => p.z > 0.5) && calmRearX <= 0.96, `portrait 440x755 reduced-motion +35° slide keeps both rear corners in frame (maxRearX=${calmRearX.toFixed(3)})`)

  // Landscape 1280x720 ±35° slide keeps baseline framing unchanged (no portrait pullback).
  for (const slipDeg of [0, 35, -35]) {
    const land = runSlide(1280, 720, 'close', slipDeg)
    const wantMin = slipDeg === 0 ? 6.85 : 7.20, wantMax = slipDeg === 0 ? 7.05 : 7.42
    check(land.dist > wantMin && land.dist < wantMax, `landscape 1280x720 ${slipDeg}° slide keeps baseline distance (${land.dist.toFixed(2)} m)`)
  }

  // Smooth, rate-independent pull-out and return across 30 fps and 60 fps on 440x755.
  globalThis.innerWidth = 440
  globalThis.innerHeight = 755
  const slideAt = (fps) => {
    const harn = makeHarness()
    const dt = 1 / fps, eyes = []
    for (let i = 0; i < Math.round(fps * 3.5); i++) {
      const t = i * dt
      const enter = Math.max(0, Math.min(1, (t - 0.5) / 0.25))
      const exit = Math.max(0, Math.min(1, (t - 1.5) / 0.25))
      const slip = 35 * (enter - exit)
      harn.cam.frame(valorCtx(slip, { dt, drifting: slip > 5 }))
      eyes.push([harn.pose.x - 100, harn.pose.y, harn.pose.z - 100])
    }
    let worst = 0
    for (let i = Math.round(fps * 0.3); i < eyes.length; i++) {
      worst = Math.max(worst, Math.hypot(...eyes[i].map((v, k) => v - 2 * eyes[i - 1][k] + eyes[i - 2][k])))
    }
    return { worst, endDist: Math.hypot(eyes.at(-1)[0], eyes.at(-1)[2]), midDist: Math.hypot(eyes[Math.round(fps * 1.4)][0], eyes[Math.round(fps * 1.4)][2]) }
  }
  const s30 = slideAt(30), s60 = slideAt(60)
  check(
    s30.worst < 0.08 && s60.worst < 0.08 && Math.abs(s30.endDist - portStraightClose.dist) < 0.02 && Math.abs(s60.endDist - portStraightClose.dist) < 0.02 && Math.abs(s30.midDist - s60.midDist) < 0.08 && s30.midDist > portStraightClose.dist + 2.5,
    `portrait slide pull-out and return is smooth and rate-independent (30fps jerk=${s30.worst.toFixed(3)}m mid=${s30.midDist.toFixed(2)}m end=${s30.endDist.toFixed(2)}m, 60fps jerk=${s60.worst.toFixed(3)}m mid=${s60.midDist.toFixed(2)}m end=${s60.endDist.toFixed(2)}m)`,
  )

  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
}

// ── Post-crash dynamic occluder resolution (rear robotaxi, tall bus, fallen lamp post, #2590) ──
{
  const invRot = (q, v) => {
    const [qx, qy, qz, qw] = [-q[0], -q[1], -q[2], q[3]]
    const tx = 2 * (qy * v[2] - qz * v[1]), ty = 2 * (qz * v[0] - qx * v[2]), tz = 2 * (qx * v[1] - qy * v[0])
    return [v[0] + qw * tx + (qy * tz - qz * ty), v[1] + qw * ty + (qz * tx - qx * tz), v[2] + qw * tz + (qx * ty - qy * tx)]
  }
  /** Independent ray-vs-OBB sightline check (player rear-roof center -> camera eye, in cells). */
  const sightBlockedBy = (from, to, boxes, pad = 1.5) => {
    const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]]
    for (const b of boxes) {
      const lo = invRot(b.rot, [from[0] - b.at[0], from[1] - b.at[1], from[2] - b.at[2]])
      const ld = invRot(b.rot, d)
      let tMin = -Infinity, tMax = Infinity
      let hit = true
      for (let i = 0; i < 3; i++) {
        const h = b.half[i] + pad
        if (Math.abs(ld[i]) < 1e-12) {
          if (lo[i] < -h || lo[i] > h) { hit = false; break }
        } else {
          const t1 = (-h - lo[i]) / ld[i], t2 = (h - lo[i]) / ld[i]
          tMin = Math.max(tMin, Math.min(t1, t2))
          tMax = Math.min(tMax, Math.max(t1, t2))
          if (tMin > tMax) { hit = false; break }
        }
      }
      if (hit && tMax > 0.05 && tMin < 1.0 && tMin <= tMax) return true
    }
    return false
  }
  const runCrashScenario = (label, boxes, { stands = () => false, ceiling = false, expectNoMove = false } = {}) => {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    let active = false
    const cam = createDriveCam({
      pose,
      ground: () => 0,
      stands,
      lens() {},
      occluders(_x, _y, _z, _reach, out) {
        if (!active) return 0
        for (let i = 0; i < boxes.length; i++) {
          const dst = out[i] ??= { at: [0, 0, 0], rot: [0, 0, 0, 1], half: [0, 0, 0] }
          dst.at[0] = boxes[i].at[0]; dst.at[1] = boxes[i].at[1]; dst.at[2] = boxes[i].at[2]
          dst.rot[0] = boxes[i].rot[0]; dst.rot[1] = boxes[i].rot[1]; dst.rot[2] = boxes[i].rot[2]; dst.rot[3] = boxes[i].rot[3]
          dst.half[0] = boxes[i].half[0]; dst.half[1] = boxes[i].half[1]; dst.half[2] = boxes[i].half[2]
        }
        return boxes.length
      },
    })
    cam.sync(0, 0, true)
    for (let i = 0; i < 60; i++) cam.frame(baseCtx())
    const restPose = { ...pose }
    active = true
    const head = [1000, 7.5 + 6.5 + 5, 1000]
    const bodyTarget = [1000, 7.5 + 1.5, 1000]
    const viewBlocked = (eye) =>
      sightBlockedBy(head, eye, boxes) ||
      sightBlockedBy(bodyTarget, eye, boxes) ||
      sightBlockedBy([bodyTarget[0], bodyTarget[1] - 1.5, bodyTarget[2]], [eye[0], eye[1] - 5.5, eye[2]], boxes)
    let clearAtS = null, maxStepM = 0, prev = [pose.x, pose.y, pose.z]
    for (let f = 1; f <= 90; f++) {
      cam.frame(baseCtx())
      const stepM = Math.hypot(pose.x - prev[0], pose.y - prev[1], pose.z - prev[2])
      if (f > 1) maxStepM = Math.max(maxStepM, stepM)
      prev = [pose.x, pose.y, pose.z]
      const eyeCells = [pose.x * 10, pose.y * 10, pose.z * 10]
      const blocked = viewBlocked(eyeCells)
      const inStatic = stands(eyeCells[0], eyeCells[1], eyeCells[2])
      if (clearAtS === null && !blocked && !inStatic) clearAtS = f / 60
    }
    const endEye = [pose.x * 10, pose.y * 10, pose.z * 10]
    const stillBlocked = viewBlocked(endEye)
    const inStaticEnd = stands(endEye[0], endEye[1], endEye[2])
    if (expectNoMove) {
      const drift = Math.hypot(pose.x - restPose.x, pose.y - restPose.y, pose.z - restPose.z)
      check(drift < 0.02, `${label}: adjacent-lane traffic causes zero camera disturbance (drift=${drift.toFixed(3)} m)`)
      return
    }
    check(clearAtS !== null && clearAtS < 0.5 && !stillBlocked, `${label}: player car unobstructed in < 0.5 s (cleared at ${clearAtS === null ? 'NEVER' : clearAtS.toFixed(2) + ' s'}, endBlocked=${stillBlocked})`)
    check(maxStepM < 0.65, `${label}: resolves smoothly without snapping (maxStep=${maxStepM.toFixed(3)} m/frame)`)
    if (ceiling) check(!inStaticEnd, `${label}: stays clear of overhead static ceiling (eyeY=${pose.y.toFixed(2)} m)`)
    // After blocker leaves, camera smoothly recovers back to rest pose.
    active = false
    for (let f = 0; f < 150; f++) cam.frame(baseCtx())
    const returnErr = Math.hypot(pose.x - restPose.x, pose.y - restPose.y, pose.z - restPose.z)
    check(returnErr < 0.12, `${label}: smoothly returns to normal chase pose after blocker clears (err=${returnErr.toFixed(3)} m)`)
  }

  // 1. Robotaxi / sedan stopped 4.5 m behind player's crashed car (blocks default close chase sightline at z = 1045).
  runCrashScenario('rear robotaxi', [{ at: [1000, 10, 1045], rot: [0, 0, 0, 1], half: [10, 10, 23] }])
  // 1b. Low sedan (1.5 m roof) directly behind player's car right under the chase lens (caught by live GPU frame!).
  runCrashScenario('low rear sedan under lens', [{ at: [1000, 7.5, 1054], rot: [0, 0, 0, 1], half: [10, 7.5, 22] }])
  // 2. Tall city bus (3.2 m tall) right behind player's crashed car -> must pull in cleanly ahead of bus.
  runCrashScenario('rear city bus', [{ at: [1000, 16, 1052], rot: [0, 0, 0, 1], half: [13, 16, 26] }])
  // 3. Fallen street lamp post lying across/behind the rear of the player's car at lens height (y = 2.0 m).
  runCrashScenario('fallen lamp post', [{ at: [1000, 20, 1042], rot: [0, 0, 0, 1], half: [30, 4, 4] }])
  // 4. Rear car under a low static ceiling (y >= 3.2 m) -> cannot elevate into ceiling, pulls smoothly ahead instead.
  runCrashScenario('rear car under ceiling', [{ at: [1000, 10, 1048], rot: [0, 0, 0, 1], half: [10, 10, 23] }], {
    stands: (_x, y) => y >= 32,
    ceiling: true,
  })
  // 5. Passing traffic in adjacent lane (3.4 m right of centerline) -> must NOT disturb chase camera.
  runCrashScenario('adjacent-lane traffic', [{ at: [1034, 10, 1045], rot: [0, 0, 0, 1], half: [10, 10, 23] }], { expectNoMove: true })

  // 6. Rotated fallen lamp post (tilted diagonally at lens height behind player car).
  const q45 = [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)]
  runCrashScenario('rotated fallen pole', [{ at: [1000, 20, 1042], rot: q45, half: [30, 4, 4] }])

  // 7. Reduced-motion compliance: rear bus still clears cleanly in < 0.5 s without snapping.
  {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    let active = false
    const bus = [{ at: [1000, 16, 1052], rot: [0, 0, 0, 1], half: [13, 16, 26] }]
    const cam = createDriveCam({
      pose, ground: () => 0, stands: () => false, lens() {},
      occluders(_x, _y, _z, _r, out) {
        if (!active) return 0
        out[0] = { at: [...bus[0].at], rot: [...bus[0].rot], half: [...bus[0].half] }
        return 1
      },
    })
    cam.sync(0, 0, true)
    for (let i = 0; i < 60; i++) cam.frame(baseCtx({ reducedMotion: true }))
    active = true
    const head = [1000, 19, 1000]
    let clearAtS = null, maxStepM = 0, prev = [pose.x, pose.y, pose.z]
    for (let f = 1; f <= 90; f++) {
      cam.frame(baseCtx({ reducedMotion: true }))
      if (f > 1) maxStepM = Math.max(maxStepM, Math.hypot(pose.x - prev[0], pose.y - prev[1], pose.z - prev[2]))
      prev = [pose.x, pose.y, pose.z]
      if (clearAtS === null && !sightBlockedBy(head, [pose.x * 10, pose.y * 10, pose.z * 10], bus)) clearAtS = f / 60
    }
    check(clearAtS !== null && clearAtS < 0.5 && maxStepM < 0.65, `reduced-motion rear bus clears smoothly in < 0.5 s (cleared=${clearAtS?.toFixed(2)} s, maxStep=${maxStepM.toFixed(3)} m/frame)`)
  }

  // 8. Cinema mode cuts away cleanly when a dynamic vehicle occludes the active camera shot.
  {
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    let blocker = null
    const cam = createDriveCam({
      pose, ground: () => 0, stands: () => false, lens() {},
      occluders(_x, _y, _z, _r, out) {
        if (!blocker) return 0
        out[0] = { at: [...blocker.at], rot: [0, 0, 0, 1], half: [...blocker.half] }
        return 1
      },
    })
    cam.setMode('cinema')
    cam.sync(0, 0, true)
    cam.frame(baseCtx())
    const shotBefore = [pose.x * 10, pose.y * 10, pose.z * 10]
    // Place a tall bus halfway between the player car and the active cinema camera.
    blocker = { at: [(1000 + shotBefore[0]) * 0.5, (18 + shotBefore[1]) * 0.5, (1000 + shotBefore[2]) * 0.5], half: [16, 20, 26] }
    let cutAtS = null
    for (let f = 1; f <= 45; f++) {
      cam.frame(baseCtx())
      const distMoved = Math.hypot(pose.x * 10 - shotBefore[0], pose.y * 10 - shotBefore[1], pose.z * 10 - shotBefore[2])
      if (cutAtS === null && distMoved > 25) cutAtS = f / 60
    }
    check(cutAtS !== null && cutAtS < 0.45, `cinema mode cuts away from a dynamic vehicle blocker in < 0.45 s (cut=${cutAtS?.toFixed(2)} s)`)
  }

  // 9. Helper unit tests: L-shaped felled street lamp post splits into shaft + arm (zero phantom air),
  // tiny debris & ghosts are skipped, and street Deck OBB matches rotated bounds.
  {
    const packFace = (x, y, z, len = 1, alongZ = false) => [x | (y << 10) | (z << 20), (len & 255) | ((alongZ ? 0 : 1) << 8) | (1 << 16)]
    const faceWords = []
    // Slim 2x2 vertical shaft y = 0..82 at x=0..1, z=0..1, plus 18-cell horizontal arm at y=80..82 along +X (x=0..17).
    for (let y = 0; y < 83; y++) faceWords.push(...packFace(0, y, 0, 2, false), ...packFace(0, y, 1, 2, false))
    for (let y = 80; y < 83; y++) faceWords.push(...packFace(0, y, 0, 18, false))
    const lampPiece = {
      pos: [500, 40, 500],
      rot: [0, 0, 0, 1],
      cell: 1,
      born: { id: 7, cells: 380, low: [0, 0, 0], size: [18, 83, 2], com: [2, 40, 1], faces: new Uint32Array(faceWords) },
    }
    const out = []
    const count = appendPieceOccluders(lampPiece, out, 0)
    check(count === 2, `felled L-shaped lamp post splits into 2 tight OBBs (shaft + arm), got ${count}`)
    // Ray passing through empty air beneath the arm (x=512, y=30, z=480..520) must miss both OBBs.
    const airHit = out.slice(0, count).some((b) => rayObbHit([512, 30, 480], [512, 30, 520], b, 1.5) >= 0)
    // Ray crossing the shaft (x=499, y=30) and the mast arm (x=512, y=81) must hit.
    const shaftHit = out.slice(0, count).some((b) => rayObbHit([499, 30, 480], [499, 30, 520], b, 1.5) >= 0)
    const armHit = out.slice(0, count).some((b) => rayObbHit([512, 81, 480], [512, 81, 520], b, 1.5) >= 0)
    check(!airHit && shaftHit && armHit, `L-shaped lamp OBBs block shaft & arm without phantom air (air=${airHit}, shaft=${shaftHit}, arm=${armHit})`)

    const tiny = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 8, cells: 24, low: [0, 0, 0], size: [4, 3, 4], com: [2, 1.5, 2], faces: new Uint32Array(0) } }
    const ghost = { ...lampPiece, ghost: true }
    check(appendPieceOccluders(tiny, out, 0) === 0 && appendPieceOccluders(ghost, out, 0) === 0, 'tiny debris and ghost previews are excluded from camera occluders')

    // Deck OBB: 20x16x46 car standing with bottom center at (100, 0, 200), rotated 90 deg around Y.
    const rows = new Float32Array(16 * 4)
    for (let y = 0; y < 16; y++) rows.set([-10, 10, -23, 23], y * 4)
    const q90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
    const nDeck = appendDeckOccluder({ at: [100, 0, 200], rot: q90, rows }, out, 0)
    check(
      nDeck === 1 && Math.abs(out[0].at[1] - 8) < 1e-4 && Math.abs(out[0].half[0] - 10) < 1e-4 && Math.abs(out[0].half[2] - 23) < 1e-4,
      `deck OBB extracts exact center y=${out[0]?.at[1].toFixed(1)} and half=[${out[0]?.half.map((v) => v.toFixed(1)).join(',')}]`,
    )
  }
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('drive-cam: ok')

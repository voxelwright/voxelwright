// The stuck detector counts the world's time, not the wall's (#304, cluster c8e58faf9b). Fast, zero-GPU Node check.
//
// drive-soak seed 4 raised `player_stuck` ten times at 145 New Montgomery St: the coupe pressed on a car pinned to a
// wall, "stuck for 3.0 s", and again with S held. At about 2 frames a second on a busy iGPU the world steps at most
// 0.1 s a frame (main.ts `fallOn`), so its own clock had moved 0.68 s in that window and 0.17 s while S was held; the
// core backs such a car 2 cells in 0.25 s (living.rs `pressed_on_a_pinned_car_then_backs_off`, on the branch
// scratch/304-anomaly-repro). The detector counted the wall's seconds. Here the real recorder is run, riding a car that does not move, with W held:
//   - 4 s of the wall at 2 frames a second (0.8 s of the world): nothing is said (said before the fix).
//   - 3 s at 60 frames a second: stuck is still said, at 2.5 s.
import { createRecorder } from '../page/recorder.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const recorder = ({ kmh = 1.7, mover } = {}) => {
  const car = { id: 51, name: 'car', alive: true }
  const held = new Set(['KeyW', 'ShiftLeft'])
  const rec = createRecorder({
    build: 'unit', localRealm: null, bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: (k) => held.has(k), turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'drive', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 52932, y: 7.5, z: 67634, yaw: 0, pitch: 0 },
    fov: () => 70,
    view: () => ({ eye: [529320, 75, 676340], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: car, rider: null, things: [car], where: () => ({ at: [529323, 71.5, 676339], rot: [0, -0.93, 0, 0.36], front: [-0.74, 0, 0.67] }), telemetry: { kmh, gear: 1, rpm: 0.3, slip: 0, burnout: 0 }, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 1, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }),
    tileFails: () => 0,
    perf: () => ({ frameMs: 30, gpuMs: 120, cpuMs: 60, scale: 0.45, bodies: 3, loose: 1, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 0,
    groundAt: () => 64, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Natoma St',
    diagnostics: () => ({ mover }),
    endpointBase: null,
    storage: null,
  })
  rec.clear()
  return rec
}

// Frames as main.ts gives them: `dt` the world's step (steer.ts `stepFrameClock`, at most 0.1 s), `gap` the wall's.
const drive = (rec, fps, seconds, beforeFrame = () => {}, from = 10_000) => {
  const gap = 1000 / fps
  let now = from
  for (let t = 0; t < seconds * 1000; t += gap) {
    now += gap
    beforeFrame(now)
    rec.frame(Math.min(0.1, gap / 1000), gap, now)
  }
  return rec.anomalies.filter((a) => a.kind === 'player_stuck')
}

{
  const rec = recorder()
  const said = drive(rec, 2, 4)
  check(said.length === 0, `pressed for 4 s of the wall at 2 fps (0.8 s of the world): not stuck (${said.map((a) => a.summary).join('; ') || 'nothing said'})`)
  rec.enabled = false
}
{
  const rec = recorder()
  const said = drive(rec, 60, 3)
  check(said.length === 1 && said[0].detail.seconds >= 2.5 && said[0].detail.seconds < 3, `pressed for 3 s at 60 fps: stuck is said (${said.map((a) => a.summary).join('; ') || 'nothing said'})`)
  rec.enabled = false
}

const zeroPose = (rec) => rec.anomalies.filter((a) => a.kind === 'input_lockup' && a.detail.reason === 'zero_pose')

{
  // One unanswered step leaves the last pose and speed visible while render frames keep coming (#542).
  const sentAt = 10_000
  const mover = { ticking: true, waitMs: 0, bodies: 3, waiting: 0 }
  const rec = recorder({ kmh: 50.9, mover })
  const stuck = drive(rec, 60, 5, (now) => { mover.waitMs = now - sentAt }, sentAt)
  check(stuck.length === 0, 'a 5 s mover stall while riding at speed does not report player_stuck')
  check(zeroPose(rec).length === 0, 'a 5 s mover stall while riding at speed does not report input_lockup:zero_pose')
  rec.enabled = false
}

{
  // Requests keep getting fresh replies, but sustained input produces neither vehicle nor camera movement.
  const mover = { ticking: true, waitMs: 0, bodies: 3, waiting: 0 }
  const rec = recorder({ kmh: 0, mover })
  const stuck = drive(rec, 60, 4, () => { mover.waitMs = 16 })
  check(stuck.length === 1, 'fresh mover replies with sustained input and no movement still report player_stuck')
  check(zeroPose(rec).length === 1, 'fresh mover replies with sustained input and no movement still report input_lockup:zero_pose')
  rec.enabled = false
}

if (failures.length) {
  console.error(`stuck-clock: ${failures.length} failed`)
  process.exit(1)
}
console.log('stuck-clock: ok')

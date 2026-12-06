// A workbench shot depends on the car and its spec alone (#584): the same shot is the same picture on every host.
// Two faults this holds, both found by the Ally and this box framing the same driver's-seat shot differently and by the
// patrol's strobes being lit or dark depending on when a frame was taken:
//   1. The seat shot kept whatever lens the page had (`host.setFov` was skipped for the seat preset): a warm page
//      carried the last shot's, so the Ally's seat frame was 1.6 times zoomed (a wreck shot's 48 against the default 70).
//      Staged here on a stub host in every order and on every screen size and pixel ratio; the pose and lens must not move.
//   2. The strobes followed the clock. Every shot now pins a phase, the manifest records it, the gate reads only frames
//      pinned lit, and a manifest that does not say how its shots were pinned is a fault of the run.
// No GPU: the page's workbench controller (page/workbench.ts) on a stub host, the pure camera and strobe functions
// (page/workbench-camera.ts), the suites, and manifests built here in the old and the new form.
import assert from 'node:assert/strict'
import { createAssetWorkbench } from '../page/workbench.ts'
import { SEAT_FOV, STROBE_PHASES, lookAtCamera, presetCamera, sameCamera, strobeLights, strobeMask, strobePhase, tiltAngle } from '../page/workbench-camera.ts'
import { capturePinProblems } from '../sf/capture-pins.mjs'
import { comparePoses } from '../sf/pose-diff.mjs'
import { lightsSpec } from '../sf/gates/night-shots.mjs'
import { resolveWorkbenchSuite } from '../sf/workbench-suites.mjs'

let passed = 0
const test = async (name, fn) => { await fn(); passed++; console.log(`ok - ${name}`) }
globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(performance.now()), 0)

/** A host that records the pose and lens it was given, on a screen of the given size and pixel ratio. */
function stubHost({ width, height, dpr }) {
  globalThis.innerWidth = width; globalThis.innerHeight = height; globalThis.devicePixelRatio = dpr
  const state = { fov: 70 }
  return {
    state,
    host: {
      pieces: {}, pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
      canvas: { clientWidth: width, clientHeight: height, width: Math.round(width * dpr), height: Math.round(height * dpr) },
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 1 }),
      setHour() {}, getHour: () => 12.5, setFov: (v) => { state.fov = v }, getFov: () => state.fov,
      getEnvironment: () => 'city', setEnvironment() {}, clearStage() {}, resetTaa() {}, setWorkbenchLights() {},
    },
  }
}

const PRESETS = [
  { name: 'three-quarter', offset: [80, 24, 66], lookOffset: [0, -5, 0], fov: 41 },
  { name: 'wreck-front', offset: [360, 90, -300], lookOffset: [220, -15, 0], fov: 48 },
  { name: 'seat', offset: [-100, 8, 0], lookOffset: [60, 30, 4], fov: SEAT_FOV, seat: true },
]

/** A workbench holding a stub car whose seat view, like the page's, puts the eye in the seat and leaves the lens alone. */
async function stagedWorkbench(screen, { inside = true } = {}) {
  const { host, state } = stubHost(screen)
  const wb = createAssetWorkbench(host)
  const car = { type: 'stub', id: 'stub', variant: 0, variants: [], origin: [1000, 200, 3000], yaw: 0, boundsM: [4, 1.5, 2], inspectPieces: () => [], dispose() {} }
  wb.registerAdapter({
    type: 'stub',
    load: async () => car,
    presets: () => PRESETS,
    actions: {
      // The page's seat: the eye sits in the car and the pose is the car's, whatever the screen.
      enterSeat: async () => {
        Object.assign(host.pose, { x: 100.2, y: 20.5, z: 300.1, yaw: Math.PI / 2, pitch: -0.08 })
        return { ok: inside, inside }
      },
    },
  })
  await wb.load({ type: 'stub', url: 'stub' })
  return { wb, host, state }
}

await test('the seat shot pins its lens whatever the page had, in any order, on any screen size and pixel ratio', async () => {
  const screens = [{ width: 1280, height: 720, dpr: 1 }, { width: 1920, height: 1080, dpr: 1.5 }, { width: 853, height: 480, dpr: 2 }]
  const poses = []
  for (const screen of screens) {
    for (const before of [[], ['three-quarter'], ['wreck-front'], ['wreck-front', 'three-quarter']]) {
      const { wb, host, state } = await stagedWorkbench(screen)
      for (const name of before) await wb.setCamera(name)
      const out = await wb.stageShot({ preset: 'seat' })
      assert.equal(state.fov, SEAT_FOV, `seat lens after ${before.join(', ') || 'a fresh page'} on ${screen.width}x${screen.height}@${screen.dpr}`)
      assert.equal(out.staged.seatSettled, true)
      poses.push({ ...host.pose, fov: state.fov })
    }
  }
  for (const p of poses) assert.ok(sameCamera(p, poses[0]), `the seat pose is the same everywhere: ${JSON.stringify(p)} against ${JSON.stringify(poses[0])}`)
})

await test('a named preset is the same pose on every screen: the car and the spec, no viewport in it', async () => {
  const poses = []
  for (const screen of [{ width: 1280, height: 720, dpr: 1 }, { width: 390, height: 844, dpr: 3 }, { width: 2560, height: 1440, dpr: 2 }]) {
    const { wb, host, state } = await stagedWorkbench(screen)
    await wb.stageShot({ preset: 'three-quarter' })
    poses.push({ ...host.pose, fov: state.fov })
  }
  const want = presetCamera(PRESETS[0], [1000, 200, 3000])
  for (const p of poses) assert.ok(sameCamera(p, want), `${JSON.stringify(p)} is the preset's pose ${JSON.stringify(want)}`)
  // The pure function takes the spec and the car only.
  assert.equal(presetCamera.length, 2)
  assert.equal(lookAtCamera.length, 3)
  assert.ok(sameCamera(lookAtCamera([10, 0, 0], [0, 0, 100], 40), { x: 1, y: 0, z: 10, yaw: Math.atan2(0, -(-10)) , pitch: 0, fov: 40 }))
})

await test('a seat that is not entered fails the shot instead of photographing the chase camera', async () => {
  const { wb } = await stagedWorkbench({ width: 390, height: 844, dpr: 3 }, { inside: false })
  await assert.rejects(() => wb.stageShot({ preset: 'seat' }), /seat view was not entered/)
})

await test('the seat records where the preset puts the eye against where it settled, and a tilt makes two cameras differ', async () => {
  const { wb, host } = await stagedWorkbench({ width: 1280, height: 720, dpr: 1 })
  const out = await wb.stageShot({ preset: 'seat' })
  const want = presetCamera(PRESETS[2], [1000, 200, 3000])
  assert.ok(Math.abs(out.staged.seatEyeDelta - Math.hypot(host.pose.x - want.x, host.pose.y - want.y, host.pose.z - want.z)) < 1e-9)
  assert.ok(out.staged.seatEyeDelta > 1, 'the stub seat is not where the preset puts it, and the delta says so')
  const flat = { x: 1, y: 2, z: 3, yaw: 0.5, pitch: -0.08, fov: SEAT_FOV }
  assert.ok(sameCamera(flat, { ...flat, tilt: null }))
  assert.ok(!sameCamera(flat, { ...flat, tilt: [0, 0, 0.0087, 0.99996] }), 'the car tilted 1 degree frames the picture differently')
  assert.ok(tiltAngle([0, 0, 0, 1], [0, 0, 0, -1]) < 1e-6, 'q and -q are one tilt')
})

await test('strobe phases are masks of the patrol clock: red bits 0-1, blue 2-3, the default dark, a bad name refused', () => {
  assert.deepEqual(STROBE_PHASES, { off: 0, red: 3, blue: 12, both: 15 })
  assert.equal(strobePhase(undefined), 'off')
  assert.equal(strobeMask('blue'), 0b1100)
  assert.throws(() => strobePhase('lit'), /unknown strobe phase/)
  assert.ok(strobeLights(0b0011, 'red') && !strobeLights(0b0011, 'blue') && strobeLights(0b1100, 'blue'))
})

await test('every resolved shot of every suite pins a strobe phase; the patrol has each colour pinned lit; the lamp pairs are dark', () => {
  for (const suite of ['patrol-all', 'patrol-livery', 'richter-all']) {
    const { shots } = resolveWorkbenchSuite(suite)
    assert.ok(shots.every((s) => typeof s.strobe === 'string' && s.strobe in STROBE_PHASES), `${suite}: ${shots.filter((s) => !(s.strobe in STROBE_PHASES)).map((s) => s.name)}`)
  }
  const patrol = resolveWorkbenchSuite('patrol-all').shots
  assert.ok(patrol.some((s) => s.variant === 'patrol' && strobeLights(strobeMask(s.strobe), 'red')), 'patrol-all has a livery shot with red pinned lit')
  assert.ok(patrol.some((s) => s.variant === 'patrol' && strobeLights(strobeMask(s.strobe), 'blue')), 'patrol-all has a livery shot with blue pinned lit')
  assert.ok(patrol.some((s) => s.preset === 'seat'), 'patrol-all has the driver-seat shot the hosts are compared on')
  const lights = lightsSpec('patrol').shots
  assert.ok(lights.filter((s) => /^night-(head|tail)-/.test(s.name)).every((s) => s.strobe === 'off'))
  assert.ok(lights.some((s) => s.strobe === 'red') && lights.some((s) => s.strobe === 'blue'))
  assert.throws(() => resolveWorkbenchSuite('patrol-all').shots.map((s) => strobePhase('sometimes')), /unknown strobe phase/)
})

/** A manifest of the old form (no pins) and the new one, for the patrol. */
const shot = (name, extra = {}) => ({ name, ok: true, size: [1280, 720], ...extra })
const camera = (fov = SEAT_FOV, extra = {}) => ({ x: 100.2, y: 20.5, z: 300.1, yaw: 1.5708, pitch: -0.08, fov, viewport: [1280, 720], dpr: 1, canvas: [1280, 720], ...extra })
await test('capture pins: a manifest with no strobe phase or a seat shot with a stale lens is refused; a pinned one is not', () => {
  const old = { shots: [shot('patrol-night-front', { variant: 'patrol' }), shot('driver-seat', { preset: 'seat' })] }
  const oldProblems = capturePinProblems(old, { id: 'patrol' })
  assert.ok(oldProblems.some((p) => /patrol-night-front: no strobe phase pinned/.test(p)), oldProblems.join('; '))
  assert.ok(oldProblems.some((p) => /driver-seat: no camera pose recorded/.test(p)))
  assert.ok(oldProblems.some((p) => /no livery shot with the red strobe pinned lit/.test(p)))
  const pin = (phase, mask) => ({ strobe: { phase, mask } })
  const good = { shots: [
    shot('patrol-night-front', { variant: 'patrol', ...pin('red', 3) }), shot('patrol-night-front-blue', { variant: 'patrol', ...pin('blue', 12) }),
    shot('driver-seat', { preset: 'seat', ...pin('off', 0), camera: camera(), seatSettled: true }),
  ] }
  assert.deepEqual(capturePinProblems(good, { id: 'patrol' }), [])
  const stale = { shots: [...good.shots.slice(0, 2), shot('driver-seat', { preset: 'seat', ...pin('off', 0), camera: camera(48) })] }
  assert.match(capturePinProblems(stale, { id: 'patrol' }).join(';'), /seat lens 48, pinned 70/)
  const moving = { shots: [...good.shots.slice(0, 2), shot('driver-seat', { preset: 'seat', ...pin('off', 0), camera: camera(), seatSettled: false })] }
  assert.match(capturePinProblems(moving, { id: 'patrol' }).join(';'), /still moving/)
  // A car with no strobes needs no strobe pin, and its seat shot still needs its camera.
  assert.deepEqual(capturePinProblems({ shots: [shot('podium-white-front')] }, { id: 'suv' }), [])
  assert.match(capturePinProblems({ shots: [shot('driver-seat', { preset: 'seat' })] }, { id: 'suv' }).join(';'), /no camera pose/)
})

await test('pose diff: the same seat shot on two hosts agrees whatever the viewport; a zoomed one or a moved eye does not', () => {
  const run = (cam) => ({ shots: [shot('driver-seat', { camera: cam })] })
  const here = run(camera()), ally = run(camera(SEAT_FOV, { viewport: [1920, 1080], dpr: 1.5, canvas: [2880, 1620] }))
  const same = comparePoses(here, ally)
  assert.ok(same.ok, same.problems.join('; '))
  assert.deepEqual(same.viewports, [[1280, 720], [1920, 1080]])
  const zoomed = comparePoses(here, run(camera(48)))
  assert.ok(!zoomed.ok && /fov differs by 22/.test(zoomed.problems.join(';')))
  assert.ok(!comparePoses(here, run(camera(SEAT_FOV, { x: 100.4 }))).ok)
  const tilted = comparePoses(run(camera(SEAT_FOV, { tilt: [0, 0, 0, 1] })), run(camera(SEAT_FOV, { tilt: [0, 0, 0.0174, 0.99985] })))
  assert.ok(!tilted.ok && /tilt differs/.test(tilted.problems.join(';')), 'a car tilted 2 degrees on one host is framed differently')
  assert.ok(comparePoses(run(camera(SEAT_FOV, { tilt: [0, 0, 0, 1] })), run(camera(SEAT_FOV, { tilt: [0, 0, 0, -1] }))).ok)
  assert.ok(!comparePoses(here, { shots: [shot('driver-seat')] }).ok, 'a run that recorded no camera cannot be compared')
})

console.log(`${passed} passed`)

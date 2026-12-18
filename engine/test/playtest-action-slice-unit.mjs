// The Action Slice 1 analyzer (#1924) on made-up traces: every check catches the fault it is for, passes a clean run,
// and never passes on missing data. Node only, no GPU.
//
//   node engine/test/playtest-action-slice-unit.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createDriveCam } from '../../kits/vehicles/drive-cam.ts'
import { MOTION_BODY_LOD, MOTION_COLUMNS, MOTION_CUT, MOTION_KEYS, MOTION_SCHEMA, motionBodiesBegin, motionBodiesEnd, motionBody, motionDump, motionFrame, motionReset, motionSample, motionSim, motionStart, motionSubmitted, motionWatchMover, paceProbe } from '../page/pace-probe.ts'
import { FRONTS } from '../page/living/types.ts'
import { analyze, exitCodeOf, markdown, withColdDraws } from './playtest-action-slice-lib.mjs'
import { inPage } from './playtest-action-slice-page.mjs'
import { virtualClock } from './playtest-virtual-clock.mjs'

const SPEED = 15 // m/s

/** A clean drive: straight along x at 15 m/s, a mover tick answered every frame. `edit(row, i)` spoils it. */
function trace({ fps = 60, seconds = 8, events = [[0, 1, MOTION_BODY_LOD, 0]], edit = () => {} } = {}) {
  const rows = []
  for (let i = 0; i < Math.round(fps * seconds); i++) {
    const t = i / fps, dt = 1 / fps
    // 120 Hz steps to a frame's worth of time, as the mover takes them.
    const steps = Math.floor((i + 1) * 120 / fps) - Math.floor(i * 120 / fps)
    const row = {
      now: 1000 + t * 1000, simDt: dt, drawDt: dt, skipped: 0, worldRate: 1, paused: 0, tickTook: dt, askedS: dt, steppedS: steps / 120,
      answers: 1, answerAgeMs: 4, bodies: 3, carId: 7, drawnX: SPEED * t, drawnY: 2, drawnZ: 0, solverX: SPEED * Math.floor((i + 1) * 120 / fps) / 120, solverY: 2, solverZ: 0,
      kmh: SPEED * 3.6, frontX: 1, frontZ: 0, touches: 0, carHits: 0, eyeX: SPEED * t - 6, eyeY: 4, eyeZ: 0, yaw: 0, pitch: 0, fov: 70,
      keys: 1, taaReset: 0, cutBits: 0, indoors: 0,
      frame: i + 1, waitingS: 0, solverFrontX: 1, solverFrontZ: 0, shownSpeed: Math.round(SPEED * 3.6 / 1.609344), shownMph: 1, submitted: i + 1, gpuDone: i, gpuDoneAt: 1000 + t * 1000,
      shake: 0, room: 1, covered: 0,
    }
    edit(row, i)
    rows.push(MOTION_COLUMNS.map((c) => row[c]))
  }
  return { schema: MOTION_SCHEMA, columns: MOTION_COLUMNS, rows, events, droppedRows: 0, droppedEvents: 0, notRecorded: [] }
}

const run = (dump, extra = {}) => analyze({ dump, pageErrors: [], lateCompiles: 0, anomalies: [], ...extra })
const of = (result, id) => result.checks.find((c) => c.id === id)

test('everything the runner imports from the other checks is still there', async () => {
  // The runner needs a GPU, so CI never loads it: a moved helper (#1923 moved the play gate's address) must fail here.
  const imports = [...readFileSync(new URL('playtest-action-slice.mjs', import.meta.url), 'utf8').matchAll(/^import \{ ([^}]+) \} from '(\.[^']+)'$/gm)]
  assert.ok(imports.length >= 4)
  for (const [, names, from] of imports) {
    const module = await import(from)
    for (const name of names.split(', ')) assert.ok(name in module, `${from} exports no ${name}`)
  }
})

test('a clean interpolated drive passes every check, at 30, 48 and 60 fps', () => {
  for (const fps of [30, 48, 60]) {
    const result = run(trace({ fps }))
    assert.equal(result.verdict, 'PASS', `${fps} fps: ${JSON.stringify(result.checks.filter((c) => c.status !== 'pass'))}`)
    assert.equal(of(result, 'drive-smooth').ratio.p01, 1)
    assert.equal(of(result, 'drive-smooth').ratio.p99, 1)
  }
  assert.equal(exitCodeOf('PASS'), 0)
})

test('the uninterpolated pose at 60 fps fails: drawn speed from -0.49 to 2.00 of the true speed', () => {
  // The drawn car's steps as measured: nothing like the solver's, frame by frame, but the same on the whole.
  const ratios = [2, -0.49, 1.49, 1]
  let x = 0
  const result = run(trace({ edit: (r, i) => { if (i) x += ratios[i % 4] * SPEED / 60; r.drawnX = x } }))
  const driving = of(result, 'drive-smooth')
  assert.equal(driving.status, 'fail')
  assert.ok(driving.backward > 0)
  assert.equal(driving.ratio.p01, -0.49)
  assert.equal(driving.ratio.p99, 2)
  assert.equal(of(result, 'pose-snap').status, 'fail')
  assert.equal(result.verdict, 'FAIL')
  assert.equal(exitCodeOf(result.verdict), 1)
})

test('a slide is not a fault: the car moves across its nose and its dial reads only along it', () => {
  // Nose 45 degrees off the way it goes: the dial reads 0.71 of the speed.
  const slide = run(trace({ edit: (r) => { r.kmh *= 0.707; r.shownSpeed = Math.round(r.kmh / 1.609344); r.frontX = r.solverFrontX = 0.707; r.frontZ = r.solverFrontZ = 0.707 } }))
  assert.equal(of(slide, 'drive-smooth').status, 'pass')
  assert.equal(of(slide, 'drive-smooth').ratio.p99, 1)
  assert.equal(of(slide, 'speedometer').status, 'pass', JSON.stringify(of(slide, 'speedometer')))
})

test('one standing frame fails driving', () => {
  const result = run(trace({ edit: (r, i) => { if (i === 200) r.drawnX = SPEED * 199 / 60 } }))
  assert.equal(of(result, 'drive-smooth').status, 'fail')
  assert.equal(of(result, 'drive-smooth').standing, 1)
})

test('slow motion is told as slow motion, not as a driving jerk', () => {
  // Half speed: the car moves and the mover simulates half of what the wall says.
  const result = run(trace({ seconds: 12, edit: (r, i) => { if (i >= 360) { const x = SPEED * (360 + (i - 360) / 2) / 60; r.drawnX = r.solverX = x; r.steppedS /= 2 } } }))
  assert.equal(of(result, 'sim-rate').status, 'fail')
  assert.equal(of(result, 'drive-smooth').status, 'pass', JSON.stringify(of(result, 'drive-smooth')))
  assert.ok(of(result, 'drive-smooth').leftForSimRate > 300)
  // Each check that skipped those frames says how many beside its result, pass or not.
  const table = markdown(result).split('\n').filter((line) => line.startsWith('|'))
  for (const id of ['drive-smooth', 'pose-snap']) {
    const c = of(result, id)
    assert.ok(c.leftForSimRate > 0, id)
    assert.ok(table.some((line) => line.startsWith(`| ${c.title} |`) && line.includes(`(${c.leftForSimRate} frames skipped below the sim-rate bar)`)), table.join('\n'))
  }
})

test('slow motion at 0.75x fails, and a second of it inside a clean run is found', () => {
  assert.equal(of(run(trace({ edit: (r) => { r.steppedS *= 0.75 } })), 'sim-rate').status, 'fail')
  const patch = of(run(trace({ edit: (r, i) => { if (i >= 200 && i < 260) r.steppedS *= 0.75 } })), 'sim-rate')
  assert.equal(patch.status, 'fail')
  assert.ok(patch.worstRate < 0.8)
  // Slow motion the player asked for is not the fault.
  assert.equal(of(run(trace({ edit: (r) => { r.worldRate = 0.25; r.steppedS *= 0.25 } })), 'sim-rate').status, 'not-measured')
})

test('a 0.4 m snap with nothing touching fails; the same with a contact is reported, not failed', () => {
  const jump = (r, i) => { if (i >= 300) r.drawnX += 0.4 }
  assert.equal(of(run(trace({ edit: jump })), 'pose-snap').status, 'fail')
  const hit = of(run(trace({ edit: (r, i) => { jump(r, i); if (i === 300) r.carHits = 1 } })), 'pose-snap')
  assert.equal(hit.status, 'pass')
  assert.equal(hit.contactM.max, 0.4)
})

test('an eye jerk fails unless a contact, the runner or a key on foot explains it', () => {
  const jerk = (r, i) => { if (i >= 300) r.eyeY += 0.3 }
  assert.equal(of(run(trace({ edit: jerk })), 'eye-jerk').status, 'fail')
  assert.equal(of(run(trace({ edit: (r, i) => { jerk(r, i); if (i === 299) r.carHits = 1 } })), 'eye-jerk').status, 'pass')
  assert.equal(of(run(trace({ edit: jerk }), { marks: [{ name: 'rocket', from: 5900, to: 6500 }] }), 'eye-jerk').status, 'pass')
  const foot = (keys) => (r, i) => { jerk(r, i); r.carId = 0; if (keys && i >= 298) r.keys = 3 }
  assert.equal(of(run(trace({ edit: foot(false) })), 'eye-jerk').status, 'fail')
  assert.equal(of(run(trace({ edit: foot(true) })), 'eye-jerk').status, 'pass')
  // In a car the pilot taps its keys all the time: that excuses nothing.
  assert.equal(of(run(trace({ edit: (r, i) => { jerk(r, i); if (i >= 298) r.keys = 3 } })), 'eye-jerk').status, 'fail')
})

test('at the wheel the eye is judged against its car, and the camera\'s own account is taken off', () => {
  const eye = (edit) => of(run(trace({ edit })), 'eye-jerk')
  // The car jumps and the eye with it: the car's fault (`pose-snap` fails), counted here and not failed twice.
  const both = run(trace({ edit: (r, i) => { if (i >= 300) { r.drawnX += 0.4; r.eyeX += 0.4 } } }))
  assert.equal(of(both, 'eye-jerk').status, 'pass')
  assert.equal(of(both, 'eye-jerk').excused.carJerkedWithEye.n, 2)
  assert.equal(of(both, 'pose-snap').status, 'fail')
  // The car jumps and the eye does not: the player sees the car leap in the picture.
  assert.equal(eye((r, i) => { if (i >= 300) r.drawnX += 0.4 }).status, 'pass', 'the eye itself stood still')
  // A shake moves the eye by no more than it says.
  const shaken = (said) => (r, i) => { if (i >= 300 && i < 310) { r.eyeY += i % 2 ? 0.05 : -0.05; r.shake = said } }
  assert.equal(eye(shaken(0.05)).status, 'pass')
  assert.ok(eye(shaken(0.05)).excused.shake.n > 5)
  assert.equal(eye(shaken(0.01)).status, 'fail')
  // It comes in for a wall: told by `room`, up to half a metre a frame. The old camera's 1.94 m was clearance too.
  const comesIn = (m, said = true) => (r, i) => { if (i >= 300) { r.eyeX += m; r.eyeY = 2 + 2 * (1 - m / 6); if (said) r.room = 1 - m / 6 } }
  assert.equal(eye(comesIn(0.3)).status, 'pass')
  assert.equal(eye(comesIn(0.3)).excused.clearance.n, 2)
  assert.equal(eye(comesIn(0.3, false)).status, 'fail')
  assert.equal(eye(comesIn(1.94)).status, 'fail')
})

test('a move behind a covered screen is nobody\'s to see; the same jump in the open fails', () => {
  const moved = (covered) => trace({ edit: (r, i) => {
    r.carId = 0
    if (i >= 300) r.eyeX += 700
    if (i === 300) { r.taaReset = 1; r.cutBits = MOTION_CUT.teleport | MOTION_CUT.turn | MOTION_CUT.requested }
    r.covered = covered && i >= 280 && i < 330 ? 1 : 0
  } })
  for (const id of ['eye-jerk', 'taa-reset']) {
    assert.equal(of(run(moved(true)), id).status, 'pass', id)
    assert.equal(of(run(moved(false)), id).status, 'fail', id)
  }
  assert.equal(of(run(moved(true)), 'taa-reset').behindCover, 1)
})

test('a mover ticked for fire or its queues with nothing loose is not slow motion; a world that stands still is', () => {
  // As recorded after getting out of a car: a step and the last body asleep, 0.8 s of answers with no step, 2 s idle, a blast.
  const after = (bodies, carId = 0) => (r, i) => {
    r.carId = i < 200 ? 7 : carId
    if (i < 200 || i >= 370) return
    r.bodies = i < 250 ? bodies : 0
    r.steppedS = i === 200 ? 1 / 120 : 0
    if (i >= 250) { r.askedS = 0; r.answers = 0; r.tickTook = null }
  }
  const quiet = of(run(trace({ edit: after(1) })), 'sim-rate')
  assert.equal(quiet.status, 'pass', JSON.stringify(quiet))
  assert.ok(quiet.restingS > 0.8)
  assert.ok(quiet.windows > 100)
  // Answers with no step that go on to steps again: what was loose hung in the air.
  const hung = of(run(trace({ edit: (r, i) => { r.carId = 0; if (i >= 200 && i < 250) r.steppedS = 0 } })), 'sim-rate')
  assert.equal(hung.status, 'fail')
  assert.ok(hung.worstRate < 0.3)
  // Nobody at the wheel of a car is resting.
  assert.equal(of(run(trace({ edit: after(1, 7) })), 'sim-rate').status, 'fail')
})

test('a spurious history reset fails by name; a scene change the runner made does not', () => {
  for (const reason of ['flags', 'march.maps', 'march.under', 'requested']) {
    const c = of(run(trace({ edit: (r, i) => { if (i === 300) { r.taaReset = 1; r.cutBits = MOTION_CUT[reason] } } })), 'taa-reset')
    assert.equal(c.status, 'fail', reason)
    assert.deepEqual(c.reasons, { [reason]: 1 })
  }
  // With TAA off no reset is told, but a cut still drops the marcher's history.
  assert.equal(of(run(trace({ edit: (r, i) => { if (i === 300) r.cutBits = MOTION_CUT['march.maps'] } })), 'taa-reset').status, 'fail')
  const teleport = trace({ edit: (r, i) => { if (i === 300) { r.taaReset = 1; r.cutBits = MOTION_CUT.teleport } } })
  assert.equal(of(run(teleport), 'taa-reset').status, 'fail')
  const marks = [{ name: 'dismount', from: 5900, to: 6500, cut: true }]
  assert.equal(of(run(teleport, { marks }), 'taa-reset').status, 'pass')
  // The same window never excuses a change of the marcher's flags.
  assert.equal(of(run(trace({ edit: (r, i) => { if (i === 300) { r.taaReset = 1; r.cutBits = MOTION_CUT.flags } } }), { marks }), 'taa-reset').status, 'fail')
})

test('a level of detail or visibility that toggles back within 0.5 s fails', () => {
  const at = (...changes) => [[1000, 4, MOTION_BODY_LOD, 0], ...changes.map(([now, value]) => [now, 4, MOTION_BODY_LOD, value])]
  const flicker = of(run(trace({ events: at([3000, 1], [3300, 0]) })), 'body-flicker')
  assert.equal(flicker.status, 'fail')
  assert.equal(flicker.first[0].ms, 300)
  assert.equal(of(run(trace({ events: at([3000, -2], [3300, 0]) })), 'body-flicker').status, 'fail')
  assert.equal(of(run(trace({ events: at([3000, 1], [3900, 0]) })), 'body-flicker').status, 'pass')
  // Gone at the screen's edge and back is told, not failed; a living thing's look that goes and returns is a flicker.
  const edge = of(run(trace({ events: at([3000, -1], [3300, 0]) })), 'body-flicker')
  assert.equal(edge.status, 'pass')
  assert.equal(edge.goneAndBackAtEdge, 1)
  // So is one that peeps in over the edge and leaves by it. One gone from the picture itself is a flicker either way round.
  const peep = of(run(trace({ events: at([2000, -1], [3000, 3], [3300, -1]) })), 'body-flicker')
  assert.equal(peep.status, 'pass', JSON.stringify(peep))
  assert.equal(peep.goneAndBackAtEdge, 1)
  assert.equal(of(run(trace({ events: at([2000, -2], [3000, 3], [3300, -2]) })), 'body-flicker').status, 'fail')
  assert.equal(of(run(trace({ events: [[1000, 4, 1, 3], [3000, 4, 1, -1], [3300, 4, 1, 3]] })), 'body-flicker').status, 'fail')
})

test('a stall, a late compile and a page error each fail', () => {
  const stall = run(trace({ edit: (r, i) => { if (i >= 300) r.now += 200 } }))
  assert.equal(of(stall, 'stalls').status, 'fail')
  assert.equal(of(stall, 'stalls').gaps, 1)
  assert.equal(of(run(trace(), { anomalies: [{ kind: 'frame_stall', behindLoader: false, summary: 'x' }] }), 'stalls').status, 'fail')
  assert.equal(of(run(trace(), { anomalies: [{ kind: 'frame_stall', behindLoader: true, summary: 'boot' }] }), 'stalls').status, 'pass')
  assert.equal(of(run(trace(), { lateCompiles: 1 }), 'late-compiles').status, 'fail')
  assert.equal(of(run(trace(), { pageErrors: ['boom'] }), 'page-errors').status, 'fail')
})

test('a heading that snaps with nothing touching fails; with a contact it is reported', () => {
  const turn = (r, i) => { if (i >= 300) { r.frontX = Math.cos(0.2); r.frontZ = Math.sin(0.2) } }
  const snapped = of(run(trace({ edit: turn })), 'yaw-snap')
  assert.equal(snapped.status, 'fail')
  assert.ok(Math.abs(snapped.worstNoContact.deg - 11.459) < 0.01)
  assert.equal(of(run(trace({ edit: (r, i) => { turn(r, i); if (i === 300) r.carHits = 1 } })), 'yaw-snap').status, 'pass')
})

test('a bouncing speedometer (38, 22, 29) fails, and so does one that reads half the speed', () => {
  const bounce = of(run(trace({ edit: (r, i) => { if (i === 300) r.shownSpeed = 22; if (i === 301) r.shownSpeed = 29 } })), 'speedometer')
  assert.equal(bounce.status, 'fail')
  assert.ok(bounce.jumps >= 2)
  // Two mph up and straight back is a bounce; one mph is the dial's own rounding, and a steady climb is speeding up.
  assert.equal(of(run(trace({ edit: (r, i) => { if (i === 300) r.shownSpeed += 2 } })), 'speedometer').bounces, 1)
  assert.equal(of(run(trace({ edit: (r, i) => { if (i % 2) r.shownSpeed += 1 } })), 'speedometer').status, 'pass')
  assert.equal(of(run(trace({ edit: (r, i) => { r.shownSpeed += i >= 300 ? 2 : 0 } })), 'speedometer').status, 'pass')
  const half = of(run(trace({ edit: (r) => { r.shownSpeed = 17 } })), 'speedometer')
  assert.equal(half.status, 'fail')
  assert.equal(half.jumps, 0)
  assert.ok(half.wrongFrames > 0)
})

test('a bounce of the speedometer is told whole: where it turned, in what unit, and what touched the car about then', () => {
  const still = { touches: { withinMs: 300, most: 0, frames: 0, of: 38 }, contacts: { withinMs: 1000, carHits: 0, ploughed: null, nearestMs: null } }
  const blip = of(run(trace({ edit: (r, i) => { if (i === 300) r.shownSpeed += 2 } })), 'speedometer')
  assert.deepEqual(blip.firstBounces, [{ at: 1000 + 301 * 1000 / 60, unit: 'mph', shown: [34, 36, 36, 34], turn: { peak: 36, at: 6000 }, nearby: still, phase: null }])
  // Down past what the first move reached, and back up a mile an hour at a time before the last: the lowest is told.
  const dial = [32, 31, 30, 31, 33]
  const low = of(run(trace({ edit: (r, i) => { r.shownSpeed = dial[i - 300] ?? (i < 300 ? 34 : 33) } })), 'speedometer')
  assert.equal(low.bounces, 1)
  assert.deepEqual([low.firstBounces[0].shown, low.firstBounces[0].turn], [[34, 32, 31, 33], { low: 30, at: 1000 + 302 * 1000 / 60 }])
  const metric = of(run(trace({ edit: (r, i) => { r.shownMph = 0; r.shownSpeed = i === 300 ? 50 : 54 } })), 'speedometer')
  assert.deepEqual([metric.firstBounces[0].unit, metric.firstBounces[0].shown, metric.firstBounces[0].turn.low], ['km/h', [54, 50, 50, 54], 50])
  // The unit changed on the way: all of it in the one the dial ends in.
  const changed = of(run(trace({ edit: (r, i) => { r.shownMph = i < 301 ? 1 : 0; r.shownSpeed = i < 300 ? 34 : i === 300 ? 30 : 55 } })), 'speedometer')
  assert.deepEqual([changed.firstBounces[0].unit, changed.firstBounces[0].shown], ['km/h', [54.7, 48.3, 48.3, 55]])
  // 29 km/h is past 18 mph by less than the told tenth: the turn is where the dial got furthest, not where it rounds furthest.
  const close = of(run(trace({ edit: (r, i) => { r.shownMph = i < 301 ? 1 : 0; r.shownSpeed = i < 300 ? 15 : i === 300 ? 18 : i === 301 ? 29 : 26 } })), 'speedometer')
  assert.deepEqual(close.firstBounces[0].turn, { peak: 29, at: 1000 + 301 * 1000 / 60 })
})

test('a bounce of the speedometer tells the hull\'s contacts and the nearest strike, and the same bounces fail as before', () => {
  const bounced = (edit) => of(run(trace({ edit: (r, i) => { if (i === 300) r.shownSpeed -= 3; edit(r, i) } })), 'speedometer')
  const near = bounced((r, i) => { if (i === 290) r.touches = 2; if (i === 310) r.touches = 5; if (i === 340 || i === 250) r.touches = 9 })
  assert.equal(near.status, 'fail')
  assert.deepEqual(near.firstBounces[0].nearby.touches, { withinMs: 300, most: 5, frames: 2, of: 38 })
  // A strike 0.5 s before excuses nothing, and is told; so are cells cut through 0.4 s after.
  const struck = bounced((r, i) => { if (i === 270) r.carHits = 2; if (i === 325) r.ploughed = 40 })
  assert.equal(struck.status, 'fail')
  assert.deepEqual(struck.firstBounces[0].nearby.contacts, { withinMs: 1000, carHits: 2, ploughed: 40, nearestMs: 400 })
  // Within 300 ms of a strike the dial is excused, as it was.
  assert.equal(bounced((r, i) => { if (i === 290) r.carHits = 1 }).bounces, 0)
  // Another car got into between the two moves: still counted, as it was, but told as two cars, with what touched either.
  const swapped = of(run(trace({ edit: (r, i) => { r.carId = i < 302 ? 1 : 2; r.shownSpeed = i < 300 ? 10 : i < 302 ? 15 : i === 302 ? 45 : 42; r.touches = i === 300 ? 4 : 0 } })), 'speedometer')
  assert.equal(swapped.bounces, 1)
  assert.deepEqual([swapped.firstBounces[0].cars, swapped.firstBounces[0].shown, swapped.firstBounces[0].nearby.touches.most], [[1, 2], [10, 15, 45, 42], 4])
  assert.equal(struck.firstBounces[0].cars, undefined)
  // The report a person reads has it.
  assert.match(markdown(run(trace({ edit: (r, i) => { if (i === 300) r.shownSpeed -= 3 } }))), /"low": 31/)
})

/** A drift: the car goes round a bend, its nose turning 65 degrees in a second while it travels 45 degrees off it. */
function drift(spoil = () => {}) {
  let x = 0, z = 0, last = 0
  return trace({ edit: (r, i) => {
    const nose = (Math.min(Math.max(i - 200, 0), 60) / 60) * 65 * Math.PI / 180, way = nose + Math.PI / 4
    const stepped = Math.floor((i + 1) * 120 / 60) / 120
    const d = SPEED * (stepped - last)
    last = stepped
    x += d * Math.cos(way); z += d * Math.sin(way)
    Object.assign(r, { solverX: x, solverZ: z, drawnX: x, drawnZ: z, frontX: Math.cos(nose), frontZ: Math.sin(nose), solverFrontX: Math.cos(nose), solverFrontZ: Math.sin(nose), eyeX: x - 6, eyeZ: z })
    r.kmh = SPEED * 3.6 * Math.SQRT1_2
    r.shownSpeed = Math.round(r.kmh / 1.609344)
    spoil(r, i)
  } })
}

test('a dial that reads right through a drift of 65 degrees passes; one that reads wrong through it fails', () => {
  const right = of(run(drift()), 'speedometer')
  assert.equal(right.wrongFrames, 0, JSON.stringify(right.firstWrong))
  assert.equal(right.status, 'pass', JSON.stringify(right))
  // The drawn nose runs 15 degrees ahead of the solver's: the dial is read with the solver's.
  const ahead = of(run(drift((r) => { const nose = Math.atan2(r.solverFrontZ, r.solverFrontX) + 15 * Math.PI / 180; r.frontX = Math.cos(nose); r.frontZ = Math.sin(nose) })), 'speedometer')
  assert.equal(ahead.wrongFrames, 0, JSON.stringify(ahead.firstWrong))
  // Stuck at what it read going straight at full speed, and reading half of it.
  for (const shown of [SPEED * 3.6, SPEED * 3.6 * Math.SQRT1_2 / 2]) {
    const wrong = of(run(drift((r, i) => { if (i >= 200 && i < 260) r.shownSpeed = Math.round(shown / 1.609344) })), 'speedometer')
    assert.equal(wrong.status, 'fail')
    assert.ok(wrong.wrongFrames > 0)
  }
  // One solver position missing takes its own two steps out, not every window that spans it.
  const dip = (hole) => of(run(trace({ edit: (r, i) => { if (i >= 200 && i < 215) r.shownSpeed = 25 - Math.min(i - 200, 214 - i); if (hole && i === 207) r.solverX = null } })), 'speedometer')
  assert.ok(dip(false).wrongFrames > 0)
  assert.ok(dip(true).wrongFrames >= dip(false).wrongFrames - 2, `${dip(true).wrongFrames} of ${dip(false).wrongFrames}`)
})

test('frames the GPU finishes in bunches fail', () => {
  const bunched = of(run(trace({ edit: (r, i) => { r.gpuDone = i - (i % 3); r.gpuDoneAt = 1000 + (i - (i % 3)) * 1000 / 60 } })), 'frames-reached')
  assert.equal(bunched.status, 'fail')
  assert.ok(bunched.share < 0.4)
})

test('cells the ridden car cut through are a contact; a trace without the reading tells strikes alone', () => {
  const jump = (r, i) => { if (i >= 300) r.drawnX += 0.4 }
  const at = (ploughed, carId = 7) => (r, i) => { jump(r, i); if (i === 300) { r.ploughed = ploughed; r.carId = carId } }
  assert.equal(of(run(trace({ edit: at(0) })), 'pose-snap').status, 'fail')
  const cut = run(trace({ edit: at(12) }))
  assert.equal(of(cut, 'pose-snap').status, 'pass')
  assert.equal(cut.numbers.ploughFrames, 1)
  assert.equal(cut.numbers.contacts, 0)
  // What one car cut excuses nothing of the next one's.
  const changed = (ploughed) => trace({ edit: (r, i) => { if (i >= 300) r.carId = 8; if (i === 299) r.ploughed = ploughed; if (i >= 315) r.drawnX += 0.4 } })
  assert.equal(of(run(changed(0)), 'pose-snap').status, 'fail')
  assert.equal(of(run(changed(12)), 'pose-snap').status, 'fail')
  const old = trace({ edit: jump })
  const column = old.columns.indexOf('ploughed')
  old.columns = old.columns.filter((_, i) => i !== column)
  old.rows = old.rows.map((row) => row.filter((_, i) => i !== column))
  assert.equal(of(run(old), 'pose-snap').status, 'fail')
  assert.equal(of(run(old), 'coverage').status, 'pass')
  assert.equal(of(run(old), 'sim-rate').slowAnswers, 0)
})

test('a slow step is told with its stages: laps rounded, the counts that are 0 left out', () => {
  const stages = { ordersMs: 0.04, stepWasmMs: 164.96, grownBytes: 65536, sectorBuilds: 12, work: { substeps: 4, coldSectors: 0, syncCells: 716800 } }
  const [told] = of(run({ ...trace(), slowAnswers: [{ at: 1500, kind: 'tick', ms: 165.4, queueWaitMs: 0, waitHereMs: 0, supportMs: 0, stages }] }), 'sim-rate').slowest
  assert.deepEqual(told.stages, { ordersMs: 0, stepWasmMs: 165, grownBytes: 65536, sectorBuilds: 12, work: { substeps: 4, syncCells: 716800 } })
})

test('the slowest mover answers are told with where their time went', () => {
  const answer = (at, extra) => ({ at, kind: 'tick', ms: 5, queueWaitMs: 1, waitHereMs: 0, supportMs: 0, ...extra })
  const slowAnswers = [
    answer(1500, { kind: 'blast', ms: 180, supportMs: 20 }),
    answer(2000, { ms: 917, waitHereMs: 900, waitedMs: 920 }),
    answer(2500, { ms: 160, queueWaitMs: 2, supportMs: 140 }),
    answer(3000, { queueWaitMs: 300, waitedMs: 310 }),
    answer(3500, { waitedMs: 250 }),
    answer(4000, { silent: { kind: 'orders', ms: 400 } }),
    answer(4500, { silent: { kind: 'orders', ms: 534.52, readyMs: 0.01, waitHereMs: 533.04, supportMs: 0, bayJumpCells: 7750, keys: ['drive'] } }),
    answer(5000, { silent: { kind: 'orders', ms: 130, readyMs: 0, waitHereMs: 0, supportMs: 120, keys: ['structuralBrickCheck'] } }),
  ]
  const result = run({ ...trace(), slowAnswers })
  const rate = of(result, 'sim-rate')
  assert.equal(rate.slowAnswers, 8)
  assert.deepEqual(rate.slowest.map((s) => [s.most, s.at]), [['await here', 2000], ['orders (no answer): await here', 4500], ['orders (no answer)', 4000], ['queued', 3000], ['elsewhere', 3500], ['blast', 1500], ['support', 2500], ['orders (no answer): support', 5000]])
  assert.deepEqual(rate.slowest[1].silent, { kind: 'orders', ms: 534.5, readyMs: 0, waitHereMs: 533, bayJumpCells: 7750, supportMs: 0, keys: ['drive'] })
  assert.equal(rate.status, 'pass')
  assert.match(markdown(result), /## Slowest mover answers \(8 slow\)[\s\S]*await here/)
})

test('a mover that stops answering fails, though no answered tick says so', () => {
  // The last two seconds: no answer, the tick still out, bodies awake.
  const result = run(trace({ edit: (r, i) => { if (i >= 360) { r.answers = 0; r.askedS = 0; r.steppedS = 0; r.waitingS = (i - 359) / 60 } } }))
  assert.equal(of(result, 'sim-rate').status, 'fail')
  assert.ok(of(result, 'sim-rate').longestWaitS > 1.9)
})

test('a snap on a frame with no mover answer fails too', () => {
  const result = run(trace({ edit: (r, i) => { if (i % 2) r.answers = 0; if (i >= 301) r.drawnZ += 0.4 } }))
  assert.equal(of(result, 'pose-snap').status, 'fail')
})

test('a trace with holes is not a pass', () => {
  const deaf = run(trace({ edit: (r) => { r.solverFrontX = null; r.carHits = null } }))
  assert.equal(deaf.verdict, 'INCOMPLETE')
  assert.deepEqual(Object.keys(of(deaf, 'coverage').missing), ['carHits', 'solverFrontX'])
  assert.equal(run(trace({ edit: (r, i) => { if (i === 100) r.eyeX = null } })).verdict, 'INCOMPLETE')
  // The drive pose is awaited for a few frames after getting in.
  assert.equal(run(trace({ edit: (r, i) => { if (i < 3) r.solverX = null } })).verdict, 'PASS')
})

test('the bounds are judged before rounding', () => {
  const slow = run(trace({ edit: (r) => { r.drawnX *= 0.7996 } }))
  assert.equal(of(slow, 'drive-smooth').ratio.p01, 0.8)
  assert.equal(of(slow, 'drive-smooth').status, 'fail')
})

test('a clean drive alone is not the slice: each part asked for has to have happened', () => {
  const phases = [{ name: 'cruise', from: 1000, to: 4000 }, { name: 'crash', from: 4000, to: 7000 }]
  const did = { mount: 'F', dismount: 'F', rockets: { fired: ['car', 'car', 'wall'] }, blasts: 3 }
  const hit = { edit: (r, i) => { if (i === 300) r.carHits = 1 } }
  assert.equal(of(run(trace(hit), { phases, did }), 'slice-played').status, 'pass')
  for (const [change, why] of [[{ mount: 'engine' }, /F did not get in/], [{ rockets: { fired: ['street', 'street', 'street'] } }, /nothing|aim/], [{ blasts: 0 }, /blasts/]]) {
    const c = of(run(trace(hit), { phases, did: { ...did, ...change } }), 'slice-played')
    assert.equal(c.status, 'not-measured')
    assert.match(c.why, why)
  }
  assert.match(of(run(trace(), { phases, did }), 'slice-played').why, /nothing was hit/)
  // Where the tools are told, both explosives have to have fired.
  const tools = (...names) => of(run(trace(hit), { phases, did: { ...did, rockets: { ...did.rockets, tools: names } } }), 'slice-played')
  assert.equal(tools('Rocket', 'Rocket', 'Big charge').status, 'pass')
  assert.match(tools('Big charge', 'Big charge', 'Big charge').why, /no shot of the Rocket/)
  assert.match(tools('Rocket', 'Rocket', 'Rocket').why, /no shot of the Big charge/)
  // A shot that set nothing off is no shot of its tool.
  const landed = (...went) => of(run(trace(hit), { phases, did: { ...did, rockets: { ...did.rockets, tools: ['Rocket', 'Rocket', 'Big charge', 'Big charge'], landed: went } } }), 'slice-played')
  assert.equal(landed(true, false, false, true).status, 'pass')
  assert.match(landed(true, true, false, false).why, /no shot of the Big charge went off/)
  assert.match(landed(false, false, true, true).why, /no shot of the Rocket went off/)
  // A count that could not be read is no proof of a blast.
  assert.match(landed(true, true, null, null).why, /no shot of the Big charge went off/)
  const out = trace({ edit: (r, i) => { hit.edit(r, i); if (i >= 100 && i < 150) r.carId = 0 } })
  assert.match(of(run(out, { phases, did }), 'slice-played').why, /not at the wheel through cruise/)
})

/** The page's recorder on foot beside one rigid body: a tick a frame, each answered before the next goes out.
 *  `answer(i, dt)` is what the core says of the tick asked at frame i. */
function onFoot(fps, answer, { seconds = 4, bodies = 1 } = {}) {
  motionStart({ on: true, frames: 2000 })
  motionReset()
  const dt = 1 / fps
  for (let i = 0; i < Math.round(fps * seconds); i++) {
    const now = 5000 + i * dt * 1000
    if (i) { const a = answer(i - 1, dt); paceProbe.noteMoverStep(a.steps, 1, a.steppedSeconds, a.simDt) }
    motionSim(now, dt, false, false, i > 0, i + 1)
    const frame = (at) => motionFrame({ now: at, simDt: dt, drawDt: dt, worldRate: 1, paused: false, bodies, eye: [0, 0, 0], yaw: 0, pitch: 0, tanHalf: 0.7, keys: 0, taaReset: false, cutBits: 0, indoors: false, car: null, struck: null })
    frame(now)
    // A frame drawn while the tick is still out.
    frame(now + dt * 500)
  }
  const dump = motionDump()
  motionReset()
  const sum = (name) => dump.rows.reduce((s, r) => s + (r[MOTION_COLUMNS.indexOf(name)] ?? 0), 0)
  return { check: of(run(dump), 'sim-rate'), rate: sum('steppedS') / sum('askedS') }
}
const asleep = (_, dt) => ({ steps: 0, simDt: 0, steppedSeconds: dt })
/** Awake bodies: whole 120 Hz steps out of what is owed, at most `most` a tick, the rest dropped. */
function awake(most = 12) {
  let owed = 0
  return (_, dt) => {
    const was = owed
    owed += dt
    const steps = Math.min(most, Math.floor(owed * 120 + 1e-6))
    owed = steps === most ? 0 : owed - steps / 120
    return { steps, simDt: Math.max(0, steps / 120 + owed - was), steppedSeconds: dt }
  }
}

test('every rigid body asleep while fire and projectiles run is not slow motion', () => {
  for (const fps of [20, 30, 60]) {
    const { check, rate } = onFoot(fps, asleep)
    assert.equal(check.status, 'pass', `${fps} fps: ${JSON.stringify(check)}`)
    assert.ok(Math.abs(rate - 1) < 0.01, `${fps} fps: ${rate}`)
  }
})

test('short ticks with no step yet are counted once, when the step comes', () => {
  const { check, rate } = onFoot(250, awake())
  assert.equal(check.status, 'pass', JSON.stringify(check))
  assert.ok(Math.abs(rate - 1) < 0.01, String(rate))
})

test('awake bodies held at the step cap still read as slow motion', () => {
  const { check, rate } = onFoot(30, awake(3))
  assert.equal(check.status, 'fail', JSON.stringify(check))
  assert.ok(Math.abs(rate - 0.75) < 0.01, String(rate))
})

test('a sleeping world held at the world cap still reads as slow motion', () => {
  // Ticks 200 ms apart, of which the core advances 100 ms.
  const { check, rate } = onFoot(5, () => ({ steps: 0, simDt: 0, steppedSeconds: 0.1 }))
  assert.equal(check.status, 'fail', JSON.stringify(check))
  assert.ok(Math.abs(rate - 0.5) < 0.01, String(rate))
})

test('fire or water with nothing loose is judged: on time passes, held at the world cap fails', () => {
  const onTime = onFoot(30, asleep, { bodies: 0 }).check
  assert.equal(onTime.status, 'pass', JSON.stringify(onTime))
  assert.ok(onTime.windows > 0)
  const held = onFoot(5, () => ({ steps: 0, simDt: 0, steppedSeconds: 0.1 }), { bodies: 0 }).check
  assert.equal(held.status, 'fail', JSON.stringify(held))
})

// Known gap (#1924): the tick in which the last awake body falls asleep answers with only the steps run until then,
// and nothing in the answer tells that apart from the step cap. It needs the core to say so.
test('the tick in which the last body falls asleep is not slow motion', { todo: 'needs an export from the core' }, () => {
  for (const fps of [20, 30]) {
    const before = awake()
    const { check } = onFoot(fps, (i, dt) => (i < fps * 2 ? before(i, dt) : i === fps * 2 ? { steps: 1, simDt: 1 / 120, steppedSeconds: dt } : asleep(i, dt)))
    assert.equal(check.status, 'pass', `${fps} fps: worst ${check.worstRate}`)
  }
})

test('a tick the watchdog\'s clock is restarted on is still the same tick', () => {
  motionStart({ on: true, frames: 1000 })
  motionReset()
  const frame = (now) => motionFrame({ now, simDt: 1 / 60, drawDt: 1 / 60, worldRate: 1, paused: false, bodies: 1, eye: [0, 0, 0], yaw: 0, pitch: 0, tanHalf: 0.7, keys: 0, taaReset: false, cutBits: 0, indoors: false, car: null, struck: null })
  motionSim(100, 1 / 60, false, false, true, 1)
  frame(100)
  paceProbe.noteMoverStep(2, 1)
  motionSim(200, 1 / 60, false, false, true, 2)
  frame(200)
  // A queued blast answers while the tick is out: the bridge refreshes `tickSentAt`, not the tick.
  motionSim(260, 1 / 60, false, false, true, 3)
  frame(260)
  motionSim(300, 1 / 60, false, false, true, 3)
  frame(300)
  paceProbe.noteMoverStep(12, 1)
  motionSim(350, 1 / 60, false, false, true, 4)
  frame(350)
  const rows = motionDump().rows, col = (i, name) => rows[i][MOTION_COLUMNS.indexOf(name)]
  assert.equal(col(3, 'waitingS'), 0.1)
  // The tick sent at 200 covered the 100 ms before it.
  assert.equal(col(4, 'askedS'), 0.1)
})

test('the probe hears the mover: slow answers with how long the step was out, and the ridden car\'s cuts', () => {
  motionStart({ on: true, frames: 1000 })
  motionReset()
  const heard = []
  const worker = () => ({ addEventListener: (_, fn) => heard.push(fn) })
  const first = worker(), second = worker()
  motionWatchMover(first)
  motionWatchMover(first)
  assert.equal(heard.length, 1, 'a worker is listened to once')
  motionWatchMover(second)
  assert.equal(heard.length, 2, 'and the one hired after it')
  const quick = { kind: 'tick', ms: 4, queueWaitMs: 0, readyMs: 0, waitHereMs: 0, supportMs: 0 }
  const car = { id: 7, drawn: [0, 0, 0], solver: [0, 0, 0], front: [1, 0, 0], solverFront: [1, 0, 0], kmh: 0, touches: 0, shownSpeed: 0, shownMph: false }
  const frame = (now, at) => motionFrame({ now, simDt: 1 / 60, drawDt: 1 / 60, worldRate: 1, paused: false, bodies: 1, eye: [0, 0, 0], yaw: 0, pitch: 0, tanHalf: 0.7, keys: 0, taaReset: false, cutBits: 0, indoors: false, car: at, struck: null })
  const sent = performance.now() - 500
  // (The tick's own time may be before the process began; the watchdog's clock that marks it new may not.)
  motionSim(sent, 1 / 60, false, false, true, 12_345)
  heard[1]({ data: { timing: quick, ploughed: [[7, 3], [8, 40]] } })
  heard[1]({ data: { timing: { ...quick, kind: 'blast', ms: 90 } } })
  const silent = { kind: 'orders', ms: 534, readyMs: 0, waitHereMs: 533, supportMs: 0, bayJumpCells: 7750, keys: ['edit'] }
  heard[1]({ data: { step: true, timing: { ...quick, silent }, ploughed: [[7, 2]] } })
  heard[1]({ data: { wasmOnly: 1 } })
  frame(sent + 500, car)
  frame(sent + 516, car)
  const dump = motionDump(), column = dump.columns.indexOf('ploughed')
  assert.deepEqual(dump.rows.map((row) => row[column]), [5, 0])
  assert.deepEqual(dump.slowAnswers.map((a) => a.kind), ['blast', 'tick'])
  assert.equal(dump.slowAnswers[0].waitedMs, undefined)
  assert.ok(dump.slowAnswers[1].waitedMs >= 500)
  assert.deepEqual(dump.slowAnswers[1].silent, silent, 'a slow ask that answered nothing keeps what it waited for')
  motionReset()
  assert.equal(motionDump().slowAnswers.length, 0)
  // An answer about the world before it was put back is not heard, as the bridge does not hear it.
  motionWatchMover(second, () => 2)
  heard[1]({ data: { age: 1, timing: { ...quick, ms: 90 }, ploughed: [[7, 3]] } })
  heard[1]({ data: { age: 2, timing: { ...quick, kind: 'blast', ms: 90 }, ploughed: [[7, 1]] } })
  frame(sent + 532, car)
  assert.deepEqual(motionDump().slowAnswers.map((a) => a.kind), ['blast'])
  assert.equal(motionDump().rows.at(-1)[column], 1)
})

test('what an excuse is given for is all it excuses', () => {
  // The car and the eye jump a metre together while the solver stands still: slower than `pose-snap` judges.
  const still = (jumps) => (r, i) => {
    if (i < 300) return
    Object.assign(r, { drawnX: 75, eyeX: 69, solverX: 75, kmh: 0, shownSpeed: 0 })
    if (i >= 400) { r.drawnY += 1; r.eyeY += 1; if (jumps) r.solverY += 1 }
  }
  const carried = of(run(trace({ edit: still(false) })), 'eye-jerk')
  assert.deepEqual([carried.status, carried.worst?.withCar], ['fail', true])
  const moved = (edit) => of(run(trace({ edit })), 'eye-jerk')
  assert.equal(moved(still(true)).excused.carJerkedWithEye.n > 0, true)
  // Clearance brings the eye in towards the car, at most half a metre: not aside, and not further.
  const step = (x, z, room) => (r, i) => { if (i >= 300) { r.eyeX += x; r.eyeZ += z; r.room = room } }
  assert.equal(moved(step(0.4, 0, 0.92)).status, 'pass', JSON.stringify(moved(step(0.4, 0, 0.92))))
  assert.equal(moved(step(0, 0.4, 0.92)).status, 'fail')
  assert.equal(moved(step(0.56, 0, 0.9)).status, 'fail')
  // With no change of room there is nothing to excuse.
  assert.equal(moved(step(0.08, 0.09, 1)).status, 'fail')
  // Swinging steadily round a car at 300 degrees a second is no jerk; 5 degrees more in one frame of it is.
  const swing = (more) => of(run(trace({ fps: 30, seconds: 10, edit: (r, i) => { const a = (i * 10 + (i >= 200 ? more : 0)) * Math.PI / 180; r.eyeX = r.drawnX + 5 * Math.cos(a); r.eyeZ = 5 * Math.sin(a) } })), 'eye-jerk')
  assert.equal(swing(0).status, 'pass', JSON.stringify(swing(0)))
  assert.equal(swing(5).status, 'fail')
  // In and out again by 0.15 m in the middle of a swing: straight on, the turn back looks like no turn at all.
  const radii = { 199: 4.925, 200: 4.85, 201: 4.925 }
  const dip = of(run(trace({ fps: 30, seconds: 10, edit: (r, i) => { const a = i * Math.PI / 18, out = radii[i] ?? 5; r.eyeX = r.drawnX + out * Math.cos(a); r.eyeZ = out * Math.sin(a) } })), 'eye-jerk')
  assert.equal(dip.status, 'fail', JSON.stringify(dip))
  // A car gone from the picture and back is a flicker whatever it comes back as.
  const seen = (...values) => of(run(trace({ events: values.map((v, i) => [3000 + i * 20, -9, MOTION_BODY_LOD, v]) })), 'body-flicker').status
  assert.deepEqual([seen(0, -2, 1), seen(0, -2, 0), seen(0, -1, 1), seen(0, 1)], ['fail', 'fail', 'pass', 'pass'])
  // A long tick mostly lost is slow motion, though all comes to rest with the next.
  const lost = (gone, asked, stepped) => of(run(trace({ edit: (r, i) => { r.carId = 0; if (i === 300) { r.askedS = asked; r.steppedS = stepped } if (i >= gone) r.bodies = 0; if (i > 300) r.steppedS = 0 } })), 'sim-rate').status
  assert.equal(lost(301, 0.1, 0.025), 'fail')
  // One that ends with nothing left had no more to step.
  assert.equal(lost(300, 0.05, 1 / 120), 'pass')
})

/**
 * A respawn as it was measured (#1924): the screen goes black, the camera is cut across the city, and the mover waits
 * half a second for the new place's tiles. `lifts` is the frame the cover lifts at, `waits` the first and last of the
 * wait, after which one tick of all that time is answered with the most the mover takes (0.1 s).
 */
function respawn({ lifts = 420, waits = [320, 350], covered = true, teleport = true } = {}) {
  return trace({ seconds: 12, edit: (r, i) => {
    r.carId = 0
    r.covered = covered && i >= 280 && i < lifts ? 1 : 0
    if (teleport && i === 300) { r.cutBits = MOTION_CUT.teleport; r.taaReset = 1 }
    if (i >= waits[0] && i < waits[1]) { r.answers = 0; r.askedS = 0; r.steppedS = 0; r.waitingS = (i - waits[0] + 1) / 60 }
    if (i === waits[1]) { r.askedS = (waits[1] - waits[0] + 1) / 60; r.steppedS = 0.1 }
  } })
}

test('a wait behind the cover of a respawn is not slow motion, and is told', () => {
  const rate = of(run(respawn()), 'sim-rate')
  assert.equal(rate.status, 'pass', JSON.stringify(rate))
  assert.equal(rate.worstRate, 1)
  assert.equal(rate.longestWaitS, 0)
  assert.deepEqual({ rows: rate.coveredMove.rows, longestWaitS: rate.coveredMove.longestWaitS }, { rows: 140, longestWaitS: 0.5 })
  // The same wait in the open, and behind a cover that moved nobody, is a world that stood still.
  for (const open of [{ covered: false }, { teleport: false }]) {
    const seen = of(run(respawn(open)), 'sim-rate')
    assert.equal(seen.status, 'fail', JSON.stringify(open))
    assert.ok(seen.longestWaitS >= 0.5)
    assert.equal(seen.coveredMove, undefined)
  }
})

test('a wait or a slow stretch that goes on after the cover lifts still fails', () => {
  // The cover lifts 0.3 s into the wait.
  const late = of(run(respawn({ lifts: 338 })), 'sim-rate')
  assert.equal(late.status, 'fail', JSON.stringify(late))
  assert.ok(late.silentAt !== undefined && late.longestWaitS >= 0.5)
  // It lifts while the mover is still short of the wall, under the silent bound: the rate tells it.
  const short = of(run(respawn({ lifts: 345, waits: [340, 352] })), 'sim-rate')
  assert.equal(short.status, 'fail', JSON.stringify(short))
  assert.equal(short.silentAt, undefined)
  assert.ok(short.worstRate < 0.98)
  // And slow motion after the respawn is as slow as ever.
  const after = respawn()
  const at = MOTION_COLUMNS.indexOf('steppedS')
  for (const [i, row] of after.rows.entries()) if (i >= 500) row[at] *= 0.75
  assert.equal(of(run(after), 'sim-rate').status, 'fail')
  // Nor is the last 0.8 s of play after the cover lifts, at half speed, too short to be judged.
  const last = respawn({ lifts: 672 })
  for (const [i, row] of last.rows.entries()) if (i >= 672) row[at] *= 0.5
  const seen = of(run(last), 'sim-rate')
  assert.equal(seen.status, 'fail', JSON.stringify(seen))
  assert.equal(seen.silentAt, undefined)
  assert.equal(of(run(respawn({ lifts: 672 })), 'sim-rate').status, 'pass')
})

test('what the runner\'s own reading stalls after play is no stall of play', () => {
  const dump = trace()
  const endMs = dump.rows.at(-1)[MOTION_COLUMNS.indexOf('now')]
  // Two frames drawn after the end, a third of a second apart, and the recorder's word for it.
  for (const after of [333, 660]) dump.rows.push(dump.rows.at(-1).with(MOTION_COLUMNS.indexOf('now'), endMs + after))
  const stall = (atMs, gapMs = 267) => ({ kind: 'frame_stall', behindLoader: false, summary: `Frame stall ${gapMs} ms`, atMs, detail: { gapMs } })
  const stalls = (extra) => of(run(dump, extra), 'stalls')
  assert.equal(stalls({ endMs, anomalies: [stall(endMs + 400)] }).status, 'pass')
  assert.equal(stalls({ endMs, anomalies: [stall(endMs + 400)] }).frames, dump.rows.length - 2)
  assert.equal(stalls({ anomalies: [stall(endMs + 400)] }).status, 'fail')
  // One that began while play went on, or with no time to place it, counts.
  assert.equal(stalls({ endMs, anomalies: [stall(endMs + 100)] }).recorderStalls, 1)
  assert.equal(stalls({ endMs, anomalies: [stall(endMs - 1000)] }).recorderStalls, 1)
  assert.equal(stalls({ endMs, anomalies: [stall(undefined)] }).recorderStalls, 1)
  // A stall play was already waiting on when it ended is told by the first frame after, with no word from the recorder.
  const out = trace(), now = MOTION_COLUMNS.indexOf('now')
  out.rows.push(out.rows.at(-1).with(now, endMs + 350))
  const still = of(run(out, { endMs: endMs + 300, anomalies: [] }), 'stalls')
  assert.equal(still.status, 'fail', JSON.stringify(still))
  assert.equal(still.gaps, 1)
  // An anomaly list that was never read stays not read.
  assert.equal(analyze({ dump, endMs }).checks.find((c) => c.id === 'stalls').recorderStalls, 0)
})

test('both runners read the recorder\'s report before the dump, and say when play ended', () => {
  for (const name of ['playtest-action-slice.mjs', 'playtest-slice2.mjs']) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8')
    const report = source.indexOf('recorder?.report('), dump = source.indexOf('__motion.dump()')
    assert.ok(report > 0 && dump > report, name)
    assert.match(source.slice(report, dump), /requestAnimationFrame/, name)
    assert.match(source, /analyze(Slice2)?\(\{[^}]*\bendMs\b[^}]*\}\)/, name)
    assert.match(source, /atMs: Date\.parse\(a\.at\) - clockOffset/, name)
  }
})

test('the runner\'s hop lands: excused in the slice, told where no hop is the runner\'s', () => {
  // A jump on foot at 30 fps, 3.8 m/s up: the eye rises and falls, and stops at the ground.
  const hop = trace({ fps: 30, edit: (r, i) => {
    const t = (i - 100) / 30
    r.carId = 0; r.eyeX = 0; r.keys = i >= 100 && i < 104 ? 1 << MOTION_KEYS.indexOf('Space') : 0
    r.eyeY = 4 + Math.max(0, 3.8 * t - 4.9 * t * t)
  } })
  const did = { mount: 'F', dismount: 'F' }
  assert.equal(of(run(hop, { did }), 'eye-jerk').status, 'pass', JSON.stringify(of(run(hop, { did }), 'eye-jerk')))
  assert.equal(of(run(hop), 'eye-jerk').status, 'fail')
})

// ---------------------------------------------------------------------------------------------------------------
// What the runner does in the page, over a made-up engine whose timers run on a clock of its own.

// Run as the browser runs it: from its source alone, so that a name from outside it fails here.
const page = (0, eval)(`(${inPage})`)

/** `__slice` over `engine`, run by `go`. `tick(ms)` moves the made-up world on as its time passes. */
async function playing(engine, go, tick) {
  const had = globalThis.engine
  const held = new Set(), taps = []
  globalThis.engine = {
    input: { hold: (code, on) => (on ? held.add(code) : held.delete(code)), tap: (code) => taps.push({ code, held: [...held] }), use: () => {} },
    me: { feet: { at: [0, 0, 0] } }, pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, ...engine,
  }
  globalThis.engine.input.held = held
  const restore = virtualClock(tick)
  try {
    page({ from: [0, 0], to: [800, -600] })
    return { result: await go(globalThis.__slice), slice: globalThis.__slice, held, taps }
  } finally {
    restore()
    globalThis.engine = had
    delete globalThis.__slice
  }
}

test('the hop on the way to the car is only for a walk that is stuck, and reaches the key handler', async () => {
  const car = { where: () => ({ at: [200, 0, 0] }) }
  const stuck = await playing({ alive: car }, (slice) => slice.walkToCar(6000))
  assert.deepEqual(stuck.taps.map((t) => t.code), ['Space'])
  assert.ok(stuck.taps[0].held.includes('Space') && stuck.taps[0].held.includes('KeyW'))
  assert.deepEqual(stuck.slice.notes, ['stuck on a walk: hopped'])
  assert.equal(stuck.held.size, 0)
  const feet = [0, 0, 0]
  const walking = await playing({ alive: car, me: { feet: { at: feet } } }, (slice) => slice.walkToCar(6000), (ms) => { if (globalThis.engine.input.held?.has('KeyW')) feet[0] += 0.045 * ms })
  assert.ok(walking.result.metres <= 3, `${walking.result.metres} m`)
  assert.deepEqual(walking.taps, [])
})

test('a car set down faces along the street, whichever way its motor calls its front', async () => {
  for (const front of FRONTS.keys()) {
    let turned
    const car = { motor: { front } }
    await playing({ summonCar: async () => car, ground: () => 0, alive: { where: () => null, place: (thing, at, q) => { turned = q } } }, (slice) => slice.setDown(0, 0))
    const [, y, , w] = turned, q = 2 * Math.atan2(y, w), [x, , z] = FRONTS[front]
    // A turn of q about +y takes (x, z) to (x cos q + z sin q, z cos q - x sin q).
    assert.ok(Math.abs(x * Math.cos(q) + z * Math.sin(q) - 0.8) < 1e-9 && Math.abs(z * Math.cos(q) - x * Math.sin(q) + 0.6) < 1e-9, `front ${front}`)
  }
})

/** The rockets' phase in a made-up street: the player at the origin, the eye 10 m behind (and higher, looking down, as
 *  the page's camera is), walls `walls[k]` cells from
 *  the feet in the k-th quarter turn and a car `car` cells off. Says what each shot landed on, from the feet. */
async function shoot({ walls, car = 170, also, rise = 0, set, spares, ignored, uncounted, struck, drift, closes, road = false, feet = true, t }) {
  const shots = [], edits = [], places = []
  let blasts = 0, presses = 0, launched = 0, tool = 0, carFar = car, looked = 0, summoned = 0
  const EYE = 18.5, BACK = 100
  const pose = {
    yaw: 0, pitch: 0,
    get x() { return (-Math.sin(this.yaw) * Math.cos(this.pitch) * BACK) / 10 },
    get y() { return (EYE - Math.sin(this.pitch) * BACK) / 10 },
    get z() { return (Math.cos(this.yaw) * Math.cos(this.pitch) * BACK) / 10 },
  }
  // (`walls` may instead say how far the wall is for a look: the way it turns, and how many shots have gone.)
  const wall = () => typeof walls === 'function' ? walls(Math.atan2(Math.sin(pose.yaw), Math.cos(pose.yaw)), shots.length) : walls[((Math.round(pose.yaw / (Math.PI / 2)) % 4) + 4) % 4]
  const names = ['Rocket', 'Big charge']
  // (`road`: the look also meets the flat road.)
  const met = () => {
    const at = wall() ? BACK + wall() / Math.cos(pose.pitch) : Infinity, down = road && pose.pitch < 0 ? (pose.y * 10) / -Math.sin(pose.pitch) : Infinity
    if (t !== undefined) return { t, material: 1 }
    return Math.min(at, down) === Infinity ? null : { t: Math.min(at, down), material: down < at ? 6 : 1 }
  }
  const { result, slice } = await playing({
    ...(feet ? {} : { me: { feet: null } }),
    pose, getTools: () => names, pickTool: (i) => { tool = i },
    pick: async () => met(),
    // (`closes`: where the car is from the second time the street is asked for it, which is as a shot is aimed.)
    // (`also`: a second car of the traffic, that far off to the side.)
    street: { cars: () => (carFar ? [{ x: 0, y: rise, z: -(looked++ && closes ? closes : carFar) }, ...(also ? [{ x: also, y: rise, z: 0 }] : [])] : []) }, ground: () => 0,
    // (`set`: where the middle of a car the runner sets down is. `spares`: it is where it is put instead, unless the
    // summons of that number gets no car, or the car of that placing is not found.)
    alive: {
      where: (thing) => (spares ? (thing.at && !spares.lost?.includes(thing.placing) ? { at: thing.at } : null) : set ? { at: set } : null),
      place: (thing, at) => { places.push([Math.round(at[0]), Math.round(at[2])]); Object.assign(thing, { at, placing: places.length }) },
    },
    summonCar: async () => { summoned++; return (spares ? summoned > (spares.failed ?? 0) : set) ? { motor: { front: 0 } } : null },
    // (`ignored`: the presses, by number, that launch nothing.)
    combat: { state: () => ({ rocket: { blasts, inFlight: 0, ...(uncounted ? {} : { fired: launched }) } }) }, recorder: { edits },
  }, (s) => {
    globalThis.engine.input.use = () => {
      // (`height`: how high over the feet the look passes `car` cells off.)
      shots.push({ tool: names[tool], far: wall() ?? null, height: EYE + Math.tan(pose.pitch) * (car || -(set?.[2] ?? 0)) })
      if (tool === 0 && ignored?.includes(++presses)) { shots.pop(); return }
      if (tool === 0) { blasts++; launched++ }
      else edits.push({ op: 'strike', radius: 32, at: [0, 0, -(struck ?? wall() + 10)] })
      carFar = drift?.(shots.length, carFar) ?? carFar
    }
    return s.rockets(0)
  })
  return { ...result, shots, summoned, places, notes: slice.notes }
}

test('a Big charge is only fired 26 m or more from the feet: what is nearer is the Rocket\'s', async () => {
  // 18 m and 24 m walls (34 m from the eye, which must not count), then 40 m and 50 m ones; a car 17 m off.
  const got = await shoot({ walls: [180, 240, 400, 500] })
  assert.deepEqual(got.tools, ['Rocket', 'Rocket', 'Big charge', 'Big charge'])
  assert.deepEqual(got.fired, ['car', 'wall', 'wall', 'wall'])
  assert.deepEqual(got.landed, [true, true, true, true])
  const charged = got.shots.filter((s) => s.tool === 'Big charge').map((s) => s.far)
  assert.ok(charged.length === 2 && charged.every((far) => far >= 260), charged.join())
})

test('with nothing 26 m off, no Big charge is fired, and it is said', async () => {
  const got = await shoot({ walls: [180, 200, 220, 240] })
  assert.deepEqual(got.tools, ['Rocket', 'Rocket'])
  assert.ok(got.shots.every((s) => s.tool === 'Rocket'))
  assert.ok(got.notes.some((n) => /Big charge held back/.test(n)), got.notes.join())
})

test('a Big charge that something took on its way is said', async () => {
  const walls = [400, 400, 400, 400]
  assert.ok((await shoot({ walls })).notes.every((n) => !/went off/.test(n)))
  const got = await shoot({ walls, struck: 100 })
  assert.deepEqual(got.notes.filter((n) => /went off/.test(n)), Array(2).fill('a Big charge went off 10 m from the player'))
})

test('a far wall seen only well to the side of the street is found for the Big charge', async () => {
  // Near walls all round but for a few degrees to each side, 70 m off: between looks turned 22 degrees at a time, and
  // past the 60 m once looked to.
  const got = await shoot({ walls: (yaw) => (Math.abs(Math.abs(yaw) - 1.44) < 0.08 ? 700 : 200) })
  assert.deepEqual(got.tools, ['Rocket', 'Rocket', 'Big charge', 'Big charge'])
  assert.deepEqual(got.fired, ['car', 'wall', 'wall', 'wall'])
  assert.deepEqual(got.shots.slice(2).map((s) => s.far), [700, 700])
})

test('a car that drives near before its Big charge is left, and a fresh far wall takes it', async () => {
  // Nothing 26 m off but the car (open road to it) until the Rockets have gone; the car then comes to 10 m.
  const got = await shoot({ car: 300, road: true, drift: (shots, far) => (shots >= 2 ? 100 : far), walls: (yaw, shots) => (Math.abs(yaw) < 0.15 ? 0 : shots >= 2 && Math.abs(yaw) > 1 ? 400 : 200) })
  assert.deepEqual(got.tools, ['Rocket', 'Rocket', 'Big charge', 'Big charge'])
  assert.deepEqual(got.fired, ['car', 'wall', 'wall', 'wall'])
  assert.ok(got.shots.filter((s) => s.tool === 'Big charge').every((s) => s.far >= 260), JSON.stringify(got.shots))
})

test('a Rocket is not fired at a car that has come too near: the next target has it', async () => {
  // The car is 17 m off when it is found, and 8 m off by the time the Rocket is out.
  const got = await shoot({ car: 170, closes: 80, walls: [180, 300, 400, 500] })
  assert.deepEqual(got.tools, ['Rocket', 'Rocket', 'Big charge', 'Big charge'])
  assert.deepEqual(got.fired, ['wall', 'wall', 'wall', 'wall'])
})

test('a car 80 m off gets its Big charge on the road under it', async () => {
  // Nothing else 26 m off. A look a few cells too high or low there lands metres short of the car, or past it.
  const got = await shoot({ car: 800, road: true, walls: [0, 200, 200, 200] })
  // (The second charge has no far target left, and goes down the open road.)
  assert.deepEqual(got.fired, ['car', 'wall', 'car', 'street'])
  assert.deepEqual(got.tools, ['Rocket', 'Rocket', 'Big charge', 'Big charge'])
})

test('a Rocket is aimed at the side of a car up a rise, and of one the runner set down', async () => {
  // A street car is told by the road under it, 4 m up here.
  const up = await shoot({ car: 300, rise: 40, walls: [600, 600, 600, 600] })
  assert.ok(Math.abs(up.shots[0].height - 48) < 0.5, JSON.stringify(up.shots[0]))
  // A car set down is told by its middle, 7 cells over its road: the aim is by the road all the same.
  const own = await shoot({ car: 0, set: [0, 7, -300], walls: [600, 600, 600, 600] })
  assert.ok(Math.abs(own.shots[0].height - 8) < 0.5, JSON.stringify(own.shots[0]))
})

test('a shot at a car with a wall in the way of it is not counted as at the car', async () => {
  // Walls 20 m off all round, the car 40 m off behind them: found when it is near, gone behind by the shot.
  const got = await shoot({ car: 400, walls: [200, 200, 200, 200] })
  assert.ok(!got.fired.includes('car'), got.fired.join())
})

test('a car behind a wall does not hand its Rocket to a wall: one is set down ahead and shot', async () => {
  // The traffic's car 30 m up the street is behind the wall there; walls stand on two more sides, and the look to the
  // side where the runner's own car is set down (30 m off, +x) is open road.
  const got = await shoot({ car: 300, set: [300, 7, 0], road: true, walls: (yaw) => (Math.abs(yaw - Math.PI / 2) < 0.2 ? 0 : 200) })
  assert.ok(got.fired.includes('car'), got.fired.join())
  assert.equal(got.fired[0], 'car', got.fired.join())
  assert.deepEqual(got.tools.slice(0, 2), ['Rocket', 'Rocket'])
})

test('every car in the traffic is tried before one is set down', async () => {
  // No walls: the two Rockets are for the two cars, and the nearer has come to 8 m by the time the Rocket is out.
  const got = await shoot({ car: 170, closes: 80, also: 300, road: true, walls: [0, 0, 0, 0] })
  assert.equal(got.fired[0], 'car', got.fired.join())
  assert.equal(got.summoned, 0)
})

// The street runs to (0.8, -0.6): ahead is the look's second quarter, behind its fourth. Walls stand in the other two.
const open = { car: 0, spares: {}, road: true, walls: [300, 0, 300, 0] }

test('a spare car that could not be summoned is noted, and the next place along the street has one', async () => {
  // Five summonses are one car's.
  const got = await shoot({ ...open, spares: { failed: 5 } })
  assert.equal(got.fired[0], 'car', got.fired.join())
  assert.deepEqual(got.places, [[160, -120]])
  assert.deepEqual(got.notes.filter((n) => /spare/.test(n)), ['no spare car 160 cells ahead: setDown got none summoned'])
})

test('a spare car that is not found where it was set down is noted, and the next place has one', async () => {
  const got = await shoot({ ...open, spares: { lost: [1] } })
  assert.equal(got.fired[0], 'car', got.fired.join())
  assert.deepEqual(got.places, [[128, -96], [160, -120]])
  assert.deepEqual(got.notes.filter((n) => /spare/.test(n)), ['no spare car 160 cells ahead: where did not find the one set down'])
})

test('a spare car no Rocket can reach is noted with why, and one is set down behind', async () => {
  const got = await shoot({ ...open, walls: [300, 100, 300, 0] })
  assert.equal(got.fired[0], 'car', got.fired.join())
  assert.deepEqual(got.places, [[128, -96], [160, -120], [-160, 120]])
  const notes = got.notes.filter((n) => /spare/.test(n))
  assert.equal(notes.length, 2, got.notes.join('; '))
  assert.match(notes[0], /^no Rocket at the spare car 160 cells ahead: the look met .*100 cells off/)
  assert.match(notes[1], /^no Rocket at the spare car 200 cells ahead: /)
})

test('with no spare car anywhere, every place is noted', async () => {
  const got = await shoot({ ...open, spares: { failed: Infinity } })
  assert.ok(!got.fired.includes('car'), got.fired.join())
  assert.deepEqual(got.notes.filter((n) => /spare/.test(n)), ['160 cells ahead', '200 cells ahead', '200 cells behind'].map((where) => `no spare car ${where}: setDown got none summoned`))
})

test('a Rocket that did not launch is not counted as aimed at the car, and is said', async () => {
  const got = await shoot({ ...open, ignored: [1] })
  assert.equal(got.fired[0], 'car', got.fired.join())
  assert.deepEqual(got.fired.length, got.landed.length)
  assert.deepEqual(got.places, [[128, -96], [160, -120]], 'the next place has a car of its own')
  assert.ok(got.notes.includes('a Rocket aimed at a car did not launch'), got.notes.join('; '))
  const none = await shoot({ ...open, ignored: Array.from({ length: 40 }, (_, i) => i + 1) })
  assert.deepEqual(none.tools.filter((t) => t === 'Rocket'), [], none.fired.join())
})

test('a Rocket whose launch cannot be told is not counted as a shot', async () => {
  const got = await shoot({ walls: 300, ignored: [1], uncounted: true })
  assert.deepEqual(got.tools.filter((t) => t === 'Rocket'), [], got.fired.join())
  assert.ok(!got.fired.includes('car'), got.fired.join())
  assert.ok(got.notes.some((n) => n.endsWith('did not launch')), got.notes.join())
})

test('no Big charge is fired with no distance to go by', async () => {
  for (const blind of [{ t: NaN }, { feet: false }]) {
    const got = await shoot({ walls: [400, 400, 400, 400], ...blind })
    assert.ok(got.shots.every((s) => s.tool !== 'Big charge'), JSON.stringify([blind, got.shots]))
  }
})

test('the aim turns by each frame\'s own time, however late in the frame it is run', async () => {
  // Frames of 16.7, 33.3 and 83.3 ms, the callback run some way into each.
  const had = { engine: globalThis.engine, raf: globalThis.requestAnimationFrame, timeout: globalThis.setTimeout, now: performance.now }
  let clock = 1000, late = 0, n = 0
  const seen = [], pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  globalThis.engine = { pose, input: { hold: () => {}, tap: () => {} }, me: { feet: { at: [0, 0, 0] } }, alive: { where: () => ({ at: [200, 0, 0] }) } }
  performance.now = () => clock + late
  globalThis.setTimeout = (fn) => had.timeout(fn, 0)
  globalThis.requestAnimationFrame = (step) => had.timeout(() => {
    clock += [16.7, 33.3, 83.3][n % 3]
    late = [2, 11, 30][n++ % 3]
    step(clock)
    seen.push({ clock, yaw: pose.yaw })
  }, 0)
  try {
    page({ from: [0, 0], to: [800, -600] })
    await globalThis.__slice.walkToCar(100)
  } finally {
    performance.now = had.now; globalThis.setTimeout = had.timeout; globalThis.requestAnimationFrame = had.raf; globalThis.engine = had.engine; delete globalThis.__slice
  }
  const turning = seen.filter((f) => f.clock - 1000 < 700)
  assert.ok(turning.length >= 12, `${turning.length} frames`)
  for (const f of turning) {
    const k = (f.clock - 1000) / 700
    assert.ok(Math.abs(f.yaw - (Math.PI / 2) * k * k * (3 - 2 * k)) < 1e-9, `frame at ${f.clock}: ${f.yaw}`)
  }
})

test('missing data is never a pass', () => {
  const blind = analyze({ dump: trace({ events: [], edit: (r) => { for (const c of MOTION_COLUMNS) if (c !== 'now') r[c] = null } }) })
  assert.equal(blind.verdict, 'INCOMPLETE')
  assert.equal(exitCodeOf(blind.verdict), 3)
  for (const c of blind.checks) if (c.id !== 'stalls') assert.equal(c.status, 'not-measured', c.id)
  assert.equal(run(trace({ seconds: 1 })).verdict, 'INCOMPLETE')
  assert.equal(run({ ...trace(), droppedRows: 5 }).verdict, 'INCOMPLETE')
  assert.throws(() => analyze({ dump: { schema: 'other' } }))
  assert.match(markdown(blind, { head: 'abc' }), /Action Slice 1: INCOMPLETE/)
})

test('the page\'s own recorder writes rows the analyzer reads', async () => {
  motionStart({ on: true, frames: 1000 })
  motionReset()
  let sent = 0
  for (let i = 0; i < 480; i++) {
    const now = 5000 + i * (1000 / 60), x = (SPEED * i / 60) * 10
    // The frame loop's order: the answer lands, the next tick goes out, the frame is drawn.
    if (i) paceProbe.noteMoverStep(2, 1)
    motionSim(now, 1 / 60, false, false, i > 0, ++sent)
    motionSubmitted({ onSubmittedWorkDone: () => Promise.resolve() })
    await null
    motionFrame({
      now, simDt: 1 / 60, drawDt: 1 / 60, worldRate: 1, paused: false, bodies: 1, eye: [x - 60, 40, 0], yaw: Math.PI / 2, pitch: 0, tanHalf: 0.7,
      keys: 1, taaReset: false, cutBits: 0, indoors: false, struck: null,
      car: { id: 7, drawn: [x, 20, 0], solver: [x, 20, 0], front: [1, 0, 0], solverFront: [1, 0, 0], kmh: SPEED * 3.6, touches: 0, shownSpeed: 54, shownMph: false, shake: 0, room: 1 },
    })
    motionBodiesBegin()
    motionBody(now, 7, MOTION_BODY_LOD, i === 200 ? 1 : 0)
    motionBodiesEnd(now, MOTION_BODY_LOD)
  }
  const dump = motionDump()
  assert.equal(dump.rows.length, 480)
  assert.deepEqual(globalThis.__motion.dump(), dump)
  const result = run(JSON.parse(JSON.stringify(dump)))
  assert.equal(of(result, 'drive-smooth').status, 'pass', JSON.stringify(of(result, 'drive-smooth')))
  assert.equal(of(result, 'sim-rate').status, 'pass', JSON.stringify(of(result, 'sim-rate')))
  assert.equal(of(result, 'sim-rate').worstRate, 1)
  assert.equal(of(result, 'pose-snap').status, 'pass')
  assert.equal(of(result, 'eye-jerk').status, 'pass')
  assert.equal(of(result, 'yaw-snap').status, 'pass')
  assert.equal(of(result, 'speedometer').status, 'pass', JSON.stringify(of(result, 'speedometer')))
  assert.equal(dump.rows.at(-1)[MOTION_COLUMNS.indexOf('gpuDone')], 480)
  assert.equal(of(result, 'body-flicker').status, 'fail')
  motionReset()
  assert.equal(motionDump().rows.length, 0)
  // One frame through the sampler the frame loop calls: the camera's forward, the car, and what each body shows.
  const car = { id: 7, state: { touches: 0 } }, here = { at: [100, 20, 0], front: [1, 0, 0] }
  const look = (yaw) => ({ forward: [Math.cos(yaw), 0, Math.sin(yaw)], right: [-Math.sin(yaw), 0, Math.cos(yaw)], up: [0, 1, 0] })
  const sample = (levels, yaw = 0) => motionSample({
    now: 9000, simDt: 1 / 60, drawDt: 1 / 60, worldRate: 1, paused: false, eye: [40, 40, 0], ...look(yaw), tanHalf: 0.7, aspect: 16 / 9, indoors: false, taaReset: false, cutBits: MOTION_CUT.requested,
    held: (code) => code === 'KeyW', husk: { stats: () => ({ levels }) },
    alive: { riding: car, where: () => here, telemetry: { kmh: 54 }, driveCam: { shakeM: 0.02, room: 0.75 }, struck: [], things: [car], pieces: () => ({ body: { meshDrawn: true }, worn: [] }) },
  })
  // One car ahead, one far to the right of the picture and still in it (43 degrees), one past its edge.
  sample([[1, 0, 90, 300, 40, 0], [2, 0, 90, 340, 40, 280], [3, 0, 90, 40, 40, 300]])
  sample([])
  const one = motionDump(), col = (name) => one.rows[0][MOTION_COLUMNS.indexOf(name)]
  assert.equal(col('yaw'), Math.round((Math.PI / 2) * 1e5) / 1e5)
  assert.equal(col('keys'), 1)
  assert.equal(col('carId'), 7)
  assert.equal(col('drawnX'), 10)
  assert.equal(col('cutBits'), 0)
  assert.equal(col('shake'), 0.02)
  assert.equal(col('room'), 0.75)
  assert.equal(col('covered'), 0)
  // The two in the picture went from it, the one to the side from off it.
  const gone = (dump) => dump.events.filter((e) => e[2] === MOTION_BODY_LOD && e[3] < 0).map((e) => [e[1], e[3]])
  assert.deepEqual(gone(one), [[1, -2], [2, -2], [3, -1]])
  // The picture that lacks it is what counts: a car ahead, and the view swung away from it, has left over the edge.
  motionReset()
  sample([[1, 0, 90, 300, 40, 0]])
  sample([], Math.PI / 2)
  assert.deepEqual(gone(motionDump()), [[1, -1]])
})

test('both slices reject new first draws after dismissal, including variants of known labels', () => {
  const check = (report) => withColdDraws({ checks: [], verdict: 'PASS' }, report)
  const boot = { t: 90, pipeline: 'hidden', maxGapMs: 220, behindLoader: true }
  const known = { t: 101, pipeline: 'street-halo-vel', maxGapMs: 50 }
  const meta = { loaderDismissedAtMs: 100, coldDrawGaps: [boot, known] }
  const events = [{ kind: 'cold_draw', t: 90, data: { pipeline: 'hidden' } }, { kind: 'cold_draw', t: 101, data: { pipeline: known.pipeline } }]
  assert.equal(check({ meta, events }).verdict, 'PASS')
  assert.equal(check({ meta: { ...meta, env: { ua: 'iPhone' } }, events }).verdict, 'FAIL')
  assert.equal(check(null).verdict, 'INCOMPLETE')
  assert.equal(check({ meta, events, summary: { coldDraws: 2 } }).verdict, 'INCOMPLETE')
  assert.equal(check({ meta: { loaderDismissedAtMs: 100 }, events: [] }).verdict, 'PASS')
  const newDraw = { t: 110, pipeline: 'street-halo-new', maxGapMs: 16.7 }
  const more = [...events, { kind: 'cold_draw', t: 105, data: { n: 2 } }, { kind: 'cold_draw', t: 118, data: { pipeline: 'new' } }]
  const result = check({ meta: { ...meta, coldDrawGaps: [boot, known, newDraw] }, events: more })
  assert.equal(result.verdict, 'FAIL')
  assert.deepEqual(of(result, 'cold-draws').unexpected, [newDraw, { t: 118, pipeline: 'new', maxGapMs: null }])
  assert.equal(check({ meta: { loaderDismissedAtMs: 100 }, events: more }).verdict, 'FAIL')
})

// Ally #1924. Drive the actual camera with controlled ray distances and the recorded uneven frame cadence.
const cameraInput = {
  at: [1000, 645, 1000], front: [0, 0, -1], rot: [0, 0, 0, 1], size: [20, 16, 46], visualBox: [0, 0, 0, 20, 16, 46],
  frontAxis: 3, topSpeed: 590, vel: [0, 0, 132], fwdSpeed: -132, latSpeed: 0, horizSpeed: 132,
  longAcc: 0, steer: 0, drifting: false, feet: 4, turn: [0, 0], lookBack: false, reducedMotion: false,
}

function driveCamera(t, stands, facing = 0) {
  for (const [key, value] of Object.entries({ innerWidth: 1280, innerHeight: 720 })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => { if (saved) Object.defineProperty(globalThis, key, saved); else delete globalThis[key] })
    globalThis[key] = value
  }
  const pose = {}, cam = createDriveCam({ pose, ground: () => 51, stands })
  cam.sync(facing, 0, true)
  let previous, speed
  return (dt, input = {}) => {
    cam.frame({ ...cameraInput, dt, ...input })
    const eye = [pose.x, pose.y, pose.z]
    const velocity = eye.map((x, k) => (x - (previous?.[k] ?? x)) / dt)
    const jerk = Math.hypot(...velocity.map((x, k) => (x - (speed?.[k] ?? x)) * dt))
    previous = eye
    speed = velocity
    return { jerk, room: cam.room, y: pose.y }
  }
}

test('74924.2 ms: a passing obstruction cannot carry the arm into the roof at 47.56 km/h', (t) => {
  let ahead = 1
  const frame = driveCamera(t, Object.assign(() => false, { clearWayFast: (x, y, z) => z > 1001 ? ahead : 1 }))
  let least = 1
  for (let i = -10; i < 50; i++) {
    ahead = i >= 0 && i < 7 ? 0.01 : 1
    const { room, jerk } = frame(i === 20 ? 1 / 30 : 1 / 60)
    least = Math.min(least, room)
    if (i === 20) assert.ok(jerk <= 0.08, String(jerk))
  }
  assert.ok(least > 0 && least < 0.5, String(least))
})

test('64590.9 ms: a falling eye brakes before the 53.8 m ledge on the two-answer frame', (t) => {
  let y = 520.8, low = false
  const frame = driveCamera(t, Object.assign((x, h, z) => low && z > 1015 && h >= 535 && h < 537,
    { clearWayFast: (x, h) => low && h > y + 3 ? 0.01 : 0.49 }))
  for (let i = -60; i < 15; i++) {
    const dt = i === 5 ? 1 / 30 : 1 / 60
    low = i >= 0
    if (low) y -= 11 * dt
    const eye = frame(dt, { at: [1000, y, 1000], smoke: 0.52, vel: [0, 0, 140], horizSpeed: 140, fwdSpeed: -140 })
    if (low) assert.ok(eye.y >= 53.8 && eye.jerk <= 0.08, JSON.stringify({ i, ...eye }))
    if (i === 14) assert.ok(eye.y < 53.81)
  }
})

test('73707.6 ms: looking into a fast slide eases out through zero forward speed', (t) => {
  const frame = driveCamera(t, () => false, 1.6)
  // Time, signed motor km/h, unwrapped heading in radians. Lead in at the same turn rate.
  const rows = [
    [73557.6, 22.1, 2.959], [73574.2, 19.8, 2.988], [73591, 17.645, 3.017], [73624.2, 15.518, 3.073],
    [73641, 11.354, 3.100], [73657.6, 9.295, 3.127], [73674.3, 7.181, 3.154], [73707.6, 5.063, 3.209],
    [73724.3, 0.66, 3.237], [73740.9, -1.627, 3.265], [73757.6, -3.875, 3.293], [73774.3, -5.963, 3.321],
  ]
  let last = rows[0][0] - 61 * 1000 / 60
  for (let i = -60; i < rows.length; i++) {
    const [now, v, a] = rows[i] ?? [73557.6 + i * 1000 / 60, 22.1 - i * 2.1, 2.959 + i * 0.028]
    const { jerk } = frame((now - last) / 1000, { front: [Math.sin(a), 0, -Math.cos(a)], vel: [238, 16, 8],
      fwdSpeed: v / 0.36, horizSpeed: 239, latSpeed: -210, drifting: true, smoke: 1, longAcc: -220 })
    if (i >= 0) assert.ok(jerk <= 0.08, JSON.stringify({ now, jerk }))
    last = now
  }
})

// Keep enough ordinary driving before each short extract to judge it. The time gap starts a fresh window.
function extract(columns, samples, edit = () => {}) {
  const dump = trace()
  // Mount early enough for the eye check. The time gap resets the dial window and the new car
  // keeps the prefix's solver positions out of this car's travel.
  const names = columns.split(' ')
  for (const values of samples) {
    const row = Object.fromEntries(names.map((name, i) => [name, values[i]]))
    row.carId = 3
    if (values === samples[0]) {
      dump.rows.push(MOTION_COLUMNS.map((c, i) => c === 'now' ? row.now - 1000 : row[c] ?? dump.rows.at(-1)[i]))
      row.steppedS = 0
    }
    edit(row)
    dump.rows.push(MOTION_COLUMNS.map((c, i) => row[c] ?? dump.rows.at(-1)[i]))
  }
  return run(dump)
}

test('70507.9 ms: a car travelling sideways at 11 m/s is judged for pose snap even with the dial near zero', () => {
  const rows = [
    [70357.9, 0.0167, 50227.8252, 48.2273, 67849.4114, 50227.8969, 48.2753, 67849.0625, 19.3809, 50229.838, 52.5146, 67856.3765, 0.863],
    [70374.5, 0.0333, 50227.7783, 48.1902, 67849.5838, 50227.8156, 48.2168, 67849.4188, 15.8701, 50230.1699, 52.3584, 67856.3382, 0.8439],
    [70391.2, 0.0167, 50227.7435, 48.153, 67849.7698, 50227.7781, 48.1835, 67849.6, 14.0779, 50230.4852, 52.1956, 67856.2782, 0.8232],
    [70407.9, 0.0167, 50227.7, 48.1144, 67849.9375, 50227.7375, 48.1474, 67849.7813, 12.2691, 50230.7604, 52.0323, 67856.1743, 0.8019],
    [70424.5, 0.0167, 50227.6659, 48.0733, 67850.1239, 50227.7, 48.1087, 67849.9563, 10.4494, 50231.013, 51.8724, 67856.0735, 0.7809],
    [70441.2, 0.0167, 50227.6216, 48.0292, 67850.3073, 50227.6594, 48.0672, 67850.1375, 8.6244, 50231.2288, 51.7167, 67855.9569, 0.7604],
    [70474.5, 0.0167, 50227.5409, 47.9386, 67850.6677, 50227.6188, 48.023, 67850.3188, 6.7993, 50231.5946, 51.432, 67855.7053, 0.7227],
    [70507.9, 0.0333, 50227.4654, 47.834, 67851.0198, 50227.5406, 47.9264, 67850.675, 3.1684, 50231.8811, 51.1802, 67855.4434, 0.6906],
    [70524.5, 0.0333, 50227.4268, 47.7698, 67851.2052, 50227.4625, 47.8189, 67851.0375, 0.4063, 50231.9953, 51.0601, 67855.3278, 0.6769],
  ]
  const check = (edit) => extract('now steppedS drawnX drawnY drawnZ solverX solverY solverZ kmh eyeX eyeY eyeZ room', rows, edit)
  assert.equal(of(check(), 'eye-jerk').status, 'pass')
  assert.equal(of(check(), 'pose-snap').status, 'pass')
  const snapped = check((r) => { if (r.now >= 70507.9) { r.drawnY += 0.2; r.eyeY += 0.2 } })
  assert.equal(of(snapped, 'pose-snap').status, 'fail')
  assert.equal(of(snapped, 'pose-snap').worstNoContact.at, 70507.9)
})

test('a spinning car crosses zero along its nose, including the seven jumps and both mph reversals', () => {
  // Wall ms, solver seconds advanced, solver x/z and nose, motor km/h and the number actually shown.
  const phone = [
    [62741, 0.0417, 50257.2656, 67812.8063, 0.5444, 0.8389, 71.4278, 44],
    [62774.3, 0.075, 50259.2938, 67813.2688, 0.4231, 0.9061, 61.9522, 38],
    [62807.6, 0.025, 50259.9625, 67813.4313, 0.3807, 0.9247, 58.552, 36],
    [62841, 0.0167, 50260.4031, 67813.5438, 0.3519, 0.936, 56.2437, 35],
    [62874.3, 0.0333, 50261.2813, 67813.7688, 0.2939, 0.9558, 51.5956, 32],
    [62907.7, 0.05, 50262.5844, 67814.125, 0.2063, 0.9785, 44.4692, 28],
    [62941, 0.0333, 50263.4438, 67814.3625, 0.1468, 0.9892, 39.5123, 25],
    [62974.3, 0.0417, 50264.5063, 67814.675, 0.0708, 0.9975, 33.2393, 21],
    [62991, 0.0083, 50264.7156, 67814.7375, 0.0555, 0.9985, 31.9991, 20],
    [63024.3, 0.0167, 50265.1375, 67814.8625, 0.0251, 0.9997, 29.5325, 18],
    [63041, 0.0167, 50265.5531, 67814.9938, -0.0054, 1, 27.1294, 17],
    [63074.3, 0.0583, 50266.9938, 67815.4563, -0.1127, 0.9936, 19.1962, 12],
    [63107.6, 0.025, 50267.6, 67815.6625, -0.1594, 0.9872, 15.7466, 10],
    [63124.3, 0.0167, 50268.0031, 67815.8063, -0.1907, 0.9817, 13.4517, 8],
    [63140.9, 0.0167, 50268.4, 67815.95, -0.2217, 0.9751, 11.1665, 7],
    [63174.3, 0.0333, 50269.1844, 67816.2438, -0.2825, 0.9593, 6.6633, 4],
    [63191, 0.0167, 50269.5688, 67816.3938, -0.3121, 0.9501, 4.4368, 3],
    [63207.7, 0.0167, 50269.9531, 67816.5438, -0.3411, 0.94, 2.2756, 1],
    [63241, 0.0333, 50270.7125, 67816.85, -0.3979, 0.9174, 2.1934, 1],
    [63274.3, 0.0333, 50271.4594, 67817.1563, -0.4528, 0.8916, 6.6916, 4],
    [63291, 0.0167, 50271.8281, 67817.3125, -0.4799, 0.8773, 8.7939, 5],
    [63324.3, 0.0417, 50272.7375, 67817.7063, -0.5473, 0.837, 14.014, 9],
  ]
  const night = [
    [73324.3, 0.0167, 50469.5563, 67778.0813, 0.649, 0.7608, 57.9975, 36],
    [73341, 0.05, 50470.8688, 67778.0188, 0.5742, 0.8187, 51.5359, 32],
    [73374.2, 0.0167, 50471.3063, 67778.0063, 0.5472, 0.837, 49.2472, 31],
    [73390.9, 0.0333, 50472.175, 67777.9812, 0.4915, 0.8709, 44.5792, 28],
    [73407.5, 0.0167, 50472.6062, 67777.975, 0.4634, 0.8861, 42.2781, 26],
    [73424.3, 0.0167, 50473.0375, 67777.975, 0.4355, 0.9002, 40.0214, 25],
    [73440.9, 0.0167, 50473.4656, 67777.975, 0.408, 0.913, 37.807, 23],
    [73490.9, 0.0167, 50473.8906, 67777.975, 0.3805, 0.9248, 35.6031, 22],
    [73507.6, 0.05, 50475.1625, 67777.9937, 0.2968, 0.9549, 28.8926, 18],
    [73540.9, 0.0167, 50475.5844, 67778, 0.2681, 0.9634, 26.627, 17],
    [73557.6, 0.0333, 50476.4188, 67778.0313, 0.2096, 0.9778, 22.0573, 14],
    [73574.2, 0.0167, 50476.8313, 67778.05, 0.1804, 0.9836, 19.8261, 12],
    [73591, 0.0167, 50477.2438, 67778.0688, 0.1516, 0.9885, 17.645, 11],
    [73624.2, 0.0167, 50477.6531, 67778.0875, 0.1232, 0.9924, 15.5177, 10],
    [73641, 0.0333, 50478.4625, 67778.1375, 0.0678, 0.9977, 11.3544, 7],
    [73657.6, 0.0167, 50478.8656, 67778.1625, 0.0406, 0.9992, 9.2946, 6],
    [73674.3, 0.0167, 50479.2656, 67778.1938, 0.0132, 0.9999, 7.1813, 4],
    [73707.6, 0.0167, 50479.6625, 67778.225, -0.0142, 0.9999, 5.063, 3],
    [73724.3, 0.0333, 50480.4563, 67778.2875, -0.0696, 0.9976, 0.6595, 0],
    [73740.9, 0.0167, 50480.85, 67778.3188, -0.0974, 0.9953, 1.6271, 1],
    [73757.6, 0.0167, 50481.2469, 67778.35, -0.1252, 0.9921, 3.8747, 2],
    [73774.3, 0.0167, 50481.6375, 67778.3813, -0.1529, 0.9883, 5.9632, 4],
  ]
  const dial = (rows, edit) => of(extract('now steppedS solverX solverZ solverFrontX solverFrontZ kmh shownSpeed', rows, edit), 'speedometer')
  for (const rows of [phone, night]) {
    const d = dial(rows)
    assert.equal(d.status, 'pass', JSON.stringify(d))
    assert.equal(d.reversals, 1)
    assert.equal(d.turningJumps, rows === phone ? 5 : 2)
    assert.equal(dial(rows, (r) => { r.solverFrontX = 1; r.solverFrontZ = 0 }).status, 'fail')
  }
  assert.equal(dial(phone, (r) => { if (r.now === 62774.3) r.shownSpeed-- }).jumps, 1)
  assert.equal(dial(night, (r) => { if (r.now === 73724.3) r.kmh = 4 }).bounces, 1)
})

// The Action Slice 1 analyzer (#1924) on made-up traces: every check catches the fault it is for, passes a clean run,
// and never passes on missing data. Node only, no GPU.
//
//   node engine/test/playtest-action-slice-unit.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { MOTION_BODY_LOD, MOTION_COLUMNS, MOTION_CUT, MOTION_SCHEMA, motionBodiesBegin, motionBodiesEnd, motionBody, motionDump, motionFrame, motionReset, motionSample, motionSim, motionStart, motionSubmitted, motionWatchMover, paceProbe } from '../page/pace-probe.ts'
import { analyze, exitCodeOf, markdown } from './playtest-action-slice-lib.mjs'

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

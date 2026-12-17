// The Gameplay Slice 2 analyzer (#1924) on made-up traces: a clean night drive and walk-in shop visit passes, each
// check catches the fault it is for, and missing data is never a pass. Node only, no GPU.
//
//   node engine/test/playtest-slice2-unit.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { MOTION_BODY_LOD, MOTION_COLUMNS, MOTION_CUT, MOTION_KEYS, MOTION_SCHEMA } from '../page/pace-probe.ts'
import { FRONTS } from '../page/living/types.ts'
import { BOUNDS, exitCodeOf } from './playtest-action-slice-lib.mjs'
import { analyzeSlice2, landingMarks, markdownSlice2 } from './playtest-slice2-lib.mjs'
import { inPage } from './playtest-slice2-page.mjs'
import { virtualClock } from './playtest-virtual-clock.mjs'

const key = (...codes) => codes.reduce((bits, c) => bits | (1 << MOTION_KEYS.indexOf(c)), 0)
const W = key('KeyW'), SPRINT = key('KeyW', 'ShiftLeft'), HOP = key('KeyW', 'ShiftLeft', 'Space')

const SPEED = 30 // m/s: 108 km/h
const DRIVE_S = 8, FLOOR = 10, DOOR_Z = 20
/** On foot, from the dismount (s): [until, m/s along z, keys]. In at about 6.2 s, out at about 12.6 s. */
const WALK = [[1, 0, 0], [3, 4.5, SPRINT], [4, 0, 0], [8, 1.5, W], [10.5, 0, 0], [14.5, -1.5, W], [16, 0, 0]]
const START_Z = DOOR_Z - 3 - 9
/** The jump: 3.8 m/s up, from 1.9 s into the walk. */
const JUMP_AT = 1.9, JUMP_V = 3.8, G = 9.8

const DID = { mount: 'F', dismount: 'F', drive: { ended: 'stopped', shopLeftM: 4 }, approach: { how: 'walked' }, visit: { entered: true, exited: true }, shopId: 'shop' }

/** A clean session. `edit(row, sample, t)` spoils it; `t` is the time on foot (s), negative while driving. */
function session({ fps = 60, speed = SPEED, hour = 22, walk = WALK, edit = () => {} } = {}) {
  const rows = [], track = []
  const end = DRIVE_S + walk.at(-1)[0]
  let z = START_Z
  for (let i = 0; i < Math.round(fps * end); i++) {
    const t = i / fps, dt = 1 / fps, foot = t - DRIVE_S, riding = foot < 0
    const [, v, keys] = riding ? [0, 0, W] : walk.find(([until]) => foot < until)
    if (!riding && i > 0) z += v * dt
    const air = foot - JUMP_AT
    const up = !riding && air > 0 ? Math.max(0, JUMP_V * air - (G * air * air) / 2) : 0
    const x = riding ? speed * t : speed * DRIVE_S
    const steps = Math.floor((i + 1) * 120 / fps) - Math.floor(i * 120 / fps)
    const now = 1000 + t * 1000
    const row = {
      now, simDt: dt, drawDt: dt, skipped: 0, worldRate: 1, paused: 0, tickTook: dt, askedS: dt, steppedS: steps / 120, answers: 1, answerAgeMs: 4, bodies: 3,
      carId: riding ? 7 : 0, drawnX: riding ? x : null, drawnY: riding ? 2 : null, drawnZ: riding ? 0 : null,
      solverX: riding ? speed * Math.floor((i + 1) * 120 / fps) / 120 : null, solverY: riding ? 2 : null, solverZ: riding ? 0 : null,
      kmh: riding ? speed * 3.6 : null, frontX: riding ? 1 : null, frontZ: riding ? 0 : null, solverFrontX: riding ? 1 : null, solverFrontZ: riding ? 0 : null,
      shownSpeed: riding ? Math.round(speed * 3.6 / 1.609344) : null, shownMph: riding ? 1 : null, shake: riding ? 0 : null, room: riding ? 1 : null,
      touches: 0, carHits: 0, eyeX: riding ? x - 6 : x, eyeY: riding ? 4 : FLOOR + 1.7 + up, eyeZ: riding ? 0 : z - 3, yaw: 0, pitch: 0, fov: 70,
      keys: up > 0 && air < 0.12 ? HOP : keys, taaReset: 0, cutBits: 0, indoors: 0, covered: 0, frame: i + 1, waitingS: 0, submitted: i + 1, gpuDone: i, gpuDoneAt: now,
    }
    const depth = z - DOOR_Z
    const sample = {
      now, inside: !riding && depth >= 0.25 ? 1 : 0, place: !riding && depth >= 0.25 ? 'shop' : null, ready: 1, separate: 0, depth: riding ? null : depth, x, y: riding ? FLOOR : FLOOR + up, z: riding ? 0 : z, floorY: FLOOR,
      riding: riding ? 1 : 0, hour, late: 4, wanted: 12, stale: 1,
    }
    edit(row, sample, foot)
    rows.push(MOTION_COLUMNS.map((c) => row[c] ?? null))
    track.push(sample)
  }
  const dismount = 1000 + DRIVE_S * 1000
  return {
    dump: { schema: MOTION_SCHEMA, columns: MOTION_COLUMNS, rows, events: [[0, 1, MOTION_BODY_LOD, 0]], droppedRows: 0, droppedEvents: 0, notRecorded: [], slowAnswers: [] },
    track,
    marks: [{ name: 'dismount', from: dismount - 20, to: dismount + 500, cut: true }],
    phases: [{ name: 'night-drive', from: 1000, to: dismount }, { name: 'sprint-jump', from: dismount, to: dismount + 4500 }, { name: 'storefront', from: dismount + 4500, to: 1000 + end * 1000 }],
    did: { ...DID },
  }
}

const run = (options, extra = {}) => analyzeSlice2({ ...session(options), pageErrors: [], lateCompiles: 0, anomalies: [], ...extra })
const of = (result, id) => result.checks.find((c) => c.id === id)
const ok = (result, id) => assert.equal(of(result, id).status, 'pass', `${id}: ${JSON.stringify(of(result, id))}`)
const NEW = ['slice-played', 'night-speed', 'night-streaming', 'door-transitions', 'interior-camera', 'floor-contact', 'interior-ready']

test('everything the runner imports from the other checks is still there', async () => {
  // The runner needs a GPU, so CI never loads it: a moved helper must fail here.
  const imports = [...readFileSync(new URL('playtest-slice2.mjs', import.meta.url), 'utf8').matchAll(/^import \{ ([^}]+) \} from '(\.[^']+)'$/gm)]
  assert.ok(imports.length >= 6)
  for (const [, names, from] of imports) {
    const module = await import(from)
    for (const name of names.split(', ')) assert.ok(name in module, `${from} exports no ${name}`)
  }
})

test('a clean night drive and shop visit passes every check, at 30 and 60 fps', () => {
  for (const fps of [30, 60]) {
    const result = run({ fps })
    assert.equal(result.verdict, 'PASS', `${fps} fps: ${JSON.stringify(result.checks.filter((c) => c.status !== 'pass'))}`)
    assert.equal(exitCodeOf(result.verdict), 0)
    for (const id of [...NEW, 'drive-smooth', 'sim-rate', 'pose-snap', 'yaw-snap', 'speedometer', 'frames-reached', 'eye-jerk', 'taa-reset', 'body-flicker', 'stalls', 'late-compiles', 'page-errors']) ok(result, id)
    assert.equal(of(result, 'night-speed').topKmh, 108)
    assert.equal(of(result, 'door-transitions').changes.length, 2)
  }
})

test('the walk-in samples set the indoors column, and leave the dump given as it was', () => {
  const made = session()
  const before = JSON.stringify(made.dump)
  const jerk = session({ edit: (r, s, t) => { if (t >= 9) r.eyeZ += 0.4 } })
  const result = analyzeSlice2({ ...jerk, pageErrors: [], lateCompiles: 0, anomalies: [] })
  assert.equal(of(result, 'eye-jerk').worst.indoors, true)
  analyzeSlice2({ ...made, pageErrors: [], lateCompiles: 0, anomalies: [] })
  assert.equal(JSON.stringify(made.dump), before)
})

test('a doorway that flips in, out and in again fails, though it ends well', () => {
  const flip = run({ edit: (r, s, t) => { if (t > 6.3 && t < 6.5) s.inside = 0 } })
  const c = of(flip, 'door-transitions')
  assert.equal(c.status, 'fail')
  assert.equal(c.flips.length, 2)
  assert.ok(c.flips.every((f) => f.ms < 500))
  assert.equal(flip.verdict, 'FAIL')
  // And the other way round on the way out: out, in, out.
  assert.equal(of(run({ edit: (r, s, t) => { if (t > 13 && t < 13.2) s.inside = 1 } }), 'door-transitions').status, 'fail')
})

test('a history reset at the door fails the door; one far from it fails only the shared check', () => {
  const reset = (at) => run({ edit: (r, s, t) => { if (Math.abs(t - at) < 0.001) { r.taaReset = 1; r.cutBits = MOTION_CUT['march.maps'] } } })
  const door = of(run(), 'door-transitions').changes[0].at
  const atDoor = reset((door - 1000) / 1000 - DRIVE_S)
  assert.equal(of(atDoor, 'door-transitions').status, 'fail')
  assert.equal(of(atDoor, 'door-transitions').firstResets[0].why[0], 'march.maps')
  assert.equal(of(atDoor, 'taa-reset').status, 'fail')
  const away = reset(9)
  ok(away, 'door-transitions')
  assert.equal(of(away, 'taa-reset').status, 'fail')
})

test('out and in again, however slowly, is not one visit', () => {
  const again = run({ edit: (r, s, t) => { if (t > 8 && t < 9) { s.inside = 0; s.place = null } } })
  assert.equal(of(again, 'door-transitions').status, 'fail')
  assert.match(of(again, 'door-transitions').why, /4 changes/)
  assert.match(of(again, 'slice-played').why, /4 times/)
})

test('the separate room opening instead of the walk-in fails', () => {
  const c = of(run({ edit: (r, s, t) => { if (t > 6) s.separate = 1 } }), 'door-transitions')
  assert.equal(c.status, 'fail')
  assert.match(c.why, /separate room/)
})

test('a missing interior floor fails: a drop, sunk feet, a feet teleport or the eye falling', () => {
  const floor = (edit) => of(run({ edit }), 'floor-contact')
  // The feet and the eye fall through the floor inside the shop.
  const fell = floor((r, s, t) => { if (t > 9) { const down = Math.min(1.5, (t - 9) * 5); s.y -= down; r.eyeY -= down } })
  assert.equal(fell.status, 'fail')
  assert.ok(fell.worstBelowFloorM > 1.4)
  assert.ok(fell.first.some((f) => f.fault === 'under the floor' || f.fault === 'feet fell'))
  // Sinking too slowly to be a fall is still under the floor.
  assert.equal(floor((r, s, t) => { if (t > 6.5) s.y -= Math.min(1.2, (t - 6.5) * 0.4) }).status, 'fail')
  assert.ok(floor((r, s, t) => { if (t > 9) s.z += 1.2 }).first.some((f) => f.fault === 'feet teleported'))
  assert.ok(floor((r, s, t) => { if (t > 9 && t < 10) r.eyeY -= 1 }).first.some((f) => f.fault === 'eye fell'))
  // The jump out on the street is no fault.
  ok(run(), 'floor-contact')
})

test('an eye jerk indoors or in the doorway fails, and an aim mark does not excuse it there', () => {
  const jerk = (at) => ({ edit: (r, s, t) => { if (t >= at) r.eyeZ += 0.4 } })
  for (const at of [9, 6.2]) {
    const result = run(jerk(at))
    assert.equal(of(result, 'interior-camera').status, 'fail', `at ${at}`)
    assert.equal(of(result, 'eye-jerk').status, 'fail')
  }
  const made = session(jerk(9))
  const marks = [...made.marks, { name: 'aim', from: 1000 + 16_000, to: 1000 + 18_000, cut: false }]
  const marked = analyzeSlice2({ ...made, marks, pageErrors: [], lateCompiles: 0, anomalies: [] })
  assert.equal(of(marked, 'eye-jerk').status, 'pass')
  assert.equal(of(marked, 'interior-camera').status, 'fail')
})

test('a jump\'s landing is physics; the same stop without a jump is a jerk', () => {
  const jumped = session({ fps: 30 })
  const rows = jumped.dump.rows.map((row) => Object.fromEntries(MOTION_COLUMNS.map((c, i) => [c, row[i]])))
  // One jump, one landing: its frame and at most the next, each marked alone.
  const marks = landingMarks(rows)
  assert.ok(marks.length >= 1 && marks.length <= 2 && marks.every((m) => m.to - m.from === 1) && marks.at(-1).to - marks[0].from <= 61, JSON.stringify(marks))
  ok(run({ fps: 30 }), 'eye-jerk')
  const quiet = run({ fps: 30, edit: (r) => { r.keys &= ~key('Space') } })
  assert.equal(of(quiet, 'eye-jerk').status, 'fail')
  assert.equal(of(quiet, 'slice-played').status, 'not-measured')
  // A sideways snap on the landing's own frame is not excused.
  const landing = landingMarks(rows)[0].from + 1
  assert.equal(of(run({ fps: 30, edit: (r) => { if (r.now >= landing - 0.5) r.eyeX += 0.3 } }), 'eye-jerk').status, 'fail')
})

test('after the landing, a snap aside or down is still a jerk', () => {
  for (const fps of [30, 60]) {
    const made = session({ fps })
    const rows = made.dump.rows.map((row) => Object.fromEntries(MOTION_COLUMNS.map((c, i) => [c, row[i]])))
    const landed = landingMarks(rows)[0].from + 0.5
    // (A drop on the landing's frame smaller than a frame of the fall, 13 cm at 30 fps, looks to the eye like landing
    // a frame later, and passes: hence 0.2 here.)
    // Aside and down from the frame after the landing's (inside the 60 ms once excused whole); back up, or further
    // down, on the landing's own.
    const later = landed + 1, at = landed - 0.5
    for (const [from, spoil] of [[later, (r) => { r.eyeX += 0.3 }], [later, (r) => { r.eyeY -= 0.3 }], [later, (r) => { r.eyeY += 0.12 }], [at, (r) => { r.eyeY += 0.12 }], [at, (r) => { r.eyeY -= 0.2 }]]) {
      const result = run({ fps, edit: (r) => { if (r.now >= from) spoil(r) } })
      assert.equal(of(result, 'eye-jerk').status, 'fail', `${fps} fps: ${spoil}`)
    }
  }
})

test('too few samples, a covered visit and missing feet are not measured', () => {
  const made = session()
  const thin = analyzeSlice2({ ...made, track: made.track.filter((s, i) => i % 10 === 0), pageErrors: [], lateCompiles: 0, anomalies: [] })
  for (const id of ['night-streaming', 'door-transitions', 'interior-camera', 'floor-contact', 'interior-ready', 'slice-played']) assert.equal(of(thin, id).status, 'not-measured', id)
  assert.equal(thin.verdict, 'INCOMPLETE')
  // A screen over the whole visit hides a camera snap: nothing there was looked at.
  const covered = run({ edit: (r, s, t) => { if (t > 4.5) r.covered = 1; if (t > 9) r.eyeZ += 2 } })
  for (const id of ['door-transitions', 'interior-camera']) assert.equal(of(covered, id).status, 'not-measured', id)
  // Thin only through the sprint and the jump: what was seen of them is not the whole.
  const sprint = analyzeSlice2({ ...made, track: made.track.filter((s) => s.now < 9000 || s.now > 13_000 || (s.now > 10_000 && s.now < 11_300)), pageErrors: [], lateCompiles: 0, anomalies: [] })
  assert.match(of(sprint, 'slice-played').why, /in the sprint and jump, the walk-in samples cover/)
  assert.equal(sprint.verdict, 'INCOMPLETE')
  // Covered indoors only: the doorway was seen, the room was not.
  const room = run({ edit: (r, s, t) => { if (t > 7 && t < 11.5) r.covered = 1 } })
  ok(room, 'door-transitions')
  assert.equal(of(room, 'interior-camera').status, 'not-measured')
  for (const axis of ['x', 'z']) {
    assert.equal(of(run({ edit: (r, s) => { if (s.inside) s[axis] = null } }), 'floor-contact').status, 'not-measured', axis)
  }
})

test('a night drive that never got to speed is not measured', () => {
  const slow = run({ speed: 20 })
  assert.equal(of(slow, 'night-speed').status, 'not-measured')
  assert.equal(of(slow, 'slice-played').status, 'not-measured')
  assert.match(of(slow, 'slice-played').why, /never reached 90 km\/h/)
  assert.equal(slow.verdict, 'INCOMPLETE')
  assert.equal(exitCodeOf(slow.verdict), 3)
  // By day it is no night drive.
  assert.equal(of(run({ hour: 12 }), 'night-speed').status, 'not-measured')
  ok(run({ hour: 3 }), 'night-speed')
  // Thrown past 90 for a moment is not speed held.
  const spike = run({ speed: 20, edit: (r, s, t) => { if (r.carId && t > -4 && t < -3.5) r.kmh = 130 } })
  assert.equal(of(spike, 'night-speed').status, 'not-measured')
})

test('without a real walk in and out, a sprint and a jump, the slice was not played', () => {
  const why = (options, pattern) => {
    const c = of(run(options), 'slice-played')
    assert.equal(c.status, 'not-measured')
    assert.match(c.why, pattern)
  }
  const outside = run({ edit: (r, s) => { s.inside = 0 } })
  assert.equal(outside.verdict, 'INCOMPLETE')
  for (const id of ['door-transitions', 'interior-camera', 'floor-contact', 'interior-ready']) assert.equal(of(outside, id).status, 'not-measured', id)
  why({ edit: (r, s) => { s.inside = 0 } }, /never walked into/)
  why({ edit: (r, s, t) => { if (t > 7) s.inside = 0 } }, /never stayed inside/)
  why({ edit: (r, s, t) => { if (t > 6.3) s.inside = 1 } }, /never stayed inside/)
  why({ edit: (r) => { r.keys &= ~key('ShiftLeft') } }, /no sprint/)
  why({ edit: (r) => { r.keys &= ~key('Space') } }, /no jump/)
  // Space pressed with the feet staying down is no jump.
  why({ edit: (r, s, t) => { if (t > 0) s.y = FLOOR } }, /no jump/)
  const made = session()
  const failed = [{ mount: 'engine' }, { dismount: 'engine' }, { drive: { ended: 'stopped', shopLeftM: 900 } }, { drive: { ended: 'stopped', shopLeftM: null } }, { drive: { ended: 'timeout', shopLeftM: 4 } }, { drive: { ended: 'lost', shopLeftM: 4 } }, { drive: undefined }, { approach: { how: 'placed' } },
    { visit: { entered: false } }, { visit: { entered: true, exited: false } }, { shopId: 'another' }, { shopId: undefined }, { sprintJump: { setDownM: 80 } }]
  for (const did of [...failed.map((spoilt) => ({ ...DID, ...spoilt })), undefined]) {
    const result = analyzeSlice2({ ...made, did, pageErrors: [], lateCompiles: 0, anomalies: [] })
    assert.equal(of(result, 'slice-played').status, 'not-measured', JSON.stringify(did))
    assert.equal(result.verdict, 'INCOMPLETE')
  }
  // Height gained after the scripted stretch ended is not the scripted jump's.
  const cut = made.phases.map((p) => ({ ...p, ...(p.name === 'sprint-jump' ? { to: 10_950 } : p.name === 'storefront' ? { from: 10_951 } : {}) }))
  assert.match(of(analyzeSlice2({ ...made, phases: cut, pageErrors: [], lateCompiles: 0, anomalies: [] }), 'slice-played').why, /no jump/)
  // A sprint and a hop on the way to the door are not the scripted ones.
  const elsewhere = analyzeSlice2({ ...made, phases: made.phases.map((p) => ({ ...p, name: p.name === 'sprint-jump' ? 'approach' : p.name })), pageErrors: [], lateCompiles: 0, anomalies: [] })
  assert.match(of(elsewhere, 'slice-played').why, /no sprint on foot; no jump on foot/)
})

test('a shader compiled in the night drive, and a page error, fail', () => {
  const late = run({}, { lateCompiles: 1 })
  assert.equal(of(late, 'late-compiles').status, 'fail')
  assert.equal(late.verdict, 'FAIL')
  const thrown = run({}, { pageErrors: ['boom'] })
  assert.equal(of(thrown, 'page-errors').status, 'fail')
  assert.equal(of(thrown, 'interior-ready').status, 'fail')
})

test('sectors late ahead of the car, or a shop not ready, fail', () => {
  const counted = run({ edit: (r, s, t) => { if (t > -3) s.late = 6 } })
  assert.equal(of(counted, 'night-streaming').status, 'fail')
  assert.equal(of(counted, 'night-streaming').lateSectors, 2)
  // The world zeroed its counter part way: what it counts afterwards is still late.
  const zeroed = (after) => of(run({ edit: (r, s, t) => { if (t > -5) s.late = t > -3 ? after : 6 } }), 'night-streaming')
  assert.equal(zeroed(0).lateSectors, 2)
  assert.equal(zeroed(3).lateSectors, 5)
  assert.equal(of(run({ edit: (r, s, t) => { if (t > -3) s.late = 0 } }), 'night-streaming').status, 'pass')
  for (const kind of ['late_sector_in_frustum', 'tile_load_failure', 'pool_exhausted', 'invisible_hit']) {
    assert.equal(of(run({}, { anomalies: [{ kind, summary: 'x', atMs: 4000 }] }), 'night-streaming').status, 'fail', kind)
  }
  // Streaming still under way is told, not failed: a fast car always wants more.
  assert.equal(of(run(), 'night-streaming').worstWanted, 12)
  ok(run(), 'night-streaming')
  const unready = run({ edit: (r, s, t) => { if (t > 5 && t < 5.5) s.ready = 0 } })
  assert.equal(of(unready, 'interior-ready').status, 'fail')
  const glitch = (atMs) => of(run({}, { anomalies: [{ kind: 'pedestrian_glitch', summary: 'x', atMs }] }), 'interior-ready').status
  assert.equal(glitch(1000 + 15_000), 'fail')
  assert.equal(glitch(2000), 'pass')
  assert.equal(glitch(undefined), 'fail')
})

test('missing data is never a pass', () => {
  const made = session()
  const blind = analyzeSlice2({ ...made, track: [], lateCompiles: undefined, pageErrors: undefined, anomalies: undefined })
  assert.equal(blind.verdict, 'INCOMPLETE')
  for (const id of [...NEW, 'late-compiles', 'page-errors']) assert.equal(of(blind, id).status, 'not-measured', id)
  const noReport = run({}, { anomalies: undefined })
  assert.equal(of(noReport, 'night-streaming').status, 'not-measured')
  assert.equal(of(noReport, 'interior-ready').status, 'not-measured')
  assert.equal(of(run({ edit: (r, s) => { s.late = undefined } }), 'night-streaming').status, 'not-measured')
  assert.equal(of(run({ edit: (r, s, t) => { if (t > 0) s.y = null } }), 'floor-contact').status, 'not-measured')
  assert.throws(() => analyzeSlice2({ dump: { schema: 'other' } }))
})

test('the summary is named for this slice, and keeps the skipped frames and slow answers', () => {
  const made = session()
  made.dump.slowAnswers = [{ at: 1500, kind: 'blast', ms: 180, queueWaitMs: 1, waitHereMs: 0, supportMs: 20 }]
  const result = analyzeSlice2({ ...made, pageErrors: [], lateCompiles: 0, anomalies: [] })
  const text = markdownSlice2(result, { head: 'abc' })
  assert.match(text, /^# Gameplay Slice 2: PASS/)
  assert.match(text, /frames skipped below the sim-rate bar/)
  assert.match(text, /## Slowest mover answers \(1 slow\)/)
  assert.equal(of(result, 'sim-rate').slowAnswers, 1)
  // The shared check counts the first second of driving, which has no rate yet, as left for `sim-rate`: no more.
  assert.ok(of(result, 'drive-smooth').leftForSimRate <= 60)
})

// Run as the browser runs it: from its source alone, so that a name from outside it fails here.
const page = (0, eval)(`(${inPage})`)

/** `__slice` over a made-up engine on a clock of its own, run by `go`. `tick(ms, held)` moves the world on. */
async function played(engine, go, tick, route) {
  let run
  const restore = virtualClock((ms) => tick?.(ms, run.held))
  run = playing(engine, route)
  try { return await go(run) } finally { run.done(); restore() }
}

test('a sprint and a jump say how fast and how high', async () => {
  // Feet that run at 4.5 m/s while Shift and W are held, and rise 0.8 m after the key handler's Space.
  const feet = [0, 0, 0]
  let air = -1
  const said = await played({ me: { feet: { at: feet } } }, (run) => {
    globalThis.engine.input.tap = () => { air = 0 }
    return run.slice.sprintJump()
  }, (ms, held) => {
    if (held.has('ShiftLeft') && held.has('KeyW')) feet[0] += 0.045 * ms
    if (air >= 0) air += ms / 1000
    feet[1] = air > 0 && air < 0.8 ? 8 * Math.sin((Math.PI * air) / 0.8) : 0
  })
  assert.ok(Math.abs(said.topMs - 4.5) < 0.6, JSON.stringify(said))
  assert.ok(Math.abs(said.jumpM - 0.8) < 0.1, JSON.stringify(said))
  assert.ok(said.metres > 9 && said.metres < 12, JSON.stringify(said))
})

/**
 * A walk in and out of a made-up shop: the door at the origin, the street toward -z, a room 6 m by 6 m toward +z, and a
 * doorway `half` metres to each side of the middle. `moved(t, feet)` may throw the player elsewhere.
 */
async function visitThe({ half = 0.35, start = [0.7, -3], moved = null }) {
  const feet = [start[0] * 10, 0, start[1] * 10]
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  let t = 0
  return played({
    pose, me: { feet: { at: feet } },
    walkIn: { placementFor: () => ({ doorX: 0, doorZ: 0, nx: 0, nz: -1, floorYCells: 0 }), isWalkInReady: () => true, get inside() { return feet[2] > 2.5 && feet[2] < 60 && Math.abs(feet[0]) < 30 }, currentPlace: null },
  }, async (run) => ({ said: await run.slice.visit(100), notes: run.slice.notes, ms: t }), (ms, held) => {
    t += ms
    moved?.(t, feet)
    if (!held.has('KeyW')) return
    const x = feet[0] + Math.sin(pose.yaw) * 0.014 * ms, z = feet[2] - Math.cos(pose.yaw) * 0.014 * ms
    // Through the wall only by the doorway.
    if ((feet[2] < 0) !== (z < 0) && Math.abs(x) > half * 10) return
    feet[0] = x; feet[2] = z
  })
}

test('a start off to one side of a narrow door comes onto its line, goes in and out', async () => {
  // Straight at the point 3 m in, this start meets the wall 0.35 m off the middle.
  const { said, notes } = await visitThe({ half: 0.2 })
  assert.deepEqual(said, { entered: true, exited: true })
  assert.deepEqual(notes, [])
})

test('a door that cannot be got through is tried again, and says what it saw', async () => {
  const { said, notes } = await visitThe({ half: -1 })
  assert.equal(said.entered, false)
  assert.equal(said.moved, false)
  assert.ok(said.depth < 0 && said.offDoorM < 1, JSON.stringify(said))
  assert.deepEqual([said.inside, said.ready, said.door.length, said.feet.length], [false, true, 3, 3])
  assert.ok(notes.some((n) => /backed off to try again/.test(n)), notes.join())
})

test('a player moved away from the door mid-walk is told as moved, and not walked for long', async () => {
  let thrown = false
  const { said, notes, ms } = await visitThe({ moved: (t, feet) => { if (t > 3600 && !thrown) { thrown = true; feet[0] = 1800; feet[2] = 500 } } })
  assert.equal(said.entered, false)
  assert.equal(said.moved, true)
  assert.ok(said.offDoorM > 100, JSON.stringify(said))
  assert.ok(ms < 7500, `${ms} ms`)
  assert.deepEqual(notes, [])
})

test('a player moved mid-slice has not played it; the runner\'s own placement is no move', () => {
  const at = (edit, marks = []) => {
    const made = session({ edit })
    return of(analyzeSlice2({ ...made, marks: [...made.marks, ...marks], pageErrors: [], lateCompiles: 0, anomalies: [] }), 'slice-played')
  }
  const away = (r, s, t) => { if (t > 15) { s.x += 180; r.eyeX += 180 } }
  const moved = at(away)
  assert.equal(moved.status, 'not-measured')
  assert.match(moved.why, /the player was moved 180 m mid-slice/)
  // A placement of the runner's own, though a later walk says nothing of it.
  assert.match(at(() => {}, [{ name: 'setup', from: 1000 + (DRIVE_S + 1) * 1000, to: 1000 + (DRIVE_S + 2) * 1000, cut: true }]).why, /set the player down on the way/)
  assert.doesNotMatch(at(() => {}).why ?? '', /was moved/)
  const t = 1000 + (DRIVE_S + 15) * 1000
  assert.doesNotMatch(at(away, [{ name: 'setup', from: t - 100, to: t + 100, cut: true }]).why ?? '', /was moved/)
})

test('an anomaly from after play ended is not the slice\'s', () => {
  const made = session()
  const endMs = made.dump.rows.at(-1)[MOTION_COLUMNS.indexOf('now')]
  const anomalies = [
    { kind: 'frame_stall', behindLoader: false, summary: 'Frame stall 267 ms', atMs: endMs + 400, detail: { gapMs: 267 } },
    { kind: 'late_sector_in_frustum', summary: 'late', atMs: endMs + 500 },
  ]
  const result = analyzeSlice2({ ...made, endMs, pageErrors: [], lateCompiles: 0, anomalies })
  for (const id of ['stalls', 'night-streaming', 'interior-ready']) ok(result, id)
  const open = analyzeSlice2({ ...made, pageErrors: [], lateCompiles: 0, anomalies })
  for (const id of ['stalls', 'night-streaming']) assert.equal(of(open, id).status, 'fail', id)
})

/** A made-up engine's frames: each takes the time since the last to `watch`'s listeners and then draws what the pose
 *  says (frame-loop.ts's order). Its `requestAnimationFrame` is asked for before anything of the runner's, so that in
 *  every frame the engine draws first, as in the page. */
function drawing(paused = () => false) {
  const watchers = new Set(), drawn = []
  let last = performance.now(), live = true, frames = 0
  const draw = () => {
    if (!live) return
    const now = performance.now(), gap = now - last
    last = now
    // (Paused or covered, the watchers are told of the frame and nothing is drawn.)
    const covered = paused(now)
    if (!covered) frames++
    const watched = watchers.size > 0
    for (const each of watchers) each(gap)
    const { pose, me } = globalThis.engine
    if (!covered) drawn.push({ now, dt: gap, watched, yaw: pose.yaw, feet: [...(me.feet?.at ?? [0, 0, 0])] })
    requestAnimationFrame(draw)
  }
  requestAnimationFrame(draw)
  return { watch: (each) => { watchers.add(each); return () => watchers.delete(each) }, drawnFrames: () => frames, watchers, drawn, stop: () => { live = false } }
}

/** `__slice` over a made-up engine, which keeps what was held and what reached the key handlers. */
function playing(engine, route = { from: [0, 0], to: [800, -600] }, { ownFrames = false, paused } = {}) {
  const held = new Set(), taps = []
  const had = { engine: globalThis.engine, raf: globalThis.requestAnimationFrame }
  // (A test with a frame clock of its own keeps it.)
  if (!ownFrames) globalThis.requestAnimationFrame = (step) => setTimeout(() => step(performance.now()), 8)
  const frames = drawing(paused)
  globalThis.engine = {
    input: { hold: (code, on) => (on ? held.add(code) : held.delete(code)), tap: (code) => taps.push({ code, held: [...held] }) },
    me: { feet: { at: [0, 0, 0] } }, pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, watch: frames.watch, drawnFrames: frames.drawnFrames, ...engine,
  }
  page({ route, shop: { id: 'shop', x: 0, z: 0, nx: 0, nz: -1 } })
  const done = () => { frames.stop(); globalThis.engine = had.engine; globalThis.requestAnimationFrame = had.raf; delete globalThis.__slice }
  return { slice: globalThis.__slice, held, taps, done, frames }
}

test('the scripted jump and the hop to get unstuck reach the key handler, which alone jumps', async () => {
  await played({}, async (sprint) => {
    await sprint.slice.sprintJump()
    assert.deepEqual(sprint.taps.map((t) => t.code), ['Space'])
    for (const code of ['KeyW', 'ShiftLeft', 'Space']) assert.ok(sprint.taps[0].held.includes(code), code)
    assert.equal(sprint.held.size, 0)
  })
  await played({ alive: { where: () => ({ at: [500, 0, 0] }) } }, async (stuck) => {
    await stuck.slice.walkToCar(2500)
    assert.deepEqual(stuck.taps.map((t) => t.code), ['Space'])
    assert.deepEqual(stuck.slice.notes, ['stuck on a walk: hopped'])
    assert.equal(stuck.held.size, 0)
  })
})

test('a car set down faces along the street, whichever way its motor calls its front', async () => {
  for (const front of FRONTS.keys()) {
    let turned
    const car = { motor: { front } }
    const set = playing({ summonCar: async () => car, ground: () => 0, alive: { where: () => null, place: (thing, at, q) => { turned = q } } })
    try {
      await set.slice.setDown(0, 0)
      const [, y, , w] = turned, q = 2 * Math.atan2(y, w), [x, , z] = FRONTS[front]
      // A turn of q about +y takes (x, z) to (x cos q + z sin q, z cos q - x sin q).
      assert.ok(Math.abs(x * Math.cos(q) + z * Math.sin(q) - 0.8) < 1e-9 && Math.abs(z * Math.cos(q) - x * Math.sin(q) + 0.6) < 1e-9, `front ${front}`)
    } finally { set.done() }
  }
})

test('the drive says how it ended: stopped at the shop, out of time or out of the car', async () => {
  const car = (at) => ({ riding: {}, telemetry: { kmh: 0 }, where: () => ({ at, front: [1, 0, 0] }) })
  for (const [alive, ms, ended] of [[car([0, 0, 0]), 1000, 'stopped'], [car([-8000, 0, 6000]), 120, 'timeout'], [{ riding: null }, 1000, 'lost']]) {
    const drive = playing({ alive })
    try { assert.equal((await drive.slice.nightDrive(ms)).ended, ended) } finally { drive.done() }
  }
})

test('the walk to the door sprints while it is far, so that a drive that stopped short is still walked', async () => {
  // Feet that move toward the door, 60 m off, by the keys held: at ten times the game's speeds, to keep this short.
  const feet = [0, 0, 600], shift = []
  const walk = playing({
    me: { feet: { at: feet }, walk: () => {} }, world: { stats: { wanted: 0, stale: 0 } },
    walkIn: { placementFor: () => ({ doorX: 0, doorZ: 3, nx: 0, nz: -1, floorYCells: 0 }), isWalkInReady: () => true },
  })
  let was = performance.now()
  const moving = setInterval(() => {
    const now = performance.now(), dt = (now - was) / 1000
    was = now
    if (!walk.held.has('KeyW')) return
    const far = feet[2] / 10
    shift.push({ far, held: walk.held.has('ShiftLeft') })
    feet[2] -= Math.min(feet[2], (walk.held.has('ShiftLeft') ? 45 : 14.4) * 10 * dt)
  }, 8)
  try {
    assert.equal((await walk.slice.approach()).how, 'walked')
    assert.ok(shift.some((s) => s.held && s.far > 30), 'no sprint while far')
    assert.ok(shift.some((s) => !s.held && s.far < 6), 'no walk at the end')
    assert.equal(walk.held.size, 0)
  } finally { clearInterval(moving); walk.done() }
})

/**
 * A made-up pavement along +x: the shop's door at the origin facing -z, its room toward +z behind a doorway `half`
 * metres to each side. A post of `posts` ([x, z] m) stops a walker as a street prop does (person.ts): the part of a
 * step into it is taken away, so a walk straight at it stands still and one past its side slides by. A car of `cars`
 * ([x0, z0, x1, z1] m) is flat-sided: walked into, it holds. Cells stream for 3 s after the player is moved. `early`
 * counts the frames sprinted while they did.
 */
function pavement({ at, posts = [], cars = [], half = 0.9 }) {
  const pose = { x: at[0], y: 0, z: at[1], yaw: 0, pitch: 0 }
  const feet = [at[0] * 10, 0, at[1] * 10]
  const world = { pose, feet, on: true, t: 0, movedAt: -Infinity, early: 0, jumped: 0 }
  const inCar = (x, z) => cars.some(([x0, z0, x1, z1]) => x > x0 * 10 - 2 && x < x1 * 10 + 2 && z > z0 * 10 - 2 && z < z1 * 10 + 2)
  const near = (x, z) => inCar(x, z) || posts.some(([px, pz]) => Math.hypot(x - px * 10, z - pz * 10) < 4)
  world.engine = {
    pose,
    me: {
      get feet() { return world.on ? { at: feet } : null },
      walk(on) { world.on = on; world.movedAt = world.t; if (on) { feet[0] = pose.x * 10; feet[2] = pose.z * 10 } },
      footPushOut: (x, y, z, radius, out) => (near(x, z) ? Object.assign(out, [1, 0, 0]) : null),
    },
    ground: () => 0,
    kind: () => 0,
    world: { stats: { get wanted() { return world.t - world.movedAt < 3000 ? 5 : 0 }, stale: 0 } },
    walkIn: { placementFor: () => ({ doorX: 0, doorZ: 0, nx: 0, nz: -1, floorYCells: 0 }), isWalkInReady: () => true, get inside() { return feet[2] > 2.5 && feet[2] < 60 && Math.abs(feet[0]) < 30 }, currentPlace: null },
  }
  world.tick = (ms, held) => {
    world.t += ms
    if (!world.on || !held.has('KeyW')) return
    if (held.has('ShiftLeft') && world.t - world.movedAt < 3000 && Number.isFinite(world.movedAt)) world.early++
    const speed = (held.has('ShiftLeft') ? 0.045 : 0.0144) * ms
    let dx = Math.sin(pose.yaw) * speed, dz = -Math.cos(pose.yaw) * speed
    for (const [px, pz] of posts) {
      const x = feet[0] - px * 10, z = feet[2] - pz * 10, far = Math.hypot(x, z)
      if (Math.hypot(x + dx, z + dz) >= 4 || !far) continue
      const into = (dx * x + dz * z) / far
      if (into < 0) { dx -= (into * x) / far; dz -= (into * z) / far }
    }
    if (inCar(feet[0] + dx, feet[2])) dx = 0
    if (inCar(feet[0] + dx, feet[2] + dz)) dz = 0
    const to = feet[2] + dz
    if ((feet[2] < 0) !== (to < 0) && Math.abs(feet[0] + dx) > half * 10) return
    feet[0] += dx; feet[2] = to
  }
  return world
}
const ALONG = { from: [-10_000, 0], to: [0, 0] }
const onPavement = (world, go) => played(world.engine, go, (ms, held) => world.tick(ms, held), ALONG)
const fromDoor = (world) => Math.hypot(world.feet[0], world.feet[2]) / 10

test('left far from the shop, the player is set down on a clear spot and the world waited for before the sprint', async () => {
  // 80 m short, in the road; a post stands where the player would first be set down.
  const world = pavement({ at: [-80, -8], posts: [[-28, -2]] })
  const { said, marks, sprinted, left, approach } = await onPavement(world, async (run) => {
    const said = await run.slice.sprintJump()
    const left = fromDoor(world), sprinted = world.early
    return { said, left, sprinted, marks: [...run.slice.marks], approach: await run.slice.approach() }
  })
  assert.equal(said.setDownM, 80)
  assert.equal(sprinted, 0, 'sprinted while the cells were still streaming')
  assert.ok(Math.abs(said.topMs - 4.5) < 0.6 && said.metres > 9, JSON.stringify(said))
  assert.ok(left > 8 && left < 20, `${left} m left to walk`)
  const cut = marks.find((m) => m.name === 'setup')
  assert.ok(cut.cut && cut.to - cut.from > 3000 && cut.to - cut.from < 20_000, JSON.stringify(cut))
  assert.equal(approach.how, 'walked')
})

test('a car in the way of the walk to the door is stepped round', async () => {
  const world = pavement({ at: [-20, -3], cars: [[-10.5, -4, -9.5, -2]] })
  const { how, notes } = await onPavement(world, async (run) => ({ ...(await run.slice.approach()), notes: run.slice.notes }))
  assert.equal(how, 'walked')
  assert.ok(notes.includes('stuck on a walk: stepped round'), notes.join())
  assert.ok(fromDoor(world) < 4.7, `${fromDoor(world)} m`)
})

test('a walk that cannot be made sets the player down where nothing stands', async () => {
  // Shut in where the walk starts; a post stands 3 m out, where it was to end.
  const posts = [[0, -3], [-19.7, -3], [-20.3, -3], [-20, -3.3], [-20, -2.7]]
  const world = pavement({ at: [-20, -3], posts })
  const got = await onPavement(world, async (run) => ({ approach: await run.slice.approach(), at: [...world.feet], visit: await run.slice.visit(100) }))
  assert.equal(got.approach.how, 'placed')
  assert.ok(posts.every(([x, z]) => Math.hypot(got.at[0] - x * 10, got.at[2] - z * 10) >= 4), got.at.join())
  assert.deepEqual(got.visit, { entered: true, exited: true })
})

test('a post on the door\'s line is passed by going round to the front of the shop', async () => {
  const world = pavement({ at: [0, -3], posts: [[0, -1.8]] })
  const { said, notes } = await onPavement(world, async (run) => ({ said: await run.slice.visit(100), notes: run.slice.notes }))
  assert.deepEqual(said, { entered: true, exited: true })
  assert.ok(notes.some((n) => /backed off to try again from a side/.test(n)), notes.join())
})

test('a drive that brakes to rest well short drives on and stops near the shop', async () => {
  // A car 300 m short that brakes at 12 m/s², harder than the braking point allows for.
  const car = { x: -3000, v: 0 }
  const alive = { riding: {}, get telemetry() { return { kmh: car.v * 3.6 } }, where: () => ({ at: [car.x, 0, 0], front: [1, 0, 0] }) }
  let samples = 0
  const drive = await played({ alive }, (run) => {
    Object.defineProperty(globalThis.engine, 'totalGpuMs', { get: () => samples++ % 4 === 0 ? 32 : 28 })
    return run.slice.nightDrive(75_000)
  }, (ms, held) => {
    const s = ms / 1000
    car.v = held.has('Space') || held.has('KeyS') ? Math.max(0, car.v - 12 * s) : held.has('KeyW') ? car.v + 6 * s : car.v
    car.x += car.v * s * 10
  }, { from: [-10_000, 0], to: [0, 0] })
  assert.equal(drive.ended, 'stopped', JSON.stringify(drive))
  assert.ok(samples > 20)
  assert.deepEqual(drive.totalGpuMs, { samples, p50: 28, p95: 32 })
  assert.ok(drive.shopLeftM <= 30 && drive.shopLeftM >= -5, JSON.stringify(drive))
})

/** A browser whose frames last `lengths` (ms) in turn: the timers due by a frame run first, then the frame's
 *  `requestAnimationFrame` callbacks, in the order they were asked for. */
function unevenFrames(lengths, tick) {
  const had = { raf: globalThis.requestAnimationFrame, timeout: globalThis.setTimeout, now: performance.now }
  let clock = 1000, n = 0, live = true, asked = []
  const timers = []
  performance.now = () => clock
  globalThis.setTimeout = (fn, ms = 0) => { timers.push({ at: clock + Math.max(1, ms), fn }) }
  globalThis.requestAnimationFrame = (step) => { asked.push(step) }
  const pump = async () => {
    if (!live) return
    const ms = lengths[n++ % lengths.length], end = clock + ms
    tick?.(ms)
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      if (!timers.length || timers[0].at > end) break
      const next = timers.shift()
      clock = next.at
      next.fn()
      await new Promise((done) => setImmediate(done))
    }
    clock = end
    const now = asked
    asked = []
    for (const step of now) step(clock)
    setImmediate(pump)
  }
  setImmediate(pump)
  return () => { live = false; performance.now = had.now; globalThis.setTimeout = had.timeout; globalThis.requestAnimationFrame = had.raf }
}

/** `go` on uneven frames, of 33, 50 and 83 ms (the live runs' 99th percentile) unless `lengths` says else, the feet walking where the drawn view looks. Says what each frame drew. */
async function onUnevenFrames(go, { yaw = 0, feet = [0, 0, 0], engine = {}, moved, paused, lengths = [33, 50, 83, 33, 33, 50, 83, 83] } = {}) {
  const pose = { x: 0, y: 0, z: 0, yaw, pitch: -0.1 }
  let run
  const restore = unevenFrames(lengths, (ms) => {
    moved?.(performance.now())
    if (!run?.held.has('KeyW')) return
    const step = (run.held.has('ShiftLeft') ? 0.045 : 0.014) * ms
    feet[0] += Math.sin(pose.yaw) * step; feet[2] -= Math.cos(pose.yaw) * step
  })
  run = playing({ pose, me: { feet: { at: feet }, walk: () => {} }, ...engine }, undefined, { ownFrames: true, paused })
  try {
    const said = await go(run)
    // The frames really were uneven.
    if (!paused) assert.deepEqual([...new Set(run.frames.drawn.slice(1).map((f) => Math.round(f.dt)))].sort(), [...new Set(lengths)].sort())
    return { said, drawn: run.frames.drawn, watchers: run.frames.watchers.size, notes: run.slice.notes, marks: run.slice.marks }
  } finally { run.done(); restore() }
}

const wrapped = (a) => Math.atan2(Math.sin(a), Math.cos(a))
/** The furthest (m) the eye, orbiting 4.6 m behind the feet (person.ts), is in a drawn frame from where its last
 *  velocity put it: the analyzer's own measure of a jerk. */
function eyeJerk(drawn) {
  const eye = drawn.map((f) => [f.feet[0] / 10 - 4.6 * Math.sin(f.yaw), f.feet[2] / 10 + 4.6 * Math.cos(f.yaw)])
  let worst = 0
  for (let i = 2; i < drawn.length; i++) {
    const [p, a, b] = [eye[i - 2], eye[i - 1], eye[i]], k = drawn[i].dt / drawn[i - 1].dt
    // (A walk's own start and stop are a key's doing, which the analyzer excuses: only turning frames are told.)
    if (Math.abs(wrapped(drawn[i].yaw - drawn[i - 1].yaw)) < 1e-3) continue
    const turnOnly = [0, 1].map((j) => (b[j] - a[j]) - (a[j] - p[j]) * k)
    worst = Math.max(worst, Math.hypot(...turnOnly))
  }
  return worst
}
const rates = (drawn) => drawn.slice(1).map((f, i) => wrapped(f.yaw - drawn[i].yaw) / (f.dt / 1000))
/** The most one drawn frame turned (rad): the page drops the picture's history past 45 degrees (`MOTION_CUT.turn`). */
const most = (drawn) => Math.max(...drawn.slice(1).map((f, i) => Math.abs(wrapped(f.yaw - drawn[i].yaw))))

test('an eased turn is drawn with each frame\'s own time, on uneven frames: no frame late, no jerk', async () => {
  // (A car that is already in reach: the camera turns to it and nothing is walked.)
  const { drawn, watchers, marks } = await onUnevenFrames(async (run) => {
    await run.slice.walkToCar(2000)
    await new Promise((r) => requestAnimationFrame(r))
  }, { engine: { alive: { where: () => ({ at: [20, 0, 0] }) } } })
  const turned = drawn.findIndex((f) => Math.abs(f.yaw - Math.PI / 2) < 1e-6)
  assert.ok(turned > 0, 'the turn did not end')
  // Every frame up to there is where a smoothstep over the frames' own times has it: none shows the frame before's.
  const over = 1000 * Math.sqrt((6 * (Math.PI / 2)) / 2.4)
  // Counted from the first frame the runner could turn, so that one drawn late is told.
  let t = 0
  for (let i = drawn.findIndex((f) => f.watched); i <= turned; i++) {
    t = Math.min(over, t + drawn[i].dt)
    const k = t / over
    assert.ok(Math.abs(drawn[i].yaw - (Math.PI / 2) * k * k * (3 - 2 * k)) < 1e-9, `frame ${i}: ${drawn[i].yaw}`)
  }
  assert.ok(eyeJerk(drawn.slice(0, turned + 1)) <= BOUNDS.jerkM, `${eyeJerk(drawn)} m`)
  assert.equal(watchers, 0)
  assert.ok(marks.find((m) => m.name === 'aim').to - marks.find((m) => m.name === 'aim').from >= over)
})

test('a walk\'s turn goes with each drawn frame\'s own time, within its bounds', async () => {
  // Facing the car, the walk is under way when the car is suddenly off to the other side.
  const car = [600, 0, 0], feet = [0, 0, 0]
  let movedAt = null
  const { drawn, watchers } = await onUnevenFrames((run) => run.slice.walkToCar(9000), {
    // (A walk turns faster than an eased turn, to get through a door: its bounds hold on frames of up to 50 ms.)
    lengths: [33, 50, 33, 33, 50, 50], yaw: Math.PI / 2, feet, engine: { alive: { where: () => ({ at: car }) } },
    moved: (now) => { if (movedAt === null && now > 3000) { movedAt = now; car[0] = feet[0] - 600; car[2] = feet[2] + 100 } },
  })
  // From the first frame at its fastest to the last, it turns at one rate on the long frames and the short ones alike:
  // a turn sized by the frame before would swing between two thirds and one and a half times that.
  const all = rates(drawn).map(Math.abs), full = (r) => Math.abs(r - 2) < 1e-9
  const cruise = all.slice(all.findIndex(full), all.findLastIndex(full) + 1)
  assert.ok(cruise.length >= 15, `${cruise.length} frames at full turn`)
  assert.ok(cruise.every(full), cruise.join())
  assert.ok(most(drawn) <= 2 * 0.05 + 1e-9, `${most(drawn)} rad in a frame`)
  assert.ok(eyeJerk(drawn) <= BOUNDS.jerkM, `${eyeJerk(drawn)} m`)
  assert.equal(watchers, 0)
})

test('the walk to a door that is behind the player turns round as a hand would', async () => {
  // Just out of the sprint: 20 m up the street from the shop's door (at the origin, the street toward -z), looking away.
  const feet = [0, 0, -200]
  const { said, drawn, watchers, notes } = await onUnevenFrames((run) => run.slice.approach(), {
    yaw: -0.02, feet,
    engine: { walkIn: { placementFor: () => ({ doorX: 0, doorZ: 0, nx: 0, nz: -1, floorYCells: 0 }), isWalkInReady: () => true }, world: { stats: { wanted: 0, stale: 0 } } },
  })
  assert.equal(said.how, 'walked', notes.join())
  assert.ok(Math.abs(wrapped(drawn.at(-1).yaw - Math.PI)) < 0.2, `ends facing ${drawn.at(-1).yaw}`)
  assert.ok(most(drawn) < Math.acos(0.7) / 4, `${most(drawn)} rad in a frame`)
  assert.ok(Math.max(...rates(drawn).map(Math.abs)) <= 1.5 + 1e-9, `${Math.max(...rates(drawn).map(Math.abs))} rad/s`)
  assert.ok(eyeJerk(drawn) <= BOUNDS.jerkM, `${eyeJerk(drawn)} m`)
  assert.equal(watchers, 0)
})

test('nothing is turned while the page draws nothing', async () => {
  // Half a second paused, early in a turn of 90 degrees: the watchers are told of every frame of it.
  const { drawn } = await onUnevenFrames(async (run) => {
    await run.slice.walkToCar(2000)
    await new Promise((r) => requestAnimationFrame(r))
  }, { engine: { alive: { where: () => ({ at: [20, 0, 0] }) } }, paused: (now) => now > 1500 && now < 2000 })
  assert.ok(Math.abs(drawn.at(-1).yaw - Math.PI / 2) < 1e-6, `${drawn.at(-1).yaw}`)
  assert.ok(most(drawn) <= 1.5 * 0.083 + 1e-9, `${most(drawn)} rad in a frame`)
})

test('a page with no hook before its frames is not steered at all', async () => {
  const set = await played({ watch: undefined }, (run) => run.slice.setUp())
  assert.match(set.why, /engine\.watch/)
})

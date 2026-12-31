import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { approachPassed, placeRunner, sprint } from './breach-approach.ts'
import { lookup, report, storefront, type Approach, type Step, type Volume } from './breach-approach-report.ts'

// The two-cell panel steps one cell inward at z=1. z=2 has just a sill.
function trial(sign = 1) {
  const setup: Approach = { sign, target: [0, 12, 0], start: [-80 * sign, 16, 0] }
  const rows: string[] = []
  for (let z = 0; z <= 2; z++) for (let y = 0; y <= 12; y++) {
    const row = Array.from({ length: 21 }, (_, i) => {
      const d = (i - 10) * sign
      const panel = z < 2 && d >= z && d < z + 2
      return panel || (d === 0 && y === 1) ? (16 + 8).toString(32) : '0'
    })
    rows.push(row.join(''))
  }
  const before: Volume = { low: [-10, 0, 0], size: [21, 13, 3], rows }
  const after = { ...before, rows: rows.map(r => '0'.repeat(r.length)) }
  const position = (d: number, z: number): Approach['start'] => [d * sign + (sign < 0 ? 1 : 0), 0, z]
  const leg = (enter = 0, exit = 1, depth = 22, end = -10): Step[] =>
    [-20, -14, -8, -2, 4, 10, 16, depth, 16, 10, 4, -2, -8, end].map((d, i) => ({
      ms: (i + 1) * 100, tickBefore: 300 + 12 * i, substeps: 12, simSeconds: 0.1,
      at: position(d, i < 8 ? enter : exit), speed: i < 8 ? 70 : -62, displayed: 65, groundedFeet: 1,
    }))
  const run = { steps: leg(), start: position(-26, 0), startTick: 300, endTick: 468, reverse: 8,
    fireMs: 210, fireTick: 324, blastMs: 250, fired: 1, blasts: 1, launched: true,
    strikes: [{ at: setup.target }], lostInput: false }
  return { setup, run, before, after, leg }
}

test('both directions accept a stepped panel only with a full return', () => {
  for (const sign of [1, -1]) {
    const { setup, run, before, after } = trial(sign)
    const result = report(setup, run, before, after, 0)
    assert.equal(result.trip, true)
    assert.equal(result.sprint, true)
    assert.equal('firstGap' in result, false)
    assert.ok(approachPassed(result, true))
    assert.deepEqual(result.forward?.removed, [0, sign])
    assert.deepEqual(result.back?.removed, [2 * sign, sign])
    assert.equal(result.insideMs, 800)
    assert.equal(result.outsideMs, 1400)
  }
})

test('a doorway on either leg disqualifies a fast trip even with a solid sill', () => {
  const { setup, run, before, after, leg } = trial()
  for (const [enter, exit] of [[2, 0], [0, 2], [2, 2]]) {
    const result = report(setup, { ...run, steps: leg(enter, exit) }, before, after, 0)
    assert.equal(result.trip, false)
    assert.equal(result.sprint, false)
    assert.equal(result.forward?.outcome, enter ? 'doorway' : 'cleared')
    assert.equal(result.back?.outcome, exit ? 'doorway' : 'cleared')
  }
})

test('a partial return band still disqualifies a completed run', () => {
  const { setup, run, before, after } = trial()
  // Replace one torso layer on the stepped return panel with non-solid material.
  const row = before.rows[25].split('')
  row[12] = '5'
  before.rows[25] = row.join('')
  const result = report(setup, run, before, after, 0)
  assert.equal(result.forward?.outcome, 'cleared')
  assert.equal(result.back?.outcome, 'partial')
  assert.equal(result.trip, false)
})

test('both complete zones must hold 4 m/s, including the outer edges', () => {
  for (const sign of [-1, 1]) {
    const { setup, run, before, after } = trial(sign)
    const score = () => report(setup, run, before, after, 0)
    run.steps[2].at![0] -= 2 * sign // exactly one metre outside
    run.steps[5].at![0] += 2 * sign // exactly one metre inside
    run.steps[6].speed = 0 // beyond the zone
    run.steps[2].speed = run.steps[5].speed = 40
    run.steps[13].speed = -40
    const fast = score()
    assert.ok(fast.trip)
    assert.ok(fast.sprint)
    assert.equal(fast.entry?.belowWalkMs, 0)
    assert.equal(fast.entry?.recoveryMs, null)
    for (const i of [2, 5, 13]) {
      run.steps[i].speed = i === 13 ? -39.99 : 39.99
      const slow = score()
      assert.ok(slow.trip)
      assert.equal(slow.sprint, false)
      run.steps[i].speed = i === 13 ? -40 : 40
    }
  }
})

test('starting the recording inside the zone leaves a valid crossing short of a sprint', () => {
  const { setup, run, before, after } = trial()
  const steps = run.steps.slice(2)
  const result = report(setup, { ...run, steps, start: run.steps[1].at!, startTick: 324,
    fireMs: 310, fireTick: 336, blastMs: 350, reverse: 6 }, before, after, 0)
  assert.ok(result.trip)
  assert.equal(result.entry?.coversZone, false)
  assert.equal(result.sprint, false)
})

test('stall on return lasts through the last sample despite a fast display', () => {
  for (const sign of [-1, 1]) {
    const { setup, run, before, after } = trial(sign)
    run.start[2] = -2
    run.steps[10].groundedFeet = 0
    run.steps[11].speed = -10 // exactly 1 m/s
    run.steps[12].speed = -1.5
    run.steps[13].speed = -1.5
    run.steps[13].ms += 900
    const result = report(setup, run, before, after, 0)
    assert.ok(result.trip)
    assert.equal(result.sprint, false)
    assert.equal(result.exit?.minMps, 0.15)
    assert.equal(result.exit?.belowWalkMs, 200)
    assert.equal(result.exit?.recoveryMs, null)
    assert.equal(result.exit?.peakLateralM, 0.3)
    assert.equal(result.exit?.groundedSamples, 4)
    assert.equal(result.exit?.samples, 5)
    assert.ok(approachPassed(result))
    assert.equal(approachPassed(result, true), false)
  }
})

test('recovery can follow the zone but cannot borrow a sample from the next leg', () => {
  for (const sign of [-1, 1]) {
    const { setup, run, before, after } = trial(sign)
    for (const step of run.steps.slice(4)) step.ms += 900
    run.steps[3].speed = 32
    run.steps[4].speed = 0
    run.steps[5].speed = 9
    run.steps[6].speed = 40 // beyond the inside edge
    const result = report(setup, run, before, after, 0)
    assert.ok(result.trip)
    assert.equal(result.sprint, false)
    assert.equal(result.entry?.belowWalkMs, 200)
    assert.equal(result.entry?.recoveryMs, 300)
    run.steps[6].speed = run.steps[7].speed = 20
    run.steps[8].speed = 70
    assert.equal(report(setup, run, before, after, 0).entry?.recoveryMs, null)
  }
})

test('a genuine round trip can still show a stop, even when the display hides it', () => {
  for (const sign of [-1, 1]) {
    const { setup, run, before, after } = trial(sign)
    run.steps[0].speed = 0 // outside the measured strip
    run.steps[2].speed = 32
    run.steps[3].speed = -2
    run.steps[10].speed = 0.5
    const result = report(setup, run, before, after, 0)
    assert.ok(result.trip)
    assert.equal(result.entry?.minMps, -0.2)
    assert.equal(result.entry?.firstBelowRun?.ms, 300)
    assert.equal(result.entry?.firstBelowWalk?.ms, 400)
    assert.equal(result.entry?.slowest.displayed, 65)
    assert.equal(result.exit?.minMps, -0.05)
    assert.equal(result.exit?.recoveryMs, 100)
    run.steps[10].speed = 65 // fast but moving the wrong way on exit
    assert.equal(report(setup, run, before, after, 0).exit?.minMps, -6.5)
    assert.equal(result.exit?.firstBelowWalk?.ms, 1100)
  }
})

test('both clear bands still need two metres inside, a reversal and one metre back outside', () => {
  const { setup, run, before, after, leg } = trial()
  for (const steps of [leg(0, 0, 21.99), leg(0, 0, 22, -9.99), leg().slice(0, 8)])
    assert.equal(report(setup, { ...run, steps, endTick: 300 + steps.length * 12 }, before, after, 0).trip, false)
  assert.equal(report(setup, { ...run, reverse: null }, before, after, 0).trip, false)
})

test('the first rejected feet distinguish a page discrepancy from a named traversal', () => {
  for (const climbing of [null, 'vaultStep']) {
    const { setup, run, before, after } = trial()
    const rejected: Step['rejected'] = { solver: [4, 0, 0], page: [1, 4, 0], climbing, moves: 1, states: 1 }
    run.steps[4] = { ...run.steps[4], at: null, rejected }
    run.steps[7].at = null
    const result = report(setup, run, before, after, 0)
    assert.deepEqual(result.firstGap, { index: 4, tickBefore: 348, ms: 500,
      reason: climbing ? 'traversal' : 'page/solver mismatch', ...rejected, distanceCm: 50 })
    assert.ok(result.reasons.includes('Missing or discontinuous solver evidence'))
    assert.equal(result.entry?.belowWalkMs, null)
  }
})

test('a deleted reply leaves a tick gap at the next observed row', () => {
  const { setup, run, before, after } = trial()
  run.steps.splice(4, 1)
  run.reverse--
  const result = report(setup, run, before, after, 0)
  assert.deepEqual(result.firstGap, { index: 4, tickBefore: 360, ms: 600, reason: 'tick mismatch', expectedTick: 348 })
  assert.equal(result.trip, false)
})

test('a missing last reply has no observed tick or page time', () => {
  const { setup, run, before, after } = trial()
  run.steps.pop()
  const result = report(setup, run, before, after, 0)
  assert.deepEqual(result.firstGap, { index: 13, reason: 'end tick mismatch', expectedTick: 456, endTick: 468 })
  assert.equal(result.exit?.belowWalkMs, null)
})

test('missing solver replies, truncated volumes and later obstructions cannot pass', () => {
  const { setup, run, before, after } = trial()
  assert.equal(report(setup, run, before, before, 0).forward?.outcome, 'occupied')
  assert.equal(report(setup, run, before, { ...after, rows: after.rows.slice(0, 13) }, 0).back?.outcome, 'missing')
  const sparse = run.steps.slice()
  delete sparse[4]
  const missing = report(setup, { ...run, steps: sparse }, before, after, 0)
  assert.equal(missing.trip, false)
  assert.equal(missing.sprint, false)
  assert.deepEqual(missing.firstGap, { index: 4, reason: 'missing reply', expectedTick: 348 })
  run.steps[1].at = null
  assert.deepEqual(report(setup, run, before, after, 0).firstGap,
    { index: 1, tickBefore: 312, ms: 200, reason: 'missing solver feet' })
  assert.equal(report(setup, run, before, after, 0).forward?.outcome, 'missing')
  assert.equal(report(setup, run, before, after, 0).trip, false)
})

test('removing an entire crossing cannot hide a stall, even after adjusting the reversal', () => {
  // Synthetic 295-reply trip. Rows 157 through 190 span the whole inward crossing.
  const { setup, run, before, after } = trial()
  const steps = Array.from({ length: 295 }, (_, i): Step => {
    const x = i <= 156 ? i - 162 : i <= 190 ? (i - 173) / 3 : i <= 212 ? i - 185 : 27 - (i - 212)
    return { ms: 16 * i, tickBefore: 300 + 2 * i, substeps: 2, simSeconds: 0.016,
      at: [x, 0, 0], speed: i === 173 ? 0 : i <= 212 ? 60 : -60, displayed: 65, groundedFeet: 1 }
  })
  const full = { ...run, steps, start: [-163, 0, 0] as Approach['start'], endTick: 890,
    fireTick: 342, fireMs: 321, blastMs: 600, reverse: 213 }
  const complete = report(setup, full, before, after, 0)
  assert.ok(complete.trip)
  assert.equal(complete.entry?.minMps, 0)
  assert.equal(complete.entry?.belowWalkMs, 1000 / 60)
  assert.equal(complete.entry?.recoveryMs, 1000 / 60)
  // Re-numbering a gap cannot explain a 12-cell jump in two substeps.
  const relabelled = steps.toSpliced(157, 34).map((s, i) => ({ ...s, tickBefore: 300 + 2 * i }))
  const jumped = report(setup, { ...full, steps: relabelled, endTick: 822, reverse: 179 }, before, after, 0)
  assert.equal(jumped.trip, false)
  assert.equal(jumped.firstGap?.reason, 'implausible displacement')
  for (const [first, count] of [[157, 34], [173, 1], [234, 13]]) {
    const cut = { ...full, steps: steps.toSpliced(first, count), reverse: first < 213 ? 213 - count : 213 }
    const result = report(setup, cut, before, after, 0)
    assert.equal(result.trip, false)
    assert.equal(result.sprint, false)
    assert.equal((first < 213 ? result.forward : result.back)?.outcome, 'missing')
    assert.equal(result.entry?.recoveryMs, null)
  }
})

test('use the solver clock and displacement budget even with irregular page delivery', () => {
  const { setup, run, before, after } = trial()
  for (const s of run.steps.slice(4)) s.ms += 900
  assert.ok(report(setup, run, before, after, 0).trip)
  for (const change of [{ tickBefore: 0 }, { substeps: 0 }, { simSeconds: 0.01 }, { speed: null },
    { speed: NaN }, { groundedFeet: null }, { at: [0, 0, 0] }, { at: [4, 10, 0] }]) {
    const steps = structuredClone(run.steps)
    Object.assign(steps[4], change)
    assert.equal(report(setup, { ...run, steps }, before, after, 0).trip, false, JSON.stringify(change))
  }
  for (const change of [{ startTick: 299 }, { endTick: 469 }])
    assert.equal(report(setup, { ...run, ...change }, before, after, 0).trip, false)
})

test('the latest solver reply at input must show a forward sprint of at least 6 m/s', () => {
  const { setup, run, before, after } = trial()
  for (const speed of [38, 59.99, -70, 60]) {
    run.steps[1].speed = speed
    assert.equal(report(setup, run, before, after, 0).trip, speed === 60)
  }
  run.steps[2].ms = 375 // allow a stale sample with no intervening solver reply
  for (const change of [{ fireTick: 312 }, { fireMs: 199 }, { fireMs: 340, blastMs: 350 }])
    assert.equal(report(setup, { ...run, ...change }, before, after, 0).trip, false)
})

test('the serialized page callback pairs solver feet with LIVE and rejects page-driven motion', async () => {
  const { setup, run, before, after } = trial()
  run.steps[0].speed = 38 // already at the configured fire distance but still jogging
  const comY = 7.000006675720215
  const height = comY + (6 * 0.6 - 0.5)
  const faults = { none: undefined, climbing: 'traversal', move: 'missing MOVES', live: 'missing LIVE',
    duplicate: 'duplicate MOVES', duplicateLive: 'duplicate LIVE', x: 'page/solver mismatch',
    height: 'page/solver mismatch', z: 'page/solver mismatch', tilted: 'not upright' }
  for (const [fault, reason] of Object.entries(faults)) {
    const me = { id: 0, feet: { at: run.start, speed: 65 }, climbing: null as string | null,
      heard(_answer: unknown, _told: unknown) { this.id = 7 },
      walk() { this.heard({ figure: 7 }, { figures: [{ id: 7, com: [2, comY, 1.5] }] }) } }
    const heard = me.heard, pos = [0, 0, 0]
    let ms = 0, i = 0, tick = run.startTick, fired = 0
    const engine = {
      me, pose: {}, ground: () => 0, getTools: () => ['Rocket'], pickTool() {},
      pace: { structural: () => ({ moverStepsTotal: tick }) },
      recorder: { edits: [] as { op: string; at: Approach['target'] }[] },
      combat: { state: () => ({ rocket: { fired, inFlight: fired, blasts: engine.recorder.edits.length } }) },
      input: { hold() {}, held: () => true, use() { fired++ } },
    }
    function requestAnimationFrame(done: () => void) {
      const row = run.steps[i++]
      assert.ok(row?.at)
      ms = row.ms
      const bad = i === 5 ? fault : 'none'
      const [x, y, z] = row.at
      // Reuse the MOVES buffer as told.ts does. Page feet can diverge on any axis.
      pos[0] = x; pos[1] = y + height; pos[2] = z
      if (i === 1) me.feet.at = [x, y, z]
      else me.feet.at.splice(0, 3, x, y, z) // reuse the page's feet too
      if (bad === 'x') me.feet.at[0]++
      if (bad === 'height') me.feet.at[1]++
      if (bad === 'z') me.feet.at[2]++
      me.climbing = bad === 'climbing' ? 'vault' : null
      const move = { id: bad === 'move' ? 8 : 7, pos }
      const live = { id: bad === 'live' ? 8 : 7, frame: [bad === 'tilted' ? 1 : 0, 0, 0, 1], speed: row.speed, feet: 1 }
      me.heard({ step: true, steps: row.substeps, steppedSeconds: row.simSeconds },
        { born: [], struck: [], live: bad === 'duplicateLive' ? [live, live] : [live], moves: bad === 'duplicate' ? [move, move] : [move] })
      tick += row.substeps // physics-bridge ticks after heard
      if (i === 3) engine.recorder.edits.push({ op: 'strike', at: setup.target })
      done()
    }
    const place: typeof placeRunner = runInNewContext('(' + placeRunner.toString() + ')', { engine, setTimeout, clearTimeout })
    const runner = await place({ start: run.start, yaw: Math.PI / 2, pitch: 0 })
    assert.equal(me.heard, heard)
    assert.equal(runner.comY, comY)
    const capture: typeof sprint = runInNewContext('(' + sprint.toString() + ')',
      { engine, requestAnimationFrame, performance: { now: () => ms } })
    const result = await capture({ ...runner, sign: 1, fireAfter: 6, walls: storefront(setup, before) })
    assert.equal(me.heard, heard)
    assert.equal(result.fireTick, run.fireTick)
    assert.deepEqual(Array.from(result.steps[0].at!), run.steps[0].at)
    assert.equal(result.steps[4].at === null, fault !== 'none', fault)
    const score = report(setup, result, before, after, 0)
    assert.equal(score.trip, fault === 'none', fault)
    assert.equal(score.firstGap?.reason, reason, fault)
    if (fault === 'x') assert.deepEqual(Array.from(score.firstGap!.page!), [5, 0, 0])
  }
})

test('require one confirmed rocket before arrival, on line, with no page error', () => {
  const { setup, run, before, after } = trial()
  for (const changes of [{ fired: 2 }, { blasts: 0 }, { launched: false }, { blastMs: 450 }, { lostInput: true },
    { strikes: [] }, { strikes: run.strikes.concat(run.strikes) }, { strikes: [{ at: setup.start }] }])
    assert.equal(report(setup, { ...run, ...changes }, before, after, 0).trip, false)
  assert.equal(report(setup, run, before, after, 1).trip, false)
})

test('snapshot keeps non-solid material distinct from air and out-of-bounds cells', () => {
  const cell = lookup({ low: [-1, 0, 1], size: [3, 1, 1], rows: ['05r'] })
  assert.deepEqual(cell(-1, 0, 1), { material: 0, solid: false })
  assert.deepEqual(cell(0, 0, 1), { material: 5, solid: false })
  assert.deepEqual(cell(1, 0, 1), { material: 11, solid: true })
  assert.equal(cell(0, 1, 1), null)
})

function savedTrial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'breach-approach-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { setup, run, before, after } = trial()
  // The saved approach starts on the centre line of the selected z cell.
  setup.start[0] = run.start[0]
  run.start[2] += 0.5
  for (const step of run.steps) step.at![2] += 0.5
  // Pad the little stepped wall out to the recorder's entire frozen volume.
  function pad(volume: Volume): Volume {
    const rows = Array<string>(35 * 45).fill('0'.repeat(29))
    volume.rows.forEach((row, i) => { rows[(22 + Math.floor(i / 13)) * 35 + 5 + i % 13] = '0000' + row + '0000' })
    return { low: [-14, -5, -22], size: [29, 35, 45], rows }
  }
  const save = (name: string, value: unknown) => writeFileSync(join(dir, name + '.json'), JSON.stringify(value))
  const original = pad(before), later = pad(after)
  save('setup', setup)
  save('run', { ...run, pageErrors: 0 })
  save('before', original)
  save('after', later)
  function replay(status: number, ...args: string[]) {
    const script = join(import.meta.dirname, 'breach-approach.ts')
    const reads = [import.meta.dirname, join(import.meta.dirname, '../../../engine/rules'),
      ...['setup', 'run', 'before', 'after'].map(name => join(dir, name + '.json'))]
    const result = spawnSync(process.execPath, ['--permission', ...reads.map(path => '--allow-fs-read=' + path), script, '--replay', dir, ...args],
      { encoding: 'utf8', env: { ...process.env, ENGINE_TURN: '' } })
    assert.equal(result.status, status, result.stdout + result.stderr)
    return result.stdout + result.stderr
  }
  return { dir, setup, run, original, later, save, replay }
}

test('read-only replay regrades a dropped reply despite a full passing report on disk', t => {
  const { setup, run, original, later, save, replay } = savedTrial(t)
  assert.match(replay(0, '--require-sprint'), /sprint pass/)
  save('report', report(setup, run, original, later, 0))
  run.steps.splice(4, 1)
  save('run', { ...run, reverse: run.reverse - 1, pageErrors: 0 })
  const output = replay(1)
  assert.match(output, /firstGap .*"index":4.*"tickBefore":360.*"tick mismatch".*"expectedTick":348/)
  assert.match(output, /entry minimum .*observed replies only/)
})

test('a run from the adjacent line cannot borrow this wall survey', t => {
  const { run, save, replay } = savedTrial(t)
  for (const axis of [0, 2]) {
    const start = [...run.start]
    start[axis] += 1
    save('run', { ...run, start, pageErrors: 0 })
    assert.match(replay(1, '--require-sprint'), /start does not match setup/)
  }
})

test('slow trips only fail strict replay and show the first slow contacts on each leg', t => {
  const { run, save, replay } = savedTrial(t)
  Object.assign(run.steps[2], { speed: 32, hits: [{ other: 0, material: 10, born: null }] })
  run.steps[3].speed = 0
  Object.assign(run.steps[10], { speed: -25, hits: [{ other: 42, material: 9, born: { cells: 7 } }] })
  save('run', { ...run, pageErrors: 0 })
  const output = replay(0)
  assert.equal(replay(1, '--require-sprint'), output)
  assert.match(output, /round trip.*\nsprint fail/)
  assert.match(output, /entry minimum 0\.00 m\/s.*grounded 4\/4.*removed 0 brick, 1 brick/)
  assert.match(output, /entry first below 4 m\/s.*300.*3\.20 m\/s.*world wood/)
  assert.match(output, /exit minimum 2\.50 m\/s.*drift 0\.100 m.*removed 2 brick, 1 brick/)
  assert.match(output, /exit first below 4 m\/s.*1100.*2\.50 m\/s.*body 42 plaster.*7 cells/)
  run.steps[9].speed = -39.99
  save('run', { ...run, pageErrors: 0 })
  assert.match(replay(0), /exit first below 4 m\/s.*1000.*<4\.00 m\/s.*none recorded/)
})

test('replay requires explicit page errors, complete inputs and intact aligned volumes', t => {
  const { dir, run, save, replay, original, later } = savedTrial(t)
  save('run', { ...run, pageErrors: 1 })
  assert.match(replay(1), /Page error/)
  for (const pageErrors of [undefined, null, false, -1, 0.5, '0']) {
    save('run', { ...run, pageErrors })
    assert.match(replay(1), /pageErrors/)
  }
  save('run', { ...run, pageErrors: 0, lostInput: undefined })
  assert.match(replay(1), /run.json/)
  save('run', { ...run, pageErrors: 0, strikes: [{ at: [0, 12] }] })
  assert.match(replay(1), /run.json/)
  save('run', { ...run, pageErrors: 0, steps: run.steps.with(2, { ...run.steps[2], ms: NaN }) })
  assert.match(replay(1), /Invalid run.json reply 2/)
  save('run', { ...run, pageErrors: 0 })
  for (const rows of [later.rows.slice(1), later.rows.with(0, '0'), later.rows.with(0, '?'.repeat(29)), later.rows.with(0, 'g'.repeat(29))]) {
    save('after', { ...later, rows })
    assert.match(replay(1), /after.json/)
  }
  save('after', { ...later, low: [-14, -5, -21] })
  assert.match(replay(1), /after.json/)
  save('after', later)
  save('before', { ...original, size: [29, 35, 44], rows: original.rows.slice(0, -35) })
  assert.match(replay(1), /before.json/)
  rmSync(join(dir, 'before.json'))
  assert.match(replay(1), /before.json/)
  writeFileSync(join(dir, 'setup.json'), '{')
  assert.match(replay(1), /setup.json/)
})

test('replay rejects live options even at their defaults, multiple runs and unknown flags', t => {
  const { dir, replay } = savedTrial(t)
  for (const arg of ['--index=12', '--offset=0', '--dist=.', '--out=.', '--replay=' + dir])
    assert.match(replay(1, arg), /Expected --replay DIR/)
  assert.match(replay(1, '--unknown'), /Unknown option '--unknown'/)
})

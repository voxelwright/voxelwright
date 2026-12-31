import assert from 'node:assert/strict'
import test from 'node:test'
import { lookup, report, type Approach, type Step, type Volume } from './breach-approach-report.ts'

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
  const leg = (enter = 0, exit = 1, depth = 22, end = -10): Step[] =>
    [[-40, enter], [-5, enter], [5, enter], [depth, enter], [5, exit], [-5, exit], [end, exit]].map(([d, z], i) => ({
      ms: i * 100, at: [d * sign + (sign < 0 ? 1 : 0), 0, z], speed: 70, displayed: 65, groundedFeet: 1,
    }))
  const run = { steps: leg(), reverse: 4, fireMs: 10, blastMs: 50, fired: 1, blasts: 1, launched: true,
    strikes: [{ at: setup.target }], lostInput: false }
  return { setup, run, before, after, leg }
}

test('both directions accept a stepped panel only with a full return', () => {
  for (const sign of [1, -1]) {
    const { setup, run, before, after } = trial(sign)
    const result = report(setup, run, before, after, 0)
    assert.equal(result.trip, true)
    assert.deepEqual(result.forward?.removed, [0, sign])
    assert.deepEqual(result.back?.removed, [2 * sign, sign])
    assert.equal(result.insideMs, 300)
    assert.equal(result.outsideMs, 600)
  }
})

test('a doorway on either leg disqualifies a fast trip even with a solid sill', () => {
  const { setup, run, before, after, leg } = trial()
  for (const [enter, exit] of [[2, 0], [0, 2], [2, 2]]) {
    const result = report(setup, { ...run, steps: leg(enter, exit) }, before, after, 0)
    assert.equal(result.trip, false)
    assert.equal(result.forward?.outcome, enter ? 'doorway' : 'cleared')
    assert.equal(result.back?.outcome, exit ? 'doorway' : 'cleared')
  }
})

test('a genuine round trip can still show a stop, even when the display hides it', () => {
  for (const sign of [-1, 1]) {
    const { setup, run, before, after } = trial(sign)
    run.steps[0].speed = 0 // outside the measured strip
    run.steps[1].speed = 32
    run.steps[2].speed = -2
    for (const s of run.steps.slice(4)) s.speed = -62
    const result = report(setup, run, before, after, 0)
    assert.ok(result.trip)
    assert.equal(result.entry?.minMps, -0.2)
    assert.equal(result.entry?.firstBelowRun?.ms, 100)
    assert.equal(result.entry?.firstBelowWalk?.ms, 200)
    assert.equal(result.entry?.slowest.displayed, 65)
    assert.equal(result.exit?.minMps, 6.2)
    assert.equal(result.exit?.firstBelowRun, null)
  }
})

test('both clear bands still need two metres inside, a reversal and one metre back outside', () => {
  const { setup, run, before, after, leg } = trial()
  for (const steps of [leg(0, 0, 21.99), leg(0, 0, 22, -9.99), leg().slice(0, 4)])
    assert.equal(report(setup, { ...run, steps }, before, after, 0).trip, false)
  assert.equal(report(setup, { ...run, reverse: null }, before, after, 0).trip, false)
})

test('missing solver replies, truncated volumes and later obstructions cannot pass', () => {
  const { setup, run, before, after } = trial()
  assert.equal(report(setup, run, before, before, 0).forward?.outcome, 'occupied')
  assert.equal(report(setup, run, before, { ...after, rows: after.rows.slice(0, 13) }, 0).back?.outcome, 'missing')
  run.steps[1].at = null
  assert.equal(report(setup, run, before, after, 0).forward?.outcome, 'missing')
  assert.equal(report(setup, run, before, after, 0).trip, false)
})

test('require one confirmed rocket before arrival, on line, with no page error', () => {
  const { setup, run, before, after } = trial()
  for (const changes of [{ fired: 2 }, { blasts: 0 }, { launched: false }, { blastMs: 250 }, { lostInput: true },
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

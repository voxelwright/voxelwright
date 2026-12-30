// node engine/perf/readiness.test.mjs --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { evaluateReadiness, readinessInitScript, READINESS_CAMERAS, READINESS_PHASES } from './readiness.mjs'

function sweep() {
  return { transitions: READINESS_PHASES.flatMap(({ name }) => READINESS_CAMERAS.map(camera => ({
    phase: name, camera, playCompilesStarted: 0, latePipelineCompiles: 0, coldDraws: 0, worstGapMs: 12,
  }))) }
}

test('all six weather states and six drive views, including the seat', () => {
  assert.deepEqual(READINESS_PHASES.map(p => [p.name, p.hour, p.rain]), [
    ['day-clear', 13, 0], ['day-rain', 13, 1], ['golden-clear', 17.5, 0],
    ['dusk-rain', 19, 1], ['night-clear', 22, 0], ['night-rain', 22, 1],
  ])
  assert.deepEqual(READINESS_CAMERAS, ['close', 'far', 'hood', 'bumper', 'seat', 'cinema'])
})

test('clean matrix preserves per-view gaps and reports the worst', () => {
  const data = sweep()
  data.transitions[7].worstGapMs = 36
  const result = evaluateReadiness(data)
  assert.equal(result.verdict, 'PASS')
  assert.deepEqual(result.transitions, data.transitions)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.totals, { playCompilesStarted: 0, latePipelineCompiles: 0, coldDraws: 0, worstGapMs: 36 })
})

for (const field of ['playCompilesStarted', 'latePipelineCompiles', 'coldDraws']) {
  test(field + ' fails independently and identifies the exact transitions', () => {
    const data = sweep()
    data.transitions[3][field] = 2
    data.transitions[34][field] = 5
    const result = evaluateReadiness(data)
    assert.equal(result.verdict, 'FAIL')
    assert.equal(result.totals[field], 7)
    assert.deepEqual(result.failures, [
      { phase: 'day-clear', camera: 'bumper', exceeded: [field] },
      { phase: 'night-rain', camera: 'seat', exceeded: [field] },
    ])
    assert.deepEqual(evaluateReadiness(result), result)
  })
}

test('missing, duplicated, unobserved and corrupt measurements never pass', () => {
  for (const change of [rows => rows.pop(), rows => { rows[1] = rows[0] }, rows => { rows[1].observed = false },
    rows => { delete rows[0].coldDraws }, rows => { rows[0].worstGapMs = NaN }, rows => { rows[0].playCompilesStarted = -1 }]) {
    const data = sweep()
    change(data.transitions)
    assert.equal(evaluateReadiness(data).verdict, 'INCOMPLETE')
  }
  assert.equal(evaluateReadiness({ ...sweep(), errors: ['page crash'] }).verdict, 'INCOMPLETE')
})

test('post-loader events while seating the driver are counted once', () => {
  const result = evaluateReadiness({ ...sweep(), before: { playCompilesStarted: 1, latePipelineCompiles: 0, coldDraws: 0 } })
  assert.equal(result.verdict, 'FAIL')
  assert.equal(result.totals.playCompilesStarted, 1)
  assert.equal(result.failures[0].phase, 'setup')
})

test('page sweep attributes cumulative counters and submission gaps to the correct window', () => {
  let time = 0
  class GPUQueue { submit() {} }
  class GPUCanvasContext { getCurrentTexture() { return {} } }
  const pipelines = { playCompilesStarted: 0, latePipelineCompiles: 0, coldDrawCount: 1, coldDrawLabels: ['setup'] }
  const alive = { riding: {}, inside: false, telemetry: {}, setSeat() {}, driveCam: { setMode(mode) { alive.telemetry.cam = mode } } }
  const page = { GPUQueue, GPUCanvasContext, engine: { alive, pipelines }, performance: { now: () => time } }
  runInNewContext(readinessInitScript(), page)
  page.__startSweep({ phases: READINESS_PHASES.slice(0, 1), cameras: ['close', 'far'] })
  const queue = new GPUQueue(), canvas = new GPUCanvasContext()
  for (let i = 0; i <= 48; i++) {
    time += i === 25 ? 40 : 12
    if (i === 25) { pipelines.coldDrawCount++; pipelines.coldDrawLabels.push('rain') }
    canvas.getCurrentTexture()
    queue.submit()
    queue.submit() // extra readback
  }
  const { before, transitions } = structuredClone(page.__readiness)
  assert.equal(before.coldDraws, 1)
  assert.deepEqual(transitions.map(r => [r.camera, r.coldDraws, r.worstGapMs, r.observed]),
    [['close', 0, 12, true], ['far', 1, 40, true]])
  assert.deepEqual(transitions[1].coldDrawLabels, ['rain'])
})

test('CLI lists the matrix and judges saved reports with distinct exit codes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'readiness-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'readiness.mjs'), ...args, '--json'], { encoding: 'utf8' })
  const list = cli('list')
  assert.equal(list.status, 0, list.stderr)
  assert.deepEqual(JSON.parse(list.stdout), { phases: READINESS_PHASES, cameras: READINESS_CAMERAS })
  const file = join(dir, 'report.json'), data = sweep()
  for (const [status, verdict] of ['PASS', 'FAIL', 'INCOMPLETE'].entries()) {
    await writeFile(file, JSON.stringify(data))
    const result = cli('judge', file)
    assert.equal(result.status, status, result.stderr)
    assert.equal(JSON.parse(result.stdout).verdict, verdict)
    data.transitions.pop()
    if (status === 0) data.transitions.push({ ...sweep().transitions.at(-1), coldDraws: 1 })
  }
})

// node engine/perf/readiness.test.mjs --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { driveRoute, ROUTES } from '../test/play-route.mjs'
import { evaluateReadiness, formatTransitionTable, measurementDriver, readinessInitScript, READINESS_CAMERAS, READINESS_PHASES } from './readiness.mjs'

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

test('terminal table is flat and rounded, and leaves the report untouched', () => {
  const clean = { phase: 'day-clear', camera: 'close', observed: true, actual: { camera: 'close', hour: 13, rain: 0 },
    playCompilesStarted: 0, latePipelineCompiles: 0, coldDraws: 0, worstGapMs: 16.699999999999818, frames: 24 }
  const bad = { ...clean, camera: 'far', observed: false, actual: { camera: undefined, hour: 13.000417, rain: .30000000000000004 },
    playCompilesStarted: 2, latePipelineCompiles: 1, coldDraws: 2, worstGapMs: null, coldDrawLabels: ['rain', 'glass'],
    playCompileLabels: ['taa', 'puffs'], lateCompiles: [{ label: 'taa', compileMs: 12.345 }] }
  const input = [clean, bad], before = structuredClone(input)
  const rows = formatTransitionTable(input)
  assert.deepEqual(input, before)
  for (const row of rows) for (const [key, value] of Object.entries(row)) assert.ok(value === null || typeof value !== 'object', key)
  assert.equal(rows[0].worstGapMs, 16.7)
  assert.deepEqual([rows[0].actual, rows[0].coldDrawLabels, rows[0].playCompileLabels, rows[0].lateCompiles], ['', '', '', ''])
  assert.equal(rows[1].worstGapMs, null)
  assert.equal(rows[1].actual, 'none h=13 r=0.3')
  assert.equal(rows[1].coldDrawLabels, 'rain, glass')
  assert.equal(rows[1].playCompileLabels, 'taa, puffs')
  assert.equal(rows[1].lateCompiles, 'taa 12.3 ms')
})

test('human judge output prints the flat table', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'readiness-table-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'report.json'), data = sweep()
  Object.assign(data.transitions[0], { worstGapMs: 16.699999999999818, observed: false, actual: { camera: 'hood', hour: 13, rain: 0 } })
  await writeFile(file, JSON.stringify(data))
  const { stdout } = spawnSync(process.execPath, [join(import.meta.dirname, 'readiness.mjs'), 'judge', file], { encoding: 'utf8' })
  assert.match(stdout, /hood h=13 r=0/)
  assert.match(stdout, /16\.7 /)
  assert.doesNotMatch(stdout, /\[Object\]|16\.69/)
})

test('only primary scene canvas submissions count, and a lost car leaves the view unobserved', () => {
  class GPUQueue { submit() {} }
  class GPUCanvasContext { getCurrentTexture() { return {} } }
  const scene = new GPUCanvasContext(), map = new GPUCanvasContext(), queue = new GPUQueue()
  scene.canvas = {}
  map.canvas = {}
  const document = { querySelector(selector) { assert.equal(selector, 'body > canvas'); return scene.canvas } }
  const alive = { riding: {}, inside: false, telemetry: { cam: 'close' }, setSeat() {}, driveCam: { setMode() {} } }
  const pipelines = { playCompilesStarted: 0, latePipelineCompiles: 0, coldDrawCount: 0 }
  let time = 0
  const page = { GPUQueue, GPUCanvasContext, document, engine: { alive, pipelines }, performance: { now: () => time } }
  runInNewContext(readinessInitScript(), page)
  page.__startSweep({ phases: READINESS_PHASES.slice(0, 1), cameras: ['close', 'far'] })
  for (let i = 0; i <= 48; i++) {
    if (i === 24) { alive.riding = null; alive.driveCam = null }
    time += 16
    scene.getCurrentTexture()
    queue.submit()
    map.getCurrentTexture()
    queue.submit()
    if (i < 48) assert.equal(page.__readiness, undefined)
  }
  assert.equal(page.__readiness.transitions.length, 2)
  assert.equal(page.__readiness.transitions[1].observed, false)
})

test('WebGPU errors, device loss and recovery invalidate even a complete sweep', async () => {
  const loss = Promise.withResolvers()
  const device = new EventTarget()
  device.lost = loss.promise
  class GPUAdapter { async requestDevice() { return device } }
  const page = { GPUAdapter, GPUCanvasContext: class {}, GPUQueue: class {}, engine: { recoveryCount: () => 1 } }
  runInNewContext(readinessInitScript(), page)
  assert.equal(await new GPUAdapter().requestDevice(), device)
  device.dispatchEvent(Object.assign(new Event('uncapturederror'), { error: { message: 'validation failed' } }))
  loss.resolve({ reason: 'unknown', message: 'reset' })
  await loss.promise
  const errors = page.__perfGpuErrors()
  assert.match(errors.join(' '), /validation failed/)
  assert.match(errors.join(' '), /device lost/)
  assert.match(errors.join(' '), /recovery/)
  const data = sweep()
  data.transitions[0].coldDraws = 1
  assert.equal(evaluateReadiness({ ...data, errors }).verdict, 'INCOMPLETE')
})

test('finishing a sweep stops the real route driver before street arrival', async () => {
  let stopped = false
  const realm = { engine: { rain: 0 }, performance, setInterval: () => 42, clearInterval(id) { stopped = id === 42 } }
  const page = {
    evaluate(fn) { return runInNewContext(typeof fn === 'string' ? fn : '(' + fn + ')()', realm) },
    waitForFunction(predicate) {
      assert.equal(this.evaluate(predicate), false)
      realm.__readiness = {}
      assert.equal(this.evaluate(predicate), true)
    },
  }
  const route = await driveRoute(measurementDriver(page, () => !!globalThis.__readiness), ROUTES.clay, { seconds: 90 })
  assert.equal(route.arrivedAtS, null)
  assert.ok(stopped)
})

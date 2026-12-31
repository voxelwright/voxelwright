// node engine/perf/damage-latency.test.mjs --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { ANOMALY_CAUSES, ANOMALY_EVENTS, ANOMALY_RECORD_FIELDS } from '../page/anomalies.ts'
import { coreBuildOf } from '../page/core-meta.ts'
import { STEP_STATS_FIELDS } from '../page/step-stats.ts'
import { analyzeDamageRun, analyzeImpactTimelines, buildImpactRows, compareDamageRuns, correlateImpactTimelines, damageCoreProbe, damageInitScript, formatDamageCompare, formatDamageReport, parseImpactFilter, parseTimelineTrace, worstImpacts } from './damage-latency.mjs'

const impact = (t, confirmed = 40, first) => ({
  impactMs: t, workerPostMs: t + 2, workerStartMs: t + 3, workerDoneMs: t + 8, replyMs: t + 10,
  appliedMs: t + 11, predictedPresentedMs: first == null ? undefined : t + first, confirmedPresentedMs: t + confirmed,
})
const sample = (atMs, supportDepth = 0, owedSimMs = 0, forcedFlushes = 0) => ({ atMs, supportDepth, owedSimMs, forcedFlushes })
const run = (impacts = [impact(100)], samples = [sample(200)]) => ({ impacts, samples, presentationSource: 'post-submit-rAF' })

test('nearest-rank stages include prediction and use confirmation when there is no prediction', () => {
  const rows = Array.from({ length: 20 }, (_, i) => impact(i, i === 19 ? 100 : 32 + i, i === 19 ? undefined : i + 1))
  const result = analyzeDamageRun(run(rows))
  assert.equal(result.verdict, 'PASS')
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(result.impactToFirstPresentedMs, { count: 20, p50Ms: 10, p95Ms: 19, maxMs: 100 })
  assert.deepEqual(result.impactToConfirmedPresentedMs, { count: 20, p50Ms: 41, p95Ms: 50, maxMs: 100 })
  for (const [field, ms] of [['impactToWorkerPostMs', 2], ['workerTurnMs', 5], ['returnToPageMs', 2]]) {
    assert.deepEqual(result[field], { count: 20, p50Ms: ms, p95Ms: ms, maxMs: ms })
  }
})

test('cross-thread clock rounding does not erase valid fast deliveries or relax same-clock budgets', () => {
  const rounded = { ...impact(100), workerStartMs: 101.9, replyMs: 107.9 }
  const result = analyzeDamageRun(run([rounded]))
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.returnToPageMs.maxMs, 0)
  assert.equal(analyzeDamageRun(run([{ ...rounded, workerStartMs: 101 }])).verdict, 'INCOMPLETE')
  assert.equal(analyzeDamageRun(run([impact(100, 50.01)])).verdict, 'FAIL')
})

test('p95 and max are independent gates, and a fast prediction cannot hide a slow confirmation', () => {
  const slow = analyzeDamageRun(run([impact(0, 51)]))
  assert.equal(slow.verdict, 'FAIL')
  assert.deepEqual(slow.reasons, ['firstPresented p95Ms exceeds 50 ms', 'confirmedPresented p95Ms exceeds 50 ms'])
  const rows = Array.from({ length: 20 }, (_, i) => impact(i, i === 0 ? 101 : 40, 10))
  assert.deepEqual(analyzeDamageRun(run(rows)).reasons, ['confirmedPresented maxMs exceeds 100 ms'])
  assert.equal(analyzeDamageRun(run(rows), { confirmedPresented: { maxMs: 101 } }).verdict, 'PASS')
  assert.throws(() => analyzeDamageRun(run(), { recoveryMs: -1 }), /budget/)
})

test('recovery measures sustained joint drain from last impact and excludes stale in-flight steps', () => {
  const data = run([impact(500), impact(10)], [
    sample(300, 4, 0, 2), { ...sample(530), postedMs: 480 }, sample(550, 0, 6),
    sample(600), { action: 'blast', atMs: 610, supportDepth: 7, forcedFlushes: 1 },
    sample(900, 2), sample(2500), sample(2700),
  ])
  const result = analyzeDamageRun(data)
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.firstDrainMs, 100)
  assert.equal(result.recoveryMs, 2000)
  assert.equal(result.peakSupportDepth, 7)
  assert.equal(result.forcedFlushes, 3)
  assert.equal(result.unresolvedAtEnd, false)
  assert.equal(analyzeDamageRun(data, { recoveryMs: 1999 }).verdict, 'FAIL')
  data.samples[6].atMs++
  assert.equal(analyzeDamageRun(data).verdict, 'FAIL')
})

test('residual support or time debt is unresolved, even after a transient empty sample', () => {
  for (const tail of [sample(3000, 1), sample(3000, 0, .01)]) {
    const result = analyzeDamageRun(run(undefined, [sample(200), tail]))
    assert.equal(result.verdict, 'FAIL')
    assert.equal(result.unresolvedAtEnd, true)
    assert.equal(result.recoveryMs, null)
  }
})

test('missing, out-of-order or invalid evidence cannot pass', () => {
  for (const data of [run([]), run(undefined, []), run(undefined, [sample(99)]), run(undefined, [sample(200, -1)]),
    run(undefined, [sample(200), sample(199)]), run([{ ...impact(100), workerStartMs: 98 }]),
    run([{ ...impact(100), workerDoneMs: NaN }]), run([{ ...impact(100, 40, 5), confirmedPresentedMs: null }]),
    { ...run(), demolition: { fired: 49, blasts: 1, inFlight: 0 } }, { ...run(), errors: ['page crash'] }]) {
    const result = analyzeDamageRun(data)
    assert.equal(result.verdict, 'INCOMPLETE')
    assert.ok(result.reasons.length > 0)
  }
})

test('page hook associates worker and frame clocks with the right intent, ignores uploads', () => {
  let time = 0, hooks
  const frames = []
  class Worker {
    addEventListener(_, listener) { this.receive = data => listener({ data }) }
    postMessage() {}
  }
  class GPUQueue { submit() {} }
  class GPUCanvasContext { getCurrentTexture() { return {} } }
  const prediction = { gpuApplied: false, ring: [{ seq: 17 }] }
  const world = { paged: { prediction }, edit(_, h) { hooks = h; hooks.onPredicted(17, true, false) } }
  const me = { asked() {} }
  const page = { Worker, GPUQueue, GPUCanvasContext, Blob, URL: class extends URL { static createObjectURL() { return 'blob:test' } },
    location: { href: 'https://localhost/' }, engine: { me, world }, performance: { now: () => time, timeOrigin: 1000 },
    requestAnimationFrame: cb => frames.push(cb) }
  runInNewContext(damageInitScript(), page)
  const worker = new page.Worker('/paged-worker.js'), queue = new GPUQueue(), canvas = new GPUCanvasContext()
  page.__damage.begin()
  worker.postMessage({ combat: { op: 'shockwave' } })
  time = 1
  world.edit({}, { request: { impact: {} }, receive() {} })
  time = 2
  worker.postMessage({ type: 'paged', commands: [{ intent: 17, request: { impact: {} } }] })
  queue.submit()
  canvas.getCurrentTexture()
  queue.submit()
  assert.equal(frames.length, 0)
  prediction.gpuApplied = true
  prediction.dirty = true
  canvas.getCurrentTexture()
  queue.submit()
  assert.equal(frames.length, 0, 'old GPU prediction must not present the dirty ring')
  prediction.dirty = false
  time = 5
  canvas.getCurrentTexture()
  queue.submit()
  time = 9
  frames.shift()()
  time = 12
  worker.receive({ reactions: [{ intent: 17, perfTurn: [1001, 2, 9], work: { prepare: 1, mutation: 2.5, effects: NaN, note: 'x' },
    rooms: [{ key: 'a' }, { key: 'b' }], patch: new Uint32Array(6) }] })
  hooks.receive({ intent: 17 })
  prediction.gpuApplied = false
  time = 15
  canvas.getCurrentTexture()
  queue.submit()
  time = 20
  frames.shift()()
  me.asked(0)
  worker.postMessage({ tick: .01 })
  time = 25
  worker.receive({ step: true, perfStep: [0, 1], burning: 4, bodies: 9, asleepUnsupported: { count: 0, id: 0, at: [0, 0, 0] } })
  const raw = page.__damage, result = analyzeDamageRun(raw)
  assert.deepEqual(structuredClone(raw.impacts[0].work), { prepare: 1, mutation: 2.5 })
  assert.equal(raw.impacts[0].rooms, 2)
  assert.equal(raw.impacts[0].patchLen, 6)
  assert.equal(raw.samples[0].burning, 4)
  assert.equal(raw.samples[0].bodies, 9)
  assert.equal(raw.asleepUnsupportedCount, 0)
  assert.equal(result.asleepUnsupported, undefined)
  assert.equal(result.workerQueueWaitMs.maxMs, 1)
  assert.equal(result.pageApplyMs.maxMs, 0)
  assert.equal(result.applyToSubmitMs.maxMs, 3)
  assert.equal(result.submitToPresentMs.maxMs, 5)
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.impactToFirstPresentedMs.maxMs, 9)
  assert.equal(result.impactToConfirmedPresentedMs.maxMs, 20)
  assert.equal(result.workerTurnMs.maxMs, 7)
  assert.equal(result.returnToPageMs.maxMs, 2)
  assert.equal(result.recoveryMs, 25)
  assert.equal(result.forcedFlushes, 1)
  // A step nobody timed still says what floats, and only the details are capped.
  for (let i = 1; i <= 40; i++) {
    time = 25 + i
    worker.receive({ step: true, asleepUnsupported: { count: i, id: 5, at: [1, 2, 3], unjudged: 0 } })
  }
  assert.equal(raw.samples.length, 1)
  assert.equal(raw.asleepUnsupported.length, 32)
  assert.deepEqual(structuredClone(raw.asleepUnsupported[0]), { atMs: 26, count: 1, id: 5, at: [1, 2, 3], unjudged: 0 })
  assert.equal(analyzeDamageRun(raw).asleepUnsupported.count, 40)
})

test('damage identifies the live overlay response and rejects a different expected build before firing', async () => {
  const module = n => Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 1, n)
  const overlay = module(65), bundled = module(66)
  const actual = await coreBuildOf(overlay), other = await coreBuildOf(bundled)
  const page = new EventEmitter(), origin = 'http://localhost:8080'
  const probe = damageCoreProbe()
  probe.observe(page, origin)
  const reply = (url, bytes, ok = true) => page.emit('response', { url: () => url, ok: () => ok, body: async () => bytes })
  reply(origin + '/assets/core-1234.wasm', bundled)
  reply('http://localhost:8888/page/core.wasm', bundled)
  reply(origin + '/page/core.wasm', bundled, false)
  reply(origin + '/page/core.wasm?v=123', overlay)
  assert.deepEqual(await probe.read(actual.sha256), actual)
  await assert.rejects(probe.read(other.sha256), /Expected core .* got .*--dist/)
  assert.equal(page.listenerCount('response'), 0)
  await assert.rejects(damageCoreProbe().read(), /No .*core.wasm/)
})

test('damage stops when the browser cannot supply the startup response', async () => {
  const page = new EventEmitter(), origin = 'http://localhost:8080'
  const probe = damageCoreProbe()
  probe.observe(page, origin)
  page.emit('response', { url: () => origin + '/page/core.wasm', ok: () => true, body: async () => { throw Error('body evicted') } })
  await assert.rejects(probe.read(), /body evicted/)
})

test('damage keeps the recorded core in offline reports and never guesses it for old captures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-core-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'raw.json')
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), 'analyze', file, ...args], { encoding: 'utf8' })
  const coreBuild = await coreBuildOf(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
  await writeFile(file, JSON.stringify({ ...run(), coreBuild }))
  assert.deepEqual(JSON.parse(cli('--expect-core', coreBuild.sha256, '--json').stdout).coreBuild, coreBuild)
  assert.ok(cli().stdout.includes(coreBuild.sha256))
  const mismatch = cli('--expect-core', '123456789abc')
  assert.equal(mismatch.status, 2)
  assert.match(mismatch.stderr, /Expected core .* got/)
  assert.match(cli('--expect-core', 'abc').stderr, /12 hex/)
  await writeFile(file, JSON.stringify(run()))
  assert.equal(cli().status, 0)
  assert.equal(JSON.parse(cli('--json').stdout).coreBuild, undefined)
  assert.match(cli('--expect-core', coreBuild.sha256).stderr, /no recorded core/i)
})

test('CLI analyze round-trips raw JSON and returns distinct verdict codes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-latency-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'raw.json')
  for (const [status, data] of [run(), run([impact(0, 120)]), run([])].entries()) {
    await writeFile(file, JSON.stringify(data))
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), 'analyze', file, '--json'], { encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), analyzeDamageRun(data))
  }
})

test('analyze --report saves the full report in a new folder and still prints the summary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-report-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'raw.json'), out = join(dir, 'new', 'folder', 'report.json')
  const data = run([impact(0, 120)]), report = analyzeDamageRun(data)
  await writeFile(file, JSON.stringify(data))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), ...args], { encoding: 'utf8' })
  const human = cli('analyze', file, '--report', out)
  assert.equal(human.status, 1, human.stderr)
  assert.equal(human.stdout, formatDamageReport(report) + '\n')
  assert.deepEqual(JSON.parse(await readFile(out, 'utf8')), report)
  await rm(out)
  const json = cli('analyze', file, '--json', '--report=' + out)
  assert.deepEqual(JSON.parse(json.stdout), report)
  assert.deepEqual(JSON.parse(await readFile(out, 'utf8')), report)

  // The report never replaces the raw events, and bad paths stop a run before it opens SF.
  for (const args of [['analyze', file, '--report', file],
    ['run', '--dist', '/missing', '--out', file, '--report', join(dir, '.', 'raw.json')]]) {
    const same = cli(...args)
    assert.equal(same.status, 2)
    assert.match(same.stderr, /overwrite the raw events/)
  }
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(data))
  assert.match(cli('run', '--dist', '/missing', '--report=').stderr, /--report needs a file path/)
  assert.match(cli('--help').stdout, /--report report\.json/)
})

test('human summary names the verdict, latencies, recovery and every reason', () => {
  assert.equal(formatDamageReport(analyzeDamageRun(run([impact(100, 120.04)]))), [
    'FAIL: 1 impacts',
    '  first      p95 120 ms, max 120 ms (limits 50 / 100 ms)',
    '  confirmed  p95 120 ms, max 120 ms (limits 50 / 100 ms)',
    '  stages     p95 (max) ms: post 2 (2), qWait 1 (1), wTurn 5 (5), ret 2 (2), apply 1 (1); forcedFlushes 0, peakSupportDepth 0',
    '  recovery   100 ms (limit 2000 ms)',
    '  - firstPresented p95Ms exceeds 50 ms', '  - firstPresented maxMs exceeds 100 ms',
    '  - confirmedPresented p95Ms exceeds 50 ms', '  - confirmedPresented maxMs exceeds 100 ms',
  ].join('\n'))
  // Missing evidence must not read as a 0 ms latency.
  const empty = formatDamageReport(analyzeDamageRun(run([])))
  assert.match(empty, /^INCOMPLETE: 0 impacts\n  first      no samples/)
  assert.match(empty, /recovery   n\/a/)
  assert.match(formatDamageReport(analyzeDamageRun(run([impact(100)], [sample(200, 1)]))), /not drained at end/)
})

test('worker keeps the arrival time of each impact through deferred survey turns', async () => {
  const blobs = []
  class Worker { addEventListener() {} }
  const page = { Worker, Blob, URL: class extends URL { static createObjectURL(blob) { blobs.push(blob); return 'blob:test' } },
    location: { href: 'https://localhost/' }, GPUQueue: class {}, GPUCanvasContext: class {} }
  runInNewContext(damageInitScript(), page)
  new page.Worker('/paged-worker.js')
  let now = 1, receive, reply
  const self = { addEventListener(_, fn) { receive = fn }, postMessage(data) { reply = data } }
  runInNewContext(await blobs[0].text(), { self, URL, performance: { timeOrigin: 1000, now: () => now } })
  const turn = (...ids) => receive({ data: { type: 'paged', commands: ids.map(intent => ({ intent, request: { impact: {} } })) } })
  turn(7)
  self.postMessage({ reactions: [] })
  now = 8
  turn(8)
  now = 15
  turn()
  now = 19
  self.postMessage({ reactions: [{ intent: 7 }, { intent: 8 }] })
  assert.deepEqual(structuredClone(reply.reactions.map(r => r.perfTurn)), [[1000, 1, 19], [1000, 8, 19]])
  now = 30
  turn()
  self.postMessage({ reactions: [{ intent: 7 }] })
  assert.deepEqual(structuredClone(reply.reactions[0].perfTurn), [1000, 30, 30])
})

test('device faults invalidate even over-budget evidence, and demolition alerts prevent a pass', () => {
  const fault = analyzeDamageRun({ ...run([impact(0, 150)]), errors: ['GPU device lost'] })
  assert.equal(fault.verdict, 'INCOMPLETE')
  assert.ok(fault.reasons.includes('GPU device lost'))
  const data = run(Array.from({ length: 50 }, (_, i) => impact(i)))
  for (const alert of ['worker_lost', 'paged_stall', 'asleep_unsupported']) {
    const result = analyzeDamageRun({ ...data, demolition: { fired: 50, blasts: 50, inFlight: 0, alerts: [alert] } })
    assert.notEqual(result.verdict, 'PASS')
    assert.ok(result.reasons.some(reason => reason.includes(alert)))
  }
})

test('zero recovery is rejected before opening SF', () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), 'run', '--recovery', '0', '--dist', '/missing', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(JSON.parse(result.stdout).error, /recovery/)
})

test('recoveryBreakdown attributes support-dominated, owedSim-dominated, undrained, and zero-debt runs', () => {
  // 1. Support-dominated recovery (includes pre-impact sample excluded by postedMs).
  const supportRun = analyzeDamageRun(run([impact(500)], [
    sample(300, 9, 50, 4),
    { ...sample(520, 8, 20, 2), postedMs: 490 },
    sample(550, 0, 6.2345, 0),
    sample(600, 0, 0, 0),
    { action: 'blast', atMs: 610, supportDepth: 7, forcedFlushes: 2 },
    sample(900, 3, 0, 1),
    sample(1500, 0, 0, 0),
    sample(1800, 0, 0, 0),
  ]))
  assert.deepEqual(supportRun.recoveryBreakdown, {
    lastImpactMs: 500,
    postImpactSamples: 6,
    postImpactNonZeroSamples: 3,
    supportDrainMs: 1000,
    owedSimDrainMs: 100,
    supportPeakPostImpact: 7,
    owedSimPeakPostImpact: 6.235,
    forcedFlushesPostImpact: 3,
    dominantChannel: 'supportDepth',
    supportTransitionCount: 3,
    supportTransitionsDropped: 0,
    supportReopenings: 1,
    supportTransitions: [
      { dtMs: 110, supportDepth: 7, owedSimMs: null, forcedFlushes: 2, action: 'blast' },
      { dtMs: 400, supportDepth: 3, owedSimMs: 0, forcedFlushes: 1, action: null },
      { dtMs: 1000, supportDepth: 0, owedSimMs: 0, forcedFlushes: 0, action: null },
    ],
  })
  const formattedSupport = formatDamageReport(supportRun)
  assert.match(formattedSupport, /breakdown\s+dominant supportDepth, support 1000 ms \(peak 7\), owedSim 100 ms \(peak 6\.2 ms\), forcedFlushes 3, reopenings 1/)

  // 2. owedSim-dominated recovery.
  const owedRun = analyzeDamageRun(run([impact(100)], [
    sample(200, 3, 18.5, 0),
    sample(250, 0, 12.1, 0),
    sample(450, 0, 0, 0),
  ]))
  assert.equal(owedRun.recoveryBreakdown.dominantChannel, 'owedSimMs')
  assert.equal(owedRun.recoveryBreakdown.supportDrainMs, 150)
  assert.equal(owedRun.recoveryBreakdown.owedSimDrainMs, 350)
  assert.equal(owedRun.recoveryBreakdown.supportPeakPostImpact, 3)
  assert.equal(owedRun.recoveryBreakdown.owedSimPeakPostImpact, 18.5)
  assert.equal(owedRun.recoveryBreakdown.forcedFlushesPostImpact, 0)
  assert.equal(owedRun.recoveryBreakdown.supportReopenings, 0)
  assert.match(formatDamageReport(owedRun), /dominant owedSimMs, support 150 ms \(peak 3\), owedSim 350 ms \(peak 18\.5 ms\), forcedFlushes 0$/)

  // 3. Undrained recovery (support still > 0 at end, and both undrained).
  const undrainedSupport = analyzeDamageRun(run([impact(100)], [
    sample(200, 5, 0, 1),
    sample(400, 5, 0, 0),
  ]))
  assert.equal(undrainedSupport.recoveryBreakdown.supportDrainMs, null)
  assert.equal(undrainedSupport.recoveryBreakdown.owedSimDrainMs, 0)
  assert.equal(undrainedSupport.recoveryBreakdown.dominantChannel, 'supportDepth')
  assert.equal(undrainedSupport.recoveryBreakdown.supportTransitionCount, 2)
  assert.equal(undrainedSupport.recoveryBreakdown.supportTransitionsDropped, 0)
  assert.equal(undrainedSupport.recoveryBreakdown.supportReopenings, 0)
  assert.equal(undrainedSupport.recoveryBreakdown.supportTransitions.length, 2)
  assert.equal(undrainedSupport.recoveryBreakdown.supportTransitions[1].dtMs, 300)
  assert.match(formatDamageReport(undrainedSupport), /support not drained \(peak 5\)/)

  const undrainedBoth = analyzeDamageRun(run([impact(100)], [
    sample(200, 2, 14, 0),
  ]))
  assert.equal(undrainedBoth.recoveryBreakdown.supportDrainMs, null)
  assert.equal(undrainedBoth.recoveryBreakdown.owedSimDrainMs, null)
  assert.equal(undrainedBoth.recoveryBreakdown.dominantChannel, 'both')

  // 4. Clean 0-debt recovery omits the breakdown line in human report.
  const clean = analyzeDamageRun(run([impact(100)], [sample(200, 0, 0, 0), sample(300, 0, 0, 0)]))
  assert.deepEqual(clean.recoveryBreakdown, {
    lastImpactMs: 100,
    postImpactSamples: 2,
    postImpactNonZeroSamples: 0,
    supportDrainMs: 0,
    owedSimDrainMs: 0,
    supportPeakPostImpact: 0,
    owedSimPeakPostImpact: 0,
    forcedFlushesPostImpact: 0,
    dominantChannel: 'none',
    supportTransitionCount: 0,
    supportTransitionsDropped: 0,
    supportReopenings: 0,
    supportTransitions: [],
  })
  assert.doesNotMatch(formatDamageReport(clean), /breakdown/)

  // 5. No impacts / no post-impact samples.
  const noImpacts = analyzeDamageRun(run([], []))
  assert.equal(noImpacts.recoveryBreakdown.lastImpactMs, null)
  assert.equal(noImpacts.recoveryBreakdown.supportDrainMs, null)
  assert.equal(noImpacts.recoveryBreakdown.owedSimDrainMs, null)
  assert.equal(noImpacts.recoveryBreakdown.dominantChannel, 'none')
  assert.equal(noImpacts.recoveryBreakdown.supportTransitionCount, 0)
  assert.equal(noImpacts.recoveryBreakdown.supportTransitionsDropped, 0)
  assert.equal(noImpacts.recoveryBreakdown.supportReopenings, 0)

  // 6. > 24 transitions keep first 12 and last 12, count total/dropped/reopenings accurately.
  const reopenSamples = [
    sample(150, 4, 0, 0),
    sample(160, 0, 0, 0),
    ...Array.from({ length: 18 }, (_, k) => [
      sample(200 + k * 40, 1, 0, 0),
      sample(220 + k * 40, 0, 0, 0),
    ]).flat(),
  ]
  const capped = analyzeDamageRun(run([impact(100)], reopenSamples))
  assert.equal(capped.recoveryBreakdown.supportTransitionCount, 38)
  assert.equal(capped.recoveryBreakdown.supportTransitions.length, 24)
  assert.equal(capped.recoveryBreakdown.supportTransitionsDropped, 14)
  assert.equal(capped.recoveryBreakdown.supportReopenings, 18)
  // First 12 preserve the initial burst; last 12 preserve the tail reopenings.
  assert.equal(capped.recoveryBreakdown.supportTransitions[0].dtMs, 50)
  assert.equal(capped.recoveryBreakdown.supportTransitions[0].supportDepth, 4)
  assert.equal(capped.recoveryBreakdown.supportTransitions[11].dtMs, 280)
  assert.equal(capped.recoveryBreakdown.supportTransitions[12].dtMs, 580)
  assert.equal(capped.recoveryBreakdown.supportTransitions[23].dtMs, 800)
  assert.equal(capped.recoveryBreakdown.supportTransitions[23].supportDepth, 0)
  assert.match(formatDamageReport(capped), /reopenings 18/)
})

test('recoveryBreakdown never contradicts recoveryMs across action samples, pre-appliedMs steps, and randomized traces', () => {
  const assertInvariant = (res, label) => {
    const rb = res.recoveryBreakdown
    if (rb.postImpactNonZeroSamples > 0) {
      if (res.recoveryMs === null) {
        assert.ok(rb.supportDrainMs === null || rb.owedSimDrainMs === null, `${label}: recoveryMs is null but both drains finite`)
      } else {
        assert.ok(rb.supportDrainMs !== null && rb.owedSimDrainMs !== null, `${label}: recoveryMs is finite (${res.recoveryMs}) but a drain is null`)
        assert.equal(Math.max(rb.supportDrainMs, rb.owedSimDrainMs), res.recoveryMs, `${label}: max(drains) must equal recoveryMs`)
      }
    }
  }

  // Case A: zero-depth action at end cannot clear support drain when recoveryMs is null.
  const zeroActionEnd = analyzeDamageRun(run([impact(100)], [
    sample(200, 3, 0, 0),
    { action: 'blast', atMs: 250, supportDepth: 0, forcedFlushes: 1 },
  ]))
  assert.equal(zeroActionEnd.recoveryMs, null)
  assert.equal(zeroActionEnd.recoveryBreakdown.supportDrainMs, null)
  assert.equal(zeroActionEnd.recoveryBreakdown.forcedFlushesPostImpact, 1)
  assertInvariant(zeroActionEnd, 'zero-depth action at end')

  // Case B: zero-depth action followed by later clean step must drain at the clean step, not the action.
  const zeroActionMid = analyzeDamageRun(run([impact(100)], [
    sample(200, 3, 0, 0),
    { action: 'blast', atMs: 250, supportDepth: 0, forcedFlushes: 0 },
    sample(320, 0, 0, 0),
  ]))
  assert.equal(zeroActionMid.recoveryMs, 220)
  assert.equal(zeroActionMid.recoveryBreakdown.supportDrainMs, 220)
  assertInvariant(zeroActionMid, 'zero-depth action before clean step')

  // Case C: debt posted between impactMs (100) and appliedMs (111) is excluded from both recoveryMs and breakdown.
  const preApplied = analyzeDamageRun(run([impact(100)], [
    { ...sample(150, 9, 25, 2), postedMs: 105 },
    sample(200, 0, 0, 0),
  ]))
  assert.equal(preApplied.recoveryMs, 100)
  assert.equal(preApplied.recoveryBreakdown.postImpactNonZeroSamples, 0)
  assert.equal(preApplied.recoveryBreakdown.supportDrainMs, 0)
  assert.equal(preApplied.recoveryBreakdown.owedSimDrainMs, 0)
  assert.equal(preApplied.recoveryBreakdown.dominantChannel, 'none')
  assertInvariant(preApplied, 'pre-appliedMs debt')

  // Seeded randomized fuzz over 2,000 traces mixing actions, zero-depth actions, pre-appliedMs steps, and both debt channels.
  let seed = 0x2883c0de
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000)
  for (let trial = 0; trial < 2000; trial++) {
    const samples = []
    let t = 95
    const n = 1 + Math.floor(rand() * 14)
    for (let i = 0; i < n; i++) {
      t += 1 + Math.floor(rand() * 25) + (rand() < 0.3 ? 0.1234 : 0)
      const isAction = rand() < 0.25
      const depth = rand() < 0.45 ? 0 : 1 + Math.floor(rand() * 5)
      const flushes = rand() < 0.2 ? 1 : 0
      if (isAction) {
        samples.push({ action: 'blast', atMs: t, supportDepth: depth, forcedFlushes: flushes })
      } else {
        const owed = rand() < 0.45 ? 0 : Number((rand() * 20).toFixed(3))
        const postedMs = rand() < 0.25 ? Math.max(90, t - Math.floor(rand() * 20)) : undefined
        samples.push(postedMs != null ? { atMs: t, postedMs, supportDepth: depth, owedSimMs: owed, forcedFlushes: flushes } : sample(t, depth, owed, flushes))
      }
    }
    const res = analyzeDamageRun(run([impact(100)], samples))
    assertInvariant(res, `fuzz#${trial}`)
  }
})

const submitted = (t, confirmed = 40) => ({ ...impact(t, confirmed), confirmedSubmitMs: t + confirmed - 6 })

test('hop stages cover the way from worker post to screen, and old runs without them stay complete', () => {
  const full = analyzeDamageRun(run([submitted(100), submitted(200, 48)], [sample(300)]))
  assert.equal(full.verdict, 'PASS')
  assert.deepEqual(full.workerQueueWaitMs, { count: 2, p50Ms: 1, p95Ms: 1, maxMs: 1 })
  assert.deepEqual(full.pageApplyMs, { count: 2, p50Ms: 1, p95Ms: 1, maxMs: 1 })
  assert.deepEqual(full.applyToSubmitMs, { count: 2, p50Ms: 23, p95Ms: 31, maxMs: 31 })
  assert.deepEqual(full.submitToPresentMs, { count: 2, p50Ms: 6, p95Ms: 6, maxMs: 6 })
  assert.match(formatDamageReport(full), /  stages     p95 \(max\) ms: post 2 \(2\), qWait 1 \(1\), wTurn 5 \(5\), ret 2 \(2\), apply 1 \(1\), toSub 31 \(31\), raf 6 \(6\); forcedFlushes 0/)

  const { appliedMs, ...bare } = impact(100)
  const old = analyzeDamageRun(run([bare]))
  assert.equal(old.verdict, 'PASS')
  assert.deepEqual(old.reasons, [])
  for (const key of ['pageApplyMs', 'applyToSubmitMs', 'submitToPresentMs']) assert.equal(old[key].count, 0)
  assert.match(formatDamageReport(old), /ret 2 \(2\); forcedFlushes/)

  // A hole that already has a reason does not gain a second one from the new hops.
  assert.deepEqual(analyzeDamageRun(run([{ ...impact(100), workerStartMs: undefined }])).reasons, ['workerTurnMs: missing 1'])
  // Clock rounding across threads reads as no wait.
  assert.equal(analyzeDamageRun(run([{ ...impact(100), workerStartMs: 101.9 }])).workerQueueWaitMs.maxMs, 0)
})

test('a confirmed submit outside its reply, apply and presentation is inconsistent evidence', () => {
  for (const [confirmedSubmitMs, extra] of [[110.5], [109, { appliedMs: undefined }], [141], [-1], ['x']]) {
    const result = analyzeDamageRun(run([{ ...impact(100), intent: 3, confirmedSubmitMs, ...extra }]))
    assert.equal(result.verdict, 'INCOMPLETE', String(confirmedSubmitMs))
    assert.deepEqual(result.reasons, ['inconsistent stage timestamps for intent 3'])
  }
  for (const confirmedSubmitMs of [111, 140, null]) {
    assert.equal(analyzeDamageRun(run([{ ...impact(100), confirmedSubmitMs }])).verdict, 'PASS')
  }
})

test('reaction work is summed up per phase, from the impacts that have it', () => {
  const none = analyzeDamageRun(run())
  assert.ok(!('reactionWorkMs' in none))
  assert.doesNotMatch(formatDamageReport(none), /  work /)
  const result = analyzeDamageRun(run([
    { ...impact(100), work: { prepare: 1, mutation: 4, effects: .25 } },
    { ...impact(110), work: { prepare: 3, mutation: null, effects: 'slow' } },
    impact(120),
  ]))
  assert.equal(result.verdict, 'PASS')
  assert.deepEqual(result.reactionWorkMs, {
    prepare: { count: 2, p50Ms: 1, p95Ms: 3, maxMs: 3 },
    mutation: { count: 1, p50Ms: 4, p95Ms: 4, maxMs: 4 },
    effects: { count: 1, p50Ms: .25, p95Ms: .25, maxMs: .25 },
  })
  assert.match(formatDamageReport(result), /\n  work       p95 \(max\) ms: prepare 3 \(3\), mutation 4 \(4\), effects 0\.3 \(0\.3\)\n/)
})

test('floating sleepers and fires after the last impact are reported without changing the verdict', () => {
  const event = i => ({ atMs: 1230 + i, count: 2, id: 41, at: [10.04, 2, 3.5], unjudged: 1 })
  const data = { ...run([impact(100)], [
    { ...sample(105, 1), burning: 99 }, { ...sample(200, 2), burning: 3, bodies: 8 }, { ...sample(300), burning: 12 }, { ...sample(400), burning: 5 },
  ]), asleepUnsupported: Array.from({ length: 40 }, (_, i) => event(i)), asleepUnsupportedCount: 57 }
  const result = analyzeDamageRun(data)
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.asleepUnsupported.count, 57)
  assert.equal(result.asleepUnsupported.events.length, 32)
  assert.deepEqual(result.asleepUnsupported.events[0], event(0))
  assert.equal(result.recoveryBreakdown.burningPeakPostImpact, 12)
  assert.equal(result.recoveryBreakdown.burningAtEnd, 5)
  const text = formatDamageReport(result)
  assert.match(text, /asleep     57 unsupported reports, first at t 1\.23 s: count 2, id 41, at \[10, 2, 3\.5\], unjudged 1/)
  assert.match(text, /breakdown .*forcedFlushes 0, burning peak 12 \/ end 5\n/)
  // Either field alone is enough, and a count of 0 is the healthy answer.
  assert.equal(analyzeDamageRun({ ...run(), asleepUnsupported: [event(0)] }).asleepUnsupported.count, 1)
  assert.match(formatDamageReport(analyzeDamageRun({ ...run(), asleepUnsupportedCount: 1 })), /asleep     1 unsupported report$/m)
  assert.ok(!('asleepUnsupported' in analyzeDamageRun({ ...run(), asleepUnsupported: [], asleepUnsupportedCount: 0 })))
})

test('impact rows sort by confirmed latency, unconfirmed first, and print as an aligned table', () => {
  const raw = run([submitted(1000, 30), { ...submitted(2000, 45), intent: 12, work: { prepare: 1.26 }, rooms: 2, patchLen: 640 },
    { ...impact(3000), confirmedPresentedMs: undefined }, submitted(4000, 45), submitted(5000, 20)], [sample(6000)])
  const rows = buildImpactRows(raw)
  assert.equal(rows.length, 5)
  assert.deepEqual(rows[1], { idx: 1, intent: 12, impactMs: 2000, impactToFirstPresentedMs: 45, impactToConfirmedPresentedMs: 45,
    impactToWorkerPostMs: 2, workerQueueWaitMs: 1, workerTurnMs: 5, returnToPageMs: 2, pageApplyMs: 1, applyToSubmitMs: 28,
    submitToPresentMs: 6, work: { prepare: 1.26 }, rooms: 2, patchLen: 640 })
  assert.deepEqual(worstImpacts(rows).map(r => r.idx), [2, 1, 3, 0, 4])
  const report = analyzeDamageRun(raw)
  assert.ok(!('impactRows' in report))
  const text = formatDamageReport({ ...report, impactRows: rows }, { impacts: true, top: 3 })
  assert.ok(text.startsWith(formatDamageReport(report) + '\n\n'))
  assert.deepEqual(text.split('\n').slice(-5), [
    'Worst 3 of 5 impacts by confirmed latency (ms; t is the page clock)',
    '  idx  intent  t(s)  post  qWait  wTurn  ret  apply  toSub  raf  total  prepare  rooms  patch',
    '    2       -  3.00   2.0    1.0    5.0  2.0    1.0      -    -      -        -      -      -',
    '    1      12  2.00   2.0    1.0    5.0  2.0    1.0   28.0  6.0   45.0      1.3      2    640',
    '    3       -  4.00   2.0    1.0    5.0  2.0    1.0   28.0  6.0   45.0        -      -      -',
  ])
  assert.match(formatDamageReport({ ...report, impactRows: [] }, { impacts: true }), /No impacts to list$/)
})

test('CLI --impacts and --top bound the rows, and bad options stop before SF opens', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-impacts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'raw.json')
  await writeFile(file, JSON.stringify(run(Array.from({ length: 12 }, (_, i) => submitted(i * 10, 30 + i)), [sample(500)])))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), ...args], { encoding: 'utf8', cwd: dir })
  assert.match(cli('analyze', file, '--impacts').stdout, /Worst 10 of 12 impacts/)
  assert.match(cli('analyze', file, '--impacts', '--top', '2').stdout, /Worst 2 of 12 impacts/)
  assert.doesNotMatch(cli('analyze', file).stdout, /Worst/)
  assert.deepEqual(JSON.parse(cli('analyze', file, '--impacts', '--top', '2', '--json').stdout).impactRows.map(r => r.idx), [11, 10])
  for (const top of ['0', '-3', '1.5', 'ten', '', '1e2', '99999999999999999999']) {
    const bad = cli('run', '--dist', '/missing', '--impacts', '--top=' + top)
    assert.equal(bad.status, 2, top)
    assert.match(bad.stderr, /--top must be a positive integer/, top)
  }
  assert.match(cli('analyze', file, '--top', '2').stderr, /--top needs --impacts/)
  for (const option of ['--report', '--out', '--dist']) {
    for (const args of [[option, '--json'], [option + '=--json'], [option + '=']]) {
      const bad = cli('run', ...args)
      assert.equal(bad.status, 2, args.join(' '))
      assert.match(bad.stdout + bad.stderr, /argument is ambiguous|needs a (file|folder) path/)
    }
  }
  assert.deepEqual(await readdir(dir), ['raw.json'])
})

test('workerProbe resolves all 8 causal StepStats indices and emits sparse perfStepStats only on active steps/actions', async () => {
  const blobs = []
  class Worker {
    addEventListener(_, listener) { this.receive = data => listener({ data }) }
    postMessage() {}
  }
  class GPUQueue { submit() {} }
  class GPUCanvasContext { getCurrentTexture() { return {} } }
  const world = { paged: { prediction: { gpuApplied: false, ring: [] } }, edit() {} }
  const me = { asked() {} }
  let time = 10
  const page = {
    Worker, GPUQueue, GPUCanvasContext, Blob,
    URL: class extends URL { static createObjectURL(blob) { blobs.push(blob); return 'blob:test' } },
    location: { href: 'https://localhost/' }, engine: { me, world },
    performance: { now: () => time, timeOrigin: 1000 },
    requestAnimationFrame() {},
  }
  runInNewContext(damageInitScript(), page)
  const worker = new page.Worker('/mover.js')
  page.__damage.begin()

  // Simulate the worker environment with a fake WebAssembly.Instance exposing bodies_step_stats.
  const buffer = new ArrayBuffer(1024)
  const ptr = 64
  const statsView = new Uint32Array(buffer, ptr, STEP_STATS_FIELDS.length)
  const exportsObj = { memory: { buffer }, bodies_step_stats: () => ptr }
  class FakeWasmInstance { get exports() { return exportsObj } }
  const replies = []
  const self = { addEventListener() {}, postMessage(data) { replies.push(data) } }
  runInNewContext(await blobs[0].text(), {
    self, URL, WebAssembly: { Instance: FakeWasmInstance },
    performance: { timeOrigin: 1000, now: () => time },
  })
  // Trigger the WebAssembly.Instance.prototype.exports getter so workerProbe captures `core`.
  const inst = new FakeWasmInstance()
  assert.equal(inst.exports, exportsObj)

  const setStat = (name, val) => {
    const idx = STEP_STATS_FIELDS.indexOf(name)
    assert.ok(idx >= 0, `expected ${name} in STEP_STATS_FIELDS`)
    statsView[idx] = val
  }

  // 1. Idle step (all counters zero) must NOT attach perfStepStats.
  statsView.fill(0)
  self.postMessage({ step: true })
  assert.deepEqual(structuredClone(replies[0].perfStep), [0, 0])
  assert.ok(!('perfStepStats' in replies[0]), 'idle step must omit perfStepStats')

  // 2. Active step populates only non-zero causal counters among the 8 fields.
  statsView.fill(0)
  setStat('supportLeft', 2)
  setStat('forcedJobs', 1)
  setStat('supportJobs', 3)
  setStat('supportDone', 1)
  setStat('solveCells', 221184)
  setStat('born', 8)
  setStat('fractures', 2)
  setStat('farLeft', 4)
  setStat('farReleases', 5)
  setStat('breakBuilds', 2)
  setStat('contacts', 999) // non-causal field must NOT be emitted
  self.postMessage({ step: true })
  assert.deepEqual(structuredClone(replies[1].perfStep), [2, 1])
  assert.deepEqual(structuredClone(replies[1].perfStepStats), {
    supportJobs: 3, supportDone: 1, solveCells: 221184, born: 8,
    fractures: 2, farLeft: 4, farReleases: 5, breakBuilds: 2,
  })

  // 3. Action message with only 2 non-zero causal counters emits only those 2 keys.
  statsView.fill(0)
  setStat('supportLeft', 1)
  setStat('supportJobs', 1)
  setStat('breakBuilds', 2)
  self.postMessage({ timing: { kind: 'blast' } })
  assert.deepEqual(structuredClone(replies[2].perfStep), [1, 0])
  assert.deepEqual(structuredClone(replies[2].perfStepStats), { supportJobs: 1, breakBuilds: 2 })

  // 4. installDamage attaches stepStats only when non-empty in both action and step branches.
  me.asked(0)
  worker.postMessage({ tick: 0.016 })
  time = 20
  worker.receive({ step: true, perfStep: replies[0].perfStep, bodies: 5, burning: 0 })
  time = 30
  worker.receive({ timing: { kind: 'blast' }, perfStep: replies[2].perfStep, perfStepStats: replies[2].perfStepStats })
  me.asked(0.005)
  worker.postMessage({ tick: 0.016 })
  time = 40
  worker.receive({ step: true, perfStep: replies[1].perfStep, perfStepStats: replies[1].perfStepStats, bodies: 13, burning: 42 })
  // Empty perfStepStats object must not be attached.
  time = 50
  worker.receive({ timing: { kind: 'release' }, perfStep: [0, 0], perfStepStats: {} })

  const samples = structuredClone(page.__damage.samples)
  assert.equal(samples.length, 4)
  assert.ok(!('stepStats' in samples[0]), 'idle step sample must omit stepStats')
  assert.deepEqual(samples[1].stepStats, { supportJobs: 1, breakBuilds: 2 })
  assert.equal(samples[1].action, 'blast')
  assert.deepEqual(samples[2].stepStats, {
    supportJobs: 3, supportDone: 1, solveCells: 221184, born: 8,
    fractures: 2, farLeft: 4, farReleases: 5, breakBuilds: 2,
  })
  assert.equal(samples[2].bodies, 13)
  assert.equal(samples[2].burning, 42)
  assert.ok(!('stepStats' in samples[3]), 'empty perfStepStats must be omitted')
})

test('supportTransitions preserves bodies, burning, and sanitized stepStats while keeping old fixtures identical', () => {
  const enriched = analyzeDamageRun(run([impact(100)], [
    { action: 'blast', atMs: 150, supportDepth: 3, forcedFlushes: 1, stepStats: { supportJobs: 1, solveCells: 221184, bad: NaN, neg: -1, frac: 1.5, str: 'x', unknownKey: 7, 'bad\nkey': 9 } },
    { ...sample(200, 1, 2.5, 0), bodies: 10, burning: 400, stepStats: { supportDone: 1, born: 8, fractures: 2, breakBuilds: 2 } },
    { ...sample(250, 0, 0, 0), bodies: 0, burning: 0, stepStats: 'not-an-object' },
    { ...sample(300, 1, 0, 0), stepStats: [1, 2] },
    { ...sample(350, 0, 0, 0), stepStats: { onlyBad: Infinity } },
    { ...sample(400, 1, 0, 0), stepStats: JSON.parse('{"__proto__":5}') },
    { ...sample(450, 0, 0, 0), stepStats: { extra: 42 } },
  ]))
  assert.deepEqual(enriched.recoveryBreakdown.supportTransitions, [
    { dtMs: 50, supportDepth: 3, owedSimMs: null, forcedFlushes: 1, action: 'blast', stepStats: { supportJobs: 1, solveCells: 221184 } },
    { dtMs: 100, supportDepth: 1, owedSimMs: 2.5, forcedFlushes: 0, action: null, bodies: 10, burning: 400, stepStats: { supportDone: 1, born: 8, fractures: 2, breakBuilds: 2 } },
    { dtMs: 150, supportDepth: 0, owedSimMs: 0, forcedFlushes: 0, action: null, bodies: 0, burning: 0 },
    { dtMs: 200, supportDepth: 1, owedSimMs: 0, forcedFlushes: 0, action: null },
    { dtMs: 250, supportDepth: 0, owedSimMs: 0, forcedFlushes: 0, action: null },
    { dtMs: 300, supportDepth: 1, owedSimMs: 0, forcedFlushes: 0, action: null },
    { dtMs: 350, supportDepth: 0, owedSimMs: 0, forcedFlushes: 0, action: null },
  ])
  // Absent optional keys and rejected/unknown stepStats must not appear as undefined/null/empty objects.
  assert.ok(!('bodies' in enriched.recoveryBreakdown.supportTransitions[0]))
  assert.ok(!('burning' in enriched.recoveryBreakdown.supportTransitions[0]))
  assert.ok(!('stepStats' in enriched.recoveryBreakdown.supportTransitions[2]))
  assert.ok(!('stepStats' in enriched.recoveryBreakdown.supportTransitions[3]))
  assert.ok(!('stepStats' in enriched.recoveryBreakdown.supportTransitions[4]))
  assert.ok(!('stepStats' in enriched.recoveryBreakdown.supportTransitions[5]))
  assert.ok(!('stepStats' in enriched.recoveryBreakdown.supportTransitions[6]))
})

test('formatDamageReport --transitions prints aligned table for enriched, legacy, dropped, and empty transitions', async t => {
  // 1. Enriched transitions with bodies, burning, and stepStats.
  const enriched = analyzeDamageRun(run([impact(100)], [
    { action: 'blast', atMs: 210, supportDepth: 7, forcedFlushes: 2, stepStats: { supportJobs: 1, supportDone: 0, solveCells: 221184, born: 8, fractures: 2, farLeft: 0, farReleases: 1, breakBuilds: 2 } },
    { ...sample(500, 3, 4.5, 1), bodies: 10, burning: 22779, stepStats: { supportDone: 1 } },
    { ...sample(1100, 0, 0, 0), bodies: 10, burning: 22779 },
  ]))
  const baseText = formatDamageReport(enriched)
  assert.doesNotMatch(baseText, /Post-impact support transitions/)
  const withTransitions = formatDamageReport(enriched, { transitions: true })
  assert.ok(withTransitions.startsWith(baseText + '\n\n'))
  assert.deepEqual(withTransitions.split('\n').slice(-5), [
    'Post-impact support transitions (3 total; dt from last impact)',
    '  dt(ms)  depth  owed  flush  action  bodies  burning  stepStats',
    '   110.0      7     -      2   blast       -        -  jobs=1 done=0 cells=221184 born=8 frac=2 far=0 farRel=1 brk=2',
    '   400.0      3   4.5      1       -      10    22779  done=1',
    '  1000.0      0   0.0      0       -      10    22779  -',
  ])

  // 2. Legacy transitions without bodies, burning, or stepStats omit those columns.
  const legacy = analyzeDamageRun(run([impact(100)], [
    sample(200, 2, 1.5, 0),
    sample(350, 0, 0, 0),
  ]))
  assert.deepEqual(formatDamageReport(legacy, { transitions: true }).split('\n').slice(-4), [
    'Post-impact support transitions (2 total; dt from last impact)',
    '  dt(ms)  depth  owed  flush  action',
    '   100.0      2   1.5      0       -',
    '   250.0      0   0.0      0       -',
  ])

  // 3. Dropped transitions (>24) note first/last 12 and mark the gap.
  const reopenSamples = [
    sample(150, 4, 0, 0),
    sample(160, 0, 0, 0),
    ...Array.from({ length: 18 }, (_, k) => [
      sample(200 + k * 40, 1, 0, 0),
      sample(220 + k * 40, 0, 0, 0),
    ]).flat(),
  ]
  const capped = analyzeDamageRun(run([impact(100)], reopenSamples))
  const cappedText = formatDamageReport(capped, { transitions: true })
  assert.match(cappedText, /Post-impact support transitions \(showing first 12 and last 12 of 38; 14 dropped; dt from last impact\)/)
  assert.match(cappedText, /\n  \.\.\. \(14 transitions omitted\)\n/)

  // 4. Zero transitions prints a clean 1-line note.
  const empty = analyzeDamageRun(run([impact(100)], [sample(200, 0, 0, 0)]))
  assert.match(formatDamageReport(empty, { transitions: true }), /\n\nNo post-impact support transitions\.$/)

  // 5. CLI --transitions prints the table without changing default or --json output.
  const dir = await mkdtemp(join(tmpdir(), 'damage-transitions-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'raw.json')
  const rawData = run([impact(100)], [
    { ...sample(200, 2, 0, 0), bodies: 6, burning: 15, stepStats: { supportJobs: 1, breakBuilds: 1 } },
    { ...sample(300, 0, 0, 0), bodies: 6, burning: 15 },
  ])
  await writeFile(file, JSON.stringify(rawData))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), ...args], { encoding: 'utf8' })
  assert.doesNotMatch(cli('analyze', file).stdout, /Post-impact support transitions/)
  const cliTrans = cli('analyze', file, '--transitions')
  assert.equal(cliTrans.status, 0, cliTrans.stderr)
  assert.match(cliTrans.stdout, /Post-impact support transitions \(2 total; dt from last impact\)/)
  assert.match(cliTrans.stdout, /jobs=1 brk=1/)
  assert.deepEqual(JSON.parse(cli('analyze', file, '--transitions', '--json').stdout), analyzeDamageRun(rawData))
  assert.match(cli('--help').stdout, /--transitions/)
})

// A page and a worker with the probe of `damage run`, on a fake core: `core` is what its Wasm exports.
async function probed(options, core) {
  const blobs = []
  class Worker {
    addEventListener(_, listener) { this.receive = data => listener({ data }) }
    postMessage() {}
  }
  const page = {
    Worker, Blob, GPUQueue: class {}, GPUCanvasContext: class {},
    URL: class extends URL { static createObjectURL(blob) { blobs.push(blob); return 'blob:test' } },
    location: { href: 'https://localhost/' }, performance: { now: () => 10, timeOrigin: 1000 }, requestAnimationFrame() {},
    engine: { me: { asked() {} }, world: { paged: { prediction: { gpuApplied: false, ring: [] } }, edit() {} } },
  }
  runInNewContext(damageInitScript(options), page)
  const worker = new page.Worker('/mover.js')
  class Instance { constructor(exports) { this.wasm = exports } get exports() { return this.wasm } }
  const sent = []
  const self = { addEventListener() {}, postMessage(data) { sent.push(data) } }
  runInNewContext(await blobs[0].text(), { self, URL, WebAssembly: { Instance }, performance: { timeOrigin: 1000, now: () => 10 } })
  const open = exports => new Instance(exports).exports
  open(core)
  // What the worker posts, as the page receives it.
  const post = message => { self.postMessage(message); worker.receive(structuredClone(sent.at(-1))); return sent.at(-1) }
  return { page, open, post, begin: () => page.__damage.begin() }
}

// The ring of core/src/bodies/anomalies.rs, by its exports. `calls` lists what it was told to do.
function fakeRing() {
  const buffer = new ArrayBuffer(4096), calls = [], at = 512
  let held = 0, dropped = 0, on = false
  return {
    calls,
    tell(...records) {
      if (!on) return
      for (const record of records) new Uint32Array(buffer, at + 24 * held++, 6).set(record)
    },
    drop(n) { dropped += n },
    core: {
      memory: { buffer }, bodies_step_stats: () => 0,
      bodies_anomalies_enable(value) { calls.push('enable ' + value); on = value !== 0; held = dropped = 0 },
      bodies_anomalies_count: () => held,
      bodies_anomalies_dropped: () => dropped,
      bodies_anomalies_ptr: () => held ? at : 0,
      bodies_anomalies_clear() { calls.push('clear'); held = dropped = 0 },
    },
  }
}

test('damage run --causes switches the ring on, reads and empties it with every message, and keeps what was dropped', async () => {
  const ring = fakeRing()
  const { page, open, post, begin } = await probed({ causes: true }, ring.core)
  open(ring.core)
  assert.deepEqual(ring.calls, ['enable 1'], 'one core is switched on once')

  // Before the volley the ring is emptied all the same, and nothing of it is kept.
  ring.tell([ANOMALY_EVENTS.FAR_ENQUEUED, ANOMALY_CAUSES.BLAST, 0, 0, 1, 1])
  post({ step: true })
  begin()
  assert.equal(page.__damage.causalAnomalies, null)

  // Words as the core lays them out: event, cause, body, material, cells, tick.
  ring.tell([ANOMALY_EVENTS.SUPPORT_REOPENED, ANOMALY_CAUSES.BLAST, 0, 8, 221184, 5], [ANOMALY_EVENTS.FORCED_FLUSH, ANOMALY_CAUSES.POST_SOLVE_CRUSH, 41, 7, 900, 5])
  ring.drop(3)
  post({ timing: { kind: 'blast' } })
  // A message that is neither a step nor an action empties it too.
  ring.tell([ANOMALY_EVENTS.ASLEEP_UNSUPPORTED, ANOMALY_CAUSES.SLEEP_CHECK, 9, 0, 64, 6])
  post({ asleepUnsupported: { count: 1, id: 9 } })
  // Nothing new: a step says so, anything else says nothing.
  assert.ok('perfCauses' in post({ step: true }))
  assert.ok(!('perfCauses' in post({ pong: true })))

  const { causalAnomalies, causalAnomaliesDropped } = page.__damage
  assert.deepEqual(structuredClone(causalAnomalies), [
    { eventKind: 1, causeTag: 1, bodyId: 0, materialKind: 8, boxCells: 221184, tick: 5 },
    { eventKind: 3, causeTag: 3, bodyId: 41, materialKind: 7, boxCells: 900, tick: 5 },
    { eventKind: 4, causeTag: 8, bodyId: 9, materialKind: 0, boxCells: 64, tick: 6 },
  ])
  assert.equal(causalAnomaliesDropped, 3)
  assert.equal(ring.core.bodies_anomalies_count(), 0)

  // A worker that opens another core leaves the first one off.
  const next = fakeRing()
  open(next.core)
  assert.equal(ring.calls.at(-1), 'enable 0')
  assert.deepEqual(next.calls, ['enable 1'])
})

test('without --causes, or on a core that has no ring, the probe asks for nothing and the page keeps nothing', async () => {
  const ring = fakeRing()
  const off = await probed({}, ring.core)
  off.begin()
  assert.ok(!('perfCauses' in off.post({ step: true })))
  assert.deepEqual(ring.calls, [])
  assert.equal(off.page.__damage.causalAnomalies, null)

  const old = await probed({ causes: true }, { memory: { buffer: new ArrayBuffer(64) }, bodies_step_stats: () => 0 })
  old.begin()
  const reply = old.post({ step: true })
  assert.deepEqual([reply.step, 'perfCauses' in reply], [true, false])
  assert.equal(old.page.__damage.causalAnomalies, null)

  // Partial bodies_anomalies_* exports must be rejected cleanly by watchCauses().
  let partialEnabled = 0
  const partial = await probed({ causes: true }, {
    memory: { buffer: new ArrayBuffer(64) },
    bodies_step_stats: () => 0,
    bodies_anomalies_enable() { partialEnabled++ },
  })
  partial.begin()
  const partialReply = partial.post({ step: true })
  assert.equal(partialEnabled, 0)
  assert.ok(!('perfCauses' in partialReply))

  // bodies_anomalies_ptr() must be evaluated before reading ring.memory.buffer (survives memory.grow()), and ptr === 0 must be guarded.
  const grownBuf = new ArrayBuffer(4096)
  const at = 256
  new Uint32Array(grownBuf, at, 6).set([ANOMALY_EVENTS.FORCED_FLUSH, ANOMALY_CAUSES.BLAST, 7, 8, 512, 3])
  let count = 1, returnZeroPtr = false, cleared = 0
  const growingCore = {
    memory: { buffer: new ArrayBuffer(64) },
    bodies_step_stats: () => 0,
    bodies_anomalies_enable() {},
    bodies_anomalies_count: () => count,
    bodies_anomalies_dropped: () => 0,
    bodies_anomalies_ptr() {
      if (returnZeroPtr) return 0
      this.memory.buffer = grownBuf
      return at
    },
    bodies_anomalies_clear() { cleared++; count = 0 },
  }
  const growProbe = await probed({ causes: true }, growingCore)
  growProbe.begin()
  growProbe.post({ step: true })
  assert.deepEqual(structuredClone(growProbe.page.__damage.causalAnomalies), [
    { eventKind: ANOMALY_EVENTS.FORCED_FLUSH, causeTag: ANOMALY_CAUSES.BLAST, bodyId: 7, materialKind: 8, boxCells: 512, tick: 3 },
  ])
  assert.equal(cleared, 1)

  count = 2
  returnZeroPtr = true
  growProbe.post({ step: true })
  assert.equal(growProbe.page.__damage.causalAnomalies.length, 1, 'ptr === 0 must not read offset 0')
  assert.equal(growProbe.page.__damage.causalAnomaliesDropped, 2, 'ptr === 0 while n > 0 accounts n as dropped')
  assert.equal(cleared, 2, 'ptr === 0 still clears the ring')
})

const told = (event, cause, materialKind, boxCells, tick = 1, bodyId = 0) =>
  ({ eventKind: ANOMALY_EVENTS[event], causeTag: ANOMALY_CAUSES[cause], bodyId, materialKind, boxCells, tick })

test('causalBreakdown groups by event, cause and material, by count and then by cells', () => {
  const causalAnomalies = [
    told('FORCED_FLUSH', 'BLAST', 0, 700, 9),
    told('SUPPORT_REOPENED', 'FIRE_BURN', 10, 40, 4),
    told('SUPPORT_REOPENED', 'FIRE_BURN', 10, 60, 2, 77),
    told('SUPPORT_REOPENED', 'FIRE_BURN', 8, 5, 3),
    told('FAR_ENQUEUED', 'BLAST', 0, 9000, 1),
    // What a damaged file may hold is left out.
    null, { ...told('FORCED_FLUSH', 'BLAST', 0, 1), tick: -1 }, { eventKind: 1 },
  ]
  const { causalBreakdown, ...rest } = analyzeDamageRun({ ...run(), causalAnomalies, causalAnomaliesDropped: 12 })
  assert.deepEqual(rest, analyzeDamageRun(run()), 'causes change nothing else, the verdict included')
  assert.deepEqual(causalBreakdown, { total: 5, dropped: 12, groups: [
    { event: 'SUPPORT_REOPENED', cause: 'FIRE_BURN', material: 'wood', count: 2, totalCells: 100, maxCells: 60, firstTick: 2, lastTick: 4, sampleBodyId: 77 },
    { event: 'FAR_ENQUEUED', cause: 'BLAST', material: 'none', count: 1, totalCells: 9000, maxCells: 9000, firstTick: 1, lastTick: 1, sampleBodyId: 0 },
    { event: 'FORCED_FLUSH', cause: 'BLAST', material: 'none', count: 1, totalCells: 700, maxCells: 700, firstTick: 9, lastTick: 9, sampleBodyId: 0 },
    { event: 'SUPPORT_REOPENED', cause: 'FIRE_BURN', material: 'brick', count: 1, totalCells: 5, maxCells: 5, firstTick: 3, lastTick: 3, sampleBodyId: 0 },
  ] })
  // Numbers a newer core may use are still told apart.
  const unknown = Object.fromEntries(ANOMALY_RECORD_FIELDS.map(name => [name, 99]))
  const [group] = analyzeDamageRun({ ...run(), causalAnomalies: [unknown] }).causalBreakdown.groups
  assert.deepEqual([group.event, group.cause, group.material], ['EVENT_99', 'CAUSE_99', 'material_99'])
})

test('--causes prints the Pareto table, and says when there is nothing to print and why', async t => {
  const raw = { ...run(), causalAnomaliesDropped: 2, causalAnomalies: [
    told('SUPPORT_REOPENED', 'BLAST', 0, 221184, 3), told('SUPPORT_REOPENED', 'BLAST', 0, 100, 8), told('SUPPORT_REOPENED', 'BLAST', 0, 100, 8),
    told('FORCED_FLUSH', 'POST_SOLVE_CRUSH', 8, 900, 5, 41)] }
  const report = analyzeDamageRun(raw), plain = formatDamageReport(report)
  assert.doesNotMatch(plain, /Pareto/)
  const text = formatDamageReport(report, { causes: true })
  assert.ok(text.startsWith(plain + '\n\n'))
  assert.deepEqual(text.split('\n').slice(-4), [
    'Pareto Cause Attribution: 4 events in 2 groups; 2 more dropped, so counts and shares cover only the ones kept',
    '  EVENT             CAUSE             MATERIAL  COUNT  SHARE     CUM   CELLS  MAX_CELLS  TICKS  BODY',
    '  SUPPORT_REOPENED  BLAST             none          3  75.0%   75.0%  221384     221184    3-8     -',
    '  FORCED_FLUSH      POST_SOLVE_CRUSH  brick         1  25.0%  100.0%     900        900      5    41',
  ])
  const last = data => formatDamageReport(analyzeDamageRun(data), { causes: true }).split('\n').at(-1)
  assert.equal(last({ ...run(), causalAnomalies: [], causalAnomaliesDropped: 0 }), 'Pareto Cause Attribution: nothing told')
  assert.match(last(run()), /record it with `damage run --causes`/)
  assert.match(last({ ...run(), causalAnomalies: null }), /has no ring of causes/)

  const dir = await mkdtemp(join(tmpdir(), 'damage-causes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'raw.json')
  await writeFile(file, JSON.stringify(raw))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), ...args], { encoding: 'utf8' })
  assert.equal(cli('analyze', file).stdout, plain + '\n')
  assert.equal(cli('analyze', file, '--causes').stdout, text + '\n')
  assert.deepEqual(JSON.parse(cli('analyze', file, '--json').stdout).causalBreakdown, report.causalBreakdown)
  assert.match(cli('--help').stdout, /--causes/)
})

test('correlateImpactTimelines aligns originUs clock, resolves thread metadata, filters windows and intents', () => {
  const originUs = 10_000_000 // 10000 ms
  const raw = run([
    { ...submitted(10_100, 25), intent: 10, work: { prepare: 0.4, mutation: 3.1 }, rooms: 1, patchLen: 400 },
    { ...submitted(10_200, 60), intent: 20, work: { prepare: 0.2, mutation: 4.5 }, rooms: 0, patchLen: 1200 },
    { ...impact(10_400), intent: 30, confirmedPresentedMs: undefined, appliedMs: 10_415 },
    { impactMs: 10_600, intent: 40, workerPostMs: 10_602, workerStartMs: 10_603, workerDoneMs: 10_608, replyMs: 10_610 },
  ], [sample(11_000)])

  const timeline = {
    metadata: { originUs },
    traceEvents: [
      { pid: 1, tid: 1, ts: 0, ph: 'M', cat: '__metadata', name: 'process_name', args: { name: 'Voxelwright' } },
      { pid: 1, tid: 1, ts: 0, ph: 'M', cat: '__metadata', name: 'thread_name', args: { name: 'Main' } },
      { pid: 1, tid: 2, ts: 0, ph: 'M', cat: '__metadata', name: 'thread_name', args: { name: 'MoverWorker' } },
      { pid: 1, tid: 3, ts: 0, ph: 'M', cat: '__metadata', name: 'thread_name', args: { name: 'PagedWorker' } },
      // Untimed anomaly pinned to ts=0 AND census mean (cat==='mean', no timed flag) must be excluded
      { pid: 1, tid: 2, ts: 0, ph: 'i', cat: 'bodies::anomalies', name: 'FAR_ENQUEUED / BLAST', args: { timed: false, tick: 99 } },
      { pid: 1, tid: 1, ts: 0, ph: 'i', cat: 'mean', name: 'census mean', args: { meanMs: 12.4 } },
      // Too early for intent 20 (ends at 10194 ms, before windowStart 10195 ms)
      { pid: 1, tid: 2, ts: 180_000, dur: 14_000, ph: 'X', cat: 'mover', name: 'before window', args: {} },
      // Starts before windowStart (10190 ms) but overlaps window (ends at 10212 ms)
      { pid: 1, tid: 2, ts: 190_000, dur: 22_000, ph: 'X', cat: 'mover', name: 'step round trip', args: { supportDepth: 2, stepStats: { supportJobs: 1, farLeft: 4 }, emptyObj: {} } },
      // Inside intent 20 window on PagedWorker + unnamed tid 9 fallback
      { pid: 1, tid: 3, ts: 203_000, dur: 5_000, ph: 'X', cat: 'stage', name: 'workerTurn', args: { impact: 1 } },
      { pid: 1, tid: 9, ts: 220_000, ph: 'i', cat: 'custom', name: 'marker', args: { note: 'hi' } },
      // After intent 20 window (starts at 10261 ms > 10260 ms)
      { pid: 1, tid: 1, ts: 261_000, dur: 2_000, ph: 'X', cat: 'stage', name: 'after window', args: {} },
      // Inside intent 30 fallback window [10395, 10415] (uses appliedMs because confirmedPresentedMs is missing)
      { pid: 1, tid: 3, ts: 410_000, dur: 3_000, ph: 'X', cat: 'stage', name: 'unconfirmed turn', args: {} },
      // Inside intent 40 fallback window [10595, 10608] (uses workerDoneMs)
      { pid: 1, tid: 3, ts: 605_000, dur: 2_000, ph: 'X', cat: 'stage', name: 'done turn', args: {} },
    ],
  }

  // 1. Default worst-first ordering puts unconfirmed impacts first, then slowest confirmed
  const top2 = correlateImpactTimelines(raw, timeline, { top: 2 })
  assert.equal(top2.length, 2)
  assert.deepEqual(top2.map(x => x.intent), [30, 40])
  assert.equal(top2[0].windowStartMs, 10395)
  assert.equal(top2[0].windowEndMs, 10415)
  assert.equal(top2[0].events.length, 1)
  assert.equal(top2[0].events[0].name, 'unconfirmed turn')
  assert.equal(top2[1].windowEndMs, 10608)
  assert.equal(top2[1].events[0].name, 'done turn')

  // 2. --impact intent filtering preserves requested order, resolves threads & compact args, checks boundary pad
  const byIntent = correlateImpactTimelines(raw, timeline, { impacts: [20, 10], windowPadMs: 5 })
  assert.deepEqual(byIntent.map(x => x.intent), [20, 10])
  const imp20 = byIntent[0]
  assert.equal(imp20.idx, 1)
  assert.equal(imp20.impactMs, 10200)
  assert.equal(imp20.windowStartMs, 10195)
  assert.equal(imp20.windowEndMs, 10260)
  assert.equal(imp20.confirmedMs, 60)
  assert.equal(imp20.stages.wTurn, 5)
  assert.equal(imp20.eventCount, 3)
  assert.deepEqual(imp20.events.map(e => [e.relStartMs, e.durMs, e.thread, e.name]), [
    [-10, 22, 'MoverWorker', 'step round trip'],
    [3, 5, 'PagedWorker', 'workerTurn'],
    [20, 0, 'Voxelwright:9', 'marker'],
  ])
  assert.equal(imp20.events[0].args, 'supportDepth=2 stepStats={supportJobs=1 farLeft=4}')
  assert.equal(byIntent[1].eventCount, 0)

  // Expanding windowPadMs includes 'before window' (ends at 10194 -> needs pad >= 6)
  const wider = correlateImpactTimelines(raw, timeline, { impacts: [20], windowPadMs: 6 })
  assert.equal(wider[0].eventCount, 4)
  assert.equal(wider[0].events[0].name, 'before window')

  // Multi-process trace qualifies thread names with process name
  const multiProc = correlateImpactTimelines(
    run([submitted(100, 20)]),
    {
      metadata: { originUs: 0 },
      traceEvents: [
        { pid: 1, tid: 1, ts: 0, ph: 'M', name: 'process_name', args: { name: 'Renderer' } },
        { pid: 2, tid: 1, ts: 0, ph: 'M', name: 'process_name', args: { name: 'GPU' } },
        { pid: 1, tid: 1, ts: 0, ph: 'M', name: 'thread_name', args: { name: 'Main' } },
        { pid: 2, tid: 1, ts: 0, ph: 'M', name: 'thread_name', args: { name: 'CrGpuMain' } },
        { pid: 1, tid: 1, ts: 100_000, dur: 1_000, ph: 'X', cat: 'blink', name: 'raf' },
        { pid: 2, tid: 1, ts: 102_000, dur: 2_000, ph: 'X', cat: 'gpu', name: 'submit' },
      ],
    },
    { top: 1 },
  )
  assert.deepEqual(multiProc[0].events.map(e => e.thread), ['Renderer/Main', 'GPU/CrGpuMain'])

  // Helpers reject malformed inputs clearly, including missing metadata or missing metadata.originUs
  assert.deepEqual(parseImpactFilter(['12, 15', '12', '7']), [12, 15, 7])
  for (const bad of ['', '1,,2', '-5', 'abc', '1.5']) {
    assert.throws(() => parseImpactFilter([bad]), /--impact must be a non-negative integer/)
  }
  assert.throws(() => parseTimelineTrace(null), /traceEvents/)
  assert.throws(() => parseTimelineTrace({}), /traceEvents/)
  assert.throws(() => parseTimelineTrace({ traceEvents: [] }), /metadata\.originUs/)
  assert.throws(() => parseTimelineTrace({ traceEvents: [], metadata: {} }), /metadata\.originUs/)
  assert.throws(() => parseTimelineTrace({ traceEvents: [], metadata: { originUs: 'bad' } }), /metadata\.originUs/)
  // Explicit originUs === 0 is accepted
  assert.equal(parseTimelineTrace({ traceEvents: [], metadata: { originUs: 0 } }).originUs, 0)

  // cat==='mean' at ts=0 (no timed:false flag) is excluded even when impact is right at originUs/1000
  const meanExcluded = correlateImpactTimelines(
    run([submitted(1000, 20)]),
    {
      metadata: { originUs: 1_000_000 },
      traceEvents: [
        { pid: 1, tid: 1, ts: 0, ph: 'i', cat: 'mean', name: 'frame mean', args: { ms: 8.2 } },
        { pid: 1, tid: 2, ts: 0, ph: 'i', cat: 'bodies::anomalies', name: 'UNTIMED', args: { tick: 1 } },
        { pid: 1, tid: 1, ts: 1_000, dur: 2_000, ph: 'X', cat: 'stage', name: 'real event', args: {} },
      ],
    },
    { top: 1, windowPadMs: 5 },
  )
  assert.deepEqual(meanExcluded[0].events.map(e => e.name), ['real event'])

  // Edge guard: confirmedPresentedMs < impactMs falls back to next valid timestamp >= impactMs (appliedMs)
  const invertedConfirmed = correlateImpactTimelines(
    run([{ ...impact(1000), intent: 55, confirmedPresentedMs: 990, appliedMs: 1018 }]),
    {
      metadata: { originUs: 1_000_000 },
      traceEvents: [
        { pid: 1, tid: 1, ts: 10_000, dur: 2_000, ph: 'X', cat: 'stage', name: 'during apply', args: {} },
      ],
    },
    { top: 1 },
  )
  assert.equal(invertedConfirmed[0].windowEndMs, 1018)
  assert.deepEqual(invertedConfirmed[0].events.map(e => e.name), ['during apply'])

  // Cross-run mismatch warning: timeline impact markers >1 ms away from all raw impacts emit a warning
  const mismatched = analyzeImpactTimelines(
    run([{ ...submitted(5000, 20), intent: 1 }]),
    {
      metadata: { originUs: 1_000_000 },
      traceEvents: [
        { pid: 1, tid: 1, ts: 100_000, ph: 'i', cat: 'impact', name: 'impact', args: { impact: 0 } },
      ],
    },
    { top: 1 },
  )
  assert.equal(mismatched.warnings.length, 1)
  assert.match(mismatched.warnings[0], /do not align within 1 ms/)

  // Aligned impact marker (within 1 ms) produces zero cross-run warnings
  const aligned = analyzeImpactTimelines(
    run([{ ...submitted(5000, 20), intent: 1 }]),
    {
      metadata: { originUs: 4_999_500 },
      traceEvents: [
        { pid: 1, tid: 1, ts: 0, ph: 'i', cat: 'impact', name: 'impact', args: { impact: 0 } },
      ],
    },
    { top: 1 },
  )
  assert.deepEqual(aligned.warnings, [])

  // Unknown --impact intent ID warns clearly instead of silently dropping it
  const unknownIntent = analyzeImpactTimelines(
    run([{ ...submitted(5000, 20), intent: 1 }]),
    { metadata: { originUs: 5_000_000 }, traceEvents: [] },
    { impacts: [1, 9999] },
  )
  assert.equal(unknownIntent.impactTimelines.length, 1)
  assert.equal(unknownIntent.warnings.length, 1)
  assert.match(unknownIntent.warnings[0], /Unknown --impact intent ID.*9999/)
})

test('formatDamageReport and CLI analyze --timeline render stage deltas, cap events at 25 unless --all-events, and validate errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-timeline-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const rawData = run(
    Array.from({ length: 7 }, (_, i) => ({
      ...submitted(1000 + i * 200, 30 + i * 5),
      intent: 100 + i,
      work: { prepare: 0.3, mutation: 2.5 + i * 0.5 },
      rooms: i,
      patchLen: 500 + i * 100,
    })),
    [sample(3000)],
  )
  // Attach 30 overlapping events to the worst impact (idx 6, intent 106, impactMs 2200, confirmed 2260)
  const traceEvents = [
    { pid: 1, tid: 1, ts: 0, ph: 'M', name: 'thread_name', args: { name: 'Main' } },
    { pid: 1, tid: 2, ts: 0, ph: 'M', name: 'thread_name', args: { name: 'MoverWorker' } },
    ...Array.from({ length: 30 }, (_, k) => ({
      pid: 1,
      tid: k % 2 === 0 ? 1 : 2,
      ts: (2200 - 1000 + k) * 1000,
      dur: 500,
      ph: 'X',
      cat: 'stage',
      name: `ev-${k}`,
      args: { seq: k },
    })),
  ]
  const timelineData = { metadata: { originUs: 1_000_000 }, traceEvents }
  const rawFile = join(dir, 'raw.json')
  const timelineFile = join(dir, 'timeline.json')
  const badJsonFile = join(dir, 'broken.json')
  const badShapeFile = join(dir, 'wrong-shape.json')
  const noOriginFile = join(dir, 'no-origin.json')
  const mismatchTimelineFile = join(dir, 'mismatch-timeline.json')
  const outReport = join(dir, 'report.json')
  await writeFile(rawFile, JSON.stringify(rawData))
  await writeFile(timelineFile, JSON.stringify(timelineData))
  await writeFile(badJsonFile, '{not valid json')
  await writeFile(badShapeFile, JSON.stringify({ metadata: { originUs: 0 } }))
  await writeFile(noOriginFile, JSON.stringify({ metadata: {}, traceEvents: [] }))
  await writeFile(mismatchTimelineFile, JSON.stringify({
    metadata: { originUs: 90_000_000 },
    traceEvents: [{ pid: 1, tid: 1, ts: 0, ph: 'i', cat: 'impact', name: 'impact', args: { impact: 0 } }],
  }))

  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), ...args], { encoding: 'utf8' })

  // Default top 5 when --timeline is set without --top, and events capped at 25 with clear omission note
  const defRes = cli('analyze', rawFile, '--timeline', timelineFile)
  assert.equal(defRes.status, 1, defRes.stderr) // FAIL verdict because max/p95 > 50 ms
  assert.match(defRes.stdout, /Impact timeline windows \(5 impacts\)/)
  assert.match(defRes.stdout, /Impact #6 \(intent 106, t=2\.200s, total=60\.0 ms, window=\[-5\.0, \+60\.0\] ms, 30 events\)/)
  assert.match(defRes.stdout, /stages: post=2\.0 qWait=1\.0 wTurn=5\.0 ret=2\.0 apply=1\.0 toSub=43\.0 raf=6\.0 \| work\(prepare=0\.3 mutation=5\.5\) rooms=6 patch=1100/)
  assert.match(defRes.stdout, /ev-24/)
  assert.doesNotMatch(defRes.stdout, /ev-25/)
  assert.match(defRes.stdout, /\.\.\. \(5 more events omitted; pass --all-events to show all 30\)/)

  // --all-events shows all 30 events; --impact selects specific intents (comma + repeatable)
  const allRes = cli('analyze', rawFile, '--timeline', timelineFile, '--impact', '106,101', '--impact', '101', '--all-events', '--window-pad-ms', '0')
  assert.equal(allRes.status, 1, allRes.stderr)
  assert.match(allRes.stdout, /Impact timeline windows \(2 impacts\)/)
  assert.match(allRes.stdout, /window=\[\+0\.0, \+60\.0\] ms, 30 events/)
  assert.match(allRes.stdout, /ev-29/)
  assert.doesNotMatch(allRes.stdout, /omitted/)
  assert.match(allRes.stdout, /\(no overlapping timeline events\)/)

  // --json + --report include impactTimelines; --top bounds --timeline
  const jsonRes = cli('analyze', rawFile, '--timeline', timelineFile, '--top', '2', '--json', '--report', outReport)
  assert.equal(jsonRes.status, 1, jsonRes.stderr)
  const parsed = JSON.parse(jsonRes.stdout)
  assert.equal(parsed.impactTimelines.length, 2)
  assert.deepEqual(parsed.impactTimelines.map(x => x.intent), [106, 105])
  assert.equal(parsed.impactTimelines[0].events.length, 30)
  assert.deepEqual(JSON.parse(await readFile(outReport, 'utf8')), parsed)

  // Empty impact match renders clean note AND warns about unknown --impact intent ID
  const noMatch = cli('analyze', rawFile, '--timeline', timelineFile, '--impact', '9999')
  assert.equal(noMatch.status, 1, noMatch.stderr)
  assert.match(noMatch.stdout, /Warning: Unknown --impact intent ID not found in damage run: 9999/)
  assert.match(noMatch.stdout, /Impact timelines: no matching impacts\./)

  // Cross-run mismatch warning appears in both human output and --json warnings[]
  const mismatchHuman = cli('analyze', rawFile, '--timeline', mismatchTimelineFile)
  assert.equal(mismatchHuman.status, 1, mismatchHuman.stderr)
  assert.match(mismatchHuman.stdout, /Warning: Timeline impact markers \(1\) do not align within 1 ms/)
  const mismatchJson = JSON.parse(cli('analyze', rawFile, '--timeline', mismatchTimelineFile, '--json').stdout)
  assert.equal(mismatchJson.warnings.length, 1)
  assert.match(mismatchJson.warnings[0], /do not align within 1 ms/)

  // Help documents --timeline
  assert.match(cli('--help').stdout, /--timeline <timeline\.json>/)

  // Error paths exit 2 cleanly (including missing metadata.originUs)
  const errorCases = [
    [['analyze', rawFile, '--timeline', join(dir, 'missing.json')], /Cannot read --timeline/],
    [['analyze', rawFile, '--timeline', badJsonFile], /Invalid JSON in --timeline/],
    [['analyze', rawFile, '--timeline', badShapeFile], /traceEvents/],
    [['analyze', rawFile, '--timeline', noOriginFile], /metadata\.originUs/],
    [['analyze', rawFile, '--timeline='], /--timeline needs a file path/],
    [['analyze', rawFile, '--timeline', '--json'], /argument is ambiguous|needs a file path/],
    [['analyze', rawFile, '--timeline', timelineFile, '--report', timelineFile], /overwrite the timeline/],
    [['run', '--dist', '/missing', '--timeline', timelineFile], /only valid with analyze/],
    [['analyze', rawFile, '--impact', '100'], /--impact requires --timeline/],
    [['analyze', rawFile, '--window-pad-ms', '5'], /--window-pad-ms requires --timeline/],
    [['analyze', rawFile, '--all-events'], /--all-events requires --timeline/],
    [['analyze', rawFile, '--timeline', timelineFile, '--window-pad-ms=-1'], /non-negative number/],
    [['analyze', rawFile, '--timeline', timelineFile, '--window-pad-ms', 'nope'], /non-negative number/],
    [['analyze', rawFile, '--timeline', timelineFile, '--impact', 'abc'], /non-negative integer/],
  ]
  for (const [args, pattern] of errorCases) {
    const res = cli(...args)
    assert.equal(res.status, 2, `${args.join(' ')} expected exit 2, got ${res.status} (stderr: ${res.stderr})`)
    assert.match(res.stdout + res.stderr, pattern)
  }
})

test('compare shows each recorded core beside its run and distinguishes a legacy capture', () => {
  const recorded = sha256 => ({ ...run(), coreBuild: { sha256 } })
  const result = compareDamageRuns([
    { label: 'original', raw: recorded('111111111111') },
    { label: 'trial', raw: recorded('222222222222') },
    { label: 'legacy', raw: run() },
  ])
  assert.deepEqual(result.runs.map(r => r.coreBuild?.sha256), ['111111111111', '222222222222', undefined])
  const text = formatDamageCompare(result)
  assert.match(text, /original +111111111111 +PASS/)
  assert.match(text, /trial +222222222222 +PASS/)
  assert.match(text, /legacy +unknown +PASS/)
})

test('compare accepts raw captures through both CLIs and never gates a failed run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-compare-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), ...args], { encoding: 'utf8', cwd: dir })
  const help = cli('--help')
  assert.equal(help.status, 0)
  assert.match(help.stdout, /candidate - base.*negative/i)
  for (const flag of ['--timeline', '--impact <intentId,...>', '--window-pad-ms', '--all-events', 'compare', '--labels']) {
    assert.ok(help.stdout.includes(flag), flag)
  }
  await writeFile(join(dir, 'base.json'), JSON.stringify(run()))
  await writeFile(join(dir, 'slow.json'), JSON.stringify(run([impact(100, 70)])))
  const args = ['compare', 'base.json', 'slow.json', '--labels', 'orig,trial']
  const json = cli(...args, '--json')
  assert.equal(json.status, 0, json.stderr)
  const comparison = JSON.parse(json.stdout)
  assert.deepEqual(comparison.runs.map(r => [r.label, r.verdict]), [['orig', 'PASS'], ['trial', 'FAIL']])
  assert.equal(comparison.deltas[0].confirmed.p95, 30)
  const human = spawnSync(process.execPath, [join(import.meta.dirname, 'cli.mjs'), 'damage', ...args], { cwd: dir, encoding: 'utf8' })
  assert.equal(human.status, 0, human.stderr)
  assert.equal(human.stdout, formatDamageCompare(comparison) + '\n')
  const duplicate = cli('compare', 'base.json', 'slow.json', 'base.json', '--json')
  assert.equal(duplicate.status, 0, duplicate.stderr)
  assert.deepEqual(JSON.parse(duplicate.stdout).runs.map(r => r.label), ['base#1', 'slow', 'base#2'])
  await writeFile(join(dir, 'base#1.json'), JSON.stringify(run([], [])))
  const collision = cli('compare', 'base.json', 'base#1.json', 'base.json', '--json')
  assert.equal(collision.status, 0, collision.stderr)
  assert.equal(new Set(JSON.parse(collision.stdout).runs.map(r => r.label)).size, 3)
})

test('compare rejects invalid files, labels and unrelated options before writing anything', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'damage-invalid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'damage-latency.mjs'), 'compare', ...args], { encoding: 'utf8', cwd: dir })
  await writeFile(join(dir, 'raw'), JSON.stringify(run()))
  await writeFile(join(dir, 'report'), JSON.stringify(analyzeDamageRun(run())))
  await writeFile(join(dir, 'broken'), '{')
  await writeFile(join(dir, 'wrong'), JSON.stringify({ impacts: [null], samples: [] }))
  for (const args of [[], ['raw'], ['raw', 'missing'], ['raw', 'report'], ['raw', 'broken'], ['raw', 'wrong'],
    ['raw', 'raw', '--labels', 'one'], ['raw', 'raw', '--labels', 'one, '], ['raw', 'raw', '--labels', 'a, a'],
    ['raw', 'raw', '--unknown'],
    ['raw', 'raw', '--scene', 'drive'], ['raw', 'raw', '--timeline', 'broken'], ['raw', 'raw', '--out', 'output']]) {
    const bad = cli(...args)
    assert.equal(bad.status, 2, args.join(' '))
    assert.ok(bad.stderr.trim())
    assert.doesNotMatch(bad.stderr, /\n\s+at /)
  }
  assert.equal(JSON.parse(cli('raw', 'broken', '--json').stdout).ok, false)
  assert.ok(!(await readdir(dir)).includes('output'))
})

test('compare shows unconfirmed hits even when a failed gate masks incomplete evidence', () => {
  const baseline = run([impact(100, 60), impact(150, 90)])
  const candidate = run([impact(100, 60), { ...impact(150), confirmedPresentedMs: null }])
  const comparison = compareDamageRuns([{ label: 'base', raw: baseline }, { label: 'trial', raw: candidate }])
  const [base, trial] = comparison.runs
  assert.equal(base.unconfirmed, 0)
  assert.equal(trial.unconfirmed, 1)
  assert.equal(trial.verdict, 'FAIL')
  assert.deepEqual(trial.reasons, analyzeDamageRun(candidate).reasons)
  assert.ok(trial.reasons.includes('impactToConfirmedPresentedMs: missing 1'))
  const text = formatDamageCompare(comparison)
  assert.match(text, /impacts\s+unconf\s+p50/)
  assert.match(text, /trial\s+FAIL\s+2\s+1\s+60/)
})

test('compare distinguishes missing prior turns and cadence from measured zeroes', () => {
  const capture = (priorTurns, end) => run([{ ...impact(100), work: { priorTurns } }], [sample(40), sample(end)])
  const comparison = compareDamageRuns([
    { label: 'base', raw: capture(1, 100) },
    { label: 'legacy', raw: run() },
    { label: 'zero', raw: run([{ ...impact(100), work: { priorTurns: 0 } }], [sample(95), sample(100)]) },
  ])
  const [, legacy, zero] = comparison.runs
  const [missing, measured] = comparison.deltas
  assert.equal(legacy.priorTurnsGt0, null)
  assert.equal(missing.priorTurnsGt0, null)
  for (const field of ['over25ms', 'over50ms']) {
    assert.equal(legacy.stepCadence.volley[field], null)
    assert.equal(legacy.stepCadence.post[field], null)
    assert.equal(missing.stepCadence.volley[field], null)
    assert.equal(zero.stepCadence.volley[field], 0)
    assert.equal(measured.stepCadence.volley[field], -1)
  }
  assert.equal(zero.priorTurnsGt0, 0)
  assert.equal(measured.priorTurnsGt0, -1)
  assert.doesNotMatch(formatDamageCompare(comparison), /null|undefined/)
})

test('compare excludes steps already in flight at the final application from post-impact debt', () => {
  const raw = run([impact(100)], [
    { ...sample(120, 0, 3), postedMs: 110 }, { ...sample(130, 0, 4), postedMs: 111 }, sample(150),
  ])
  const { runs: [result] } = compareDamageRuns([{ label: 'base', raw }, { label: 'trial', raw: run() }])
  assert.equal(result.owedTotal, 2)
  assert.equal(result.owedPostImpact, 1)
})

test('compare ignores backward timestamps without moving the origin of the next step gap', () => {
  const raw = run([impact(100)], [sample(150), sample(140), sample(210)])
  const { runs: [result] } = compareDamageRuns([{ label: 'base', raw }, { label: 'trial', raw: run() }])
  assert.equal(result.stepCadence.post.n, 1)
  assert.equal(result.stepCadence.post.max, 60)
})

test('compare shows worker costs and signed hop and latency changes against the first of three runs', () => {
  const entry = (label, ms, shift) => ({ label, raw: run([100, 300].map((t, i) => ({
    ...impact(t, ms + i * 10, 20 - shift), confirmedSubmitMs: t + 30, workerPostMs: t + 2 + shift,
    work: { mutation: 3 + i + shift, beforeImpact: i, priorTurns: i * 2 }, patchLen: 10 + 4 * i,
  })), [sample(400 + shift)]) })
  const comparison = compareDamageRuns([entry('base', 40, 0), entry('slow', 60, 1), entry('fast', 30, -1)])
  const [base, slow] = comparison.runs
  assert.equal(base.impacts, 2)
  assert.equal(base.over50ms, 0)
  assert.equal(slow.over50ms, 2)
  assert.deepEqual(base.confirmed, { mean: 45, p50: 40, p95: 50, max: 50 })
  assert.deepEqual(base.first, { mean: 20, p50: 20, p95: 20, max: 20 })
  assert.deepEqual(base.hops.raf, { mean: 15, p50: 10, p95: 20, max: 20 })
  assert.deepEqual(base.mutation, { mean: 3.5, p50: 3, p95: 4, max: 4 })
  assert.deepEqual(base.beforeImpact, { mean: .5, p50: 0, p95: 1, max: 1 })
  assert.equal(base.priorTurnsGt0, 1)
  assert.deepEqual(base.patchLen, { mean: 12, p50: 10, p95: 14, max: 14 })
  const [plus, minus] = comparison.deltas
  assert.deepEqual(plus.confirmed, { p50: 20, p95: 20, max: 20 })
  assert.deepEqual(minus.confirmed, { p50: -10, p95: -10, max: -10 })
  assert.deepEqual(plus.hops, { post: { p95: 1 }, qWait: { p95: -1 }, wTurn: { p95: 0 }, ret: { p95: 0 },
    apply: { p95: 0 }, toSub: { p95: 0 }, raf: { p95: 20 } })
  assert.equal(plus.first.p95, -1)
  assert.equal(minus.mutation.p95, -1)
  assert.equal(minus.recoveryMs, -1)
  const report = formatDamageCompare(comparison)
  assert.match(report, /Δp95/)
  assert.match(report, /slow\s+FAIL.*\+20/)
  assert.match(report, /fast\s+PASS.*-10/)
  assert.match(report, /post.*qWait.*wTurn.*mutation.*beforeImp.*prior>0.*patchLen/)
  assert.match(report, /Δ slow\s+\+1\s+-1/)
  assert.match(report, /volley.*>25ms.*>50ms/i)
})

test('compare assigns gaps by the ending step, skips actions, and counts debt from the final application', () => {
  const hits = [impact(100), impact(226)]
  const raw = run(hits, [
    { ...sample(75, 0, 1), bodies: 2 }, sample(100), { ...sample(110, 0, 100), action: 'blast', bodies: 99 },
    sample(150), sample(226), sample(236, 0, 4), sample(237, 0, 8), { ...sample(297), bodies: 6 },
  ])
  const { runs: [base], deltas: [delta] } = compareDamageRuns([
    { label: 'original', raw }, { label: 'trial', raw: run(hits, [sample(100), sample(120), sample(300)]) },
  ])
  assert.deepEqual(base.stepCadence.volley, { n: 3, mean: 151 / 3, p50: 50, p95: 76, max: 76, over25ms: 2, over50ms: 1 })
  assert.deepEqual(base.stepCadence.post, { n: 3, mean: 71 / 3, p50: 10, p95: 60, max: 60, over25ms: 1, over50ms: 1 })
  assert.deepEqual(delta.stepCadence.volley, { p50: -30, p95: -56, over25ms: -2, over50ms: -1 })
  assert.equal(base.owedTotal, 3)
  assert.equal(base.owedPostImpact, 1)
  assert.equal(base.owedMaxMs, 8)
  assert.equal(base.bodiesMean, 4)
  assert.equal(base.bodiesMax, 6)
  assert.equal(base.recoveryMs, 71)
})

test('compare leaves missing measurements and deltas unavailable for empty or incomplete captures', () => {
  const comparison = compareDamageRuns([{ label: 'empty', raw: run([], []) }, { label: 'minimal', raw: run() },
    { label: 'no hits', raw: run([], [sample(1), sample(2, 0, 1)]) }])
  const [empty, minimal, noHits] = comparison.runs
  assert.equal(empty.verdict, 'INCOMPLETE')
  assert.equal(empty.stepCadence.volley.n, 0)
  assert.equal(empty.stepCadence.post.n, 0)
  assert.equal(noHits.stepCadence.post.n, 0)
  assert.equal(noHits.owedPostImpact, 0)
  assert.equal(minimal.hops.raf.p95, null)
  assert.equal(comparison.deltas[0].recoveryMs, null)
  assert.equal(comparison.deltas[0].confirmed.p95, null)
  assert.deepEqual(JSON.parse(JSON.stringify(comparison)), comparison)
  assert.doesNotMatch(formatDamageCompare(comparison), /NaN|Infinity|undefined|null/)
})

test('compare preserves analyze nearest ranks, cross-clock clamping and unrounded threshold counts', () => {
  const hits = Array.from({ length: 20 }, (_, i) => ({
    ...impact(i, i === 19 ? 50.0001 : 30 + i), workerStartMs: i + 1.9,
  }))
  const raw = run(hits)
  const report = analyzeDamageRun(raw)
  const { runs: [result] } = compareDamageRuns([{ label: 'base', raw }, { label: 'other', raw: run() }])
  assert.equal(result.verdict, report.verdict)
  assert.equal(result.confirmed.p95, report.impactToConfirmedPresentedMs.p95Ms)
  assert.equal(result.confirmed.p95, 48)
  assert.equal(result.over50ms, 1)
  assert.equal(result.hops.qWait.mean, 0)
  assert.equal(result.hops.qWait.p95, report.workerQueueWaitMs.p95Ms)
})

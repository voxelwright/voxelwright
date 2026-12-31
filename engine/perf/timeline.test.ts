// Offline only. Both node --test and direct invocation with --unit use the same suite.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { runTimeline } from './timeline.ts'

const dir = mkdtempSync(join(tmpdir(), 'perf-timeline-'))
after(() => rmSync(dir, { recursive: true, force: true }))
function save(name: string, data: unknown) {
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(data))
  return path
}
function cli(...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, 'timeline.ts'), ...args], { encoding: 'utf8' })
}

type Row = Record<string, unknown>
function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function rows(value: unknown): Row[] {
  assert.ok(Array.isArray(value) && value.every(object))
  return value
}
function decode(text: string) {
  const value: unknown = JSON.parse(text)
  assert.ok(object(value))
  return value
}
let sequence = 0
async function capture(...args: string[]) {
  const out = join(dir, `result-${sequence++}.json`)
  let printed = ''
  await runTimeline([...args, '--json', '--out', out], async text => {
    await Promise.resolve()
    assert.equal(existsSync(out), false, 'stdout must finish before the file write')
    printed = text
  })
  const trace = decode(readFileSync(out, 'utf8')), summary = decode(printed)
  assert.equal(trace.displayTimeUnit, 'ms')
  assert.ok(object(trace.metadata))
  const events = rows(trace.traceEvents)
  assert.equal(events.length, summary.events)
  const paths = rows(summary.paths)
  return { events, paths, summary }
}

// V8 clock leads performance.now by 5000 ms. Include two real 24 ms marks,
// four smooth gaps, one late frame and a trailing frame as in autopsy-lib.
const frames = { ticks: [40, 50, 60, 70, 80, 115, 125], marks: [[5, 29], [140, 164]], laps: ['draw'], lapRows: Array(7).fill(1) }
const framesPath = save('frames.json', frames)
const samples = Array.from({ length: 165 }, (_, ms) =>
  frames.marks.some(([a, b]) => ms >= a && ms <= b) ? 1 : ms >= 80 && ms < 92 ? 2 : 3)
const profile = {
  startTime: 5000000, endTime: 5165000, samples, timeDeltas: samples.map((_, i) => i ? 1000 : 0),
  nodes: ['__playTraceMark', 'draw', '(idle)'].map((functionName, i) => ({ id: i + 1, callFrame: { functionName } })),
}
const cpu = save('play.cpuprofile', profile)
const hit = {
  impactMs: 80, workerPostMs: 81, workerStartMs: 101, workerDoneMs: 107, replyMs: 109, appliedMs: 110,
  confirmedSubmitMs: 113, confirmedPresentedMs: 118, work: { prepare: 1, mutation: 4, effects: 0.5 },
}
const anomaly = { eventKind: 1, causeTag: 3, tick: 900, boxCells: 400, bodyId: 42, materialKind: 2 }
const damage = save('damage.json', {
  impacts: [hit], presentationSource: 'post-submit-rAF',
  samples: [
    { postedMs: 85, atMs: 92, owedSimMs: 2, supportDepth: 4, bodies: 10, burning: 2, stepStats: { solveCells: 123, supportJobs: 5 } },
    { atMs: 99, action: 'blast', supportDepth: 7, forcedFlushes: 1 },
  ],
  causalAnomalies: [anomaly, anomaly], causalAnomaliesDropped: 1,
})
const thread = { ph: 'M', pid: 3, tid: 8, ts: 0, name: 'thread_name', args: { name: 'CrGpuMain' } }
const task = { ph: 'X', pid: 3, tid: 8, name: 'Draw', ts: 5084000, dur: 7000 }
const chrome = save('chrome.json', { traceEvents: [
  task, { ...task, dur: 4000, name: 'nested' }, { ...task, dur: 999, name: 'short' }, { ...task, pid: 4, name: 'unrelated' }, thread,
] })
const census = save('gate.json', {
  census: { frames: 50, passes: [{ name: 'compute fog', gpuMs: 50, commands: 3 }, { name: 'untimed', gpuMs: null }] },
  samples: [{ at: 105, gpuMs: 8, passes: { mode: 'full', totalGpuMs: 8, marchMs: 8, marchVis: 2, marchShade: 6,
    gtao: null, queueWaitMs: 30, gpuInFlight: 2, stampedPasses: 9 } }],
})
const all = ['--autopsy', dir, '--damage', damage, '--chrome-trace', chrome, '--census', census]

test('all sources share one origin and produce sorted Chrome trace records', async () => {
  const { summary, events } = await capture(...all)
  assert.deepEqual(summary.tracks, ['Main', 'MoverWorker', 'PagedWorker', 'CrGpuMain', 'WebGPU', 'ImpactPipeline'])
  assert.equal(summary.profileOffsetUs, 5000000)
  assert.equal(summary.chromeOffsetUs, -5000000)
  assert.equal(summary.originUs, 0)
  assert.equal(summary.spanMs, 164)
  assert.equal(events.filter(e => e.name === 'process_name').length, 1)
  assert.deepEqual(events.filter(e => e.name === 'thread_name').map(e => e.tid), [1, 8, 3, 2, 5, 4])
  let previous = 0
  for (const e of events) {
    assert.equal(e.pid, 1)
    assert.ok(typeof e.ts === 'number' && Number.isSafeInteger(e.ts) && e.ts >= previous)
    previous = e.ts
    assert.ok(typeof e.name === 'string' && object(e.args))
    if (e.ph === 'X') assert.ok(typeof e.dur === 'number' && Number.isSafeInteger(e.dur) && e.dur >= 0)
    if (e.ph === 'i') assert.equal(e.s, 't')
    if (e.ph === 'C') assert.ok(Object.values(e.args).every(Number.isFinite))
  }
  for (const [name, tid, ts] of [['draw', 1, 80000], ['step round trip', 2, 85000], ['mutation', 3, 102000],
    ['Draw', 4, 5084000 - 5000000], ['marchShade', 5, 99000]]) {
    assert.ok(events.some(e => e.name === name && e.tid === tid && e.ts === ts))
  }
})

test('autopsy directory, capture report and explicit profile pair agree on late onset and sampled CPU', async () => {
  const result = await capture('--cpuprofile', cpu, '--frames', framesPath)
  assert.deepEqual(result, await capture('--autopsy', dir))
  assert.deepEqual(result, await capture('--autopsy', census))
  assert.equal(result.events.filter(e => e.name === '__playTraceMark').length, 2)
  assert.ok(result.events.some(e => e.name === 'late frame onset' && e.ts === 80000))
  assert.partialDeepStrictEqual(result.paths[0], { dominant: 'Main.draw', wallMs: 35, onset: true, dominantMs: 12 })
})

test('two distinct paired arrows follow each impact across main, worker and back to the presented frame', async () => {
  const { events, paths, summary } = await capture('--damage', damage)
  assert.deepEqual(events.filter(e => e.ph === 's' || e.ph === 'f').map(e => [e.ph, e.tid, e.id, e.ts]), [
    ['s', 1, 0, 1000], ['f', 3, 0, 21000], ['s', 3, 1, 27000], ['f', 1, 1, 29000],
  ])
  assert.deepEqual(events.filter(e => e.cat === 'work').map(e => [e.name, e.dur]), [['prepare', 1000], ['mutation', 4000], ['effects', 500]])
  assert.deepEqual(summary.waitsMs, { workerQueueWait: 20, returnToPage: 2, applyToSubmit: 3 })
  assert.partialDeepStrictEqual(paths[0], { dominant: 'PagedWorker.workerQueueWait', wallMs: 38,
    overlapMs: { 'PagedWorker.workerTurn': 6, 'Main.submitToPresent': 5, MoverWorker: 7 } })
})

test('mover counts and canonical tick-only causes retain their different time bases', async () => {
  const { events, paths, summary } = await capture('--damage', damage)
  assert.partialDeepStrictEqual(events.find(e => e.name === 'Mover'), { ph: 'C', tid: 2, args: { bodies: 10, burning: 2, supportDepth: 4 } })
  assert.ok(events.some(e => e.name === 'blast' && e.ph === 'i'))
  assert.deepEqual(paths[0].peakStepStats, { solveCells: 123, supportJobs: 5 })
  assert.deepEqual(paths[0].anomalies, {})
  assert.deepEqual(summary.anomalies, { 'SUPPORT_REOPENED / POST_SOLVE_CRUSH': 2 })
  assert.partialDeepStrictEqual(events.find(e => e.cat === 'bodies::anomalies'), { ph: 'i', tid: 2, args: { ...anomaly, timed: false } })
})

test('Chrome duration filter, grouping by pid/tid, strict >4 ms count and overlap union', async () => {
  const { summary, paths, events } = await capture(...all)
  assert.equal(summary.gpuStalls, 1)
  assert.deepEqual(events.filter(e => e.cat === 'chrome').map(e => e.name), ['Draw', 'nested'])
  assert.partialDeepStrictEqual(paths[0].overlapMs, { CrGpuMain: 7, WebGPU: 8 })
  assert.deepEqual(paths.map(p => p.wallMs), [38, 35])
  assert.equal((await capture(...all, '--top', '1')).paths.length, 1)
  const filtered = await capture('--chrome-trace', chrome, '--min-ms', '7')
  assert.equal(filtered.summary.originUs, 0)
  assert.equal(filtered.events.filter(e => e.cat === 'chrome').length, 1)
})

test('Chrome origin, signed correction and earliest normalization work without a profile', async () => {
  for (const name of ['GpuMain', 'Compositor', 'CrRendererMain']) {
    const traceEvents = [{ ...thread, args: { name } }, task]
    const path = save(name, { metadata: { originUs: 5000000 }, traceEvents })
    const { events } = await capture('--chrome-trace', path, '--offset-ms', '-1', '--damage', damage)
    assert.equal(events.find(e => e.name === 'Draw')?.ts, 3000)
    const raw = save(name + '-array', traceEvents)
    assert.equal((await capture('--chrome-trace', raw)).summary.spanMs, 7)
  }
})

test('WebGPU buckets omit nested totals and fences, and untimed averages cannot win a path', async () => {
  const { events, paths } = await capture(...all)
  assert.deepEqual(events.filter(e => e.cat === 'gpu').map(e => e.name), ['marchVis', 'marchShade'])
  assert.ok(events.some(e => e.cat === 'mean' && e.dur === 50000))
  assert.partialDeepStrictEqual(events.find(e => e.name === 'GPU'), { ph: 'C', args: { queueWaitMs: 30, totalGpuMs: 8 } })
  assert.equal(paths[0].dominant, 'PagedWorker.workerQueueWait')
})

test('bottlenecks change with the measured turn, mover, Chrome or GPU sample', async () => {
  const slow = save('slow.json', { impacts: [{ ...hit, workerStartMs: 82 }] })
  assert.equal((await capture('--damage', slow)).paths[0].dominant, 'PagedWorker.workerTurn')
  const mover = save('mover.json', { samples: [{ postedMs: 70, atMs: 111, bodies: 7 }] })
  const gpu = save('gpu.json', { samples: [{ at: 112, passes: { glow: 25 } }] })
  const busy = save('busy.json', [thread, { ...task, dur: 50000 }])
  for (const [option, path, dominant, ms] of [
    ['--damage', mover, 'MoverWorker.step round trip', 31],
    ['--census', gpu, 'WebGPU.glow', 25],
    ['--chrome-trace', busy, 'CrGpuMain.Draw', 31],
  ] as const) {
    const { paths } = await capture('--autopsy', dir, option, path)
    assert.partialDeepStrictEqual(paths[0], { dominant, dominantMs: ms })
  }
})

test('event caps cover metadata and never leave an orphaned flow', async () => {
  for (let cap = 1; cap < 22; cap++) {
    const { events, summary } = await capture('--damage', damage, '--max-events', String(cap))
    assert.ok(events.length <= cap && summary.truncated)
    assert.deepEqual(events.filter(e => e.ph === 's').map(e => e.id), events.filter(e => e.ph === 'f').map(e => e.id))
  }
})

test('CLI help, human and JSON summaries, optional trace export and stdout before file', async () => {
  assert.equal(cli('-h').status, 0)
  const human = cli(...all)
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /PagedWorker.workerQueueWait/)
  assert.match(human.stdout, /SUPPORT_REOPENED/)
  const machine = cli(...all, '--json')
  assert.equal(machine.status, 0, machine.stderr)
  assert.deepEqual(decode(machine.stdout), (await capture(...all)).summary)
})

test('usage, unreadable or malformed inputs and invalid destinations exit 2 with no stdout', () => {
  const corrupt = join(dir, 'corrupt')
  writeFileSync(corrupt, '{')
  const badMark = save('skew.json', { ...frames, marks: [[5, 29]] })
  const input = ['--damage', damage]
  for (const args of [
    [], ['--unknown'], ['--frames', framesPath], ['--cpuprofile', cpu], ['--damage'], ['--damage', dir],
    ['--damage', corrupt], ['--damage', join(dir, 'missing')], ['--damage', save('empty', {})],
    ['--cpuprofile', cpu, '--frames', badMark], ['--chrome-trace', save('broken.json', { traceEvents: [null] })],
    ['--census', save('broken-gpu', { samples: [{ at: -1 }] })], [...input, '--out', dir],
    [...input, '--out', join(dir, 'absent', 'timeline')], [...input, '--out', damage],
    [...input, '--top', '1.5'], [...input, '--max-events', '0'], [...input, '--min-ms', 'NaN'],
  ]) {
    const result = cli(...args)
    assert.equal(result.status, 2, args.join(' '))
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /timeline:/)
  }
})

test('streamed Chrome chunks respect quoted delimiters, nested data and trailing metadata even at the cap', async () => {
  const args = { data: ['😀', '",]}}'.repeat(20000), { nested: [1, 2] }] }
  const path = save('chunks', { extra: [3], traceEvents: [
    { ...task, args }, ...Array(3000).fill(task), thread,
  ], metadata: { originUs: 5000000 } })
  const { events, summary } = await capture('--chrome-trace', path, '--max-events', '5')
  assert.equal(events.length, 5)
  assert.equal(summary.truncated, true)
  assert.equal(summary.originUs, 84000)
  for (const text of ['[', '[{},]', '[,{}]', '{"traceEvents":[{}]', JSON.stringify([thread, task]).slice(0, -1) + ',bad]']) {
    writeFileSync(path, text)
    await assert.rejects(capture('--chrome-trace', path, '--max-events', '1'), /JSON|unexpected|incomplete/i)
  }
})

test('incomplete impacts and rounded cross-thread clocks never invent negative durations', async () => {
  const path = save('rounding', { impacts: [{ ...hit, workerStartMs: 80.9 }, { impactMs: 127 }] })
  const { paths, events, summary } = await capture('--damage', path)
  assert.equal(paths.length, 1)
  assert.partialDeepStrictEqual(summary.waitsMs, { workerQueueWait: 0 })
  assert.equal(events.filter(e => e.name === 'impact').length, 2)
  const invalid = save('invalid', { impacts: [{ ...hit, workerStartMs: 75 }] })
  await assert.rejects(capture('--damage', invalid), /precedes/)
})

test('out-of-order V8 samples are sorted and unknown nodes are rejected', async () => {
  const timeDeltas: number[] = [...profile.timeDeltas]
  timeDeltas.splice(79, 3, 2000, -1000, 2000)
  const swapped = [...samples]
  swapped.splice(79, 2, 2, 3)
  const path = save('swapped', { ...profile, samples: swapped, timeDeltas })
  assert.deepEqual(await capture('--cpuprofile', path, '--frames', framesPath), await capture('--autopsy', dir))
  const bad = save('bad-node', { ...profile, nodes: profile.nodes.slice(1) })
  await assert.rejects(capture('--cpuprofile', bad, '--frames', framesPath), /unknown profile node/)
})

test('Chrome begin/end spans pair on their own thread and nest in stack order', async () => {
  const path = save('pairs', [thread, { ...task, ph: 'B', ts: 0 }, { ...task, ph: 'B', name: 'nested', ts: 1000 },
    { ...task, ph: 'E', tid: 4, ts: 2000 }, { ...task, ph: 'E', ts: 4000 }, { ...task, ph: 'E', ts: 8000 }])
  const { events } = await capture('--chrome-trace', path)
  assert.deepEqual(events.filter(e => e.ph === 'X').map(e => [e.name, e.dur]), [['Draw', 8000], ['nested', 3000]])
})

test('only named GPU threads contribute GPU stalls, with compositor and renderer work on separate tracks', async () => {
  for (const compositor of ['Compositor', 'VizCompositorThread']) {
    const path = save('roles', [
      task, { ...task, tid: 9, name: 'Compose', ts: 5085000 }, { ...task, tid: 10, name: 'Render', ts: 5086000 },
      { ...task, tid: 11, name: 'unnamed renderer' }, { ...task, tid: 12, name: 'other renderer' },
      { ...thread, name: 'process_name', args: { name: 'Renderer' } },
      { ...thread, args: { name: 'GpuMain' } }, { ...thread, tid: 9, args: { name: compositor } },
      { ...thread, tid: 10, args: { name: 'CrRendererMain' } }, { ...thread, tid: 12, args: { name: 'RendererWorker' } },
    ])
    const { events, paths, summary } = await capture('--autopsy', dir, '--chrome-trace', path)
    assert.equal(summary.gpuStalls, 1)
    const names = new Map(events.filter(e => e.name === 'thread_name' && object(e.args)).map(e => [e.tid, e.args]))
    const slices = events.filter(e => e.cat === 'chrome')
    assert.deepEqual(slices.map(e => [e.name, names.get(e.tid)]), [
      ['Draw', { name: 'CrGpuMain' }], ['Compose', { name: 'Compositor' }], ['Render', { name: 'ChromeRenderer' }],
    ])
    assert.partialDeepStrictEqual(paths[0].overlapMs, { CrGpuMain: 7, Compositor: 7, ChromeRenderer: 7 })
  }
})

test('only matched X/B/E slices anchor the monotonic Chrome clock even when metadata comes last', async () => {
  const ts = 50_000_000_000
  const path = save('monotonic', [
    ...['C', 'I', 'O', 'N'].map(ph => ({ ...task, ph, ts: 0 })),
    { ...task, tid: 99, ts: 0 }, { ...task, ts: ts + 1000 }, { ...task, ph: 'B', ts },
    { ...task, ph: 'E', ts: ts + 10000 }, thread,
  ])
  const { summary, paths, events } = await capture('--damage', damage, '--chrome-trace', path)
  assert.equal(summary.chromeOffsetUs, 80000 - ts)
  assert.equal(summary.spanMs, 38)
  assert.deepEqual(events.filter(e => e.cat === 'chrome').map(e => e.ts), [0, 1000])
  assert.partialDeepStrictEqual(paths[0].overlapMs, { CrGpuMain: 10 })
})

test('untimed anomalies and census means never extend or anchor the capture', async () => {
  const causes = save('causes-only', { causalAnomalies: [anomaly] })
  const aggregate = { census: { passes: [{ name: 'deferred', gpuMs: 220 }, { name: 'resolve', gpuMs: 80 }] } }
  const means = save('means-only', aggregate)
  const only = await capture('--damage', causes, '--census', means)
  assert.equal(only.summary.spanMs, 0)
  assert.equal(only.summary.originUs, 0)
  const sampled = save('sample-and-means', { ...aggregate, samples: [{ at: 500, gpuMs: 9 }] })
  const { summary, events } = await capture('--damage', causes, '--census', sampled, '--chrome-trace', chrome)
  assert.equal(summary.originUs, 500000)
  assert.equal(summary.spanMs, 7)
  assert.ok(events.every(e => e.ts === 0))
})

test('Chrome complete events without duration are zero-length and obey the duration filter', async () => {
  const path = save('missing-duration', [thread, { ...task, dur: undefined }, { ...task, dur: null }])
  assert.equal((await capture('--chrome-trace', path)).summary.gpuStalls, 0)
  const { events } = await capture('--chrome-trace', path, '--min-ms', '0')
  assert.deepEqual(events.filter(e => e.cat === 'chrome').map(e => e.dur), [0, 0])
})

test('warn when the shifted Chrome range misses the timed capture', async () => {
  for (const args of [['--autopsy', dir], ['--damage', damage]]) {
    const aligned = await capture(...args, '--chrome-trace', chrome)
    const disjoint = await capture(...args, '--chrome-trace', chrome, '--offset-ms', '300')
    assert.doesNotMatch(JSON.stringify(aligned.summary.notes), /does not overlap/)
    assert.match(JSON.stringify(disjoint.summary.notes), /does not overlap/)
  }
})

test('validate the 0.201 ms cross-clock slack before rounding to integer microseconds', async () => {
  const workerPostMs = 0.2045, workerStartMs = workerPostMs - 0.201
  assert.equal(Math.round(workerPostMs * 1000) - Math.round(workerStartMs * 1000), 202)
  const path = save('slack', { impacts: [{ impactMs: 0, workerPostMs, workerStartMs }] })
  const { summary } = await capture('--damage', path)
  assert.partialDeepStrictEqual(summary.waitsMs, { workerQueueWait: 0 })
  const invalid = save('slack-invalid', { impacts: [{ impactMs: 0, workerPostMs: 1, workerStartMs: 0.7989 }] })
  await assert.rejects(capture('--damage', invalid), /precedes/)
})

test('an autopsy directory missing play.cpuprofile reports the missing input', () => {
  const path = mkdtempSync(join(dir, 'empty-'))
  const result = cli('--autopsy', path)
  assert.equal(result.status, 2)
  assert.equal(result.stderr.trim(), 'timeline: no .cpuprofile for ' + path)
})

test('confirmed impact windows crossing a frame boundary stay off the Main slice stack', async () => {
  const { events, paths } = await capture('--autopsy', dir, '--damage', damage)
  const window = events.find(e => e.name === 'confirmed impact' && e.ph === 'X')
  assert.ok(window && window.tid !== 1)
  assert.partialDeepStrictEqual(events.find(e => e.name === 'thread_name' && e.tid === window.tid), { args: { name: 'ImpactPipeline' } })
  assert.equal(paths[0].wallMs, 38)
})

test('simultaneous compositor threads share a summary role without crossing slices on one Perfetto track', async () => {
  const path = save('two-compositors', [
    { ...thread, args: { name: 'Compositor' } }, { ...thread, pid: 4, args: { name: 'VizCompositorThread' } },
    task, { ...task, pid: 4, ts: task.ts + 2000 },
  ])
  const { events, summary, paths } = await capture('--autopsy', dir, '--chrome-trace', path)
  const slices = events.filter(e => e.cat === 'chrome')
  assert.equal(new Set(slices.map(e => e.tid)).size, 2)
  assert.equal(summary.gpuStalls, 0)
  assert.partialDeepStrictEqual(paths[0].overlapMs, { Compositor: 9 })
})

test('impact work starts after earlier turns, dependencies and survey, with retries after preparation', async () => {
  const work = { priorTurns: 1, beforeImpact: 0.5, survey: 0.25, prepare: 1, retry: 1.5, mutation: 1, effects: 0.5 }
  const { events } = await capture('--damage', save('retried.json', { impacts: [{ ...hit, work }] }))
  assert.deepEqual(events.filter(e => e.cat === 'work').map(e => [e.name, e.ts, e.dur]), [
    ['prepare', 22750, 1000], ['mutation', 25250, 1000], ['effects', 26250, 500],
  ])
})

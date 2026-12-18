// A frame stall names what overlapped its gap (#1736): the iPhone's 242–2140 ms stalls had every frame lap near 0 and
// said nothing more. A compile through the pipeline registry, a shader module or a wasm growth is noted as a busy span,
// and `frame_stall` favors the specific operation when it accounts for most of a broader lap.
import assert from 'node:assert/strict'
import test from 'node:test'
import { FrameTimeline, worstEditTime, afterEffect, effectsPending, observeEdits, blameWindow, clearBusy, longTaskObserverState, noteBusy, noteWasmGrowth, observeLongTasks } from '../page/stall-blame.ts'
import { createRenderPipeline, createRenderPipelineAsync, getPipelineRegistrySnapshot, markLoaderDismissed, onPipelineFirstUse } from '../page/pipeline-registry.ts'
import { createTimingProbe } from '../page/recorder/timing-probe.ts'

test('the impact budget sums sibling work per frame without double-counting nested spans', () => {
  const spans = [{ start: 55, ms: 30 }, { start: 12, ms: 17 }, { start: 5, ms: 30 }, { start: 55, ms: 10 }]
  assert.equal(worstEditTime(spans, [0, 100]), 60)
  assert.equal(worstEditTime(spans, [0, 50, 100]), 30)
  assert.equal(worstEditTime([{ start: 5, ms: 51 }], [0, 30, 100]), 51)
  // A nested span overlapping a neighbour and deferred work beyond the last callback.
  assert.equal(worstEditTime([...spans, { start: 25, ms: 16 }], [0]), 66)
  assert.equal(worstEditTime([{ start: 0, ms: 20 }, { start: 25, ms: 30 }], [100]), 50)
  assert.equal(worstEditTime([], [0, 100]), 0)
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function probe() {
  const anomalies = []
  const p = createTimingProbe({
    startedMs: -10_000,
    settings: () => ({ graphics: 'med' }),
    playerCell: () => [0, 0, 0],
    pushEvent: () => {},
    pushAnomaly: (kind, severity, message, detail) => anomalies.push({ kind, severity, message, detail }),
  })
  p.attach()
  return { p, anomalies }
}

const perf = { frameMs: 16, gpuMs: 4, cpuMs: 1, scale: 0.59, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }

test('an async compile names an unexplained gap but never hides a blocking call or frame lap', async () => {
  clearBusy()
  const device = { createRenderPipelineAsync: async (d) => { await sleep(60); return { label: d.label } } }
  markLoaderDismissed(device)
  await createRenderPipelineAsync(device, { label: 'hw-ui-down' }, { warmPhase: 'boot' })
  const { p, anomalies } = probe()
  p.sampleFrame(300, performance.now(), perf)
  const stall = anomalies.find((a) => a.kind === 'frame_stall')
  assert.ok(stall, 'a 300 ms gap is a frame stall')
  assert.equal(stall.detail.culprit, 'async-compile hw-ui-down')
  assert.equal(stall.detail.culprits[0].name, 'hw-ui-down')
  assert.equal(stall.detail.culprits[0].kind, 'async-compile')
  assert.ok(stall.detail.culprits[0].ms >= 50, `the compile's own time is kept (${stall.detail.culprits[0].ms} ms)`)
  const timeline = new FrameTimeline()
  const now = performance.now()
  timeline.begin(now - 290)
  timeline.end('present', now - 10)
  noteBusy('async-compile', 'march', now - 3000, now)
  p.sampleFrame(300, now, perf, { timeline })
  assert.equal(anomalies[1].detail.culprit, 'frame present')
  assert.equal(anomalies[1].detail.culprits[0].overlapMs, 300)
  for (let i = 0; i < 4; i++) noteBusy('async-compile', 'parallel', now - 500, now)
  noteBusy('compile', 'sync', now - 280, now)
  p.sampleFrame(300, now, perf)
  assert.equal(anomalies[2].detail.culprit, 'compile sync')
  assert.equal(anomalies[2].detail.culprits.length, 4)
})

test('queue attribution clips completed and pending fences to the gap and ignores stale samples', () => {
  clearBusy()
  const { p, anomalies } = probe()
  const timeline = new FrameTimeline()
  timeline.begin(500)
  timeline.end('draw', 510)
  noteBusy('upload', 'tiny', 550, 552)
  const queue = { startMs: 450, endMs: 780, depth: 3 }
  p.sampleFrame(300, 800, perf, { timeline, queue })
  const stall = anomalies[0].detail
  assert.equal(stall.culprit, 'gpu-queue fence')
  assert.equal(stall.queueWaitMs, 330)
  assert.equal(stall.gpuInFlight, 3)
  assert.equal(stall.outsideFrameMs, 290)
  assert.equal(stall.culprits[0].overlapMs, 280)
  p.sampleFrame(300, 1100, perf, { timeline, queue })
  assert.equal(anomalies[1].detail.culprit, 'unknown')
  queue.startMs = 1100
  queue.endMs = 1110
  p.sampleFrame(300, 1400, perf, { timeline, queue })
  assert.equal(anomalies.pop().detail.culprit, 'unknown', 'a routine fence cannot explain the gap')
  queue.startMs = 1115
  queue.endMs = null
  p.sampleFrame(300, 1400, perf, { timeline, queue })
  assert.equal(anomalies[2].detail.queueWaitMs, 285)
  assert.equal(anomalies[2].detail.culprit, 'gpu-queue pending')
  noteBusy('async-compile', 'shade', 1100, 1400)
  p.sampleFrame(300, 1400, perf, { timeline, queue })
  assert.equal(anomalies[3].detail.culprit, 'async-compile shade')
  assert.equal(anomalies[3].detail.culprits[1].kind, 'gpu-queue')
  timeline.begin(1100)
  timeline.end('update', 1390)
  p.sampleFrame(300, 1400, perf, { timeline, queue })
  assert.equal(anomalies[4].detail.culprit, 'frame update')
})

test('a stall with nothing busy says its culprit is unknown', () => {
  clearBusy()
  const { p, anomalies } = probe()
  p.sampleFrame(250, performance.now(), perf)
  const stall = anomalies.find((a) => a.kind === 'frame_stall')
  assert.equal(stall.detail.culprit, 'unknown')
  assert.equal(stall.detail.culprits, undefined)
})

test('spans outside the gap, or too short, are not blamed; the longest overlap comes first', () => {
  clearBusy()
  const now = performance.now()
  noteBusy('upload', 'long ago', now - 5000, now - 4000)
  noteBusy('shader', 'tiny', now - 10, now - 9.5)
  noteBusy('compile', 'short', now - 50, now - 20)
  noteBusy('wasm-grow', 'page wasm +64 MB', now - 200, now)
  const got = blameWindow(now - 200, now)
  assert.deepEqual(got.map((c) => c.name), ['page wasm +64 MB', 'short'])
})

test('the gap is blamed between frame timestamps, not up to when the recorder ran', () => {
  clearBusy()
  while (performance.now() < 600) { /* a frame time above zero */ }
  const frameAt = performance.now() - 200 // the frame's rAF time; the recorder runs 200 ms later
  noteBusy('compile', 'real culprit', frameAt - 280, frameAt - 100)
  noteBusy('upload', 'after the frame', frameAt + 50, frameAt + 150)
  const { p, anomalies } = probe()
  p.sampleFrame(300, frameAt, perf)
  const stall = anomalies.find((a) => a.kind === 'frame_stall')
  assert.equal(stall.detail.culprit, 'compile real culprit')
  assert.ok(!stall.detail.culprits.some((c) => c.name === 'after the frame'), 'work after the frame is not blamed')
})

test('wasm growth is an observation: a measured compile in the same gap outranks it', () => {
  clearBusy()
  const now = performance.now()
  noteBusy('compile', 'march', now - 250, now - 52)
  noteWasmGrowth(16 * 1048576, 16 * 1048576 + 65536, now)
  const got = blameWindow(now - 300, now)
  assert.equal(got[0].name, 'march', 'the 198 ms compile is the culprit')
  assert.deepEqual(got[1], { kind: 'wasm-grow', name: 'page wasm +64 KiB', ms: 0, overlapMs: 0 }, 'the growth is kept, unmeasured')
  clearBusy()
  noteWasmGrowth(16 * 1048576, 80 * 1048576, now)
  assert.equal(blameWindow(now - 300, now)[0].name, 'page wasm +64 MB', 'alone, the growth is named')
})

test('every compile asked for after the loader counts in play: idle, failed, sync and unfinished ones', async () => {
  const finish = new Map()
  const device = {
    createRenderPipelineAsync: (d) => d.label === 'bad' ? Promise.reject(new Error('no')) : new Promise((r) => { finish.set(d.label, () => r({ label: d.label })) }),
    createRenderPipeline: (d) => ({ label: d.label }),
  }
  markLoaderDismissed(device)
  await createRenderPipelineAsync(device, { label: 'bad' }, { warmPhase: 'boot' }).catch(() => {})
  const idle = createRenderPipelineAsync(device, { label: 'idle-one' }, { warmPhase: 'idle' })
  createRenderPipeline(device, { label: 'sync-one' }, { warmPhase: 'lazy', allowSync: true })
  const studio = createRenderPipelineAsync(device, { label: 'studio-one' }, { warmPhase: 'studio' })
  const snap = getPipelineRegistrySnapshot(device)
  assert.equal(snap.latePipelineCompiles, 1, 'the old count saw only the finished sync compile')
  assert.equal(snap.playCompilesStarted, 3, 'failed, idle (unfinished) and sync compiles all count; studio does not')
  assert.equal(snap.playCompilesPending, 1, 'the idle compile is still running')
  assert.deepEqual(snap.playCompileLabels, ['bad', 'idle-one', 'sync-one'])
  for (const f of finish.values()) f()
  await Promise.all([idle, studio])
  assert.equal(getPipelineRegistrySnapshot(device).playCompilesPending, 0)
})

test('the long-task observer is shared across recorders and disconnects when the last lets go', () => {
  const saved = globalThis.PerformanceObserver
  let made = 0
  let disconnected = 0
  globalThis.PerformanceObserver = class { static supportedEntryTypes = ['longtask']; constructor() { made++ } observe() {} disconnect() { disconnected++ } }
  try {
    const a = observeLongTasks()
    const b = observeLongTasks()
    assert.equal(made, 1, 'one observer for two recorders')
    a()
    a()
    assert.equal(disconnected, 0, 'still held by the second')
    b()
    assert.equal(disconnected, 1, 'disconnected with the last')
    assert.deepEqual(longTaskObserverState(), { holders: 0, connected: false })
  } finally {
    globalThis.PerformanceObserver = saved
  }
})

test('a delayed rAF splits a long lap across gaps, excluding the following frame and idle time', () => {
  clearBusy()
  const timeline = new FrameTimeline()
  timeline.begin(100)
  timeline.end('steer', 480)
  timeline.end('draw', 490)
  timeline.end('present', 510)
  timeline.end('draw', 520)
  timeline.end('overlay', 530)
  timeline.begin(605)
  timeline.end('update', 800)
  const { p, anomalies } = probe()
  const raw = { timeline, rawCpuMs: 999, laps: { street: 999 } }
  p.sampleFrame(200, 300, perf, raw)
  p.sampleFrame(300, 600, perf, raw)
  const [a, b] = anomalies.map(a => a.detail)
  assert.deepEqual(a.laps, { steer: 200 })
  assert.equal(a.rawCpuMs, 200)
  assert.deepEqual(b.laps, { steer: 180, draw: 20, present: 20, overlay: 10 })
  assert.equal(b.rawCpuMs, 230)
  assert.equal(b.outsideFrameMs, 70)
  assert.equal(b.longestLap, 'steer')
  assert.equal(b.culprit, 'frame steer')
  assert.deepEqual(timeline.read(530, 605), {})
})

test('a stall outside a frame retains the worker span and no stale frame cost', () => {
  clearBusy()
  const timeline = new FrameTimeline()
  for (let i = 0; i < 500; i++) {
    timeline.begin(i)
    timeline.end('draw', i + 1)
  }
  assert.deepEqual(timeline.read(470, 500), { draw: 30 })
  noteBusy('worker', 'mover', 520, 780)
  const { p, anomalies } = probe()
  p.sampleFrame(300, 800, { ...perf, rawCpuMs: 99, laps: { draw: 99 } }, { timeline })
  const detail = anomalies[0].detail
  assert.equal(detail.culprit, 'worker mover')
  assert.equal(detail.rawCpuMs, 0)
  assert.equal(detail.outsideFrameMs, 300)
  assert.equal(detail.laps, undefined)
})

// #1924: a 167 ms stall was blamed on "worker mover 130 ms", read as the mover worker running that long. It ran 13.7 ms; the
// 130 ms was the page's own thread taking the answer in, and the step had been out 198 ms.
test('a stall in the handling of a mover answer says so, with what the worker itself ran', () => {
  clearBusy()
  const timeline = new FrameTimeline()
  noteBusy('worker', 'mover', 540, 670, 13.7, 198)
  const { p, anomalies } = probe()
  p.sampleFrame(167, 700, perf, { timeline })
  const { detail, message } = anomalies[0]
  assert.equal(detail.culprit, 'main-thread mover answer')
  assert.deepEqual(detail.culprits[0], { kind: 'worker', name: 'mover', ms: 130, overlapMs: 130, workerMs: 13.7, waitedMs: 198 })
  assert.match(message, /main-thread mover answer 130 ms, worker ran 13\.7 ms, step out 198 ms\)$/)
  // An answer that was not a step's has no wait to tell.
  clearBusy()
  noteBusy('worker', 'mover', 540, 670, 13.7)
  p.sampleFrame(167, 700, perf, { timeline })
  assert.match(anomalies[1].message, /worker ran 13\.7 ms\)$/)
  assert.equal('waitedMs' in anomalies[1].detail.culprits[0], false)
  // Nothing is carried over to the span noted in a slot another left its numbers in.
  clearBusy()
  for (let i = 0; i < 128; i++) noteBusy('worker', 'mover', 540, 670, 13.7, 198)
  noteBusy('edit', 'crater', 540, 670)
  assert.deepEqual(Object.keys(blameWindow(533, 700, 200).find((c) => c.name === 'crater')), ['kind', 'name', 'ms', 'overlapMs'])
})

test('a tiny frame lap cannot explain a mostly external stall or hide a wasm growth observation', () => {
  clearBusy()
  const timeline = new FrameTimeline()
  timeline.begin(501)
  timeline.end('draw', 503)
  const { p, anomalies } = probe()
  p.sampleFrame(300, 800, perf, { timeline })
  assert.equal(anomalies[0].detail.outsideFrameMs, 298)
  assert.equal(anomalies[0].detail.culprit, 'unknown')
  noteWasmGrowth(65536, 131072, 600)
  p.sampleFrame(300, 800, perf, { timeline })
  assert.equal(anomalies[1].detail.culprit, 'wasm-grow page wasm +64 KiB')
})

test('a specific operation covering most of a lap outranks the lap and browser wrapper', () => {
  clearBusy()
  const timeline = new FrameTimeline()
  timeline.begin(500)
  timeline.end('update', 750)
  const { p, anomalies } = probe()
  noteBusy('edit', 'crater', 510, 520)
  p.sampleFrame(300, 800, perf, { timeline })
  assert.equal(anomalies[0].detail.culprit, 'frame update')
  noteBusy('edit', 'effects', 520, 740)
  noteBusy('longtask', 'callback', 500, 760)
  p.sampleFrame(300, 800, perf, { timeline })
  assert.equal(anomalies[1].detail.longestLap, 'update')
  assert.equal(anomalies[1].detail.culprit, 'edit effects')
  assert.match(anomalies[1].message, /edit effects 220 ms/)
})

test('impact timing covers deferred work, keeping the full duration even after the recorder ring wraps', async () => {
  const spans = []
  let ready
  const wake = new Promise(resolve => { ready = resolve })
  const stop = observeEdits((name, from, to) => spans.push({ name, ms: to - from }))
  try {
    afterEffect('delayed', wake, () => {
      const until = performance.now() + 51
      while (performance.now() < until) { /* deliberate over-budget continuation */ }
    })
    assert.equal(effectsPending(), 1)
    await sleep(1)
    assert.equal(spans.length, 0)
    ready()
    await sleep(1)
    for (let i = 0; i < 200; i++) noteBusy('edit', 'later', i, i + 1)
    assert.equal(effectsPending(), 0)
    assert.equal(spans.length, 201)
    assert.equal(spans[0].name, 'delayed')
    assert.ok(Math.max(...spans.map(s => s.ms)) > 50)
  } finally { stop(); clearBusy() }
})

// #1658: an iPhone froze 4 s nine seconds into play with no late compile, and only `march-shade` had a first-use
// report. Metal builds a pipeline's real variant when a pass first sets it, so every pipeline says when that is.
test('the first pass to set a pipeline in play names it, once, before the pass does', () => {
  clearBusy()
  const set = []
  class Encoder { setPipeline(p) { set.push(p.label) } }
  const saved = globalThis.GPURenderPassEncoder
  globalThis.GPURenderPassEncoder = Encoder
  try {
    const device = { createRenderPipeline: (d) => ({ label: d.label }) }
    const make = (label) => createRenderPipeline(device, { label }, { warmPhase: 'boot' })
    const behindLoader = make('sky'), pieces = make('pieces'), husk = make('husk'), unused = make('rain')
    const told = []
    const off = onPipelineFirstUse(device, (label) => told.push([label, set.length]))
    const pass = new Encoder()
    pass.setPipeline(behindLoader)
    markLoaderDismissed(device)
    pass.setPipeline(behindLoader)
    pass.setPipeline(pieces)
    pass.setPipeline(husk)
    pass.setPipeline(pieces)
    pass.setPipeline({ label: 'not from the registry' })
    assert.deepEqual(told, [['pieces', 2], ['husk', 3]])
    assert.deepEqual(set, ['sky', 'sky', 'pieces', 'husk', 'pieces', 'not from the registry'])
    const { p, anomalies } = probe()
    const now = performance.now()
    p.sampleFrame(4043, now + 4043, perf)
    assert.deepEqual(anomalies[0].detail.firstUse, ['pieces', 'husk'])
    p.sampleFrame(300, now + 10_000, perf)
    assert.equal(anomalies[1].detail.firstUse, undefined, 'an old first use explains no later stall')
    off()
    pass.setPipeline(unused)
    assert.equal(told.length, 2)
  } finally {
    globalThis.GPURenderPassEncoder = saved
  }
})

// #1658/#1924: crash-frame stalls had `draw: 60 ms` and `overlay: 17 ms` with no breakdown.
// Emit `draw.*` only when `draw > 10 ms` and `overlay.*` only when `overlay > 5 ms`, without splitting laps or double-counting `rawCpuMs`.
test('long draw (>10 ms) and overlay (>5 ms) emit sub-laps without splitting laps or double-counting rawCpuMs', () => {
  clearBusy()
  const { p, anomalies } = probe()
  const timeline = new FrameTimeline()
  const drawParts = new FrameTimeline()
  const overlayParts = new FrameTimeline()
  // Heavy frame (a-9 shape: draw 60 ms, overlay 17 ms).
  timeline.begin(1000)
  timeline.end('draw', 1060)
  timeline.end('overlay', 1077)
  drawParts.begin(1000)
  drawParts.end('scene', 1012)
  drawParts.end('overlays', 1054)
  drawParts.end('spells', 1054.2) // < 0.5 ms: omitted
  drawParts.end('blit', 1060)
  overlayParts.begin(1060)
  overlayParts.end('hud', 1072)
  overlayParts.end('features', 1077)
  p.sampleFrame(160, 1100, perf, { timeline, drawParts, overlayParts })
  const heavy = anomalies[0].detail
  assert.equal(heavy.longestLap, 'draw')
  assert.equal(heavy.rawCpuMs, 77)
  assert.equal(heavy.laps.draw, 60)
  assert.equal(heavy.laps.overlay, 17)
  assert.equal(heavy.laps['draw.scene'], 12)
  assert.equal(heavy.laps['draw.overlays'], 42)
  assert.equal(heavy.laps['draw.spells'], undefined)
  assert.equal(heavy.laps['draw.blit'], 5.8)
  assert.equal(heavy.laps['overlay.hud'], 12)
  assert.equal(heavy.laps['overlay.features'], 5)

  // Light frame (draw 8 ms <= 10 ms, overlay 4 ms <= 5 ms): no sub-laps emitted even if timelines hold spans.
  const lightTimeline = new FrameTimeline()
  const lightDraw = new FrameTimeline()
  const lightOverlay = new FrameTimeline()
  lightTimeline.begin(2000)
  lightTimeline.end('draw', 2008)
  lightTimeline.end('overlay', 2012)
  lightDraw.begin(2000)
  lightDraw.end('overlays', 2008)
  lightOverlay.begin(2008)
  lightOverlay.end('hud', 2012)
  p.sampleFrame(160, 2100, perf, { timeline: lightTimeline, drawParts: lightDraw, overlayParts: lightOverlay })
  const light = anomalies[1].detail
  assert.equal(light.laps.draw, 8)
  assert.equal(light.laps.overlay, 4)
  assert.equal(light.laps['draw.overlays'], undefined)
  assert.equal(light.laps['overlay.hud'], undefined)
})

// A frame stall names what overlapped its gap (#1736): the iPhone's 242–2140 ms stalls had every frame lap near 0 and
// said nothing more. A compile through the pipeline registry, a shader module or a wasm growth is noted as a busy span,
// and `frame_stall` carries the longest overlap as its `culprit` ('unknown' only when nothing was busy).
import assert from 'node:assert/strict'
import test from 'node:test'
import { blameWindow, clearBusy, noteBusy } from '../page/stall-blame.ts'
import { createRenderPipelineAsync, markLoaderDismissed } from '../page/pipeline-registry.ts'
import { createTimingProbe } from '../page/recorder/timing-probe.ts'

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

test('a stall overlapping a late pipeline compile names that compile as its culprit', async () => {
  clearBusy()
  const device = { createRenderPipelineAsync: async (d) => { await sleep(60); return { label: d.label } } }
  markLoaderDismissed(device)
  await createRenderPipelineAsync(device, { label: 'hw-ui-down' }, { warmPhase: 'boot' })
  const { p, anomalies } = probe()
  p.sampleFrame(300, performance.now(), perf)
  const stall = anomalies.find((a) => a.kind === 'frame_stall')
  assert.ok(stall, 'a 300 ms gap is a frame stall')
  assert.equal(stall.detail.culprit, 'compile hw-ui-down')
  assert.ok(stall.detail.culprits[0].ms >= 50, `the compile's own time is kept (${stall.detail.culprits[0].ms} ms)`)
  assert.match(stall.message, /compile hw-ui-down/)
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

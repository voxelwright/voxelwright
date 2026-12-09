// The frame-pace microscope (#704, page/pace-probe.ts): its math, its GPU bookkeeping and its cost, with no browser.
//
//   1. Off, every hook gives back what it was handed and records nothing.
//   2. The judge (`analysePace`) on synthetic frames, exactly, in whole vsyncs (#704 gate 2): the display's period from
//      the run (smallest-interval cluster, 120 Hz too), the target in vsyncs from the pacer, lockPct, sawtoothP95 in ms
//      over vsync counts, the share of alternating pairs, hitches that missed a vsync and at 2.5x, a 1.4 s freeze counted
//      and never dropped, the raw-millisecond figures under `raw`, per-bucket mean and p99, and which bucket of which
//      frame is blamed for each late interval, with its events and place. `--compare` reads an old-format report.
//   3. The ring keeps the newest frames and dumps them oldest first.
//   4. A recorded frame: the CPU buckets from laps, the events, the eye in metres, and the GPU buckets whose passes
//      ran `untimed` (never 0), the rest `idle`; the next frame starts with none ran.
//   4b. The frame clock's words (main.ts `clock`) reach the probe: on mock words, each bucket that ran and has a pair
//      in the frame's clock phase is timed with its end less its begin; a bucket that ran with no pair in that phase,
//      or in a frame the clock skipped, stays `untimed`, as does a pair older than the frame's slot 0 or never
//      written; one that did not run stays `idle` though its slots hold numbers; words that arrive late land on their
//      own frame's row, and words for a frame reset or wrapped away are dropped.
//   5. Recording allocates nothing: measured in a child Node with a 64 MB young generation (no scavenge can hide
//      bytes), as the growth of new space between 3,600 and 36,000 recorded frames. A POSITIVE CONTROL, the same
//      loop allocating one small object a frame, must read above zero on the same counter in the same run, or the
//      counter proves nothing (Node 25's `total_allocated_bytes` reads undefined).
//   6. The structural window: layout reads and storage writes read null (never 0) until `installStructuralHooks` has
//      wrapped every DOM and Storage method (fakes here), a budget on them fails while they are null, the wrappers run
//      the originals with their receiver and count once each, a second install wraps nothing twice, and the other
//      counters, window resets, the Studio tools and the verdict's messages.
//
//   node engine/test/frame-pace.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getHeapSpaceStatistics } from 'node:v8'
import { fileURLToPath } from 'node:url'

const probe = await import('../page/pace-probe.ts')
const { analysePace, analyseStructuralPace, measurePeriod, percentile, createPaceRing, dumpPaceRing, paceProbe, paceRan, mark, paceDump, paceStatus, paceReset, paceClockWords, paceExtension,
  resetStructuralWindow, noteStructuralFrame, noteSyncCompile, notePeakInFlightPostBoot, noteLayoutRead, noteStorageWrite, noteMoverStep, installStructuralHooks, structuralSnapshot,
  PACE_SCHEMA, CPU_BUCKETS, GPU_BUCKETS,
  PACE_GPU_VIS_TRACE, PACE_GPU_SHADE, PACE_GPU_GI, PACE_GPU_RESTIR, PACE_GPU_FROXEL, PACE_GPU_ENV_PROBE, PACE_GPU_PIECES_HERO, PACE_GPU_POST_FX,
  PACE_CLOCK_PHASE, PACE_CLOCK_BUCKET_SLOTS, PACE_FRAMES_MAX, TILE_SWAP, SHADER_COMPILE, BODY_SPAWN, ENV_PROBE_WARMUP,
  BREAKER_SMASH, CHECKPOINT_BURST, HUD_REFLOW, FAR_UPLOAD, BOX_SHIFT, POOL_EVICT, EVENT_NAMES } = probe

// ── 5 (child): the allocation measurement ──
if (process.argv.includes('--alloc-child')) {
  const newSpace = () => { for (const s of getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size; return NaN }
  const run = (fn, n) => { globalThis.gc(); const a = newSpace(); for (let i = 0; i < n; i++) fn(i); return newSpace() - a }
  const out = {}
  const gaps = Array.from({ length: 3600 }, (_, i) => 16.5 + (i % 3) * 0.1)
  gaps.push('boxed')
  const structuralOff = (i) => {
    paceProbe.noteLayoutRead()
    paceProbe.noteStorageWrite()
    paceProbe.notePeakInFlightPostBoot(2)
    paceProbe.noteMoverStep(2, 4.5)
    paceProbe.noteStructuralFrame(gaps[i % 3600])
  }
  out.structuralWasOff = !paceStatus().on
  for (let i = 0; i < 50_000; i++) structuralOff(i)
  {
    const x1 = [], x10 = []
    for (let r = 0; r < 5; r++) { x1.push(run(structuralOff, 3600)); x10.push(run(structuralOff, 36_000)) }
    out.structuralOff = { x1: Math.min(...x1), x10: Math.min(...x10), extraFrames: 32_400 }
  }
  out.structuralFrames = structuralSnapshot().frames

  // (Asked for more than the most a page may have: the ring is held to PACE_FRAMES_MAX.)
  paceProbe.start({ on: true, rate: () => 30, frames: PACE_FRAMES_MAX + 1000 })
  const laps = { steer: 1.25, fallOn: 0.5, street: 0.75, update: 0.25, spoil: 0, step: 0.5, tend: 0.25, draw: 3.5, present: 1.5 }
  const frame = { steps: 4, eye: [5250, 12, 6690] }
  const sink = new Array(8)
  // The rAF timestamps, already boxed as the browser hands them to main.ts (an array holding a string keeps its numbers
  // as heap numbers): a fresh double made here and passed in would be the harness allocating, not the recorder.
  const stamps = Array.from({ length: 3600 }, (_, i) => 1000.5 + i * 33.3)
  stamps.push('boxed')
  // Every event bit is raised every frame, as a race's worst frame would raise them (a gate, a smash, a spawn, a reflow).
  const record = (i) => {
    paceProbe.frameStart(stamps[i % 3600])
    mark(TILE_SWAP); mark(ENV_PROBE_WARMUP); mark(BREAKER_SMASH); mark(BODY_SPAWN); mark(SHADER_COMPILE); mark(CHECKPOINT_BURST); mark(HUD_REFLOW); mark(FAR_UPLOAD); mark(BOX_SHIFT); mark(POOL_EVICT)
    paceRan(PACE_GPU_SHADE)
    sink[0] = paceProbe.frame()
    paceProbe.frameEnd(laps, frame)
  }
  const control = (i) => { record(i); sink[i & 7] = { at: i } }
  const empty = () => {}
  for (const [name, fn] of [['empty', empty], ['record', record], ['control', control]]) {
    for (let i = 0; i < 50_000; i++) fn(i) // past the interpreter: what the page's frames run is optimized code
    const x1 = [], x10 = []
    for (let r = 0; r < 5; r++) { x1.push(run(fn, 3600)); x10.push(run(fn, 36_000)) }
    out[name] = { x1: Math.min(...x1), x10: Math.min(...x10), extraFrames: 32_400 }
  }
  out.frames = paceStatus().framesRecorded
  out.capacity = paceStatus().capacity
  out.lastEvents = paceDump(1).events[0]
  console.log(JSON.stringify(out))
  process.exit(0)
}

let n = 0
const ok = async (name, fn) => { await fn(); n++; console.log(`ok ${n} ${name}`) }

// ── 1: off ──
await ok('off, every hook does nothing and records nothing', () => {
  mark(TILE_SWAP)
  paceProbe.frameStart(16)
  paceRan(PACE_GPU_SHADE)
  paceProbe.frameEnd({}, { steps: 1, eye: [0, 0, 0] })
  assert.equal(paceStatus().on, false)
  assert.equal(paceDump().frames, 0)
})

// ── 2: the judge ──
/** A dump of `dts.length` frames, every bucket 1 ms and every GPU bucket idle unless `edit` says otherwise. */
const synthetic = (dts, edit = () => {}) => {
  const len = dts.length
  const d = {
    schema: PACE_SCHEMA, meta: {}, frames: len, presentDtMs: dts.slice(), targetMs: Array(len).fill(20), simSteps: Array(len).fill(2),
    drawn: Array(len).fill(true), events: Array(len).fill(0),
    eye: Array.from({ length: len }, (_, i) => [i * 10, 5, -i]), cpu: {}, gpu: {},
  }
  for (const name of CPU_BUCKETS) d.cpu[name] = Array(len).fill(name === 'gapMs' ? 10 : 1)
  for (const name of GPU_BUCKETS) d.gpu[name] = { ms: Array(len).fill(null), status: Array(len).fill(name === 'restir' ? 'untimed' : 'idle') }
  d.gpu.shade = { ms: Array(len).fill(2), status: Array(len).fill('timed') }
  edit(d)
  return d
}

await ok('percentile is nearest-rank over finite values', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => i + 1)
  assert.equal(percentile(twenty, 95), 19)
  assert.equal(percentile(twenty, 100), 20)
  assert.equal(percentile(twenty, 0), 1)
  assert.equal(percentile([5], 99), 5)
  assert.equal(percentile([], 50), null)
  assert.equal(percentile([NaN, 3, Infinity, 1], 50), 1)
})

const hitchy = synthetic([null, 20, 20, 21, 19, 20, 60, 20, 31, 2000], (d) => {
  d.cpu.streetAiMs[5] = 35              // the frame before the 60 ms interval: street life ran long
  d.gpu.shade.ms[7] = 12                // the frame before the 31 ms interval: the shading pass ran long
  d.cpu.gapMs[8] = 14                   // ... and the thread was a little late to start frame 8
  d.gpu.shade.ms[9] = null; d.gpu.shade.status[9] = 'idle'
  d.events[5] = TILE_SWAP; d.events[6] = SHADER_COMPILE
})
const report = analysePace(hitchy)

await ok('lock, sawtooth and hitches are exact, in whole vsyncs, and a 2 s freeze is a hitch, not dropped', () => {
  assert.equal(report.schema, 'voxelwright.pace-report/3')
  assert.equal(report.targetMs, 20)
  assert.equal(report.targetFrom, 'pacer lock')
  assert.equal(report.periodMs, 20, 'every interval but one stray (31) is a whole number of 20 ms')
  assert.match(report.periodFrom, /^intervals' common period/)
  assert.equal(report.targetVsyncs, 1)
  assert.equal(report.frames, 10)
  assert.equal(report.intervals, 9, 'the 2 s interval is kept')
  // vsyncs: 20 20 21 19 20 -> 1, 60 -> 3, 20 -> 1, 31 -> 2, 2000 -> 100
  assert.deepEqual(report.vsyncHistogram, { 1: 6, 2: 1, 3: 1, 100: 1 })
  assert.equal(report.lockPct, 66.67, '6 of 9 intervals on the target vsync')
  // |v[i] - v[i-1]| * 20 over the 8 consecutive pairs: 0 0 0 0 40 40 20 1960 -> nearest-rank p95 of 8 is the 8th
  assert.equal(report.sawtoothP95, 1960)
  assert.equal(report.alternatingPct, 50, '4 of 8 pairs differ')
  assert.equal(report.hitchesMissed, 3, '60, 31 and 2000 each missed a vsync')
  assert.equal(report.hitches25x, 2, '60 (3 vsyncs) and 2000 reach ceil(2.5 * 1) = 3')
  assert.equal(report.longestFreezeMs, 2000)
  assert.deepEqual(report.presentDt, { mean: 245.667, p50: 20, p95: 2000, p99: 2000, max: 2000 })
  assert.deepEqual(report.standard, { lockPct: false, sawtoothP95: false, hitches25x: false })
  assert.deepEqual(report.raw, { targetMs: 20, targetFrom: 'pacer lock', lockPct: 75, sawtoothP95: 40, hitches15x: 2, hitches25x: 1, discontinuities: 1 }, 'the old figures, kept')
})

await ok('per-bucket mean and p99 skip what was not timed', () => {
  assert.deepEqual(report.cpu.streetAiMs, { mean: 4.4, p99: 35, frames: 10 })
  assert.deepEqual(report.gpu.shade, { mean: 3.111, p99: 12, timed: 9, untimed: 0, idle: 1 })
  assert.deepEqual(report.gpu.envProbe, { mean: null, p99: null, timed: 0, untimed: 0, idle: 10 })
  assert.deepEqual(report.gpu.restir, { mean: null, p99: null, timed: 0, untimed: 10, idle: 0 }, 'untimed is counted, never averaged as 0')
})

await ok('each late interval blames the previous frame\'s largest excess, with its events and place', () => {
  assert.equal(report.topHitches.length, 3)
  const [freeze, worst, next] = report.topHitches
  assert.equal(freeze.frame, 9)
  assert.equal(freeze.vsyncs, 100)
  assert.equal(freeze.blame, null, 'nothing ran over its own median before the freeze')
  assert.deepEqual(worst, {
    frame: 6, presentDtMs: 60, vsyncs: 3, targetMs: 20, overMs: 40, ratio: 3,
    blame: { bucket: 'streetAiMs', kind: 'cpu', frame: 'previous', ms: 35, baselineMs: 1, excessMs: 34 },
    contributors: [{ bucket: 'streetAiMs', kind: 'cpu', frame: 'previous', ms: 35, baselineMs: 1, excessMs: 34 }],
    events: ['TILE_SWAP', 'SHADER_COMPILE'],
    at: [50, 5, -5],
  })
  assert.equal(next.frame, 8)
  assert.equal(next.ratio, 1.55)
  assert.equal(next.vsyncs, 2)
  assert.deepEqual(next.blame, { bucket: 'shade', kind: 'gpu', frame: 'previous', ms: 12, baselineMs: 2, excessMs: 10 })
  assert.deepEqual(next.contributors.map((c) => [c.bucket, c.excessMs]), [['shade', 10], ['gapMs', 4]])
  assert.deepEqual(next.events, [])
  assert.deepEqual(next.at, [70, 5, -7])
})

await ok('with no lock every refresh is the target, and a steady run meets every standard', () => {
  const steady = synthetic([null, 16.7, 16.6, 16.7, 16.6, 16.7], (d) => { d.targetMs.fill(0); d.meta.displayHz = 60 })
  const r = analysePace(steady)
  assert.equal(r.targetFrom, 'every refresh')
  assert.equal(r.targetVsyncs, 1)
  assert.equal(r.periodMs, 16.667, 'the mean of the middle half of 16.6 and 16.7')
  assert.equal(r.lockPct, 100)
  assert.equal(r.hitchesMissed, 0)
  assert.deepEqual(r.standard, { lockPct: true, sawtoothP95: true, hitches25x: true })
  assert.equal(r.topHitches.length, 0)
  assert.equal(analysePace(steady, { targetMs: 33.333 }).lockPct, 0, 'a given target (2 vsyncs) wins')
})

// ── 2b: whole vsyncs (#704 gate 2) ──
/** `dts` as a ring whose pacer locks at `lockMs` (0: every refresh) on a screen the probe counted at `hz`. */
const run = (dts, { lockMs = 0, hz = 0 } = {}) => synthetic([null, ...dts], (d) => { d.targetMs.fill(lockMs); if (hz) d.meta.displayHz = hz })
/** A repeating pattern of offsets, so a "jitter" is exact and the same on every run. */
const jittered = (base, offsets, count) => Array.from({ length: count }, (_, i) => base + offsets[i % offsets.length])

await ok('perfect 2-vsync frames with +-2 ms jitter give 100% lock and sawtooth 0', () => {
  const dts = jittered(1000 / 30, [-2, 2, -1, 1, 0, 2, -2], 140)
  const r = analysePace(run(dts, { lockMs: 1000 / 30, hz: 60 }))
  assert.equal(r.targetVsyncs, 2)
  assert.equal(r.periodMs, 16.667, 'every interval is two refreshes: the counted 60 Hz is the period')
  assert.equal(r.lockPct, 100)
  assert.equal(r.sawtoothP95, 0)
  assert.equal(r.alternatingPct, 0)
  assert.equal(r.hitchesMissed, 0)
  assert.equal(r.hitches25x, 0)
  assert.deepEqual(r.standard, { lockPct: true, sawtoothP95: true, hitches25x: true })
  assert.ok(r.raw.lockPct < 95, `the raw figure cannot pass these frames (${r.raw.lockPct}%): that is why the vsync figure exists`)
})

await ok('2/3 vsync alternation gives lock 50% and sawtooth equal to one period', () => {
  const dts = Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? 1000 / 30 : 1000 / 20) + (i % 4 < 2 ? 1 : -1))
  const r = analysePace(run(dts, { lockMs: 1000 / 30, hz: 60 }))
  assert.equal(r.lockPct, 50)
  assert.equal(r.sawtoothP95, r.periodMs, 'one period: 16.667 ms')
  assert.equal(r.sawtoothP95, 16.667)
  assert.equal(r.alternatingPct, 100)
  assert.equal(r.hitchesMissed, 50)
  assert.equal(r.hitches25x, 0, '3 vsyncs is under ceil(2.5 * 2) = 5')
  assert.deepEqual(r.standard, { lockPct: false, sawtoothP95: false, hitches25x: true })
})

await ok('a 1.4 s freeze is counted as a hitch and reported as the longest freeze, never dropped', () => {
  const dts = jittered(16.65, [-0.1, 0.1, 0], 200)
  dts[100] = 1400
  const r = analysePace(run(dts, { lockMs: 0 }))
  assert.equal(r.targetVsyncs, 1)
  assert.ok(Math.abs(r.periodMs - 16.65) < 0.005, `the freeze does not move the period (${r.periodMs})`)
  assert.equal(r.intervals, 200)
  assert.equal(r.hitchesMissed, 1)
  assert.equal(r.hitches25x, 1)
  assert.equal(r.longestFreezeMs, 1400)
  assert.equal(r.topHitches[0].presentDtMs, 1400)
  assert.equal(r.topHitches[0].vsyncs, 84)
  assert.equal(r.vsyncHistogram[84], 1)
  assert.equal(r.standard.hitches25x, false)
  assert.equal(r.raw.hitches25x, 0, 'the old figure dropped it as a discontinuity')
  assert.equal(r.raw.discontinuities, 1)
})

await ok('the period is found at 120 Hz, from the run alone, and a stray short interval is no cluster', () => {
  // A 120 Hz screen with a pacer at 60: mostly 2 refreshes, a few on one. No display rate counted.
  const dts = jittered(1000 / 60, [-0.1, 0.1, 0, 0.05], 150)
  for (const i of [20, 60, 90, 130]) dts[i] = 1000 / 120 + 0.02 * (i % 3)
  const r = analysePace(run(dts, { lockMs: 1000 / 60 }))
  assert.ok(Math.abs(r.periodMs - 8.333) < 0.02, `the period every interval is a whole number of (${r.periodMs})`)
  assert.equal(r.periodFrom, 'intervals\' common period')
  assert.equal(r.targetVsyncs, 2, '60 fps on 120 Hz is 2')
  assert.equal(r.lockPct, Math.round((146 / 150) * 10000) / 100, 'the four on one refresh are early, not on the target')
  // The display rate counted at start agrees.
  assert.ok(Math.abs(analysePace(run(dts, { lockMs: 1000 / 60, hz: 120 })).periodMs - 8.333) < 0.02)
  // One stray 5 ms interval is not a cluster (needs 3 and 1% of the run).
  const stray = jittered(1000 / 60, [-0.1, 0.1], 150); stray[7] = 5
  assert.ok(Math.abs(measurePeriod(stray, 0).periodMs - 1000 / 60) < 0.01, 'the 5 ms interval is skipped: the 16.57 and 16.77 intervals give 16.67')
  // Performance on 120 Hz draws every refresh: the target is 1.
  const every = analysePace(run(jittered(1000 / 120, [-0.05, 0.05], 150), { lockMs: 0, hz: 120 }))
  assert.ok(Math.abs(every.periodMs - 1000 / 120) < 0.06, `120 Hz period ${every.periodMs}`)
  assert.equal(every.targetVsyncs, 1)
  assert.equal(every.lockPct, 100)
})

await ok('with no shorter interval and no display rate the period equals the lock, and the report says refreshes are not resolved', () => {
  const r = analysePace(run(jittered(1000 / 30, [-0.1, 0.1], 100), { lockMs: 1000 / 30 }))
  assert.equal(r.targetVsyncs, 1)
  assert.match(r.periodFrom, /not resolved/)
  // With the counted display rate the same run is 2 vsyncs a frame.
  assert.equal(analysePace(run(jittered(1000 / 30, [-0.1, 0.1], 100), { lockMs: 1000 / 30, hz: 60 })).targetVsyncs, 2)
})

// ── 2c: the divisor pacer's displays (#704 gate 3) ──
// Each display at Quality (30, at least) and Performance (60, the nearest), as the pacer locks them: the period must be
// the refresh, never a multiple of it (Gate 2's Performance on 165 Hz never drew on one refresh and was read at 18.2 ms),
// and the report says the refresh and the rate the lock asks of it.
const LOCKS = [[60, 2, 1], [120, 4, 2], [144, 4, 2], [165, 5, 3]] // [Hz, Quality's refreshes a frame, Performance's]
const paced = (hz, n, { missEvery = 10, recorded = false } = {}) => {
  const p = 1000 / hz, jitter = [-0.3, 0.2, 0, 0.3, -0.2, 0.1]
  const dts = Array.from({ length: 300 }, (_, i) => (missEvery && i % missEvery === missEvery - 1 ? n + 1 : n) * p + jitter[i % jitter.length])
  // (The probe's own count at start was wrong on the real panel, 83 Hz for 165: it is no help here.)
  return synthetic([null, ...dts], (d) => { d.targetMs.fill(n * p); d.meta.displayHz = 83; if (recorded) d.refreshMs = Array(d.frames).fill(p) })
}
for (const [hz, nq, np] of LOCKS) {
  for (const [mode, n] of [['Quality', nq], ['Performance', np]]) {
    await ok(`${hz} Hz ${mode} (${n} refreshes a frame, ${Math.round((hz / n) * 10) / 10} fps): the period is the refresh, from the intervals or from the pacer's own field`, () => {
      const p = 1000 / hz
      // From the intervals alone: every tenth frame missed one refresh, none was on a single refresh.
      const r = analysePace(paced(hz, n))
      assert.ok(Math.abs(r.periodMs - p) < 0.01 * p, `period ${r.periodMs} ms (${r.periodFrom}), not ${p.toFixed(3)}`)
      assert.equal(r.targetVsyncs, n)
      assert.ok(Math.abs(r.refreshHz - hz) < 0.5, `refreshHz ${r.refreshHz}`)
      assert.ok(Math.abs(r.targetFps - hz / n) < 0.5, `targetFps ${r.targetFps}`)
      assert.equal(r.lockPct, 90, 'nine in ten on the lock')
      assert.equal(r.hitchesMissed, 30)
      // A clean lock (every frame n refreshes) has no finer period in its intervals: the recorded field gives it.
      const clean = analysePace(paced(hz, n, { missEvery: 0, recorded: true }))
      assert.ok(Math.abs(clean.periodMs - p) < 1e-3, `clean ${clean.periodMs}`)
      assert.match(clean.periodFrom, /^pacer refresh \(recorded/)
      assert.equal(clean.targetVsyncs, n)
      assert.equal(clean.lockPct, 100)
      assert.equal(clean.refreshHz, Math.round(hz * 10) / 10)
    })
  }
}

// The governor's lock on the pacer itself (#941, perf-mode.ts `FramePacer.hold`): where the mode's rate cannot be held,
// the same pacer is held to the next whole fraction of the refresh, and every frame it admits is that many refreshes
// long. [Hz, Performance's refreshes a frame, each hold the governor may ask for down to Quality's lock]
const HOLDS = [[60, 1, [2]], [120, 2, [3, 4]], [144, 2, [3, 4]], [165, 3, [4, 5]]]
const { createFramePacer, createRefreshMeter, LOCK_ROUNDING } = await import('../page/perf-mode.ts')
for (const [hz, own, holds] of HOLDS) {
  await ok(`${hz} Hz Performance held by the governor: ${holds.map((n) => `${Math.round((hz / n) * 100) / 100} fps`).join(', then ')}, each frame a whole number of refreshes, the mode's own lock unchanged`, () => {
    const p = 1000 / hz, jitter = [-0.3, 0.2, 0, 0.3, -0.2, 0.1]
    const pacer = createFramePacer(60, LOCK_ROUNDING.performance, createRefreshMeter(), 30)
    let t = 1000, i = 0
    /** Offers `seconds` of refreshes (with rAF's jitter) and returns the intervals between the frames admitted. */
    const offer = (seconds) => { const drawn = []; let last = null; for (let k = 0; k < hz * seconds; k++) { t += p; const at = t + jitter[i++ % jitter.length]; if (pacer.due(at)) { if (last !== null) drawn.push(at - last); last = at } } return drawn }
    offer(2)
    assert.equal(pacer.vsyncs, own, 'the mode\'s own lock')
    assert.equal(pacer.held, 0, 'nothing held')
    for (const n of holds) {
      pacer.hold(n)
      assert.equal(pacer.held, n)
      assert.equal(pacer.vsyncs, own, 'the mode\'s lock is still its own: the governor\'s budget reads it')
      assert.ok(Math.abs(pacer.interval - own * p) < 0.05 * p, `interval ${pacer.interval}`)
      const dts = offer(3).slice(1)
      const r = analysePace(synthetic([null, ...dts], (d) => { d.targetMs.fill(n * p); d.refreshMs = Array(d.frames).fill(p) }))
      assert.equal(r.targetVsyncs, n)
      assert.equal(r.lockPct, 100, `every frame ${n} refreshes long (${r.lockPct}% were)`)
      assert.ok(Math.abs(dts.length - (hz * 3) / n) <= 2, `${dts.length} frames in 3 s`)
    }
    // Let go (a visit to the floor, or the floor holds the rate again): the mode's own lock, at once.
    pacer.hold(0)
    assert.equal(pacer.held, 0)
    const back = offer(2).slice(1)
    assert.ok(back.every((dt) => Math.abs(dt - own * p) < 0.5 * p), 'back at the mode\'s own frames')
    // A hold of no more refreshes than the lock's own holds nothing.
    pacer.hold(own)
    assert.equal(pacer.held, 0, 'a hold at the lock\'s own rate is none')
  })
}
await ok('a late frame under the governor\'s hold is not followed by a short one, and a new hold restarts the schedule', () => {
  const p = 1000 / 60
  const pacer = createFramePacer(60, LOCK_ROUNDING.performance, createRefreshMeter(), 30)
  let t = 0
  for (let k = 0; k < 120; k++) pacer.due((t += p))
  pacer.hold(2)
  const drawn = []
  // The GPU misses one frame's refresh (the frame due at refresh 10 is offered at 11): 50 ms, then 33.3 again, never 16.7.
  for (let k = 0; k < 40; k++) { t += p; if (k === 10) continue; if (pacer.due(t)) drawn.push(t) }
  const dts = drawn.slice(1).map((at, k) => Math.round((at - drawn[k]) / p))
  assert.ok(dts.includes(3) && !dts.includes(1), `gaps in refreshes: ${dts.join(' ')}`)
  assert.equal(dts.filter((n) => n === 2).length, dts.length - 1, 'every other frame two refreshes long')
})

await ok('Gate 2\'s Performance run on 165 Hz, as its intervals were: 3, 4 and 5 refreshes, never 1, is read at 6.06 ms', () => {
  // The shape of gate2/p-1/ring.json (11,536 intervals): 7% on 3 refreshes, 68% on 4, 25% on 5, rAF jitter within 0.3 ms.
  const p = 1000 / 165, jitter = [-0.25, 0.1, 0, 0.2, -0.1, 0.25, -0.2]
  const dts = Array.from({ length: 400 }, (_, i) => (i % 14 === 0 ? 3 : i % 4 === 0 ? 5 : 4) * p + jitter[i % jitter.length])
  const r = analysePace(synthetic([null, ...dts], (d) => { d.targetMs.fill(0); d.meta.displayHz = 83 }))
  assert.ok(Math.abs(r.periodMs - p) < 0.03, `period ${r.periodMs} (${r.periodFrom}); the old reading was 18.2`)
  assert.equal(r.targetVsyncs, 1, 'every refresh was asked for')
  assert.equal(r.lockPct, 0, 'and none was drawn on one')
  assert.equal(r.refreshHz, 165)
})

await ok('--compare judges an old-format report again from its ring, and says plainly when it has none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'frame-pace-'))
  const ring = run(jittered(1000 / 30, [-2, 2], 60), { lockMs: 1000 / 30, hz: 60 })
  const oldReport = { schema: 'voxelwright.pace-report/1', frames: ring.frames, intervals: 59, discontinuities: 0, targetMs: 33.333, targetFrom: 'pacer lock', lockPct: 50, sawtoothP95: 4, hitches15x: 0, hitches25x: 0, presentDt: {}, cpu: {}, gpu: {} }
  const withRing = join(dir, 'with-ring'), bare = join(dir, 'bare')
  mkdirSync(withRing); mkdirSync(bare)
  writeFileSync(join(withRing, 'pace-report.json'), JSON.stringify(oldReport)); writeFileSync(join(withRing, 'ring.json'), JSON.stringify(ring))
  writeFileSync(join(bare, 'pace-report.json'), JSON.stringify(oldReport)); writeFileSync(join(dir, 'after.json'), JSON.stringify(analysePace(ring)))
  const compare = (before) => spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/frame-pace.mjs', import.meta.url)), '--compare', join(before, 'pace-report.json'), join(dir, 'after.json')], { encoding: 'utf8', timeout: 60_000 })
  const again = compare(withRing)
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /old-format report judged again in vsyncs/)
  assert.match(again.stdout, /lockPct \(vsyncs\)\s+100\s+100/)
  assert.match(again.stdout, /raw lockPct\s+\d/, 'the raw row is the ring\'s, judged again')
  const none = compare(bare)
  assert.equal(none.status, 0, none.stderr)
  assert.match(none.stdout, /NOT COMPARABLE \(before\)/)
  assert.match(none.stdout, /lockPct \(vsyncs\)\s+-\s+100/)
  assert.match(none.stdout, /raw lockPct\s+50\s+/, 'its own raw figure still compares')
})

// ── 3: the ring ──
await ok('the ring keeps the newest frames and dumps them oldest first', () => {
  const ring = createPaceRing(4)
  for (let k = 1; k <= 6; k++) { const i = (k - 1) % 4; ring.presentDtMs[i] = k; ring.flags[i] = 1; ring.count = k }
  const d = dumpPaceRing(ring)
  assert.equal(d.frames, 4)
  assert.deepEqual(d.presentDtMs, [3, 4, 5, 6])
  assert.deepEqual(dumpPaceRing(ring, {}, 2).presentDtMs, [5, 6])
  assert.deepEqual(d.cpu.gapMs, [null, null, null, null], 'NaN is null in JSON, never 0')
  assert.deepEqual(d.gpu.shade.status, ['idle', 'idle', 'idle', 'idle'])
})

// ── 4: a recorded frame ──
await ok('a frame records its CPU buckets, events and place, and the passes that ran as untimed, never 0', () => {
  const laps = { steer: 1, fallOn: 0.5, street: 2, update: 0.25, spoil: 0.25, step: 0.5, tend: 1, draw: 4, present: 1.5 }
  paceProbe.start({ on: true, rate: () => 30, clocked: true })
  assert.equal(paceStatus().gpuTiming, 'clock')
  paceProbe.frameStart(1000)
  paceRan(PACE_GPU_VIS_TRACE); paceRan(PACE_GPU_SHADE); paceRan(PACE_GPU_SHADE); paceRan(PACE_GPU_ENV_PROBE)
  mark(BODY_SPAWN); mark(ENV_PROBE_WARMUP)
  paceProbe.frameEnd(laps, { steps: 4, eye: [52_500, 120, 66_900] })
  paceProbe.frameStart(1033.3)
  paceRan(PACE_GPU_RESTIR)
  paceProbe.frameEnd(laps, { steps: 3, eye: [0, 0, 0] })
  const d = paceDump(2)
  assert.deepEqual(GPU_BUCKETS.map((b) => d.gpu[b].status[0]), ['untimed', 'untimed', 'idle', 'idle', 'idle', 'untimed', 'idle', 'idle'])
  assert.deepEqual(GPU_BUCKETS.map((b) => d.gpu[b].status[1]), ['idle', 'idle', 'idle', 'untimed', 'idle', 'idle', 'idle', 'idle'], 'what ran is the frame\'s own')
  for (const b of GPU_BUCKETS) assert.deepEqual(d.gpu[b].ms, [null, null], `${b} carries no number`)
  assert.deepEqual(d.presentDtMs.slice(1), [33.3])
  assert.deepEqual(d.cpu.playerTickMs, [1, 1])
  assert.deepEqual(d.cpu.wasmSimMs, [1, 1])
  assert.deepEqual(d.cpu.streetAiMs, [2, 2])
  assert.deepEqual(d.cpu.tileUnpackMs, [0.5, 0.5])
  assert.deepEqual(d.cpu.gpuEncodeMs, [3.5, 3.5])
  assert.deepEqual(d.cpu.swapWaitMs, [1.5, 1.5])
  assert.deepEqual(d.eye[0], [5250, 12, 6690])
  assert.deepEqual(d.simSteps, [4, 3])
  assert.deepEqual(d.targetMs, [33.333, 33.333])
  assert.deepEqual(d.events, [BODY_SPAWN | ENV_PROBE_WARMUP, 0])
  const r = analysePace(paceDump())
  assert.deepEqual(r.gpu.shade, { mean: null, p99: null, timed: 0, untimed: 1, idle: 1 })
})

// ── 4b: the frame clock's words ──
/** Mock resolved clock words (ns): slot k holds `at[k]`, every other slot an older frame's time (below slot 0's). */
const clockWords = (at) => { const w = new BigUint64Array(18).fill(500_000n); for (const [k, v] of Object.entries(at)) w[Number(k)] = BigInt(v); return w }
/** Records one frame whose listed buckets ran, and gives back its serial as main.ts keeps it for the readback. */
const recordFrame = (buckets) => {
  paceProbe.frameStart(2000 + paceStatus().framesRecorded * 33.3)
  for (const b of buckets) paceRan(b)
  const f = paceProbe.frame()
  paceProbe.frameEnd({}, { steps: 1, eye: [0, 0, 0] })
  return f
}
const newest = () => { const d = paceDump(1); return Object.fromEntries(GPU_BUCKETS.map((b) => [b, [d.gpu[b].status[0], d.gpu[b].ms[0]]])) }
const ALL = [PACE_GPU_VIS_TRACE, PACE_GPU_SHADE, PACE_GPU_GI, PACE_GPU_RESTIR, PACE_GPU_FROXEL, PACE_GPU_ENV_PROBE, PACE_GPU_PIECES_HERO, PACE_GPU_POST_FX]
// The pace phase's stamps, 1 ms = 1,000,000 ns: the march's 0 -> 1, GI 6 -> 7, froxel 16 -> 17, TAA 8 -> 9.
const pacePhase = { 0: 1_000_000, 6: 3_600_000, 7: 5_100_000, 1: 7_000_000, 16: 8_200_000, 17: 8_600_000, 8: 8_700_000, 9: 9_175_000 }

await ok('the pace phase times gi, froxel and postFx from the clock\'s words; the rest stay untimed, what did not run idle', () => {
  paceReset()
  const f = recordFrame(ALL.filter((b) => b !== PACE_GPU_FROXEL))
  assert.ok(f > 0)
  assert.deepEqual(newest().gi, ['untimed', null], 'before the readback every bucket that ran is untimed')
  paceClockWords(f, PACE_CLOCK_PHASE, clockWords(pacePhase))
  assert.deepEqual(newest(), {
    visTrace: ['untimed', null], shade: ['untimed', null], gi: ['timed', 1.5], restir: ['untimed', null],
    froxel: ['idle', null], envProbe: ['untimed', null], piecesHero: ['untimed', null], postFx: ['timed', 0.475],
  }, 'froxel did not run: its slots hold numbers, but they are another frame\'s')
  assert.equal(paceStatus().clockFrames, 1)
  assert.equal(paceStatus().gpuTickNs, 25_000, 'the GCD of the durations read (ns)')
  const r = analysePace(paceDump(1))
  assert.deepEqual(r.gpu.gi, { mean: 1.5, p99: 1.5, timed: 1, untimed: 0, idle: 0 })
  assert.deepEqual(r.gpu.shade, { mean: null, p99: null, timed: 0, untimed: 1, idle: 0 })
})

await ok('a pair from an older frame is no time, though it reads forwards; nor is a slot never written (0)', () => {
  const f = recordFrame([PACE_GPU_GI, PACE_GPU_POST_FX, PACE_GPU_FROXEL])
  // GI's 6/7 hold the frame before's pair (an earlier time than this frame's slot 0); TAA's 8 was never written.
  paceClockWords(f, PACE_CLOCK_PHASE, clockWords({ ...pacePhase, 6: 400_000, 7: 900_000, 8: 0 }))
  assert.deepEqual(newest().gi, ['untimed', null])
  assert.deepEqual(newest().postFx, ['untimed', null])
  assert.deepEqual(newest().froxel, ['timed', 0.4])
})

await ok('the clock\'s own phases time only what they already stamp; a frame the clock skips stays untimed', () => {
  const words = clockWords({ 0: 50_000, 6: 100_000, 7: 2_100_000, 8: 3_000_000, 9: 3_400_000, 16: 4_000_000, 17: 4_250_000 })
  const f0 = recordFrame(ALL)
  paceClockWords(f0, 0, words)
  const s0 = newest()
  assert.deepEqual([s0.froxel, s0.postFx], [['timed', 0.25], ['timed', 0.4]], 'phase 0: froxel 16->17 and TAA 8->9')
  assert.deepEqual(s0.gi, ['untimed', null], 'phase 0\'s 6/7 are GTAO\'s, not GI\'s')
  const f1 = recordFrame(ALL)
  paceClockWords(f1, 1, words)
  assert.deepEqual(newest().gi, ['timed', 2], 'phase 1: GI 6->7')
  assert.deepEqual(newest().postFx, ['untimed', null])
  for (const phase of [2, 3]) {
    const f = recordFrame(ALL)
    paceClockWords(f, phase, words)
    assert.ok(Object.values(newest()).every(([st, ms]) => st === 'untimed' && ms === null), `phase ${phase} times no bucket whole`)
  }
  recordFrame(ALL) // the clock was busy: no words come
  assert.ok(Object.values(newest()).every(([st, ms]) => st === 'untimed' && ms === null))
  for (const phase of PACE_CLOCK_BUCKET_SLOTS) {
    for (const [b, e] of phase) if (b >= 0) assert.ok(b < 18 && e < 18 && b !== e, 'within the clock\'s 18 slots')
    for (const k of [PACE_GPU_VIS_TRACE, PACE_GPU_SHADE, PACE_GPU_RESTIR, PACE_GPU_ENV_PROBE, PACE_GPU_PIECES_HERO]) assert.deepEqual(phase[k], [-1, -1], 'never stamped: see PACE_CLOCK_BUCKET_SLOTS')
  }
})

await ok('late words land on their own frame\'s row; a pair that reads backwards stays untimed', () => {
  const fOld = recordFrame([PACE_GPU_FROXEL])
  const fNew = recordFrame([PACE_GPU_FROXEL])
  paceClockWords(fNew, PACE_CLOCK_PHASE, clockWords({ 0: 900_000, 16: 1_000_000, 17: 1_500_000 }))
  paceClockWords(fOld, PACE_CLOCK_PHASE, clockWords({ 0: 900_000, 16: 1_000_000, 17: 3_000_000 }))
  assert.deepEqual(paceDump(2).gpu.froxel.ms, [2, 0.5], 'each frame\'s own time, in its own row')
  const fBack = recordFrame([PACE_GPU_FROXEL])
  paceClockWords(fBack, PACE_CLOCK_PHASE, clockWords({ 0: 900_000, 16: 2_000_000, 17: 2_000_000 }))
  assert.deepEqual(newest().froxel, ['untimed', null])
})

await ok('words for a frame recorded before a reset, or wrapped out of the ring, are dropped', () => {
  const fog = clockWords({ 0: 900_000, 16: 1_000_000, 17: 2_000_000 })
  const before = recordFrame([PACE_GPU_FROXEL])
  paceReset()
  const after = recordFrame([PACE_GPU_FROXEL])
  assert.ok(after > before, 'serials go on across a reset')
  paceClockWords(before, PACE_CLOCK_PHASE, fog)
  assert.deepEqual(newest().froxel, ['untimed', null], 'the old frame\'s words did not land on the new row')
  assert.equal(paceStatus().clockLate, 1)
  const first = recordFrame([PACE_GPU_FROXEL])
  for (let i = 0; i < paceStatus().capacity; i++) recordFrame([PACE_GPU_FROXEL])
  paceClockWords(first, PACE_CLOCK_PHASE, fog)
  assert.equal(paceStatus().clockLate, 2)
  assert.equal(analysePace(paceDump()).gpu.froxel.timed, 0, 'nothing in the ring was timed by the wrapped frame\'s words')
  paceReset()
})

// ── 5: allocation, measured in a child with a large young generation ──
await ok('recording allocates 0 bytes a frame, and the positive control reads above 0 on the same counter', () => {
  const child = spawnSync(process.execPath, ['--expose-gc', '--min-semi-space-size=64', '--max-semi-space-size=64', fileURLToPath(import.meta.url), '--alloc-child'], { encoding: 'utf8', timeout: 120_000 })
  assert.equal(child.status, 0, child.stderr)
  const m = JSON.parse(child.stdout.trim().split('\n').pop())
  const perFrame = (k) => (m[k].x10 - m[k].x1) / m[k].extraFrames
  console.log(`  new-space growth over 32,400 more frames: empty ${m.empty.x10 - m.empty.x1} B, record ${m.record.x10 - m.record.x1} B (${perFrame('record').toFixed(2)} B a frame), positive control ${m.control.x10 - m.control.x1} B (${perFrame('control').toFixed(1)} B a frame)`)
  // The control allocates one object a frame: 16 bytes or more each, so over 32,400 frames it must read hundreds of KB.
  assert.ok(perFrame('control') >= 12, `the positive control read ${perFrame('control')} B a frame: the counter is blind, so 0 for the recorder proves nothing`)
  // One heap number a frame would be 12+ bytes x 32,400 = 388 KB; what is left is the harness's own few bytes.
  assert.ok(m.record.x10 - m.record.x1 < 4096, `recording grew new space by ${m.record.x10 - m.record.x1} B over 32,400 frames`)
  assert.equal(m.structuralWasOff, true, 'structural counters ran while ?pace=1 was off')
  assert.ok(m.structuralOff.x10 - m.structuralOff.x1 < 4096, `structural recording with ?pace=1 off grew new space by ${m.structuralOff.x10 - m.structuralOff.x1} B over 32,400 frames`)
  assert.ok(m.structuralFrames > 200_000, 'structural counters recorded all frames')
  assert.ok(m.frames > 300_000, 'the recorder ran')
  assert.equal(m.lastEvents, (1 << EVENT_NAMES.length) - 1, 'every event bit landed in the row')
  assert.equal(m.capacity, PACE_FRAMES_MAX, 'a ring asked for past the most is held to it')
})

// ── 6: structural smoothness counters, window reset, Studio extension, and verdict math ──
// Fakes of the browser's shapes: getters on the prototypes that own them (client* on Element, offset* on HTMLElement),
// values that depend on `this`, so a wrapper that lost its receiver would return the wrong thing.
class FakeElement {
  constructor(w) { this.w = w }
  getBoundingClientRect() { return { width: this.w } }
  get clientWidth() { return this.w + 1 }
  get clientHeight() { return this.w + 2 }
}
class FakeHTMLElement extends FakeElement {
  get offsetWidth() { return this.w * 2 }
  get offsetHeight() { return this.w * 3 }
}
class FakeStorage {
  constructor() { this.m = new Map() }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
}
const fakeScope = { Element: FakeElement, HTMLElement: FakeHTMLElement, Storage: FakeStorage, getComputedStyle(el) { return { width: `${el.w}px` } } }
const layoutBudgetMiss = /layoutReadsPerSec not counted: layout\/storage hooks not installed/
const storageBudgetMiss = /storageWritesPerSec not counted: layout\/storage hooks not installed/

await ok('unhooked, layout reads and storage writes read null (never 0), and a budget on them fails', () => {
  assert.equal(paceStatus().on, true, 'paceProbe.start ran in Node, where its install finds no DOM')
  resetStructuralWindow(1000)
  noteLayoutRead(7)
  noteStorageWrite(3)
  noteStructuralFrame(16.5)
  const snap = structuralSnapshot(3000)
  assert.equal(snap.hooked, false)
  assert.equal(snap.layoutReads, null)
  assert.equal(snap.storageWrites, null)
  assert.equal(snap.layoutReadsPerSec, null)
  assert.equal(snap.storageWritesPerSec, null)
  assert.equal(snap.frames, 1, 'the other counters still count')
  assert.ok(!('wasmCallsTotal' in snap) && !('wasmCallsPeakFrame' in snap), 'the Wasm call counters, which nothing fed, are gone')

  const both = analyseStructuralPace(snap, { maxLayoutReadsPerSec: 1000, maxStorageWritesPerSec: 1000 })
  assert.equal(both.ok, false, 'a generous budget on a counter nobody counts still fails')
  assert.equal(both.failures.length, 2)
  assert.match(both.failures[0], layoutBudgetMiss)
  assert.match(both.failures[0], /engine\.pace\.hook\(\)/, 'the message says what to do next')
  assert.match(both.failures[1], storageBudgetMiss)
  assert.equal(analyseStructuralPace(snap, { maxWindowStalls: 0, maxMoverStepMs: 8 }).ok, true, 'budgets that need no hooks pass unhooked')
})

await ok('a scope missing a target installs nothing that counts: hooked stays false and the missing are named', () => {
  class PartElement { getBoundingClientRect() { return { width: 1 } } }
  const r = installStructuralHooks({ Element: PartElement })
  assert.equal(r.hooked, false)
  assert.deepEqual(r.missing, ['getComputedStyle', 'offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight', 'Storage.setItem', 'Storage.removeItem'])
  assert.equal(structuralSnapshot().layoutReads, null)
})

await ok('installStructuralHooks wraps every layout and storage method: originals run with their receiver, each call counts once, twice installed is once', () => {
  const first = installStructuralHooks(fakeScope)
  assert.deepEqual(first, { hooked: true, installed: true, missing: [] })
  resetStructuralWindow(-1e6)
  const el = new FakeHTMLElement(10)
  assert.deepEqual(el.getBoundingClientRect(), { width: 10 })
  assert.deepEqual(fakeScope.getComputedStyle(el), { width: '10px' })
  assert.equal(el.offsetWidth, 20)
  assert.equal(el.offsetHeight, 30)
  assert.equal(el.clientWidth, 11)
  assert.equal(el.clientHeight, 12)
  const store = new FakeStorage()
  store.setItem('a', 1)
  store.setItem('b', 2)
  store.removeItem('a')
  assert.deepEqual([...store.m], [['b', '2']], 'the real Storage methods ran')
  let snap = structuralSnapshot()
  assert.equal(snap.hooked, true)
  assert.equal(snap.layoutReads, 6)
  assert.equal(snap.storageWrites, 3)

  // The same scope again, and a second scope sharing its prototypes: nothing is wrapped twice.
  assert.deepEqual(installStructuralHooks(fakeScope), { hooked: true, installed: false, missing: [] })
  assert.deepEqual(installStructuralHooks({ ...fakeScope }), { hooked: true, installed: false, missing: [] })
  void el.offsetWidth
  store.setItem('c', 3)
  snap = structuralSnapshot()
  assert.equal(snap.layoutReads, 7, 'one read counted once after a second install')
  assert.equal(snap.storageWrites, 4)

  // The window began long before the install: the rates count from the install, not from the window's start.
  const t = performance.now() + 1000
  const rated = structuralSnapshot(t)
  assert.ok(rated.windowMs > 1e6)
  assert.ok(rated.layoutReadsPerSec > 3 && rated.layoutReadsPerSec <= 7, `layoutReadsPerSec ${rated.layoutReadsPerSec} counts over the hooked span, not the ${rated.windowMs} ms window`)
  assert.equal(analyseStructuralPace(rated, { maxLayoutReadsPerSec: 2 }).ok, false, 'a hooked rate over budget fails')
  assert.equal(analyseStructuralPace(rated, { maxLayoutReadsPerSec: 100, maxStorageWritesPerSec: 100 }).ok, true, 'and under budget passes')
})

await ok('structural counters record, reset cleanly, and derive per-second rates after 100 ms', () => {
  assert.equal(paceStatus().on, true) // note: prior tests started paceProbe; test both off-semantics via reset and direct exports
  // Windows start after the hooks went in (real performance.now()), so the rates count over the whole window.
  const T = Math.ceil(performance.now()) + 10_000
  resetStructuralWindow(T + 1000)
  noteSyncCompile(false)
  noteSyncCompile(true)
  notePeakInFlightPostBoot(3)
  notePeakInFlightPostBoot(2)
  noteLayoutRead()
  noteLayoutRead(4)
  noteStorageWrite(2)
  noteStorageWrite()
  noteStructuralFrame(16.5)
  noteStructuralFrame(125.5)
  noteStructuralFrame(60, 50)
  noteMoverStep(2, 3.25)
  noteMoverStep(5, 11.5)
  noteMoverStep(3, 4.0)

  const shortWin = structuralSnapshot(T + 1050)
  assert.equal(shortWin.windowMs, 50)
  assert.equal(shortWin.layoutReadsPerSec, 0, 'rates stay 0 when windowMs < 100')
  assert.equal(shortWin.storageWritesPerSec, 0)

  const snap = structuralSnapshot(T + 3000)
  assert.deepEqual(snap, {
    windowMs: 2000,
    frames: 3,
    stalls: 2,
    worstGapMs: 125.5,
    syncCompiles: 2,
    syncCompilesAfterReady: 1,
    peakInFlightPostBoot: 3,
    hooked: true,
    layoutReads: 5,
    storageWrites: 3,
    moverStepsTotal: 10,
    moverStepsPeak: 5,
    moverStepMsPeak: 11.5,
    layoutReadsPerSec: 2.5,
    storageWritesPerSec: 1.5,
  })
  assert.equal(paceStatus().structural.frames, 3)

  const ext = paceExtension()
  const toolNames = ext.gameTools.map((t) => t.name)
  assert.ok(toolNames.includes('structural') && toolNames.includes('resetWindow'), 'paceExtension registers structural and resetWindow tools')
  const toolReset = ext.gameTools.find((t) => t.name === 'resetWindow')
  const toolStructural = ext.gameTools.find((t) => t.name === 'structural')
  assert.equal(toolStructural.run({}, {}).frames, 3)
  toolReset.run({}, {})
  assert.equal(structuralSnapshot().frames, 0)

  resetStructuralWindow(T + 5000)
  const cleared = structuralSnapshot(T + 5500)
  assert.equal(cleared.windowMs, 500)
  assert.equal(cleared.frames, 0)
  assert.equal(cleared.stalls, 0)
  assert.equal(cleared.worstGapMs, 0)
  assert.equal(cleared.syncCompiles, 0)
  assert.equal(cleared.syncCompilesAfterReady, 0)
  assert.equal(cleared.peakInFlightPostBoot, 0)
  assert.equal(cleared.layoutReads, 0)
  assert.equal(cleared.storageWrites, 0)
  assert.equal(cleared.hooked, true, 'a window reset keeps the hooks')
  assert.equal(cleared.moverStepsTotal, 0)
  assert.equal(cleared.moverStepsPeak, 0)
  assert.equal(cleared.moverStepMsPeak, 0)
})

await ok('analyseStructuralPace passes clean snapshots and fails with clear messages on each breached budget', () => {
  const clean = {
    windowMs: 4000,
    frames: 240,
    stalls: 0,
    worstGapMs: 18.2,
    syncCompiles: 12,
    syncCompilesAfterReady: 0,
    peakInFlightPostBoot: 2,
    hooked: true,
    layoutReads: 4,
    storageWrites: 2,
    moverStepsTotal: 480,
    moverStepsPeak: 2,
    moverStepMsPeak: 4.5,
    layoutReadsPerSec: 1,
    storageWritesPerSec: 0.5,
  }
  const okVerdict = analyseStructuralPace(clean, {
    maxSyncCompilesAfterReady: 0,
    maxInFlightPostBoot: 2,
    maxLayoutReadsPerSec: 2,
    maxStorageWritesPerSec: 1,
    maxMoverStepMs: 8,
    maxMoverStepsPeak: 3,
    maxWindowStalls: 0,
    maxWindowWorstGapMs: 33,
  })
  assert.equal(okVerdict.ok, true)
  assert.deepEqual(okVerdict.failures, [])

  const dirty = {
    windowMs: 2000,
    frames: 60,
    stalls: 2,
    worstGapMs: 145,
    syncCompiles: 14,
    syncCompilesAfterReady: 3,
    peakInFlightPostBoot: 5,
    hooked: true,
    layoutReads: 40,
    storageWrites: 30,
    moverStepsTotal: 300,
    moverStepsPeak: 8,
    moverStepMsPeak: 19.5,
    layoutReadsPerSec: 20,
    storageWritesPerSec: 15,
  }
  const checks = [
    ['maxSyncCompilesAfterReady', 0, /syncCompilesAfterReady 3 exceeded 0/],
    ['maxInFlightPostBoot', 2, /peakInFlightPostBoot 5 exceeded 2/],
    ['maxLayoutReadsPerSec', 5, /layoutReadsPerSec 20 exceeded 5/],
    ['maxStorageWritesPerSec', 5, /storageWritesPerSec 15 exceeded 5/],
    ['maxMoverStepMs', 10, /moverStepMsPeak 19\.5 exceeded 10/],
    ['maxMoverStepsPeak', 5, /moverStepsPeak 8 exceeded 5/],
    ['maxWindowStalls', 0, /window stalls 2 exceeded 0/],
    ['maxWindowWorstGapMs', 50, /window worstGapMs 145 exceeded 50/],
  ]
  for (const [key, val, pat] of checks) {
    const v = analyseStructuralPace(dirty, { [key]: val })
    assert.equal(v.ok, false, `${key} should fail`)
    assert.equal(v.failures.length, 1)
    assert.match(v.failures[0], pat)
  }
})

console.log(`frame-pace: ok (${n} checks)`)
process.exit(0)

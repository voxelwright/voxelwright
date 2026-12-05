// The frame-pace microscope (#704, page/pace-probe.ts): its math, its GPU bookkeeping and its cost, with no browser.
//
//   1. Off, every hook gives back what it was handed and records nothing.
//   2. The judge (`analysePace`) on synthetic frames, exactly: lockPct, sawtoothP95, hitches at 1.5x and 2.5x, per-bucket
//      mean and p99, and which bucket of which frame is blamed for each late interval, with its events and place.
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
//
//   node engine/test/frame-pace.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { getHeapSpaceStatistics } from 'node:v8'
import { fileURLToPath } from 'node:url'

const probe = await import('../page/pace-probe.ts')
const { analysePace, percentile, createPaceRing, dumpPaceRing, paceProbe, paceRan, mark, paceDump, paceStatus, paceReset, paceClockWords, PACE_SCHEMA, CPU_BUCKETS, GPU_BUCKETS,
  PACE_GPU_VIS_TRACE, PACE_GPU_SHADE, PACE_GPU_GI, PACE_GPU_RESTIR, PACE_GPU_FROXEL, PACE_GPU_ENV_PROBE, PACE_GPU_PIECES_HERO, PACE_GPU_POST_FX,
  PACE_CLOCK_PHASE, PACE_CLOCK_BUCKET_SLOTS, PACE_FRAMES_MAX, TILE_SWAP, SHADER_COMPILE, BODY_SPAWN, ENV_PROBE_WARMUP,
  BREAKER_SMASH, CHECKPOINT_BURST, HUD_REFLOW, EVENT_NAMES } = probe

// ── 5 (child): the allocation measurement ──
if (process.argv.includes('--alloc-child')) {
  const newSpace = () => { for (const s of getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size; return NaN }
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
    mark(TILE_SWAP); mark(ENV_PROBE_WARMUP); mark(BREAKER_SMASH); mark(BODY_SPAWN); mark(SHADER_COMPILE); mark(CHECKPOINT_BURST); mark(HUD_REFLOW)
    paceRan(PACE_GPU_SHADE)
    sink[0] = paceProbe.frame()
    paceProbe.frameEnd(laps, frame)
  }
  const control = (i) => { record(i); sink[i & 7] = { at: i } }
  const empty = () => {}
  const run = (fn, n) => { globalThis.gc(); const a = newSpace(); for (let i = 0; i < n; i++) fn(i); return newSpace() - a }
  const out = {}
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

await ok('lock, sawtooth and hitches are exact', () => {
  assert.equal(report.targetMs, 20)
  assert.equal(report.targetFrom, 'pacer lock')
  assert.equal(report.frames, 10)
  assert.equal(report.discontinuities, 1, 'the 2 s interval is a discontinuity, not a hitch')
  assert.equal(report.intervals, 8)
  assert.equal(report.lockPct, 75, '6 of 8 intervals within 1.5 ms of 20')
  // |dt[i] - dt[i-1]| over consecutive valid intervals: 0, 1, 2, 1, 40, 40, 11 -> nearest-rank p95 of 7 is the 7th
  assert.equal(report.sawtoothP95, 40)
  assert.equal(report.hitches15x, 2, '60 and 31 are over 30')
  assert.equal(report.hitches25x, 1, 'only 60 is over 50')
  assert.deepEqual(report.presentDt, { mean: 26.375, p50: 20, p95: 60, p99: 60, max: 60 })
  assert.deepEqual(report.standard, { lockPct: false, sawtoothP95: false, hitches25x: false })
})

await ok('per-bucket mean and p99 skip what was not timed', () => {
  assert.deepEqual(report.cpu.streetAiMs, { mean: 4.4, p99: 35, frames: 10 })
  assert.deepEqual(report.gpu.shade, { mean: 3.111, p99: 12, timed: 9, untimed: 0, idle: 1 })
  assert.deepEqual(report.gpu.envProbe, { mean: null, p99: null, timed: 0, untimed: 0, idle: 10 })
  assert.deepEqual(report.gpu.restir, { mean: null, p99: null, timed: 0, untimed: 10, idle: 0 }, 'untimed is counted, never averaged as 0')
})

await ok('each late interval blames the previous frame\'s largest excess, with its events and place', () => {
  assert.equal(report.topHitches.length, 2)
  const [worst, next] = report.topHitches
  assert.deepEqual(worst, {
    frame: 6, presentDtMs: 60, targetMs: 20, overMs: 40, ratio: 3,
    blame: { bucket: 'streetAiMs', kind: 'cpu', frame: 'previous', ms: 35, baselineMs: 1, excessMs: 34 },
    contributors: [{ bucket: 'streetAiMs', kind: 'cpu', frame: 'previous', ms: 35, baselineMs: 1, excessMs: 34 }],
    events: ['TILE_SWAP', 'SHADER_COMPILE'],
    at: [50, 5, -5],
  })
  assert.equal(next.frame, 8)
  assert.equal(next.ratio, 1.55)
  assert.deepEqual(next.blame, { bucket: 'shade', kind: 'gpu', frame: 'previous', ms: 12, baselineMs: 2, excessMs: 10 })
  assert.deepEqual(next.contributors.map((c) => [c.bucket, c.excessMs]), [['shade', 10], ['gapMs', 4]])
  assert.deepEqual(next.events, [])
  assert.deepEqual(next.at, [70, 5, -7])
})

await ok('with no lock the target is the display\'s interval, and a steady run meets every standard', () => {
  const steady = synthetic([null, 16.7, 16.6, 16.7, 16.6, 16.7], (d) => { d.targetMs.fill(0); d.meta.displayHz = 60 })
  const r = analysePace(steady)
  assert.equal(r.targetFrom, 'display 60 Hz')
  assert.equal(r.targetMs, 16.667)
  assert.equal(r.lockPct, 100)
  assert.equal(r.hitches15x, 0)
  assert.deepEqual(r.standard, { lockPct: true, sawtoothP95: true, hitches25x: true })
  assert.equal(r.topHitches.length, 0)
  assert.equal(analysePace(steady, { targetMs: 33.333 }).lockPct, 0, 'a given target wins')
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
  assert.ok(m.frames > 300_000, 'the recorder ran')
  assert.equal(m.lastEvents, (1 << EVENT_NAMES.length) - 1, 'every event bit landed in the row')
  assert.equal(m.capacity, PACE_FRAMES_MAX, 'a ring asked for past the most is held to it')
})

console.log(`frame-pace: ok (${n} checks)`)
process.exit(0)

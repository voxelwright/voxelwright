// The stream probe (#704, page/stream-probe.ts): its ring and its judge, with no browser.
//
//   1. Off, every hook records nothing.
//   2. An interval's work (rAF ticks, the longest hole and lateness, sectors taken, far tiles uploaded, columns asked,
//      boxes moved) lands on the row of the drawn frame that closes it, and the next interval starts from nothing.
//   3. The queue's answer lands on its own frame's row, never on a row reused since.
//   4. The ring keeps the newest frames and dumps them oldest first.
//   5. The judge (`analyseStream`) on synthetic intervals: each late frame is put in one class by what its interval
//      shows (a late callback with the sectors' handler time, with the far uploads', with a script the browser named,
//      with a fall in the heap; no refresh offered, behind a slow GPU queue or not; the frame before's own work;
//      refreshes offered and let go by), and the late rates with and without stream work are counted apart.
//   8. The page's own handlers (#704): each one's longest hold in an interval lands on its row, the judge names a late
//      frame by the one that held the thread (and by the mover's part that held it most), and `stallsOver` lists every
//      hold over a budget by who.
//
//   node engine/test/stream-probe.mjs
import assert from 'node:assert/strict'

const { streamProbe, streamOn, streamTake, streamFar, streamAsk, streamMoved, streamUpdate, streamAhead, streamDump, streamStatus, streamReset, createStreamRing, dumpStreamRing, analyseStream, stallsOver, streamHeld, HELD, HELD_BY, STREAM_SCHEMA } = await import('../page/stream-probe.ts')

let n = 0
const ok = async (name, fn) => { await fn(); console.log(`ok ${++n} ${name}`) }
const queueOf = () => { const q = { resolve: [], onSubmittedWorkDone() { return new Promise((r) => q.resolve.push(r)) } }; return q }
const tick = () => new Promise((r) => setImmediate(r))

await ok('off, every hook records nothing', () => {
  assert.equal(streamOn(), false)
  streamProbe.raf(10); streamTake(5, 100, 1, 1, 30); streamFar(2, 4000); streamAsk(); streamMoved(2)
  streamProbe.frameStart(10, { wanted: 3, flying: 2 }); streamProbe.frameEnd(null, [0, 0, 0], 0)
  assert.deepEqual(streamStatus().frames, 0)
  assert.equal(streamDump().frames, 0)
})

streamProbe.start({ on: true, frames: 8 })

await ok('an interval\'s work lands on the row of the frame that closes it', () => {
  assert.equal(streamOn(), true)
  const t = performance.now()
  // Frame A opens the run.
  streamProbe.raf(t); streamProbe.frameStart(t, { wanted: 0, flying: 0 }); streamProbe.frameEnd(null, [5000, 20, 6000], 2)
  // The interval before frame B: sectors and a far tile taken, three refreshes let go by, one of them 30 ms after the
  // last and another answered 12 ms or more late.
  streamTake(4.5, 1000, 1, 2, 20); streamTake(1.5, 500, 0, 0, 12.5); streamFar(2.25, 40_000); streamUpdate(0.5, 2, 40, 1, 3, 35); streamAhead(38.4, 96); streamAsk(); streamAsk(); streamMoved(0); streamMoved(3)
  streamProbe.raf(t + 6); streamProbe.raf(t + 36)
  streamProbe.raf(performance.now() - 12)
  const b = performance.now()
  streamProbe.raf(b); streamProbe.frameStart(b, { wanted: 7, flying: 4 }); streamProbe.frameEnd(null, [5010, 20, 6000], 0)
  // The interval before frame C: nothing.
  streamProbe.raf(b + 6); streamProbe.frameStart(b + 6, { wanted: 0, flying: 0 }); streamProbe.frameEnd(null, [5020, 20, 6000], 0)
  const d = streamDump()
  assert.equal(d.schema, STREAM_SCHEMA)
  assert.equal(d.frames, 3)
  assert.deepEqual([d.takes[1], d.takeWords[1], d.evicts[1], d.takeFlushes[1], d.farTiles[1], d.farBytes[1], d.asks[1], d.moved[1], d.wanted[1], d.flying[1]], [2, 1500, 1, 2, 1, 40_000, 2, 0b1001, 7, 4])
  assert.equal(d.takeMs[1], 6); assert.equal(d.farMs[1], 2.25); assert.equal(d.makeMs[1], 32.5)
  assert.deepEqual([d.update.move[1], d.update.plan[1], d.update.send[1], d.update.flush[1], d.update.reach[1], d.update.tidy[1]], [0.5, 2, 40, 1, 3, 35])
  assert.equal(d.update.send[2], 0)
  assert.deepEqual(d.aheadM[1].map((v) => Math.round(v * 10) / 10), [38.4, 96]); assert.deepEqual(d.aheadM[2], [null, null], 'standing, nothing is said of ahead')
  assert.equal(d.rafTicks[1], 4, 'three refreshes let go by and the one drawn')
  assert.ok(d.rafHoleMs[1] >= 30, `the longest hole is the 30 ms one or the late one (${d.rafHoleMs[1]})`)
  assert.ok(d.rafLateMs[1] >= 12 && d.rafLateMs[1] < 40, `the latest callback ran 12 ms after its timestamp (${d.rafLateMs[1]})`)
  assert.deepEqual([d.takes[2], d.farTiles[2], d.asks[2], d.moved[2], d.rafTicks[2], d.takeMs[2]], [0, 0, 0, 0, 1, 0], 'the next interval starts from nothing')
  assert.equal(d.sunTiles[0], 2)
  assert.deepEqual(d.eye[1], [501, 2, 600], 'the eye in metres')
})

await ok('the queue\'s answer lands on its own frame\'s row, never on a row reused since', async () => {
  streamReset()
  assert.equal(streamDump().frames, 0)
  const q = queueOf()
  for (let i = 0; i < 3; i++) { streamProbe.raf(100 + i * 33); streamProbe.frameStart(100 + i * 33, { wanted: 0, flying: 0 }); streamProbe.frameEnd(q, [0, 0, 0], 0) }
  q.resolve[1](); await tick()
  let d = streamDump()
  assert.equal(d.gpuDoneMs[0], null); assert.ok(d.gpuDoneMs[1] !== null && d.gpuDoneMs[1] >= 0); assert.equal(d.gpuDoneMs[2], null)
  // Frame 0's answer comes after its row was given to another frame (the ring of 8 wrapped): dropped.
  for (let i = 3; i < 9; i++) { streamProbe.raf(100 + i * 33); streamProbe.frameStart(100 + i * 33, { wanted: 0, flying: 0 }); streamProbe.frameEnd(null, [0, 0, 0], 0) }
  q.resolve[0](); await tick()
  d = streamDump()
  assert.equal(d.frames, 8)
  assert.equal(d.gpuDoneMs[7], null, 'the row that reused frame 0\'s place has no time of its own')
  assert.ok(d.gpuDoneMs[0] !== null, 'the oldest row held is frame 1, which was answered')
})

await ok('the ring keeps the newest frames and dumps them oldest first', () => {
  const r = createStreamRing(4)
  for (let i = 0; i < 6; i++) { const at = r.count % r.size; r.count++; r.takes[at] = i; r.rafDtMs[at] = 33; r.serial[at] = i + 1 }
  const d = dumpStreamRing(r)
  assert.deepEqual(d.takes, [2, 3, 4, 5])
})

/** A synthetic dump: `rows` are partial rows over a quiet 33.3 ms frame on a 60 Hz screen. */
const dumpOf = (rows, long = []) => {
  const d = { schema: STREAM_SCHEMA, meta: {}, frames: rows.length, startMs: [], rafDtMs: [], rafTicks: [], rafHoleMs: [], rafLateMs: [], gpuDoneMs: [], takeMs: [], takes: [], takeWords: [], evicts: [], takeFlushes: [], makeMs: [], update: { move: [], plan: [], send: [], flush: [], reach: [], tidy: [] }, farMs: [], farTiles: [], farBytes: [], asks: [], moved: [], sunTiles: [], wanted: [], flying: [], heapMB: [], eye: [], long }
  let t = 0
  for (const row of rows) {
    const q = { rafDtMs: 33.3, rafTicks: 2, rafHoleMs: 16.7, rafLateMs: 0.3, gpuDoneMs: 9, takeMs: 0, takes: 0, takeWords: 0, evicts: 0, takeFlushes: 0, makeMs: 0, farMs: 0, farTiles: 0, farBytes: 0, asks: 0, moved: 0, sunTiles: 0, wanted: 0, flying: 0, heapMB: 300, eye: [0, 0, 0], ...row }
    t += q.rafDtMs
    d.startMs.push(t)
    const up = { move: 0, plan: 0, send: 0, flush: 0, reach: 0, tidy: 0, ...(q.update ?? {}) }
    for (const k of Object.keys(up)) d.update[k].push(up[k])
    for (const k of Object.keys(q)) if (k !== 'update') d[k].push(q[k])
  }
  return d
}
const quiet = (k) => Array.from({ length: k }, () => ({}))

await ok('the judge puts each late frame in one class by what its interval shows', () => {
  const rows = [
    ...quiet(20),
    { rafDtMs: 100, rafHoleMs: 83, rafLateMs: 62, takeMs: 55, takes: 9, takeWords: 600_000, makeMs: 450 }, // 20: sectors held the thread
    ...quiet(3),
    { rafDtMs: 83.3, rafHoleMs: 66, rafLateMs: 45, farMs: 40, farTiles: 3, farBytes: 2_000_000, takeMs: 2, takes: 1 }, // 24: far uploads did
    ...quiet(3),
    { rafDtMs: 100, rafHoleMs: 83, rafLateMs: 60 }, // 28: a script the browser named
    ...quiet(3),
    { rafDtMs: 100, rafHoleMs: 83, rafLateMs: 60, heapMB: 250 }, // 32: the heap fell 50 MB
    ...quiet(3),
    { rafDtMs: 100, rafHoleMs: 83, rafLateMs: 0.4 }, // 36: no refresh offered, the frame before 80 ms on the GPU
    ...quiet(3),
    { rafDtMs: 100, rafHoleMs: 83, rafLateMs: 0.4 }, // 40: no refresh offered, the GPU on time
    ...quiet(3),
    { rafDtMs: 66.7, rafTicks: 4, rafHoleMs: 16.7, rafLateMs: 0.5 }, // 44: refreshes offered and let go by
    ...quiet(3),
    { rafDtMs: 66.7, rafTicks: 2, rafHoleMs: 50, rafLateMs: 33, update: { send: 30, tidy: 26 } }, // 48: the frame before ran 40 ms of its own work, 30 of it sending asks (26 merging edits)
    ...quiet(3),
    { rafDtMs: 100, rafHoleMs: 83, rafLateMs: 60 }, // 52: nothing measured
    ...quiet(3),
  ]
  rows[35] = { gpuDoneMs: 80 }
  // (Row 39, before the other frame with no refresh, was done in the run's ordinary 9 ms.)
  const d = dumpOf(rows, [{ kind: 'loaf', startMs: 0, ms: 0 }])
  // The long animation frame the browser reported inside the interval that closes at row 28.
  d.long = [{ kind: 'loaf', startMs: d.startMs[27] + 5, ms: 70, blockingMs: 20, beforeRenderMs: 62, scripts: [{ invoker: 'Worker.onmessage', source: 'mover.js take', ms: 58 }] }]
  const work = rows.map(() => 8)
  work[47] = 40
  const r = analyseStream(d, { targetMs: 33.3, periodMs: 16.7, workMs: work, top: 99 })
  const by = Object.fromEntries(r.lates.map((l) => [l.frame, `${l.class}: ${l.by}`]))
  assert.deepEqual(by, {
    20: 'main-thread: sectors', 24: 'main-thread: far', 28: 'main-thread: Worker.onmessage mover.js take', 32: 'main-thread: gc?',
    36: 'no-refresh: gpu-queue', 40: 'no-refresh: compositor', 44: 'pacer: refreshes let go by', 48: 'frame-work: world.update send (tidy)', 52: 'main-thread: unknown',
  })
  assert.equal(r.late, 9); assert.equal(r.late25, 7)
  assert.deepEqual(r.classes, { 'main-thread': 5, 'no-refresh': 2, pacer: 1, 'frame-work': 1 })
  // Two late intervals had stream work in them, seven had none: the rates are counted apart.
  assert.deepEqual([r.lateWithStream.intervals, r.lateWithStream.late, r.lateWithoutStream.late], [2, 2, 7])
  assert.equal(r.stream.takes, 10); assert.equal(r.stream.farTiles, 3)
  // 450 ms of making over the run's 2.3 s: a fifth of one maker kept busy.
  assert.equal(r.stream.makeMs, 450); assert.equal(r.stream.makersBusy, Math.round((450 / (r.seconds * 1000)) * 100) / 100)
  assert.equal(r.stream.uploadKBMax, Math.round((600_000 * 4) / 1024))
  assert.equal(r.heapMB.drops8MB, 1)
  assert.deepEqual(r.gpuDoneBeforeLate, { frames: 9, p50: 9 })
  assert.equal(r.lates.find((l) => l.frame === 48).update, 'send (tidy) 30'); assert.equal(r.stream.update.send.max, 30)
  // The interval at row 20 kept 4.5 makers busy (450 ms made in 100 ms) and was late; the rest kept none.
  assert.deepEqual(r.lateByMakers.map((b) => [b.makers, b.intervals, b.late]), [['0', rows.length - 2, 8], ['under 1', 0, 0], ['1 to 3', 0, 0], ['3 or more', 1, 1]])
  assert.equal(r.lates[0].dtMs, 100)
})

await ok('late frames are counted by how fast the eye was going', () => {
  // 3 s standing, then 3 s at 30 m/s (1 m a frame at 30 fps); one late frame in each stretch.
  const rows = []
  for (let i = 0; i < 180; i++) rows.push({ eye: [0, 0, i < 90 ? 0 : i - 90], ...(i === 45 || i === 150 ? { rafDtMs: 100, rafHoleMs: 83 } : {}) })
  const r = analyseStream(dumpOf(rows), { targetMs: 33.3, periodMs: 16.7 })
  const by = Object.fromEntries(r.lateBySpeed.map((b) => [b.mps, [b.intervals > 0, b.late]]))
  assert.deepEqual(by['under 1'], [true, 1]); assert.deepEqual(by['20 to 40'], [true, 1]); assert.deepEqual(by['40 or more'], [false, 0])
  assert.equal(r.lateBySpeed.reduce((a, b) => a + b.late, 0), 2)
})

await ok('with no target given the judge takes the median interval, and a quiet run has no late frame', () => {
  const r = analyseStream(dumpOf(quiet(50)))
  assert.equal(r.targetMs, 33.3); assert.equal(r.late, 0); assert.deepEqual(r.by, {})
  assert.equal(r.lateWithStream.pct, null)
})

await ok('the page\'s own handlers: their holds land on the row, name a late frame, and are listed over a budget', () => {
  // Through the live ring: two holds of the mover in one interval keep the longer; the next interval starts empty.
  streamReset()
  const t = performance.now()
  streamProbe.raf(t); streamProbe.frameStart(t, { wanted: 0, flying: 0 }); streamProbe.frameEnd(null, [0, 0, 0], 0)
  streamHeld(HELD.mover, 3); streamHeld(HELD.mover, 96.5); streamHeld(HELD['mover living'], 90); streamHeld(HELD['bay take'], 12)
  streamProbe.raf(t + 33); streamProbe.frameStart(t + 33, { wanted: 0, flying: 0 }); streamProbe.frameEnd(null, [0, 0, 0], 0)
  streamProbe.raf(t + 66); streamProbe.frameStart(t + 66, { wanted: 0, flying: 0 }); streamProbe.frameEnd(null, [0, 0, 0], 0)
  const live = streamDump()
  assert.deepEqual([live.held.mover, live.held['mover living'], live.held['bay take']], [[0, 96.5, 0], [0, 90, 0], [0, 12, 0]])
  // The judge on synthetic intervals.
  const rows = [...quiet(20), { rafDtMs: 133, rafHoleMs: 116, rafLateMs: 100 }, ...quiet(3), { rafDtMs: 66.7, rafHoleMs: 50, rafLateMs: 33 }, ...quiet(3)]
  const d = dumpOf(rows)
  d.held = Object.fromEntries(HELD_BY.map((k) => [k, rows.map(() => 0)]))
  d.held.mover[20] = 98; d.held['mover edits'][20] = 3; d.held['mover living'][20] = 91
  d.held['bay take'][24] = 36
  d.held.smoother[10] = 9
  d.update.send[5] = 7; d.update.flush[5] = 2
  const r = analyseStream(d, { targetMs: 33.3, periodMs: 16.7 })
  const by = Object.fromEntries(r.lates.map((l) => [l.frame, l.by]))
  assert.deepEqual(by, { 20: 'mover (living)', 24: 'bay take' })
  assert.equal(r.lates.find((l) => l.frame === 20).held, 'mover (living) 98')
  assert.deepEqual(r.stream.held.mover, { p99: r.stream.held.mover.p99, max: 98, over8: 1 })
  // Over 8 ms: the mover, the tile take, the smoother and World.update (its parts summed); the mover's parts are inside the mover.
  const st = stallsOver(d, 8).map((x) => `${x.frame} ${x.by} ${x.ms}`)
  assert.deepEqual(st, ['5 world.update 9', '10 smoother 9', '20 mover 98', '24 bay take 36'])
})

console.log(`stream-probe: ok (${n} checks)`)

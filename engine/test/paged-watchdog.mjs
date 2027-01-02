// #1658/#1924: the page never waits for ever on the paged world worker. A turn
// that could not be posted, a worker that goes silent and a survey that never
// comes each open the world again from its committed log, cancel (never
// replay) the player's rockets nobody answered, carry every other unanswered
// write (it already happened elsewhere) to the new worker in order, and say
// so; a hidden page's time is not counted against the worker. Real worker
// thread and Wasm core, no GPU.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Worker as Thread } from 'node:worker_threads'
import { setTimeout as wait } from 'node:timers/promises'
import { rows } from '../page/edits.ts'
import { BrickPages } from '../page/paged-bricks.ts'
import { World } from '../page/world.ts'

const MiB = 1 << 20
const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))

const entry = `
  import { parentPort, workerData } from 'node:worker_threads'
  globalThis.location = new URL(workerData)
  globalThis.self = new EventTarget()
  self.postMessage = (data, options) => parentPort.postMessage(data, options?.transfer)
  await import(workerData)
  parentPort.on('message', data => self.dispatchEvent(new MessageEvent('message', { data })))
`
globalThis.Worker = class {
  constructor(url) {
    this.thread = new Thread(new URL('data:text/javascript,' + encodeURIComponent(entry)), { workerData: url.href })
    this.thread.on('message', data => this.onmessage?.({ data }))
    this.thread.on('error', error => this.onerror?.(error))
  }
  postMessage(data, transfer) { this.thread.postMessage(data, transfer) }
  terminate() { this.terminated = true; void this.thread.terminate() }
}

function setup() {
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 }
  const device = {
    createBuffer: d => ({ ...d, destroy() {} }),
    queue: { submit() {}, writeBuffer() {} },
    createCommandEncoder: () => ({ copyBufferToBuffer() {}, finish() {} }),
  }
  const world = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: MiB, workers: 0, pagedCore: module })
  world.update([32, 550, 32])
  const events = []
  world.onPagedEvent = e => events.push(e)
  return { world, events }
}

async function drain(world, until = performance.now() + 10000) {
  for (;;) {
    world.flush()
    if (!world.paged.stats.pending) return
    if (performance.now() > until) assert.fail('Worker did not settle ' + JSON.stringify(world.paged.health))
    await wait(2)
  }
}

const paint = (kind, x = 31) => rows([x, x + 1, 550, 31, kind], [x, 550, 31, x + 1, 551, 32])
/** A local rocket's hooks: count its answer and its cancellation, as the mover's `waiting` would. */
function rocket() {
  const seen = { received: 0, cancelled: 0 }
  return { seen, hooks: { request: {}, fleeting: true, receive() { seen.received++ }, cancel() { seen.cancelled++ } } }
}
/** A write that already happened elsewhere (a shared world's echo, the mover's solver): it must not be lost. */
function echo(request = {}) {
  const seen = { received: 0, cancelled: 0, impact: false, far: 0 }
  return { seen, hooks: { request, receive(reply) { seen.received++; seen.impact ||= !!reply.impact; seen.far += reply.far.length }, cancel() { seen.cancelled++ } } }
}

const saved = { watchdog: BrickPages.watchdogMs, open: BrickPages.openWatchdogMs, gap: BrickPages.flushGapMs, stall: BrickPages.stallMs }
const restore = () => {
  BrickPages.watchdogMs = saved.watchdog
  BrickPages.openWatchdogMs = saved.open
  BrickPages.flushGapMs = saved.gap
  BrickPages.stallMs = saved.stall
}

test('a turn that cannot be posted opens the world again instead of waiting for a reply that never comes', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn
  console.warn = () => {}
  try {
    await drain(world)
    const first = rocket()
    world.edit(paint(0x5518), first.hooks)
    await drain(world)
    assert.equal(first.seen.received, 1)
    const lost = world.paged
    lost.worker.postMessage = () => { throw new DOMException('An ArrayBuffer is detached and could not be cloned.', 'DataCloneError') }
    const second = rocket()
    world.edit(paint(0x6603), second.hooks)
    for (let i = 0; i < 3; i++) world.flush()
    assert.notEqual(world.paged, lost, 'the world kept a writer that could not be told anything')
    assert.ok(lost.closed)
    assert.deepEqual(second.seen, { received: 0, cancelled: 1 })
    assert.deepEqual(events.map(e => e.kind), ['reopened'])
    assert.match(events[0].reason, /could not be sent/)
    assert.equal(world.pagedRecovered, 1)
    await drain(world)
    // Only the committed write is replayed; the cancelled one never lands.
    assert.equal(world.done().length, 1)
    assert.equal(world.paged.stats.lastAckIntent, 1)
  } finally { console.warn = warn; world.destroy() }
})

test('a worker that goes silent is replaced after the watchdog, and its unanswered writes are cancelled, not replayed', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn
  console.warn = () => {}
  BrickPages.watchdogMs = 300
  try {
    await drain(world)
    const committed = rocket()
    world.edit(paint(0x5518), committed.hooks)
    await drain(world)
    const lost = world.paged
    // The worker hears nothing more and answers nothing, without an error.
    lost.worker.postMessage = () => {}
    const unanswered = [rocket(), rocket(), rocket()]
    for (const r of unanswered) world.edit(paint(0x6603), r.hooks)
    const begun = performance.now()
    while (world.paged === lost && performance.now() - begun < 5000) { world.flush(); await wait(10) }
    assert.notEqual(world.paged, lost, 'a silent paged worker was waited on for ever')
    assert.ok(performance.now() - begun >= 300)
    assert.deepEqual(unanswered.map(r => r.seen), unanswered.map(() => ({ received: 0, cancelled: 1 })))
    assert.equal(events[0].kind, 'reopened')
    assert.match(events[0].reason, /went silent/)
    await drain(world)
    assert.equal(world.done().length, 1)
    assert.equal(world.paged.stats.lastAckIntent, 1)
    assert.equal(world.paged.health.stagedEdits, 0)
  } finally { restore(); console.warn = warn; world.destroy() }
})

test('a hidden page does not count against the worker: only flushes a frame apart add up', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  BrickPages.watchdogMs = 400
  BrickPages.flushGapMs = 50
  try {
    await drain(world)
    const lost = world.paged
    lost.worker.postMessage = () => {}
    world.edit(paint(0x5518), rocket().hooks)
    world.flush()
    // Two flushes a long time apart, as around a page that was hidden.
    await wait(600)
    world.flush()
    await wait(10)
    world.flush()
    assert.equal(world.paged, lost)
    assert.ok(lost.health.busy)
    assert.ok(lost.health.busyMs <= 100, `counted ${lost.health.busyMs} ms of a hidden page`)
    assert.deepEqual(events, [])
  } finally { restore(); world.destroy() }
})

test('phone edits survive a survey arriving on the first tile retry (#3252)', { timeout: 5000 }, async () => {
  // Keep real worker dispatch, residency, and Wasm. The first tile attempt times out at 12 s,
  // the next starts 1 s later. Advance only the worker clock, then deliver the empty tile.
  const phone = entry + `
    const { mock } = await import('node:test')
    mock.timers.enable({ apis: ['setTimeout'] })
    const tiles = {
      postMessage({ id }) {
        mock.timers.tick(13_000)
        setImmediate(() => tiles.onmessage({ data: { id, body: null } }))
      },
    }
    self.dispatchEvent(new MessageEvent('message', { data: { tiles } }))
  `
  const worker = new Thread(new URL('data:text/javascript,' + encodeURIComponent(phone)), {
    workerData: new URL('../page/paged-worker.ts?bay=1&tier=phone', import.meta.url).href,
  })
  try {
    const turn = data => new Promise((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.postMessage({ type: 'paged', commands: [], budget: 0, ...data })
    })
    const edit = rows([516467, 516468, 860, 664023, 0x5518], [516467, 860, 664023, 516468, 861, 664024])
    const first = await turn({ open: { module, words: 4 * MiB, levels: 1, podium: false },
      commands: [{ type: 'edit', intent: 1, group: 0, edit }] })
    assert.equal(first.error, undefined)
    const done = first.remaining ? await turn({}) : first
    assert.equal(done.error, undefined)
    assert.deepEqual(done.reactions.map(r => r.intent), [1])
  } finally { await worker.terminate() }
})

test('a survey that never comes opens the world again rather than leaving it empty for good', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn
  console.warn = () => {}
  try {
    await drain(world)
    const lost = world.paged
    const r = rocket()
    world.edit(paint(0x5518), r.hooks)
    // The worker's own failure (as `need` past its 8 s) reaches the page as an error.
    lost.worker.onmessage({ data: { error: 'Error: Missing survey for paged edit 1' } })
    world.flush()
    assert.ok(lost.closed)
    assert.ok(world.paged && !world.paged.closed, 'the paged world was left closed')
    assert.deepEqual(r.seen, { received: 0, cancelled: 1 })
    assert.equal(events[0]?.kind, 'reopened')
    assert.equal(world.stats.crashed, 1)
    await drain(world)
  } finally { console.warn = warn; world.destroy() }
})

test('a world that keeps failing halts after three recoveries in two minutes', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn, error = console.error
  console.warn = console.error = () => {}
  try {
    await drain(world)
    for (let i = 0; i < 4; i++) {
      const pages = world.paged
      pages.worker.onmessage({ data: { error: 'Error: deterministic fault ' + i } })
      world.flush()
    }
    assert.deepEqual(events.map(e => e.kind), ['reopened', 'reopened', 'reopened', 'halted'])
    assert.ok(world.paged.closed)
    assert.equal(world.pagedRecovered, 3)
    assert.equal(world.stats.crashed, 4)
  } finally { console.warn = warn; console.error = error; world.destroy() }
})

test('a write left unanswered is reported once as a stall, with what the paged world waits on', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  BrickPages.stallMs = 100
  try {
    await drain(world)
    world.paged.worker.postMessage = () => {}
    world.edit(paint(0x5518), rocket().hooks)
    const begun = performance.now()
    while (!events.length && performance.now() - begun < 3000) { world.flush(); await wait(10) }
    for (let i = 0; i < 10; i++) { world.flush(); await wait(10) }
    assert.deepEqual(events.map(e => e.kind), ['stalled'])
    const h = events[0].health
    assert.equal(h.busy, true)
    assert.equal(h.stagedEdits, 1)
    assert.ok(h.oldestEditMs >= 100)
    const report = world.pagedHealth()
    for (const key of ['busy', 'busyMs', 'needsReclaim', 'queuedCommands', 'queuedByType', 'queuedBytes', 'remaining',
      'stagedEdits', 'oldestEditMs', 'impactsWallMs', 'blockedCount', 'fault', 'stopped', 'workerBytes', 'lastTurnMs',
      'turns', 'pendingTakes', 'recovered']) assert.ok(key in report, key)
  } finally { restore(); world.destroy() }
})

test('writes that already happened elsewhere go to the reopened world in order; the rocket between them does not', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn
  console.warn = () => {}
  try {
    await drain(world)
    world.edit(paint(0x5518), echo().hooks)
    await drain(world)
    const lost = world.paged
    lost.worker.postMessage = () => {}
    BrickPages.watchdogMs = 200
    const first = echo({ impact: { at: [40, 550, 31], radius: 2, rubble: false }, farSize: 256 }), shot = rocket(), second = echo()
    const a = paint(0x6603, 40), b = paint(0x7701, 41)
    world.edit(a, first.hooks)
    world.edit(paint(0x1101, 42), shot.hooks)
    world.edit(b, second.hooks)
    const begun = performance.now()
    while (world.paged === lost && performance.now() - begun < 5000) { world.flush(); await wait(10) }
    assert.deepEqual(events.map(e => e.kind), ['reopened'])
    assert.deepEqual(shot.seen, { received: 0, cancelled: 1 })
    await drain(world)
    assert.deepEqual(first.seen, { received: 1, cancelled: 0, impact: false, far: 0 }, 'an echo was lost, or its smoke came late')
    // Its distant-tile index would overwrite another in an unseeded worker.
    assert.deepEqual(second.seen, { received: 1, cancelled: 0, impact: false, far: 0 })
    const done = world.done()
    assert.equal(done.length, 3)
    assert.deepEqual([...done[1].words], [...a.words])
    assert.deepEqual([...done[2].words], [...b.words])
    assert.equal(world.paged.health.stagedEdits, 0)
  } finally { restore(); console.warn = warn; world.destroy() }
})

test('a retirement left unanswered still reaches the mover after the world reopens', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn
  console.warn = () => {}
  try {
    await drain(world)
    const retired = []
    world.onPageRetire = id => ({ request: {}, receive() { retired.push(id) } })
    world.paged.worker.postMessage = () => { throw new DOMException('detached', 'DataCloneError') }
    world.retirePageGroup(7, [0, 512, 0, 64, 576, 64])
    for (let i = 0; i < 3 && !events.length; i++) world.flush()
    assert.deepEqual(events.map(e => e.kind), ['reopened'])
    await drain(world)
    assert.deepEqual(retired, [7], 'the page dropped the group but the mover never heard')
  } finally { console.warn = warn; world.destroy() }
})

test('worlds that fail before answering a turn halt after three, however slowly they fail', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn, error = console.error
  console.warn = console.error = () => {}
  const window = World.PAGED_RECOVERY_WINDOW_MS
  // As an opening turn that hangs for 60 s each time: the window never fills.
  World.PAGED_RECOVERY_WINDOW_MS = 0
  try {
    await drain(world)
    for (let i = 0; i < 6 && !world.paged.closed; i++) {
      world.paged.worker.onmessage({ data: { error: 'Error: opening fault ' + i } })
      world.flush()
    }
    assert.deepEqual(events.map(e => e.kind), ['reopened', 'reopened', 'reopened', 'halted'])
    assert.ok(world.paged.closed)
  } finally { World.PAGED_RECOVERY_WINDOW_MS = window; console.warn = warn; console.error = error; world.destroy() }
})

test('a carried write that faults the world again is dropped, not carried into a halt', { timeout: 15000 }, async () => {
  const { world, events } = setup()
  const warn = console.warn, error = console.error
  console.warn = console.error = () => {}
  try {
    await drain(world)
    const poison = echo()
    world.edit(paint(0x6603), poison.hooks)
    // Each world faults while the same write is still unanswered.
    for (let i = 0; i < 4 && !poison.seen.cancelled; i++) {
      world.paged.worker.onmessage({ data: { error: 'Error: Rejected paged edit ' + (i + 1) } })
      world.flush()
    }
    assert.deepEqual(events.map(e => e.kind), ['reopened', 'reopened'], 'one bad write drove the world to a halt')
    assert.deepEqual(poison.seen, { received: 0, cancelled: 1, impact: false, far: 0 })
    assert.match(events[1].reason, /1 carried write dropped/)
    assert.ok(!world.paged.closed)
    await drain(world)
  } finally { console.warn = warn; console.error = error; world.destroy() }
})

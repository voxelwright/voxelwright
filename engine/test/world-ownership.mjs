// Who owns a world slot, a maker's job and a Bay tile, and what a late, duplicate, failed or cancelled reply may do
// (#1685). Every check drives the public `World` (world.ts) with mock makers that answer when the test says, or the
// Bay tile hold (bay-tiles.ts) with loads the test resolves, so each ordering is exact.
//
//   node engine/test/world-ownership.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { World } from '../page/world.ts'
import { MISSING, QUEUED, FLYING, READY, STALE, STALE_FLYING } from '../page/world-slots.ts'
import { createTileHold, createFixtureLedger } from '../page/bay-tiles.ts'
import { createPackReleaseGuard, unpin } from '../page/bay.ts'

// ── A world with mock makers and a mock GPU ─────────────────────────────────────────────────────

function mockDevice() {
  globalThis.GPUBufferUsage ??= { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40 }
  return {
    createBuffer(desc) { return { label: desc.label ?? '', size: desc.size, usage: desc.usage, destroy() {} } },
    createCommandEncoder() { const batch = []; return { copyBufferToBuffer(...a) { batch.push(a) }, finish() { return { batch } } } },
    queue: { writeBuffer() {}, submit() {} },
  }
}

/** Builds a world whose makers keep what they are asked in `sent` and answer only when told. */
function harness({ grid = [8, 4, 8], levels = 1, workers = 1, poolWords = 256 * 1024, merge } = {}) {
  const makers = []
  const prevWorker = globalThis.Worker
  globalThis.Worker = class MockWorker {
    constructor() { this.onmessage = null; this.onerror = null; this.sent = []; this.terminated = false; this.throwOnAsk = null; makers.push(this) }
    postMessage(m) {
      if (m?.tiles) { m.tiles.close?.(); return }
      if (typeof m?.id === 'number' && m.kind === undefined && this.throwOnAsk) throw this.throwOnAsk
      this.sent.push(m)
    }
    terminate() { this.terminated = true }
  }
  const realNow = performance.now
  let now = 100_000
  performance.now = () => now
  const world = new World(mockDevice(), {
    grid, levels, poolWords, workers,
    merge: merge ?? (() => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] })),
  })
  world.leadAsks = false
  world.centerBiasEnabled = false
  const asks = (w) => w.sent.filter((m) => typeof m.id === 'number' && m.kind === undefined)
  const live = () => makers.filter((w) => !w.terminated)
  /** An answer to ask `m`: `tree` words for each sector (0 = air, 1 = uniform, more = a tree). */
  const answer = (m, tree = 0, extra = {}) => {
    const n = m.y1 - m.y0 + 1
    const sizes = new Uint32Array(n).fill(tree)
    const words = new Uint32Array(n * tree)
    for (let i = 0; i < n && tree > 2; i++) words[i * tree + 2] = 0x0300_0000
    if (tree === 1) words.fill(5)
    return { data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0, ...extra } }
  }
  const reply = (w, m, tree = 0, extra) => { const a = answer(m, tree, extra); w.onmessage(a); return a.data }
  const slotOf = (level, sx, sy, sz) => world.levels[level].slot(sx, sy, sz)
  const stateOf = (level, sx, sy, sz) => world.levels[level].state[slotOf(level, sx, sy, sz)]
  const done = () => {
    try { world.destroy() } catch { /* already gone */ }
    performance.now = realNow
    globalThis.Worker = prevWorker
  }
  return { world, makers, asks, live, answer, reply, slotOf, stateOf, done, tick: (ms) => { now += ms }, at: () => now }
}

/** Answers every outstanding ask with air until the world asks for nothing more (bounded). */
function settle(h, eye, tree = 0) {
  let quiet = 0
  for (let r = 0; r < 400 && quiet < 3; r++) {
    h.tick(50)
    h.world.update(eye)
    let any = false
    for (const w of h.live()) for (const m of h.asks(w)) {
      if (m._done) continue
      m._done = true; any = true
      h.reply(w, m, tree)
    }
    h.world.flush()
    quiet = any ? 0 : quiet + 1
  }
}

// ── Slot transitions under delayed replies ──────────────────────────────────────────────────────

test('a reply delayed past eviction and slot reuse never lands on the new resident', () => {
  const h = harness()
  try {
    const { world } = h
    world.update([32, 32, 32])
    const w = h.live()[0]
    // Hold the first ask's reply; make everything else.
    const held = h.asks(w)[0]
    held._done = true
    for (let r = 0; r < 20; r++) {
      let any = false
      for (const m of h.asks(w)) if (!m._done) { m._done = true; any = true; h.reply(w, m, 0) }
      world.update([32, 32, 32])
      if (!any) break
    }
    const sy = held.y0
    assert.equal(h.stateOf(0, held.sx, sy, held.sz), FLYING, 'the held column is still being made')
    // Move the box 8 sectors in x: every slot now belongs to another sector, including the held one's.
    world.update([32 + 8 * 64, 32, 32])
    const slot = h.slotOf(0, held.sx, sy, held.sz)
    const level = world.levels[0]
    const k = slot * 3
    assert.notEqual(level.key[k], held.sx, 'the slot holds another sector now')
    const before = { state: level.state[slot], at: level.at[slot], asked: level.asked[slot], top: level.top[slot], used: world.pool.used }
    // The old maker finally answers with a tree for the sector that left.
    h.reply(w, held, 300)
    world.flush()
    assert.equal(level.state[slot], before.state, 'state of the new resident is untouched')
    assert.equal(level.at[slot], before.at, 'pool offset of the new resident is untouched')
    assert.equal(level.asked[slot], before.asked, 'the new resident keeps its own ask')
    assert.equal(level.top[slot], before.top, 'what the shader reads is untouched')
    assert.equal(world.pool.used, before.used, 'nothing was taken from the pool for a sector that left')
  } finally { h.done() }
})

test('a reply queued for a budgeted take is dropped when its slot was reused before the drain', () => {
  const h = harness()
  try {
    const { world } = h
    world.takeBudgetMs = 4
    world.update([32, 32, 32])
    const w = h.live()[0]
    const m = h.asks(w)[0]
    h.reply(w, m, 300)
    assert.equal(world.pendingTakeCount, 1, 'the answer waits for the budgeted drain')
    world.update([32 + 8 * 64, 32, 32]) // the box moves before the drain; update drains the queue after the shift
    const slot = h.slotOf(0, m.sx, m.y0, m.sz)
    assert.notEqual(world.levels[0].state[slot], READY, 'the queued answer did not make the reused slot READY')
    assert.equal(world.pool.used, 0, 'nothing was taken from the pool')
  } finally { h.done() }
})

test('an edit that reaches a column being made sends it again, and the first reply is not taken', () => {
  const h = harness()
  try {
    const { world } = h
    world.update([32, 32, 32])
    const w = h.live()[0]
    const m = h.asks(w).find((a) => a.sx === 0 && a.sz === 0)
    assert.ok(m, 'column (0, 0) was asked')
    const sy = m.y0
    assert.equal(h.stateOf(0, 0, sy, 0), FLYING)
    world.edit({ words: Int32Array.of(2, 0), box: [0, sy * 64, 0, 8, sy * 64 + 8, 8] })
    assert.equal(h.stateOf(0, 0, sy, 0), MISSING, 'the edit made the sector being made wanted again')
    // The other ask in flight is answered so the maker has room to be asked again.
    for (const a of h.asks(w)) if (a !== m) h.reply(w, a, 0)
    world.update([32, 32, 32])
    const again = h.asks(w).filter((a) => a.sx === 0 && a.sz === 0)
    assert.equal(again.length, 2, 'the column is asked again')
    assert.ok(again[1].id > m.id, 'with a newer ask')
    assert.equal(h.stateOf(0, 0, sy, 0), FLYING, 'and is being made again')
    // The reply to the first ask arrives only now, while the slot waits on the second: it must not land.
    const slot = h.slotOf(0, 0, sy, 0)
    h.reply(w, m, 300)
    assert.equal(h.stateOf(0, 0, sy, 0), FLYING, 'the reply made before the edit is not taken')
    assert.equal(world.levels[0].at[slot], -1, 'nor given pool words')
    h.reply(w, again[1], 300)
    assert.equal(h.stateOf(0, 0, sy, 0), READY, 'the newer reply is taken')
  } finally { h.done() }
})

test('an edit box held for a slot does not follow the slot to another sector', () => {
  const h = harness()
  try {
    const { world } = h
    const ready = []
    world.onSectorReady = (sx, sy, sz, box) => ready.push({ sx, sy, sz, box })
    settle(h, [32, 32, 32], 300)
    const sy = world.levels[0].origin[1] + 1
    // An edit marks sector (0, sy, 0) STALE and keeps its box for the brick surface.
    world.edit({ words: Int32Array.of(2, 0), box: [0, sy * 64, 0, 8, sy * 64 + 8, 8] })
    assert.equal(h.stateOf(0, 0, sy, 0), STALE)
    // Before it is made again, the box moves on and the slot takes sector (8, sy, 0).
    ready.length = 0
    settle(h, [32 + 8 * 64, 32, 32], 300)
    const got = ready.find((r) => r.sx === 8 && r.sy === sy && r.sz === 0)
    assert.ok(got, 'the new resident was made')
    assert.equal(got.box, null, `the new resident is told it streamed in, not handed the old sector's edit box (${JSON.stringify(got.box)})`)
  } finally { h.done() }
})

// ── Jobs: duplicate replies, failed dispatch, worker errors ─────────────────────────────────────

test('a duplicated reply settles its job once and does not free another job\'s place', () => {
  const h = harness()
  try {
    const { world } = h
    world.update([32, 32, 32])
    const w = h.live()[0]
    const [a, b] = h.asks(w)
    assert.ok(a && b, 'two asks in flight')
    assert.equal(world.workerHealth().busy[0], 2)
    const msg = h.answer(a, 0)
    w.onmessage(msg)
    assert.equal(world.workerHealth().busy[0], 1)
    w.onmessage(h.answer(a, 0))
    assert.equal(world.workerHealth().busy[0], 1, 'the duplicate does not count as the other job\'s answer')
    world.update([32, 32, 32])
    assert.ok(world.workerHealth().busy[0] <= 2, 'the maker is never asked more than two columns at once')
    void b
  } finally { h.done() }
})

test('a dispatch that throws rolls its slots and its job back, and holds the column off', () => {
  const h = harness()
  try {
    const { world } = h
    const w = h.live()[0]
    w.throwOnAsk = new Error('DataCloneError: could not clone')
    assert.doesNotThrow(() => world.update([32, 32, 32]), 'a failed post does not escape update')
    const level = world.levels[0]
    let flying = 0
    for (let i = 0; i < level.state.length; i++) if (level.state[i] === FLYING || level.state[i] === STALE_FLYING) flying++
    assert.equal(flying, 0, 'no slot is left waiting on an ask that never left')
    assert.equal(world.workerHealth().busy[0], 0, 'the maker owes nothing it never got')
    assert.equal(world.stats.lastFailure?.cause, 'failed')
    assert.match(world.stats.lastFailure?.message ?? '', /^dispatch: DataCloneError/)
    const { sx, sz } = world.stats.lastFailure
    // Held off: the next plans do not ask it again straight away.
    w.throwOnAsk = null
    for (let r = 0; r < 4; r++) {
      world.update([32, 32, 32])
      for (const m of h.asks(w)) if (!m._done) { m._done = true; h.reply(w, m, 0) }
    }
    assert.ok(!h.asks(w).some((m) => m.sx === sx && m.sz === sz), 'the failed column waits out its hold-off')
    const failedSlot = h.slotOf(0, sx, level.origin[1], sz)
    // Once due, it is asked again and made.
    h.tick(1500)
    settle(h, [32, 32, 32], 0)
    assert.equal(level.state[failedSlot], READY, 'and is made after it')
  } finally { h.done() }
})

test('a merge that throws while asking rolls the column back instead of leaving it stuck', () => {
  let throwMerge = false
  const h = harness({ merge: () => { if (throwMerge) throw new Error('merge trapped'); return { words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] } } })
  try {
    const { world } = h
    settle(h, [32, 32, 32], 0)
    // Four row edits on column (1, 1) make it worth merging on the page's own thread (tidyOnMakers is off).
    const sy = world.levels[0].origin[1] + 1
    for (let i = 0; i < 4; i++) world.edit({ words: Int32Array.of(1, 0, 0, 0), box: [64 + i, sy * 64, 64, 65 + i, sy * 64 + 1, 65] })
    throwMerge = true
    assert.doesNotThrow(() => world.update([32, 32, 32]), 'a failed merge does not escape update')
    const level = world.levels[0]
    let stuck = 0
    for (let i = 0; i < level.state.length; i++) {
      if ((level.state[i] === FLYING || level.state[i] === STALE_FLYING) && !h.live().some((w) => h.asks(w).some((m) => m.id === level.asked[i]))) stuck++
    }
    assert.equal(stuck, 0, 'no slot waits on an ask no maker holds')
  } finally { h.done() }
})

test('a maker lost to an error hands its sectors back, and its late reply is ignored', () => {
  const h = harness()
  try {
    const { world } = h
    world.update([32, 32, 32])
    const w = h.live()[0]
    const m = h.asks(w)[0]
    w.onerror({ preventDefault() {}, message: 'script failed' })
    assert.ok(w.terminated)
    assert.equal(h.stateOf(0, m.sx, m.y0, m.sz), MISSING, 'what it was making is wanted again')
    h.reply(w, m, 300)
    assert.notEqual(h.stateOf(0, m.sx, m.y0, m.sz), READY, 'a reply from a let-go maker is never taken')
    assert.equal(world.pool.used, 0)
  } finally { h.done() }
})

/** A road due east of the eye, 200 m long: the streamer bakes look-ahead columns along it. */
const EAST = { segments: Float64Array.of(0, 0, 200, 0, 1 / 40000, 1), end: 6, race: false, braking: false, signature: 1 }

// ── Cancellation and rollback ───────────────────────────────────────────────────────────────────

test('three failures revert the core: what was being made is wanted again and late replies are not taken', () => {
  const h = harness({ workers: 2 })
  try {
    const { world } = h
    settle(h, [32, 32, 32], 300)
    world.recore('blob:candidate-core')
    let reverted = null
    world.onCoreReverted = (e) => { reverted = e }
    let late = null
    for (let i = 0; i < 3 && !reverted; i++) {
      world.update([32, 32, 32])
      const pairs = h.live().flatMap((w) => h.asks(w).filter((m) => !m._done).map((m) => ({ w, m })))
      assert.ok(pairs.length >= 2, `asks in flight before failure ${i + 1}`)
      const { w, m } = pairs[0]
      m._done = true
      if (!late) late = pairs.find((p) => p.w !== w) ?? null
      w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, failed: 'trap' } })
    }
    assert.ok(reverted, 'the candidate core was rejected after three failures')
    assert.equal(world.coreReverted, true)
    const level = world.levels[0]
    let flying = 0
    for (let i = 0; i < level.state.length; i++) if (level.state[i] === FLYING || level.state[i] === STALE_FLYING) flying++
    assert.equal(flying, 0, 'nothing waits on a maker of the rejected core')
    assert.ok(late, 'one ask of the rejected core was held')
    const slot = h.slotOf(0, late.m.sx, late.m.y0, late.m.sz)
    const at = level.at[slot]
    h.reply(late.w, late.m, 500)
    assert.notEqual(level.state[slot], READY, 'its late reply is not taken')
    assert.equal(level.at[slot], at)
  } finally { h.done() }
})

test('showFurnitureCells and recore drop replies asked of the old build, keep the old picture, and ask again', () => {
  for (const change of ['showFurnitureCells', 'recore']) {
    const h = harness()
    try {
      const { world } = h
      settle(h, [32, 32, 32], 300)
      const level = world.levels[0]
      const slot = h.slotOf(0, 0, level.origin[1] + 1, 0)
      const at = level.at[slot]
      assert.equal(level.state[slot], READY)
      // An edit sends (0, 0) again; its reply is held across the change.
      const sy = level.origin[1] + 1
      world.edit({ words: Int32Array.of(2, 0), box: [0, sy * 64, 0, 8, sy * 64 + 8, 8] })
      world.update([32, 32, 32])
      const w = h.live()[0]
      const held = h.asks(w).filter((m) => m.sx === 0 && m.sz === 0).at(-1)
      assert.equal(level.state[slot], STALE_FLYING)
      if (change === 'recore') world.recore('blob:next-core')
      else world.showFurnitureCells()
      assert.equal(level.state[slot], STALE, `${change}: the old picture stays until the new build's comes`)
      h.reply(w, held, 400)
      assert.equal(level.state[slot], STALE, `${change}: a reply of the old build is not taken`)
      assert.equal(level.at[slot], at, `${change}: the old tree is still shown`)
      settle(h, [32, 32, 32], 400)
      const again = h.live().flatMap((x) => h.asks(x)).filter((m) => m.sx === 0 && m.sz === 0).at(-1)
      assert.ok(again.id > held.id, `${change}: the column is asked of the new build`)
      assert.equal(level.state[slot], READY, `${change}: the new build's reply is taken`)
      assert.notEqual(level.at[slot], at, `${change}: and replaces the old tree`)
    } finally { h.done() }
  }
})

test('a failure reported for an ask of the replaced build blames no column and counts toward no revert', () => {
  const h = harness({ workers: 2 })
  try {
    const { world } = h
    world.update([32, 32, 32])
    const [w] = h.live()
    const m = h.asks(w)[0]
    world.recore('blob:next-core')
    const crashed = world.stats.crashed
    w.onmessage({ data: { id: m.id, level: 0, sx: m.sx, sz: m.sz, y0: m.y0, failed: 'trap in the old build' } })
    assert.ok(w.terminated, 'the maker that trapped in the old build is replaced')
    assert.equal(world.stats.crashed, crashed, 'not counted as a failure of the new build')
    assert.equal(world.stats.lastFailure, null)
    world.update([32, 32, 32])
    assert.ok(h.live().some((x) => h.asks(x).some((a) => a.sx === m.sx && a.sz === m.sz)), 'its column is asked again at once, not held off')
  } finally { h.done() }
})

test('swap, trade and setPodium cancel in-flight look-ahead jobs: their replies change nothing', () => {
  for (const reset of ['swap', 'trade', 'setPodium']) {
    const h = harness()
    const other = reset === 'trade' ? new World(mockDevice(), { grid: [8, 4, 8], levels: 1, poolWords: 256 * 1024, workers: 1, merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }) }) : null
    try {
      const { world } = h
      settle(h, [32, 32, 32], 0)
      world.setStreamHint(EAST)
      world.update([32, 32, 32])
      const w = h.live()[0]
      const ahead = h.asks(w).find((m) => !m._done && (m.sx < world.levels[0].origin[0] || m.sx >= world.levels[0].origin[0] + 8 || m.sz < world.levels[0].origin[2] || m.sz >= world.levels[0].origin[2] + 8))
      if (!ahead) { assert.fail(`${reset}: no look-ahead ask was made ${JSON.stringify(h.asks(w).slice(-4).map((m) => [m.sx, m.sz, !!m._done]))} o=${world.levels[0].origin}`) }
      if (reset === 'swap') world.swap([])
      else if (reset === 'trade') world.trade(other)
      else world.setPodium(true)
      const made = world.stats.made
      const words = new Uint32Array(300 * (ahead.y1 - ahead.y0 + 1))
      const msg = h.answer(ahead, 300)
      msg.data.words = words
      w.onmessage(msg)
      world.drainPendingTakes()
      assert.equal(world.stats.made, made, `${reset}: a cancelled look-ahead reply is not taken`)
      assert.equal(world.pendingTakeCount, 0, `${reset}: nor queued`)
      assert.equal(words.buffer.byteLength, 0, `${reset}: its buffer is let go`)
    } finally { other?.destroy(); h.done() }
  }
})

test('a maker that dies holding look-ahead jobs leaves none counted as in flight', () => {
  const h = harness()
  try {
    const { world } = h
    settle(h, [32, 32, 32], 0)
    world.setStreamHint(EAST)
    world.update([32, 32, 32])
    const w = h.live()[0]
    w.onerror({ preventDefault() {}, message: 'gone' })
    assert.equal(world.aheadInFlight, 0, 'no look-ahead job is waited on from a maker that is gone')
  } finally { h.done() }
})

test('releaseForStudio settles what its makers owed: pillar asks are rejected and merges may run again', async () => {
  const h = harness()
  try {
    const { world } = h
    settle(h, [32, 32, 32], 0)
    // Four row edits make column (1, 1) worth merging, on a maker (tidyOnMakers).
    world.tidyOnMakers = true
    const sy = world.levels[0].origin[1] + 1
    for (let i = 0; i < 4; i++) world.edit({ words: Int32Array.of(1, 0, 0, 0), box: [64 + i, sy * 64, 64, 65 + i, sy * 64 + 1, 65] })
    world.update([32, 32, 32])
    assert.ok(h.live()[0].sent.some((m) => m.kind === 'tidy'), 'a merge was sent to the maker')
    assert.equal(world.tidiesInFlight, 1)
    const pending = world.runPillars([])
    world.releaseForStudio()
    await assert.rejects(Promise.race([pending, new Promise((_, r) => setTimeout(() => r(new Error('never settled')), 50))]), (e) => e.message !== 'never settled', 'a pillar ask of a let-go maker is rejected, not left hanging')
    assert.equal(world.tidiesInFlight, 0, 'no merge is waited on from a let-go maker')
  } finally { h.done() }
})

// ── Bay tiles: exactly-once release and pins ────────────────────────────────────────────────────

/** A tile hold with loads the test resolves by hand and every released buffer counted. */
function tileHarness(budget = 1 << 20) {
  const released = []
  const loads = new Map()
  const hold = createTileHold({
    budget: () => budget,
    canPack: () => false,
    release: (buf) => { if (buf) released.push(buf) },
    score: (_k, e) => e.used,
  })
  const load = (name) => () => new Promise((resolve, reject) => loads.set(name, { resolve, reject }))
  return { hold, released, loads, load }
}

test('a tile release is counted once however often it is called', async () => {
  const { hold, released, loads, load } = tileHarness()
  const p = hold.acquire('0/1_1', load('0/1_1'))
  const body = new ArrayBuffer(64)
  loads.get('0/1_1').resolve(body)
  const { release } = await p
  assert.equal(hold.get('0/1_1').readers, 1)
  release(); release(); release()
  assert.equal(hold.get('0/1_1').readers, 0, 'one reader, one release')
  hold.drop('0/1_1')
  assert.deepEqual(released, [body], 'the bytes go once, when nobody reads them')
})

test('concurrent readers share one load; bytes evicted under a reader go only after the last release', async () => {
  const { hold, released, loads, load } = tileHarness()
  let calls = 0
  const counted = () => { calls++; return load('0/2_2')() }
  const a = hold.acquire('0/2_2', counted)
  const b = hold.acquire('0/2_2', counted)
  const body = new ArrayBuffer(128)
  loads.get('0/2_2').resolve(body)
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(calls, 1, 'one load for two readers')
  assert.equal(ra.body, body); assert.equal(rb.body, body)
  hold.drop('0/2_2')
  assert.deepEqual(released, [], 'still read: not let go')
  ra.release()
  assert.deepEqual(released, [], 'one reader left')
  rb.release(); rb.release()
  assert.deepEqual(released, [body], 'let go once after the last reader')
})

test('a failed load forgets the tile, tells every reader, and the next ask loads again', async () => {
  const { hold, released, loads, load } = tileHarness()
  const a = hold.acquire('0/3_3', load('0/3_3'))
  const b = hold.acquire('0/3_3', load('0/3_3'))
  loads.get('0/3_3').reject(new Error('404'))
  await assert.rejects(a, /404/)
  await assert.rejects(b, /404/)
  assert.equal(hold.get('0/3_3'), undefined, 'not kept')
  assert.equal(hold.total, 0)
  assert.deepEqual(released, [])
  const c = hold.acquire('0/3_3', load('0/3_3'))
  const body = new ArrayBuffer(8)
  loads.get('0/3_3').resolve(body)
  const rc = await c
  assert.equal(rc.body, body, 'asked again, it loads again')
  assert.equal(hold.get('0/3_3').readers, 1)
})

test('a pinned tile is never let go, even evicted with no readers', async () => {
  const { hold, released, loads, load } = tileHarness()
  const p = hold.acquire('0/4_4', load('0/4_4'), true)
  const body = new ArrayBuffer(32)
  loads.get('0/4_4').resolve(body)
  const { release } = await p
  release()
  hold.drop('0/4_4')
  assert.deepEqual(released, [], 'its bytes belong to whoever it was handed to')
})

test('trimming over budget evicts the least wanted unread tile and keeps the one just added', async () => {
  const { hold, released, loads, load } = tileHarness(100)
  const bodies = {}
  for (const name of ['0/5_5', '0/6_6', '0/7_7']) {
    const p = hold.acquire(name, load(name))
    bodies[name] = new ArrayBuffer(60)
    loads.get(name).resolve(bodies[name])
    const { release } = await p
    release()
  }
  assert.ok(hold.total <= 100 + 60, `held ${hold.total} bytes`)
  assert.ok(hold.get('0/7_7'), 'the one just added stays')
  assert.ok(released.includes(bodies['0/5_5']), 'the oldest unread tile went')
  assert.equal(new Set(released).size, released.length, 'nothing let go twice')
})

test('unpin lets go of each pin once', () => {
  const tiles = [{ waiters: 1 }, { waiters: 2 }]
  const pins = [...tiles]
  unpin(pins)
  unpin(pins)
  assert.deepEqual(tiles.map((t) => t.waiters), [0, 1], 'a second unpin of the same pins changes nothing')
  assert.equal(pins.length, 0)
})

test('the static-pack guard releases each tracked buffer once, after every prepare and handoff ends', async () => {
  const freed = []
  const guard = createPackReleaseGuard({ canRelease: () => true, onRelease: (kind, buf) => freed.push([kind, buf]), delayMs: 1 })
  const lm = new ArrayBuffer(4), kb = new ArrayBuffer(4)
  guard.track('landmarks', lm); guard.track('kerbs', kb)
  guard.beginPrepare(); guard.beginHandoff()
  guard.endPrepare(true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(freed.length, 0, 'a handoff still reads them')
  guard.endHandoff(); guard.endHandoff()
  assert.equal(guard.activeHandoffs, 0, 'an extra end does not go below zero')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(freed.map(([k]) => k).sort(), ['kerbs', 'landmarks'])
  guard.endPrepare(true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(freed.length, 2, 'each buffer released once')
  assert.equal(guard.releasedCount, 2)
})

// ── Tile identity through cooking ───────────────────────────────────────────────────────────────

test('fixtures follow a tile\'s bytes: same hash keeps them, new or unhashed bytes replace them, a cook of other bytes may not save them', () => {
  const log = []
  const ledger = createFixtureLedger({
    extract: (name, body) => log.push(['extract', name, body.byteLength]),
    evict: (name) => log.push(['evict', name]),
    held: () => false,
    cap: 4,
  })
  const a = new ArrayBuffer(10), b = new ArrayBuffer(20)
  ledger.fit('0/1_1', a, 'hash-a')
  assert.deepEqual(log, [['evict', '0/1_1'], ['extract', '0/1_1', 10]])
  log.length = 0
  ledger.fit('0/1_1', a, 'hash-a')
  assert.deepEqual(log, [], 'the same bytes are not read twice')
  assert.equal(ledger.owns('0/1_1', 'hash-a'), true)
  ledger.fit('0/1_1', b, 'hash-b')
  assert.deepEqual(log, [['evict', '0/1_1'], ['extract', '0/1_1', 20]], 'new bytes replace the fixtures')
  assert.equal(ledger.owns('0/1_1', 'hash-a'), false, 'a cook of hash-a bytes may no longer save the hash-b fixtures as its own')
  log.length = 0
  ledger.fit('0/1_1', a)
  assert.deepEqual(log, [['evict', '0/1_1'], ['extract', '0/1_1', 10]], 'unhashed bytes are always read')
  assert.equal(ledger.owns('0/1_1', 'hash-a'), false)
  // Adopting cooked fixtures from the store under a hash replaces what was there only when the hash differs.
  log.length = 0
  assert.equal(ledger.adopt('0/1_1', 'hash-c'), true)
  assert.equal(ledger.adopt('0/1_1', 'hash-c'), false, 'the same cooked fixtures are not stored twice')
  // Over the cap, the oldest tile whose bytes nobody holds forgets its fixtures.
  for (const n of ['0/2_2', '0/3_3', '0/4_4', '0/5_5']) ledger.fit(n, a, 'h' + n)
  assert.equal(ledger.owns('0/1_1', 'hash-c'), false, 'the oldest fixtures were let go')
  assert.ok(log.some(([op, name]) => op === 'evict' && name === '0/1_1'))
})

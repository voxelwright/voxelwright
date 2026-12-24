// How the page's workers fail and are hired again (#398, #392), driven in Node with no GPU and no browser: the real
// mover.ts and worker.ts modules under a fake `self` and a fake core, and the real World under fake workers and a
// fake clock. main.ts's wiring of the mover (`loseMover`, the failure path) is not run here: it reads the same back-off
// (worker-recovery.ts) and the answers checked below.
//
//   1. The back-off itself: at once, then 1, 2, 4 s ... 30 s (worker-recovery.ts `rehireDelay`).
//   2. A core that will not open is no unhandled rejection, in worker.ts or mover.ts, and the next ask still fails.
//   3. mover.ts: `{ kick, blast }` does both and answers the blast; `{ drive, edit }` applies the edit (#398 box 7).
//   4. mover.ts: a spawn or a figure that fails answers 0, and the worker closes itself and answers nothing more (box 2).
//   5. world.ts: a worker lost to `onerror` holds off its columns, and one lost after another, even with nothing asked,
//      is hired again later each time; a column made resets it (#392 item 8).
//   6. world.ts: a column that stalls its worker is held off, not handed straight to the next (#392 item 8).
//
//   node test/worker-recovery.mjs
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const unhandled = []
process.on('unhandledRejection', (reason) => { unhandled.push(String(reason?.message ?? reason)) })
const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)) }
const until = async (ok, ms = 1000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 2)); return ok() }

/** A fake `self` for a worker module: what it posts, and whether it closed. */
const fakeSelf = () => {
  const me = { posted: [], closed: false, onmessage: null, addEventListener() {}, postMessage(msg) { me.posted.push(msg) }, close() { me.closed = true } }
  return me
}
/** Imports a worker module afresh (a query makes a new instance of it) under `self`, and returns its `onmessage`. */
const boot = async (path, self, tag) => {
  globalThis.self = self
  await import(`${path}?case=${tag}`)
  return self.onmessage
}

const realFetch = globalThis.fetch, realInstantiate = WebAssembly.instantiateStreaming, realNow = performance.now.bind(performance)
try {
  // ── 1. The back-off ──
  console.log('1. rehireDelay')
  {
    let rehireDelay = null
    try { ({ rehireDelay } = await import('../page/worker-recovery.ts')) } catch (e) { check(false, `page/worker-recovery.ts loads (${String(e.message ?? e).split('\n')[0]})`) }
    if (rehireDelay) {
      const waits = [1, 2, 3, 4, 7, 8, 40].map(rehireDelay)
      check(JSON.stringify(waits) === JSON.stringify([0, 1000, 2000, 4000, 30_000, 30_000, 30_000]), `at once, then 1, 2 s ... 30 s at most (${waits.join(', ')})`)
    }
  }

  // ── 2. A core that will not open ──
  console.log('2. a bad boot is no unhandled rejection, and the next ask still fails')
  {
    globalThis.fetch = () => Promise.reject(new Error('core.wasm: boot failed'))
    const w = fakeSelf()
    const onWorker = await boot('../page/worker.ts', w, 'boot')
    await turns()
    const m = fakeSelf()
    const onMover = await boot('../page/mover.ts', m, 'boot')
    await turns()
    check(unhandled.length === 0, `no unhandled rejection from a core that will not open (${unhandled.join(' | ') || 'none'})`)
    globalThis.self = w
    await onWorker({ data: { id: 7, level: 0, sx: 1, sz: 2, y0: 0, y1: 0, edits: new Int32Array(0), heights: new Int32Array(0) } })
    check(w.posted.some((a) => a.id === 7 && String(a.failed).includes('boot failed')), `worker.ts answers the next ask { failed } (${w.posted.map((a) => a.failed).join(', ')})`)
    globalThis.self = m
    onMover({ data: { tick: 0.016, age: 1 } })
    check(await until(() => m.posted.some((a) => String(a.failed).includes('boot failed'))), 'mover.ts answers the next ask { failed }')
    unhandled.length = 0
  }

  // A core that opens: every export a mover calls, counted; `fail` names the ones that trap.
  const fakeCore = (fail = new Set(), overrides = {}) => {
    const calls = [], memory = new WebAssembly.Memory({ initial: 2 })
    const core = new Proxy({}, {
      get(_, name) {
        if (name === 'memory') return memory
        if (Object.hasOwn(overrides, name)) return overrides[name]
        if (typeof name !== 'string' || name === 'then') return undefined
        return (...args) => { calls.push(name); if (fail.has(name)) throw new WebAssembly.RuntimeError('unreachable'); return name === 'edits_room' || name === 'bodies_words' ? 64 : 0 }
      },
      has: () => true,
    })
    return { core, calls }
  }
  const moverWith = async (tag, fail, overrides) => {
    const { core, calls } = fakeCore(fail, overrides)
    globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
    WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
    const self = fakeSelf()
    const on = await boot('../page/mover.ts', self, tag)
    const answers = () => self.posted.filter((a) => a && !('wasmOnly' in a))
    return { on, self, core, calls, answers }
  }

  // ── 3. Orders with a primary ──
  console.log('3. mover.ts: orders go with a primary, and neither is left undone')
  {
    const m = await moverWith('kick-blast')
    m.on({ data: { kick: { id: 5, speed: [0, 9, 0] }, blast: [10, 20, 30], radius: 4, age: 2 } })
    const answered = await until(() => m.answers().length > 0)
    check(m.calls.includes('living_kick') && m.calls.includes('bodies_blast'), `{ kick, blast } kicks and blasts (${m.calls.filter((c) => c === 'living_kick' || c === 'bodies_blast').join(', ') || 'neither'})`)
    check(answered && m.answers()[0].released === true && m.answers()[0].age === 2, `{ kick, blast } is answered released (${JSON.stringify(m.answers()[0] ? { released: m.answers()[0].released, age: m.answers()[0].age } : null)})`)
    // A street car's body is put where the car stood, and told of the blast it wakes from there (#2590): the other way round it is out of its reach.
    m.on({ data: { blasted: { id: 5, at: [10, 20, 30], radius: 4 }, place: { id: 5, at: [1, 2, 3], rot: [0, 0, 0, 1] }, age: 2 } })
    await until(() => m.calls.includes('living_blast'), 300)
    check(m.calls.includes('living_blast') && m.calls.lastIndexOf('living_place') < m.calls.lastIndexOf('living_blast') && m.calls.includes('living_place'), '{ place, blasted } puts a thing in its place before it is told of a blast there')
    m.on({ data: { drive: { id: 5, go: 1, turn: 0, rise: 0 }, edit: new Int32Array([1, 0, 0, 0]), after: -1, age: 2 } })
    await until(() => m.calls.includes('world_edit'), 300)
    check(m.calls.includes('living_drive') && m.calls.includes('world_edit'), '{ drive, edit } drives and applies the edit')
  }

  {
    const boxes = []
    const m = await moverWith('idle-queue', undefined, {
      bodies_region_queue_detach: handle => Number(handle === 9),
      bodies_structural_brick_check: (...args) => { boxes.push(args); return 0 },
    })
    m.on({ data: { regionDetach: { handle: 8, queued: true }, age: 3 } })
    m.on({ data: { regionDetach: { handle: 9, queued: true }, age: 4 } })
    m.on({ data: { budget: { tier: 0, keeps: 4, pagedMode: true } } })
    m.on({ data: { blast: [-3, 20, 31], radius: 24, age: 5 } })
    await until(() => m.answers().some(a => a.age === 5))
    check(m.answers().length === 2 && m.answers()[0].age === 4 && m.answers()[0].bodies > 0,
      'only an accepted queued detach wakes an idle page when the core still counts zero')
    const [x, y, z, dx, dy, dz] = boxes[0] ?? []
    check(x < -27 && x + 4 * dx > 21 && y < -4 && y + 4 * dy > 44 &&
      z < 7 && z + 4 * dz > 55 && dx * dy * dz <= 4096, 'bounded structural crop surrounds the blast on every axis')
  }
  {
    const { core, calls } = fakeCore()
    WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
    const on = await boot('../page/worker.ts', fakeSelf(), 'fifo-trim')
    await on({ data: { tier: 2 } })
    await on({ data: { podium: true } })
    const timer = globalThis.setTimeout
    let idle
    try {
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms === 1500) { idle = fn; return 1 }
        return timer(fn, ms, ...args)
      }
      await on({ data: { id: 1, level: 0, sx: 0, sz: 0, y0: 0, y1: 0, edits: new Int32Array(), heights: new Int32Array() } })
    } finally { globalThis.setTimeout = timer }
    calls.length = 0
    const before = on({ data: { podium: false } })
    idle()
    await before
    await on({ data: { podium: true } })
    check(calls.filter(c => c === 'world_podium' || c === 'bay_trim_lean').join() === 'world_podium,bay_trim_lean,world_podium',
      'lean trim runs between the asks queued before and after the timer')
  }
  {
    const { PagedRuntime } = await import('../page/paged-runtime.ts')
    for (const type of ['edit', 'rubbleStamp']) {
      const rooms = []
      const trap = () => { throw Error('mutation trap') }
      const { core } = fakeCore(undefined, {
        paged_open: () => 1, edits_room: n => { rooms.push(n); return 64 },
        paged_edit: trap, paged_stamp_rubble: trap,
      })
      const runtime = new PagedRuntime(core, { words: 1024, levels: 1 }, async () => true)
      const words = Int32Array.of(1, 0), box = [0, 0, 0, 1, 1, 1]
      let error
      try { await runtime.run({ commands: [{ type, words, box, edit: { words, box }, intent: 1, group: 0 }] }) }
      catch (e) { error = e }
      check(error?.message === 'mutation trap' && rooms.join() === '2,0', type + ' releases the Wasm edit room on a trap')
    }
    const { confirmPatch } = await import('../page/paged-bricks.ts')
    // Virtual reservation only. Touch just the two words straddling the signed pointer boundary.
    const buffer = new ArrayBuffer(0x80000008)
    const core = { memory: { buffer }, paged_room: () => -0x80000000, paged_confirm: n => n }
    let result
    try { result = confirmPatch(core, Uint32Array.of(17), Uint32Array.of(42)) } catch {}
    check(result === 1 && new Uint32Array(buffer, 0x80000000, 2).join() === '17,42', 'confirmPatch accepts high Wasm addresses')
  }

  // ── 3b. What the motion probe reads of an answer (#1924) ──
  console.log('3b. mover.ts: an answer says where its time went and which bodies cut through what')
  {
    // told.ts's PLOUGH record, five words a cell (the body first), after a record of another kind.
    const words = [4, 5, 0, 0, 0, 1, 1, 19, 15, 7, 1, 2, 3, 4, 7, 2, 2, 3, 4, 9, 5, 5, 5, 4]
    const slow = (ms) => { const end = realNow() + ms; while (realNow() < end) {} }
    let m
    m = await moverWith('timing', undefined, {
      bodies_advance: () => { new Uint32Array(m.core.memory.buffer, 64, words.length).set(words); return words.length },
      world_edit: () => { slow(40); return 0 },
    })
    m.on({ data: { tick: 0.016, age: 6 } })
    await until(() => m.answers().length > 0)
    const [answer] = m.answers()
    const { readInto, createToldScratch } = await import('../page/told.ts')
    const told = readInto(Uint32Array.from(words), createToldScratch())
    check(told.ploughed.length === 1 && told.ploughed[0].length === 15 && JSON.stringify(answer.ploughed) === '[[7,2],[9,1]]', `cells cut through are counted by body (${JSON.stringify(answer.ploughed)})`)
    const t = answer.timing
    check(t?.kind === 'tick' && t.ms >= 0 && t.queueWaitMs >= 0 && t.readyMs >= 0 && t.waitHereMs >= 0 && t.bayJumpCells === undefined && t.supportMs === 0 && !t.silent, `a step says its time (${JSON.stringify(t)})`)
    m.on({ data: { edit: new Int32Array([1, 0, 0, 0]), after: -1, age: 6 } })
    m.on({ data: { tick: 0.016, age: 7 } })
    await until(() => m.answers().some((a) => a.age === 7))
    const next = m.answers().find((a) => a.age === 7)?.timing
    check(next?.silent?.kind === 'orders' && next.silent.ms >= 35 && next.queueWaitMs >= 35, `a slow ask that answers nothing is told with the next, which waited behind it (${JSON.stringify(next)})`)
    check(JSON.stringify(next?.silent?.keys) === '["edit"]' && next.silent.readyMs < 20 && next.silent.waitHereMs < 20 && next.silent.supportMs === 0 && next.silent.bayJumpCells === undefined, 'and says what it asked for, and that it waited for neither the core nor tiles')
  }

  // ── 4. A birth that fails ──
  console.log('4. mover.ts: a failed birth answers 0, and the worker closes')
  for (const [what, ask, field, trap] of [
    ['spawn', { spawn: { cells: new Int32Array(8), size: [2, 2, 2], low: [0, 0, 0], motor: new Float32Array(4) } }, 'spawned', 'living_spawn'],
    ['figure', { figure: { low: [0, 0, 0], size: [3, 8, 3], motor: new Float32Array(4) } }, 'figure', 'living_figure'],
  ]) {
    const m = await moverWith(`fail-${what}`, new Set([trap]))
    m.on({ data: { ...ask, age: 4 } })
    await until(() => m.answers().length > 0)
    const a = m.answers()[0]
    check(Boolean(a?.failed) && a?.[field] === 0 && a?.age === 4, `a ${what} that traps answers { failed, ${field}: 0 } (${JSON.stringify(a ? { failed: a.failed, [field]: a[field] } : null)})`)
    check(m.self.closed, `the mover closes itself after a ${what} traps`)
    const callsBefore = m.calls.length
    m.on({ data: { tick: 0.016, age: 4 } })
    await turns()
    check(m.answers().length === 1 && m.calls.length === callsBefore, `a closed mover asks its core nothing more and answers nothing (${m.answers().length} answers, ${m.calls.length - callsBefore} calls after)`)
  }
  globalThis.fetch = realFetch
  WebAssembly.instantiateStreaming = realInstantiate

  // ── 5, 6. The world's makers ──
  const { World, columnKey } = await import('../page/world.ts')
  const hired = []
  class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.onerror = null; this.terminated = false; hired.push(this) }
    postMessage(msg, transfer) { this.posted.push(msg); for (const t of transfer ?? []) if (t && typeof t.close === 'function') t.close() }
    terminate() { this.terminated = true }
  }
  const prevWorker = globalThis.Worker, prevUsage = globalThis.GPUBufferUsage
  globalThis.Worker = FakeWorker
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2 }
  let clock = 0
  performance.now = () => realNow() + clock
  const device = { createBuffer: () => ({ destroy() {} }), queue: { writeBuffer() {} } }
  const newWorld = () => new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 1024, workers: 1, merge: () => ({ kind: 'rows', words: new Int32Array(0), minY: 0, maxY: 0 }) })
  const asks = (w) => w.posted.filter((m) => m && typeof m.id === 'number')
  const col = (a) => `${a.level}:${a.sx}:${a.sz}`
  const error = (w, message = 'worker script failed to load') => w.onerror({ preventDefault() {}, message })
  try {
    console.log('5. world.ts: makers lost to onerror')
    {
      hired.length = 0
      const world = newWorld()
      world.update([0, 0, 0])
      const w1 = hired[0], lostCols = new Set(asks(w1).map(col))
      error(w1)
      check(hired.length === 2, `the first maker lost to onerror is replaced at once (${hired.length - 1} hired)`)
      world.update([0, 0, 0])
      const w2 = hired[1], again = asks(w2).map(col).filter((c) => lostCols.has(c))
      check(asks(w2).length > 0 && again.length === 0, `what it was making is held off, not asked of the next at once (${[...lostCols].join(' ')} → ${asks(w2).map(col).join(' ')})`)
      check([...lostCols].every((c) => { const [l, x, z] = c.split(':').map(Number); return world.holdOff.has(columnKey(l, x, z)) }), 'its columns are in the hold-off')
      // Lost again with no column made between, and then one that dies before it is asked anything: a broken script.
      error(w2)
      const afterSecond = hired.length
      world.update([0, 0, 0])
      check(afterSecond === 2 && hired.length === 2, `the second in a row is not hired at once (${hired.length - 1} hired)`)
      clock += 900; world.update([0, 0, 0])
      check(hired.length === 2, 'nor 0.9 s later')
      clock += 200; world.update([0, 0, 0])
      check(hired.length === 3, `but 1.1 s later (${hired.length - 1} hired)`)
      error(hired[2])
      clock += 1900; world.update([0, 0, 0])
      check(hired.length === 3, 'the third in a row, lost with nothing asked, waits past 1.9 s')
      clock += 200; world.update([0, 0, 0])
      check(hired.length === 4, `and is hired after 2 s (${hired.length - 1} hired)`)
      // A column made: the next loss is replaced at once again.
      clock += 5000; world.update([0, 0, 0])
      const w4 = hired[3], a = asks(w4)[0]
      check(Boolean(a), 'the fourth maker is asked for a column')
      if (a) w4.onmessage({ data: { id: a.id, level: a.level, sx: a.sx, sz: a.sz, y0: a.y0, sizes: new Uint32Array(0), words: new Uint32Array(0), ms: 1, refused: 0 } })
      error(w4)
      check(hired.length === 5, `after a column is made, the next maker lost is replaced at once (${hired.length - 1} hired)`)
      for (const w of hired) w.terminate()
    }

    console.log('6. world.ts: a column that stalls its maker')
    {
      hired.length = 0
      clock = 0
      const world = newWorld()
      world.update([0, 0, 0])
      const w1 = hired[0], stalledCols = new Set(asks(w1).map(col))
      clock += 25_000
      world.update([0, 0, 0])
      check(w1.terminated && hired.length === 2, `a stalled maker is replaced (${hired.length - 1} hired)`)
      const again = asks(hired[1]).map(col).filter((c) => stalledCols.has(c))
      check(asks(hired[1]).length > 0 && again.length === 0, `the stalled columns are held off, not asked of the next at once (${[...stalledCols].join(' ')} → ${asks(hired[1]).map(col).join(' ')})`)
      clock += 1100; world.update([0, 0, 0])
      check(world.stats.crashed === 1, 'and the next is not taken for stalled')
      for (const w of hired) w.terminate()
    }
  } finally {
    performance.now = realNow
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
    if (prevUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage
  }
  check(unhandled.length === 0, `no unhandled rejection anywhere (${unhandled.join(' | ') || 'none'})`)
} catch (e) {
  check(false, `the check itself threw: ${e?.stack ?? e}`)
} finally {
  globalThis.fetch = realFetch
  WebAssembly.instantiateStreaming = realInstantiate
}

if (failures.length) { console.log(`\nworker-recovery: ${failures.length} failed`); process.exit(1) }
console.log('\nworker-recovery: all passed')
process.exit(0)

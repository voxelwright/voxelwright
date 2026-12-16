// Ropes the page lets go of, and paged sector / worker edit boundaries (#412, #1876), driven in Node with no GPU and
// no browser: the real mover.ts and worker.ts under a fake `self` and a fake core, and the real World under fake workers.
//
//   1. mover.ts: `{ removeJoint }` removes the core's joint the page's handle names, once (#412 item 1): a second
//      removal, or a winch after it, asks the core nothing.
//   2. world.ts (paged Zero Legacy #1876): `fine: 1|2` shifted-grid mode is rejected loudly; with `fine: 0`, edits
//      track column membership (`reaching`), makers receive empty `edits` (mutable edits live in the paged worker),
//      `farCovered` is asked in world cells, and `refreshFar` re-asks the uncovered column.
//   3. worker.ts with `fine: 0`: an edit's heights are held against sector bounds so only the reached sector is made.
//
//   node test/joints-fine-sectors.mjs
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const unhandled = []
process.on('unhandledRejection', (reason) => { unhandled.push(String(reason?.message ?? reason)) })
const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)) }

const fakeSelf = () => {
  const me = { posted: [], closed: false, onmessage: null, addEventListener() {}, postMessage(msg) { me.posted.push(msg) }, close() { me.closed = true } }
  return me
}
const boot = async (path, self, tag) => {
  globalThis.self = self
  await import(`${path}?case=${tag}`)
  return self.onmessage
}
/** A core whose every export is counted with its arguments; `answers` says what some of them return. */
const fakeCore = (answers = {}) => {
  const calls = [], memory = new WebAssembly.Memory({ initial: 2 })
  const core = new Proxy({}, {
    get(_, name) {
      if (name === 'memory') return memory
      if (typeof name !== 'string' || name === 'then') return undefined
      return (...args) => { calls.push({ name, args }); return name in answers ? answers[name](...args) : name === 'edits_room' || name === 'bodies_words' ? 1024 : 0 }
    },
    has: () => true,
  })
  return { core, calls, memory }
}
const realFetch = globalThis.fetch, realInstantiate = WebAssembly.instantiateStreaming
const withCore = (core) => {
  globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
  WebAssembly.instantiateStreaming = async () => ({ instance: { exports: core } })
}

try {
  // ── 1. mover.ts ──
  console.log('1. mover.ts: { removeJoint } lets the rope go from the live solver')
  {
    const { core, calls } = fakeCore({ joints_add_rope: () => 77, joints_remove: () => 1, joints_set_winch: () => 1 })
    withCore(core)
    const self = fakeSelf()
    const on = await boot('../page/mover.ts', self, 'joints')
    const named = (n) => calls.filter((c) => c.name === n)
    // (onmessage does not hand back the work it starts: each ask is let run before the next)
    const send = async (data) => { on({ data }); await turns() }
    await send({ joint: { handle: 5, op: 'rope', a: 0, b: 1, at: [0, 10, 0], to: [0, 0, 0], length: 12, breaks: 0 } })
    await send({ winch: { handle: 5, speed: 3 } })
    check(named('joints_set_winch').length === 1 && named('joints_set_winch')[0].args[0] === 77, `a winch before removal reaches core joint 77 (${JSON.stringify(named('joints_set_winch').map((c) => c.args))})`)
    await send({ removeJoint: 5 })
    check(named('joints_remove').length === 1 && named('joints_remove')[0].args[0] === 77, `{ removeJoint: 5 } calls joints_remove(77) once (${JSON.stringify(named('joints_remove').map((c) => c.args))})`)
    await send({ removeJoint: 5 })
    await send({ winch: { handle: 5, speed: 3 } })
    check(named('joints_remove').length === 1, `a second { removeJoint: 5 } asks the core nothing (${named('joints_remove').length} calls)`)
    check(named('joints_set_winch').length === 1, `a winch on a removed handle asks the core nothing (${named('joints_set_winch').length} calls)`)
    await send({ removeJoint: 99 })
    check(named('joints_remove').length === 1, 'a handle never joined asks the core nothing')
    const answers = self.posted.filter((a) => a && !('wasmOnly' in a) && !('mem' in a))
    check(answers.length === 0, `a lone { removeJoint } is not answered, as a winch is not (${answers.length} answers)`)
  }

  // ── 2. world.ts ──
  const { World, SIDE } = await import('../page/world.ts')
  const hired = []
  class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.onerror = null; this.terminated = false; hired.push(this) }
    postMessage(msg) { this.posted.push(msg) }
    terminate() { this.terminated = true }
  }
  const prevWorker = globalThis.Worker, prevUsage = globalThis.GPUBufferUsage
  globalThis.Worker = FakeWorker
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2 }
  const device = { createBuffer: () => ({ destroy() {} }), queue: { writeBuffer() {} } }
  const X = 516_000, Y = 100, Z = 664_000
  const ball = { words: Int32Array.of(0, X + 2, Y + 2, Z + 2, 2, 0), box: [X, Y, Z, X + 4, Y + 4, Z + 4] }
  const row = (i) => ({ words: Int32Array.of(1, 1, X, X + 4, Y + i, Z, 7), box: [X, Y + i, Z, X + 4, Y + i + 1, Z + 1] })
  const asks = () => hired.flatMap((w) => w.posted.filter((m) => m && typeof m.id === 'number'))
  try {
    console.log('2. world.ts: paged-only fine=0 sector mapping, farCovered, refreshFar, and retired ?fine= rejection')
    {
      let rejectedFine = false
      try { new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 1 << 20, workers: 0, fine: 1 }) } catch (e) { rejectedFine = /retired/i.test(String(e)) }
      check(rejectedFine, 'World rejects legacy shifted-grid fine: 1 loudly (#1876)')

      const make = (levels) => new World(device, { grid: [4, 4, 4], levels, poolWords: 1 << 20, workers: 64, fine: 0 })
      const eye = [X, Y, Z]
      const sx = Math.floor(X / SIDE), sz = Math.floor(Z / SIDE)

      // Edit column membership (`reaching`) and paged maker asks (empty `edits`, `paged: true`).
      hired.length = 0
      const world = make(3)
      world.edit(ball)
      for (let i = 0; i < 8; i++) world.edit(row(i))
      check(world.reaching(sx, sz).includes(ball), `an edit at world x ${X} reaches sector ${sx}, ${sz} (reaching: ${world.reaching(sx, sz).length})`)
      world.update(eye)
      const posted = asks().filter((a) => a.level === 0 && a.sx === sx && a.sz === sz)
      check(posted.length > 0 && posted.every((a) => a.paged === true && a.edits.length === 0 && a.heights.length === 0), `paged makers receive empty edits for column ${sx}, ${sz} (${posted.length} asks)`)
      for (const w of hired) w.terminate()

      // farCovered and refreshFar: in world cells.
      hired.length = 0
      const far = make(1), seen = []
      far.farFrom = 0
      let covered = true
      far.farCovered = (x0, z0, x1, z1) => { seen.push([x0, z0, x1, z1]); return covered }
      far.update(eye)
      const mine = seen.find((s) => s[0] === sx * SIDE && s[1] === sz * SIDE)
      check(Boolean(mine) && mine[2] - mine[0] === SIDE && mine[3] - mine[1] === SIDE, `farCovered is asked of the eye's column in world cells, ${SIDE} a side (${JSON.stringify(mine ?? seen.slice(0, 2))})`)
      check(asks().length === 0, `columns the far model covers are not asked of a maker (${asks().length})`)
      covered = false
      far.refreshFar(X, Z, X + 1, Z + 1)
      far.update(eye)
      const again = asks().filter((a) => a.level === 0 && a.sx === sx && a.sz === sz)
      check(again.length > 0, `refreshFar at world x ${X}, z ${Z} makes sector ${sx}, ${sz} again (${asks().map((a) => `${a.sx},${a.sz}`).join(' ') || 'nothing asked'})`)
      for (const w of hired) w.terminate()
    }
  } finally {
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
    if (prevUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage
  }

  // ── 3. worker.ts ──
  console.log('3. worker.ts with fine 0: an edit\'s heights select only the reached sector')
  {
    const { core, calls, memory } = fakeCore({ sector_span: () => { new Int32Array(memory.buffer, 0, 2).set([-2, -1]); return 0 } })
    withCore(core)
    const self = fakeSelf()
    const on = await boot('../page/worker.ts', self, 'fine')
    await on({ data: { id: 1, level: 0, sx: 8_062, sz: 10_375, y0: 0, y1: 3, edits: new Int32Array(0), heights: Int32Array.of(100, 120) } })
    const made0 = calls.filter((c) => c.name === 'make_finer' || c.name === 'make_sector').map((c) => c.args[1])
    check(JSON.stringify(made0) === '[1]', `with fine 0 the edit at y 100..120 reaches sector 1 alone (made: ${JSON.stringify(made0)})`)
    const answer = self.posted.find((a) => a && a.id === 1)
    check(Boolean(answer) && !answer.failed, `the column is answered (${answer?.failed ?? 'ok'})`)
  }
  {
    const { core, calls, memory } = fakeCore({
      sector_span: () => { new Int32Array(memory.buffer, 0, 2).set([0, 1]); return 0 },
      paged_make_sector: (_, y) => y === 0 ? 1 : -1,
      paged_packet: () => { new Uint32Array(memory.buffer, 64, 1)[0] = 7; return 64 },
    })
    withCore(core)
    const self = fakeSelf()
    const on = await boot('../page/worker.ts', self, 'direct')
    for (const y of [0, 1]) await on({ data: { id: 2 + y, level: 0, sx: 0, sz: 0, y0: y, y1: y, paged: true, edits: new Int32Array(0), heights: new Int32Array(0) } })
    check(self.posted.find(a => a.id === 2)?.words[0] === 7, 'paged solids use the direct packet buffer')
    check(Boolean(self.posted.find(a => a.id === 3)?.failed), 'a refused packet fails the column instead of installing air')
    check(!calls.some(c => ['make_sector', 'make_finer', 'tree_words', 'paged_encode'].includes(c.name)), 'paged asks skip the tree entirely')
  }
  check(unhandled.length === 0, `no unhandled rejection (${unhandled.join(' | ') || 'none'})`)
} catch (e) {
  check(false, `the check itself threw: ${e?.stack ?? e}`)
} finally {
  globalThis.fetch = realFetch
  WebAssembly.instantiateStreaming = realInstantiate
}

if (failures.length) { console.log(`\njoints-fine-sectors: ${failures.length} failed`); process.exit(1) }
console.log('\njoints-fine-sectors: all passed')
process.exit(0)

// Ropes the page lets go of, and edits under finer cells (#412, #397), driven in Node with no GPU and no browser: the
// real mover.ts and worker.ts under a fake `self` and a fake core, and the real World under fake workers.
//
//   1. mover.ts: `{ removeJoint }` removes the core's joint the page's handle names, once (#412 item 1): a second
//      removal, or a winch after it, asks the core nothing.
//   2. world.ts with `fine` 1 and 2 (#397): an edit's box is in the world's cells and a sector's in the finest, so an
//      edit at world x 516,000 reaches sector 16,125 (fine 1), not 8,062. `tidy` hands `merge` the column in the world's
//      cells at the world's lod, `farCovered` is asked in the world's cells, and `refreshFar` takes the world's cells.
//      With `fine` 0 nothing changes.
//   3. worker.ts with `fine` 1: an edit's heights (world cells) are scaled before they are held against a sector's
//      (finest cells), so the sector it reaches is made even above the column's span, and only that one.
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
    for (const fine of [0, 1, 2]) {
      console.log(`2. world.ts with fine ${fine}`)
      const scale = 1 << fine, merges = []
      const make = (levels) => new World(device, {
        grid: [4, 4, 4], levels, poolWords: 1 << 20, workers: 64, fine,
        merge: (edits, lod, x0, x1, z0, z1) => { merges.push({ lod, x0, x1, z0, z1, n: edits.length }); return { words: Int32Array.of(2, 0), box: [x0, Y, z0, x1, Y + 1, z1] } },
      })
      const eye = [X * scale, Y * scale, Z * scale]
      // The finest sector holding the edit, as the levels count them (in the finest cells).
      const sx = Math.floor((X * scale) / SIDE), sz = Math.floor((Z * scale) / SIDE)
      const wrong = Math.floor(X / SIDE)
      if (fine === 1) check(sx === 16_125 && wrong === 8_062, `the sector of world x ${X} under fine 1 is 16,125, not 8,062 (${sx}, ${wrong})`)

      // touch: what reaches a column, by its sectors in the finest cells.
      hired.length = 0
      const world = make(3)
      world.edit(ball)
      const reached = world.reaching(sx, sz).includes(ball)
      check(reached, `an edit at world x ${X} reaches finest sector ${sx}, ${sz} (reaching: ${world.reaching(sx, sz).length})`)
      if (fine) check(!world.reaching(wrong, Math.floor(Z / SIDE)).includes(ball), `and not sector ${wrong}, the world's cells read as the finest`)

      // tidy: eight edits of rows in the column, asked for round the eye, are merged in the world's cells.
      for (let i = 0; i < 8; i++) world.edit(row(i))
      world.update(eye)
      for (let level = 0; level < 3; level++) {
        const size = SIDE << level, col = Math.floor((X * scale) / size), colZ = Math.floor((Z * scale) / size)
        const want = { lod: Math.max(0, level - fine), x0: Math.floor((col * size) / scale), x1: Math.ceil(((col + 1) * size) / scale), z0: Math.floor((colZ * size) / scale), z1: Math.ceil(((colZ + 1) * size) / scale) }
        const got = merges.find((m) => m.x0 <= X && X < m.x1 && m.z0 <= Z && Z < m.z1 && m.lod === want.lod && m.x0 === want.x0 && m.x1 === want.x1 && m.z0 === want.z0 && m.z1 === want.z1)
        check(Boolean(got), `level ${level}: merge gets the column in world cells x ${want.x0}..${want.x1}, z ${want.z0}..${want.z1}, lod ${want.lod} (got ${JSON.stringify(merges.map((m) => [m.lod, m.x0, m.x1, m.z0, m.z1]))})`)
      }
      const posted = asks().filter((a) => a.level === 0 && a.sx === sx && a.sz === sz)
      check(posted.length > 0 && posted.every((a) => a.edits.length > 0 && a.heights.length > 0), `the column at finest sector ${sx}, ${sz} is asked with its edits (${posted.length} asks)`)
      for (const w of hired) w.terminate()

      if (!fine) {
        // Cut just below a pending column, so only its thin asphalt cap is affected.
        // The replacement ask must still carry the out-of-sector cut to the maker.
        hired.length = 0
        const road = new World(device, {
          grid: [4, 4, 4], levels: 2, poolWords: 1 << 20, workers: 64, surveyedWalls: true, bricks: true,
        })
        road.update(eye)
        for (const lod of [0, 1]) {
          const ask = asks().find(a => a.level === lod && a.sx === (sx >> lod) && a.sz === (sz >> lod))
          const y = ask.y0 * (SIDE << lod) - (2 << lod)
          const cut = { words: Int32Array.of(1, 1, X, X + 1, y, Z, 0), box: [X, y, Z, X + 1, y + 1, Z + 1] }
          road.edit(cut)
          road.update(eye)
          const sent = asks().find(a => a.id > ask.id && a.sx === ask.sx && a.sz === ask.sz && a.level === lod && a.y0 === ask.y0 && a.edits.length)
          check(sent && sent.heights[0] <= y - (1 << lod) && sent.heights[1] >= y + 1 + (2 << lod),
            `L${lod} rebuild includes surface support outside its Y boundary`)
        }
        for (const w of hired) w.terminate()
      }

      // farCovered and refreshFar: in the world's cells.
      hired.length = 0
      const far = make(1), seen = []
      far.farFrom = 0
      let covered = true
      far.farCovered = (x0, z0, x1, z1) => { seen.push([x0, z0, x1, z1]); return covered }
      far.update(eye)
      const span = Math.floor(SIDE / scale) || 1
      const mine = seen.find((s) => s[0] === Math.floor((sx * SIDE) / scale) && s[1] === Math.floor((sz * SIDE) / scale))
      check(Boolean(mine) && mine[2] - mine[0] === span && mine[3] - mine[1] === span, `farCovered is asked of the eye's column in world cells, ${span} a side (${JSON.stringify(mine ?? seen.slice(0, 2))})`)
      check(seen.every((s) => s[0] < 2 * X && s[1] < 2 * Z) || fine === 0, `no farCovered ask is in the finest cells (${JSON.stringify(seen.slice(0, 1))})`)
      check(asks().length === 0, `columns the far model covers are not asked of a maker (${asks().length})`)
      covered = false
      far.refreshFar(X, Z, X + 1, Z + 1)
      far.update(eye)
      const again = asks().filter((a) => a.level === 0 && a.sx === sx && a.sz === sz)
      check(again.length > 0, `refreshFar at world x ${X}, z ${Z} makes finest sector ${sx}, ${sz} again (${asks().map((a) => `${a.sx},${a.sz}`).join(' ') || 'nothing asked'})`)
      for (const w of hired) w.terminate()
    }
  } finally {
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
    if (prevUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage
  }

  // ── 3. worker.ts ──
  console.log('3. worker.ts with fine 1: an edit\'s heights are held against the sector in the finest cells')
  {
    // The column's span is below every sector asked (lo -4, hi -1 once doubled): only what an edit reaches is made.
    const { core, calls, memory } = fakeCore({ sector_span: () => { new Int32Array(memory.buffer, 0, 2).set([-2, -1]); return 0 } })
    withCore(core)
    const self = fakeSelf()
    const on = await boot('../page/worker.ts', self, 'fine')
    // An edit from world y 100 to 120: finest 200 to 240, in sector 3 (192..256) at level 0.
    await on({ data: { id: 1, level: 0, sx: 16_125, sz: 20_750, y0: 0, y1: 3, edits: new Int32Array(0), heights: Int32Array.of(100, 120), fine: 1 } })
    const made = calls.filter((c) => c.name === 'make_finer' || c.name === 'make_sector').map((c) => c.args[1])
    check(JSON.stringify(made) === '[3]', `only sector 3 is made (made: ${JSON.stringify(made)})`)
    const answer = self.posted.find((a) => a && a.id === 1)
    check(Boolean(answer) && !answer.failed, `the column is answered (${answer?.failed ?? 'ok'})`)
    // fine 0: heights and sectors are both the world's cells, as before.
    calls.length = 0
    await on({ data: { id: 2, level: 0, sx: 8_062, sz: 10_375, y0: 0, y1: 3, edits: new Int32Array(0), heights: Int32Array.of(100, 120) } })
    const made0 = calls.filter((c) => c.name === 'make_finer' || c.name === 'make_sector').map((c) => c.args[1])
    check(JSON.stringify(made0) === '[1]', `with fine 0 the edit at y 100..120 reaches sector 1 alone, as before (made: ${JSON.stringify(made0)})`)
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

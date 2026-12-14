// #1763. Real Wasm maker and receiver, with a recording queue for publication
// ordering. brickmap-paged.mjs separately reads real device buffers in SF.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fineRows, rows } from '../page/edits.ts'
import { BrickPages, brickAsks, pagedBudget, residentChain } from '../page/paged-bricks.ts'
import { Level, MISSING, READY, STALE } from '../page/world-slots.ts'
import { World } from '../page/world.ts'
import { materials } from '../page/march/materials.ts'

const MiB = 1 << 20, paletteWords = (65536 / 4) + 8192
const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const open = () => new WebAssembly.Instance(module).exports
const magic = 0x32444d42
const maker = open()
maker.world_podium(1)

function make(kind, snapshot = true, sx = 0) {
  const x = sx * 64 + 31
  const { words } = rows([x, x + 1, 550, 31, kind], [x, 550, 31, x + 1, 551, 32])
  return encode(words, sx, snapshot, [31, 38, 31, 32, 39, 32])
}

function encode(words, sx, snapshot, box) {
  const ptr = maker.edits_room(words.length)
  new Int32Array(maker.memory.buffer, ptr, words.length).set(words)
  const n = maker.make_sector(sx, 8, 0, 0)
  const count = maker.paged_encode(sx, 8, 0, 0, n, Number(snapshot), ...box)
  assert.ok(count > 0)
  const at = maker.paged_packet()
  return new Uint32Array(maker.memory.buffer, at, count).slice()
}

function apply(core, packet) {
  const at = core.paged_room(packet.length)
  new Uint32Array(core.memory.buffer, at, packet.length).set(packet)
  return core.paged_apply_bmd2()
}

test('BMD2 starts with the renderer’s material finishes and quantizes only once', () => {
  const table = materials()
  for (let i = 1; i < 16; i++) for (const polished of [0, 128]) {
    const rough = Math.min(table[8 * i + 4], polished ? 0.22 : 1)
    const seed = make(0x2200 | i | polished)
    assert.equal(seed[17] >>> 20 & 15, Math.round(15 * Math.sqrt(rough)), `material ${i}, flags ${polished}`)
  }
})

test('tier budgets cap a single binding at either adapter limit and on constrained devices', () => {
  const limits = { maxBufferSize: 2048 * MiB, maxStorageBufferBindingSize: 2048 * MiB, maxStorageBuffersPerShaderStage: 8 }
  for (const [tier, mb] of Object.entries({ min: 96, med: 192, high: 384, ultra: 768 })) {
    assert.equal(pagedBudget(limits, tier, false), mb)
    assert.ok(pagedBudget(limits, tier, true) <= 112)
    assert.equal(pagedBudget(limits, tier, true, 2048), 112)
  }
  assert.equal(pagedBudget(limits, 'ultra', false, 2048), 1024)
  assert.equal(pagedBudget({ ...limits, maxStorageBufferBindingSize: 128 * MiB }, 'high', false), 128)
  assert.equal(pagedBudget({ ...limits, maxBufferSize: 64 * MiB + 123 }, 'high', false), 64)
  assert.throws(() => pagedBudget({ ...limits, maxStorageBuffersPerShaderStage: 7 }, 'min', false))
  assert.throws(() => pagedBudget({ ...limits, maxBufferSize: 1 }, 'min', false))
})

test('Wasm BMD2 accepts exact revisions, rejects a gap or a corrupt tail atomically and retains the ACK', () => {
  const c = open()
  c.paged_open(MiB)
  const seed = make(0xf90b)
  assert.deepEqual([...seed.subarray(0, 5)], [magic, 2, 0, 0, 1])
  assert.equal(seed[9], 0xc0000000) // snapshot with edited footprint
  assert.equal((seed[17] >>> 20) & 15, Math.round(Math.sqrt(0.05) * 15))
  seed[2] = 1
  seed[3] = 17
  assert.equal(apply(c, seed), 1)
  assert.equal(apply(c, seed), -2)
  const used = c.paged_stat(1)
  const replacement = make(0x5518, false)
  assert.equal(replacement[9], 0)
  assert.equal(replacement.length, 16)
  replacement[2] = 2
  replacement[3] = 16
  assert.equal(apply(c, replacement), -2)
  replacement[3] = 18
  replacement[2] = 3
  assert.equal(apply(c, replacement), -3)
  replacement[2] = 2
  const both = Uint32Array.of(...replacement, ...make(0x2203, true, -1).subarray(5))
  both[4] = 2
  assert.equal(apply(c, both.subarray(0, -1)), -1)
  assert.deepEqual([1, 4, 5, 6].map(i => c.paged_stat(i)), [used, 1, 17, 1])
  assert.equal(apply(c, both), 2)
  assert.deepEqual([4, 5, 6].map(i => c.paged_stat(i)), [2, 18, 2])
  const changes = new Int32Array(c.memory.buffer, c.paged_changes(), 14)
  assert.equal(changes[7], -1)
  assert.equal(c.paged_room(4 * MiB + 1), 0)
  assert.equal(c.paged_install(0, 8, 0, 0), -1)
  assert.deepEqual([4, 5, 6].map(i => c.paged_stat(i)), [2, 18, 2])
})

test('invalid receiver state or maker bounds fail closed without a Wasm trap', () => {
  const c = open()
  assert.equal(c.paged_apply_bmd2(), -1)
  assert.equal(c.paged_open(1024), 0)
  assert.equal(c.paged_flush(), 0)
  assert.equal(c.paged_open(MiB), 1)
  for (const bounds of [[-1, 0, 0, 1, 1, 1], [0, 0, 0, 65, 1, 1], [1, 1, 1, 1, 1, 1]]) {
    assert.equal(c.paged_encode(0, 0, 0, 0, 0, 1, ...bounds), 0)
  }
  assert.equal(c.paged_encode(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), 0)
  assert.equal(c.paged_encode(0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0), 11)
})

test('dirty boxes clip at negative seams, with fresh seeds for provisional and old-build slots', () => {
  const levels = Array.from({ length: 6 }, (_, i) => new Level(i, [4, 4, 4]))
  for (const l of levels) { l.origin = [-2, -2, -2]; l.state.fill(READY) }
  const l = levels[0], slot = l.slot(-1, -1, -1)
  const box = [-1, -1, -1, 1, 1, 1]
  assert.ok(residentChain(levels, box, 1))
  l.invalidate(slot)
  l.dispatch(slot, 2)
  const ask = () => brickAsks(l, -1, -1, -1, -1, [{ box }], new Map([[slot, box]]), 1)[0]
  assert.deepEqual(ask(), { box: [63, 62, 63, 64, 64, 64], snapshot: false })
  l.provisional[slot] = 1
  assert.ok(ask().snapshot)
  assert.ok(!residentChain(levels, box, 1))
  l.provisional[slot] = 0
  l.previousCore = new Uint8Array(l.state.length)
  l.previousCore[slot] = 1
  assert.ok(ask().snapshot)
  assert.ok(!residentChain(levels, box, 1))
})

test('a forced replacement retains the whole edited footprint, including a pending removal', () => {
  const l = new Level(0, [4, 4, 4])
  l.origin = [0, 0, 0]
  const slot = l.slot(0, 0, 0)
  l.state[slot] = STALE
  l.dispatch(slot, 7)
  const reach = [{ box: [8, 8, 8, 14, 14, 14] }]
  const pending = new Map([[slot, [40, 40, 40, 46, 46, 46]]])
  assert.deepEqual(brickAsks(l, 0, 0, 0, 0, reach, pending, 0, new Set([slot]))[0],
    { box: [8, 8, 8, 46, 46, 46], snapshot: true })
  l.provisional[slot] = 2
  assert.deepEqual(brickAsks(l, 0, 0, 0, 0, [], pending, 0)[0],
    { box: pending.get(slot), snapshot: true })
})

function setup(poolWords = MiB, extra = {}) {
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 }
  const writes = []
  const device = {
    createBuffer: d => ({ ...d, destroy() {} }),
    queue: { writeBuffer(buffer, offset, data, start = 0, count = data.length) {
      assert.ok(offset >= 0 && offset + count * 4 <= buffer.size)
      writes.push(buffer.label)
    } },
    createCommandEncoder: () => ({ copyBufferToBuffer() {}, finish() {} }),
  }
  const world = new World(device, { grid: [4, 4, 4], levels: 1, poolWords, workers: 0, pagedCore: module, ...extra })
  world.update([32, 550, 32])
  const l = world.levels[0], slot = l.slot(0, 8, 0)
  const take = (id, words, sx = 0, sz = 0) => world.take({ id, level: 0, sx, sz, y0: 8,
    sizes: Uint32Array.of(words.length), words, ms: 1, refused: 0 })
  return { world, writes, l, slot, take, device }
}

test('a stale maker never publishes and a rejected replacement keeps the last confirmed root', () => {
  const { world, l, slot, take } = setup()
  try {
    assert.ok(l.dispatch(slot, 10))
    take(9, make(0x2203))
    assert.equal(world.paged.stats.revision, 0)
    take(10, make(0x5503))
    assert.equal(l.state[slot], READY)
    const root = l.top[slot]
    assert.ok(root > 0)
    l.invalidate(slot)
    l.dispatch(slot, 11)
    take(11, make(0x6603, false).subarray(0, -1))
    assert.equal(l.state[slot], STALE)
    assert.equal(l.top[slot], root)
    assert.equal(world.paged.stats.revision, 1)
    assert.match(world.stats.lastFailure.message, /BMD2/)
    assert.ok(world.paged.reseed.has(slot))
    assert.ok(l.dispatch(slot, 12))
    take(12, make(0x6603))
    assert.equal(l.state[slot], READY)
    assert.equal(world.paged.stats.revision, 2)
    assert.ok(!world.paged.reseed.has(slot))
  } finally { world.destroy() }
})

test('the receiver recycles a cold rim directory for a near miss in a tiny pool', () => {
  // Three pages hold records, compact pointer tables and nine directories.
  const { world, l, slot, take } = setup(paletteWords + 3 * 3072)
  try {
    let id = 0
    for (const [x, z] of [[-2, -2], [-2, -1], [-2, 0], [-2, 1], [-1, -2], [0, -2], [1, -2], [1, 1], [0, 1], [1, 0], [0, 0]]) {
      const packet = make(0x2203)
      packet[5] = x
      packet[7] = z
      assert.deepEqual(world.reaching(x, z), [])
      assert.ok(l.dispatch(l.slot(x, 8, z), ++id))
      take(id, packet, x, z)
      if (id === 10) assert.equal(world.evictedKeys.size, 0, 'a rim miss must not churn other rim slots')
    }
    assert.equal(l.state[slot], READY)
    assert.equal(world.paged.stats.sectors, 9)
    assert.equal(world.paged.stats.revision, 10)
    assert.ok(world.paged.stats.committedBytes <= world.poolBuffer.size)
    assert.equal(world.evictedKeys.size, 1)
  } finally { world.destroy() }
})

test('a portal transfers outstanding dirty boxes with their sector data', () => {
  const { world, l, slot, take } = setup()
  const other = setup().world
  try {
    l.dispatch(slot, 13)
    take(13, make(0x2203))
    world.edit(rows([31, 32, 550, 31, 0x5503], [31, 550, 31, 32, 551, 32]))
    assert.ok(world.pendingL0EditBoxes.has(slot))
    world.trade(other)
    assert.equal(other.levels[0], l)
    assert.ok(other.pendingL0EditBoxes.has(slot))
    assert.equal(other.paged.stats.sectors, 1)
    assert.equal(world.pendingL0EditBoxes.size, 0)
    assert.equal(world.paged.stats.sectors, 0)
  } finally { world.destroy(); other.destroy() }
})

test('a portal checks both receivers before moving either world across builds', () => {
  const a = setup(), b = setup()
  try {
    const replacement = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
    a.world.recore('blob:next', replacement)
    column(a.world, 0, 8, make(0xf90b), 1)
    column(b.world, 0, 8, make(0x5508), 2)
    const [mine, theirs] = [a.world.paged, b.world.paged]
    b.world.paged.drop(b.l, b.slot) // simulate a receiver that cannot export its last slot
    assert.throws(() => a.world.trade(b.world), /Missing paged sector/)
    assert.equal(a.world.levels[0], a.l)
    assert.equal(b.world.levels[0], b.l)
    assert.equal(a.world.paged, mine)
    assert.equal(b.world.paged, theirs)
    b.l.invalidate(b.slot)
    column(b.world, 0, 8, make(0x5508), 3)
    a.world.trade(b.world)
    assert.equal(a.world.paged.module, replacement)
    assert.equal(b.world.paged.module, module)
    assert.equal(a.world.paged.stats.sideBytes, 0)
    assert.ok(b.world.paged.stats.sideBytes > 0)
    assert.equal(a.world.levels[0], b.l)
    assert.equal(b.world.levels[0], a.l)
  } finally { a.world.destroy(); b.world.destroy() }
})

test('uploads precede top pointers, idle flushes cost nothing and Studio drops the Wasm shadow', () => {
  const { world, l, slot, take, device, writes } = setup()
  try {
    writes.length = 0
    l.dispatch(slot, 12)
    const packet = make(0x2203)
    take(12, packet)
    const before = world.paged.stats.uploaded
    const staged = world.frameUploadBytes
    world.flush()
    assert.equal(staged, world.paged.stats.uploaded - before)
    assert.ok(staged > packet.byteLength)
    assert.equal(world.paged.stagedBytes, 0)
    assert.equal(writes.at(-1), 'boxes')
    assert.equal(writes[0], 'trees')
    writes.length = 0
    world.flush()
    assert.equal(writes.length, 0)
    device.queue.submit = () => {}
    world.releaseForStudio()
    assert.equal(world.paged, undefined)
    assert.equal(world.poolBuffer.size, MiB)
    world.resumeFromStudio()
    assert.equal(world.paged.stats.sectors, 0)
    assert.equal(world.poolBuffer.size, 4 * MiB)
    world.flush()
    assert.equal(world.paged.stats.uploaded, paletteWords * 4)
  } finally { world.destroy() }
})

function column(world, level, y, data, id, x = 0, z = 0) {
  const l = world.levels[level], slot = l.slot(x, y, z)
  assert.ok(l.holds(x, y, z))
  l.queue(slot)
  assert.ok(l.dispatch(slot, id), `L${level} y${y} state ${l.state[slot]}`)
  world.take({ id, level, sx: x, sz: z, y0: y, sizes: Uint32Array.of(data.length), words: data, ms: 1, refused: 0 })
}

test('a removal outside L0 survives out-of-order coarse answers and queued reductions', () => {
  const { world, l, slot } = setup(MiB, { levels: 6 })
  try {
    let id = 0
    const air = new Uint32Array()
    for (let i = 0; i < 6; i++) column(world, i, 8 >> i, air, ++id)
    const at = i => world.levels[i].slot(0, 8 >> i, 0)
    world.edit(rows([31, 32, 550, 31, 0x2208], [31, 550, 31, 32, 551, 32]))
    column(world, 0, 8, make(0x2208, false), ++id)
    assert.ok(world.levels[2].top[at(2)])
    assert.ok(world.paged.stats.pending)
    world.release(l, slot)
    world.swap([])
    for (const i of [5, 4, 3, 2, 1]) column(world, i, 8 >> i, air, ++id)
    for (let i = 0; i < 10 && world.paged.stats.pending; i++) world.paged.advance()
    assert.equal(world.paged.stats.pending, 0)
    assert.deepEqual(world.levels.slice(1).map((l, i) => l.top[at(i + 1)]), [0, 0, 0, 0, 0])
  } finally { world.destroy() }
})

test('a dropped L0 seam cannot leave its upper brick in a coarser sector after undo', () => {
  const { world, l, slot } = setup(MiB, { levels: 6, bricks: true, surveyedWalls: true })
  try {
    let id = 0
    const air = new Uint32Array()
    for (let i = 0; i < 6; i++) for (const y of new Set([7 >> i, 8 >> i])) column(world, i, y, air, ++id)
    const lower = rows([31, 32, 511, 31, 0x2208], [31, 511, 31, 32, 512, 32])
    assert.ok(residentChain(world.levels, lower.box, 1))
    world.edit(lower)
    // Model the layer supported just above the edit, at a seam shared
    // by L0, L1, L2 and L3. Let it reach all the held parents first.
    const upper = rows([31, 32, 512, 31, 0x2208], [31, 512, 31, 32, 513, 32])
    column(world, 0, 7, air, ++id)
    column(world, 0, 8, encode(upper.words, 0, false, [31, 0, 31, 32, 1, 32]), ++id)
    const parents = world.levels.slice(1)
    const at = p => p.slot(0, 8 >> p.index, 0)
    for (let i = 0; i < 10 && world.paged.stats.pending; i++) world.paged.advance()
    assert.ok(parents.every(p => p.top[at(p)]))
    world.release(l, slot)
    world.swap([])
    assert.deepEqual(parents.map(p => p.state[at(p)]), Array(5).fill(STALE))
    for (let i = 5; i > 0; i--) column(world, i, 8 >> i, air, ++id)
    for (let i = 0; i < 10 && world.paged.stats.pending; i++) world.paged.advance()
    assert.ok(parents.every(p => !p.top[at(p)]))
  } finally { world.destroy() }
})

test('a near miss can reuse larger slots for a new size class, and shifting wakes blocked columns', () => {
  const { world, l, slot } = setup(paletteWords + 3 * 3072)
  try {
    let id = 0
    for (const [x, z] of [[-2, -2], [-2, -1], [-2, 0], [-2, 1], [-1, -2], [0, -2], [1, -2], [1, 1], [0, 1], [1, 0]]) {
      const p = make(0x2203)
      p[5] = x; p[7] = z
      column(world, 0, 8, p, ++id, x, z)
    }
    assert.equal(world.poolFullKeys.size, 1)
    const edit = rows([30, 31, 550, 31, 0x5503, 31, 32, 550, 31, 0xf90b], [30, 550, 31, 32, 551, 32])
    const p = encode(edit.words, 0, true, [0, 0, 0, 0, 0, 0])
    assert.equal(p[11] >> 12 & 7, 1)
    column(world, 0, 8, p, ++id)
    assert.equal(l.state[slot], READY)
    assert.ok(world.paged.stats.attrBytes)
    assert.ok(world.paged.stats.committedBytes <= world.poolBuffer.size)
    world.update([192, 550, 32])
    world.flush()
    assert.equal(world.poolFullKeys.size, 0)
  } finally { world.destroy() }
})

test('retiring a shell covers the extra sector reached by a later fine stroke', () => {
  const { world, l } = setup(MiB, { levels: 3, bricks: true, surveyedWalls: true })
  try {
    const shell = rows([31, 32, 550, 31, 0x2208], [31, 550, 31, 32, 551, 32])
    Object.assign(shell, { walkInShell: true, walkInGroup: 1 })
    world.onRetireWalkIns = () => {}
    world.edit(shell)
    world.edit(fineRows(Int32Array.of(124, 128, 575 * 4, 124, 0x2203), [31, 575, 31, 32, 576, 32]))
    for (const ll of world.levels) ll.state.fill(READY)
    world.pendingL0EditBoxes.clear()
    assert.ok(world.retireWalkIns([1]))
    const seam = l.slot(0, 9, 0)
    assert.equal(l.state[seam], STALE)
    assert.ok(l.dispatch(seam, 3))
    for (const y of [8, 9]) {
      const ask = brickAsks(l, 0, 0, y, y, world.reaching(0, 0), world.pendingL0EditBoxes, 1, world.paged.reseed)[0]
      assert.deepEqual(ask, { box: [0, 0, 0, 64, 64, 64], snapshot: true })
    }
    assert.equal(world.levels[1].state[world.levels[1].slot(0, 4, 0)], STALE)
  } finally { world.destroy() }
})

test('retiring a shell follows a later fine stroke after the column leaves the L0 box', () => {
  const { world, l } = setup(MiB, { levels: 6, bricks: true, surveyedWalls: true })
  try {
    world.onRetireWalkIns = () => {}
    const shell = rows([31, 32, 576, 31, 0x2208], [31, 576, 31, 32, 577, 32])
    world.edit({ ...shell, walkInShell: true, walkInGroup: 1 })
    world.edit(fineRows(Int32Array.of(124, 128, 639 * 4, 124, 0x2203), [31, 639, 31, 32, 640, 32]))
    world.update([256, 600, 32])
    assert.ok(!world.inBoxXZ(l, 0, 0))
    const parent = world.levels[1]
    assert.ok(parent.holds(0, 5, 0))
    column(world, 1, 5, Uint32Array.of(0x2203), 10)
    assert.ok(world.retireWalkIns([1]))
    assert.equal(parent.state[parent.slot(0, 5, 0)], STALE)
  } finally { world.destroy() }
})

test('a deferred column retries all provisional sectors without replaying events', () => {
  const { world, l } = setup()
  try {
    world.uploadBudgetBytes = 2048
    world.takeBudgetMs = 100
    let events = 0
    world.onPillarEvents = () => { events++ }
    for (const x of [0, 1]) {
      const words = make(0x2203, true, x)
      const id = x + 1
      assert.ok(l.dispatch(l.slot(x, 8, 0), id))
      if (x) assert.ok(l.dispatch(l.slot(x, 7, 0), id))
      world.pendingTakes.push({ id, level: 0, sx: x, sz: 0, y0: 8 - x, ms: 1, refused: 0, pillarEvents: {}, lacking: x === 1,
        words, sizes: x ? Uint32Array.of(0, words.length) : Uint32Array.of(words.length) })
    }
    const before = world.paged.stats.uploaded
    assert.equal(world.drainPendingTakes(), 1)
    assert.equal(world.pendingTakeCount, 1)
    assert.equal(world.paged.stats.sectors, 2)
    assert.ok(l.awaits(l.slot(1, 8, 0), 2))
    world.flush()
    assert.ok(world.paged.stats.uploaded - before <= 2048)
    world.update([32, 550, 32])
    assert.equal(world.pendingTakeCount, 0)
    assert.equal(world.paged.stats.sectors, 3)
    assert.equal(world.paged.stats.revision, 3)
    assert.equal(world.stats.boxes[0].made, 3)
    assert.equal(events, 2)
    const pair = [l.slot(1, 7, 0), l.slot(1, 8, 0)]
    assert.deepEqual(pair.map(s => l.provisional[s]), [2, 2])
    assert.equal(world.again.length, 1)
    world.again[0].due = 0
    world.retry()
    assert.deepEqual(pair.map(s => l.state[s]), [STALE, STALE])
  } finally { world.destroy() }
})

test('hot reload reconciles changed slots, rejects incompatible receivers and follows the new module after Studio', async () => {
  const { world, l, slot, device } = setup()
  try {
    column(world, 0, 8, make(0xf9bb), 1)
    column(world, 0, 7, Uint32Array.of(0x5508), 2)
    world.flush()
    const receiver = world.paged
    const incompatible = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
    assert.throws(() => world.recore('blob:incompatible', incompatible), /paged brick pool/)
    assert.equal(world.paged, receiver)
    assert.equal(l.state[slot], READY)
    const replacement = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
    const cancelled = new AbortController()
    await receiver.prepareReload(replacement, world.options.poolWords, cancelled.signal)
    cancelled.abort()
    assert.equal(receiver.handoff, undefined)
    assert.equal(l.state[slot], READY)
    await assert.rejects(receiver.prepareReload(replacement, world.options.poolWords, cancelled.signal), { name: 'AbortError' })
    const controller = new AbortController()
    await receiver.prepareReload(replacement, world.options.poolWords, controller.signal)
    l.invalidate(l.slot(0, 7, 0))
    column(world, 0, 7, Uint32Array.of(0x6608), 3)
    world.release(l, slot)
    column(world, 0, 8, make(0x5508), 4)
    world.recore('blob:next', replacement)
    controller.abort()
    assert.equal(world.paged.module, replacement)
    assert.equal(world.paged.stats.sectors, 2)
    assert.equal(l.state[slot], STALE)
    assert.ok(l.previousCore[slot] && l.top[slot] > 0 && l.at[slot] === l.top[slot])
    assert.equal(l.top[l.slot(0, 7, 0)] & 0xffff, 0x6608)
    assert.equal(world.paged.stats.sideBytes, 0, 'evicted sideband must not survive in the new core')
    column(world, 0, 8, make(0x5508), 5)
    assert.equal(l.state[slot], READY)
    assert.equal(l.previousCore[slot], 0)
    device.queue.submit = () => {}
    world.releaseForStudio()
    assert.throws(() => world.recore('blob:bad-studio', incompatible), /paged brick pool/)
    const badExports = readFileSync(new URL('../page/core.wasm', import.meta.url))
    badExports.write('paged_snapsh0t', badExports.indexOf('paged_snapshot'))
    assert.throws(() => world.recore('blob:old', new WebAssembly.Module(badExports)), /paged brick format/)
    assert.throws(() => BrickPages.open(module, world.options.poolWords, receiver.signature ^ 1), /paged brick format/)
    assert.ok(world.resting && !world.paged)
    world.resumeFromStudio()
    assert.equal(world.paged.module, replacement)
    assert.equal(world.paged.stats.sectors, 0)
    world.releaseForStudio()
    world.recore('blob:good-studio', module)
    assert.ok(world.resting && !world.paged)
    world.resumeFromStudio()
    assert.equal(world.paged.module, module)
  } finally { world.destroy() }
})

test('maker rollback uses the boot receiver even when the failed core cannot export its picture', t => {
  const warnings = t.mock.method(console, 'warn', () => {})
  const prev = globalThis.Worker
  globalThis.Worker = class { postMessage() {} terminate() {} }
  try {
    for (const broken of [false, true]) {
      const { world, l, slot } = setup()
      try {
        world.workers.push(world.hire())
        world.recore('blob:candidate', new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url))))
        column(world, 0, 8, make(0x5508), 10)
        if (broken) world.paged.drop(l, slot)
        for (const id of [11, 12, 13]) {
          world.workers[0].worker.onmessage({ data: { id, level: 0, sx: 1, sz: 0, y0: 8, failed: 'trap' } })
        }
        assert.ok(world.coreReverted)
        assert.equal(world.paged.module, module)
        assert.equal(world.paged.stats.sectors, broken ? 0 : 1)
        assert.equal(l.state[slot], broken ? MISSING : STALE)
        assert.equal(l.at[slot] < 0, broken)
        column(world, 0, 8, make(0x5508), 14)
        assert.equal(l.state[slot], READY)
      } finally { world.destroy() }
    }
    assert.equal(warnings.mock.callCount(), 1)
    assert.match(warnings.mock.calls[0].arguments[0], /Rebuilding paged sectors/)
  } finally { globalThis.Worker = prev }
})

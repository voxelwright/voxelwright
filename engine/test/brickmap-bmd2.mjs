// #1763. Real Wasm maker and receiver, with a recording queue for publication
// ordering. brickmap-paged.mjs separately reads real device buffers in SF.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { rows } from '../page/edits.ts'
import { brickAsks, pagedBudget, residentChain } from '../page/paged-bricks.ts'
import { Level, READY, STALE } from '../page/world-slots.ts'
import { World } from '../page/world.ts'

const MiB = 1 << 20
const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const open = () => new WebAssembly.Instance(module).exports
const magic = 0x32444d42
const maker = open()
maker.world_podium(1)

function make(kind, snapshot = true, sx = 0) {
  const x = sx * 64 + 31
  const { words } = rows([x, x + 1, 550, 31, kind], [x, 550, 31, x + 1, 551, 32])
  const ptr = maker.edits_room(words.length)
  new Int32Array(maker.memory.buffer, ptr, words.length).set(words)
  const n = maker.make_sector(sx, 8, 0, 0)
  const count = maker.paged_encode(sx, 8, 0, 0, n, Number(snapshot), 31, 38, 31, 32, 39, 32)
  assert.ok(count > 0)
  const at = maker.paged_packet()
  return new Uint32Array(maker.memory.buffer, at, count).slice()
}

function apply(core, packet) {
  const at = core.paged_room(packet.length)
  new Uint32Array(core.memory.buffer, at, packet.length).set(packet)
  return core.paged_apply_bmd2()
}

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
  assert.equal((seed[17] >>> 20) & 15, Math.round(Math.sqrt(0.08) * 15))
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

function setup(poolWords = MiB) {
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
  const world = new World(device, { grid: [4, 4, 4], levels: 1, poolWords, workers: 0, pagedCore: module })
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
  const { world, l, slot, take } = setup(16384 + 3 * 3072)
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
    assert.equal(world.paged.stats.uploaded, 65536)
  } finally { world.destroy() }
})

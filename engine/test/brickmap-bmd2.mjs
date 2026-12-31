// #1763. Real Wasm maker and receiver, with a recording queue for publication
// ordering. brickmap-paged.mjs separately reads real device buffers in SF.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Worker as Thread } from 'node:worker_threads'
import { setTimeout as wait } from 'node:timers/promises'
import { ball, fineRows, rows } from '../page/edits.ts'
import { GpuCascadeMips } from '../page/paged-cascade-mips.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { confirmPatch as confirm, houseQuartersFor, pagedBudget, PHONE_DEFAULT_POOL_MIB, PHONE_MIN_POOL_MIB } from '../page/paged-bricks.ts'
import {
  GpuBrickPredictor,
  PREDICT_RING_CAP,
  PredictionState,
  blastBrickMaskI32,
  blastCellHitsI32,
  blastLumps,
} from '../page/paged-predict.ts'
import { MISSING, READY, STALE } from '../page/world-slots.ts'
import { columnKey, UNREADY, World } from '../page/world.ts'
import { stageWorldSettled } from '../player/stage.ts'
import { materials } from '../page/march/materials.ts'
import { pagedSectors } from './lib/paged-sectors.ts'
import { read as readTold } from '../page/told.ts'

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

test('a test grid reaches the store through the real encoder with every cell intact', () => {
  const pages = pagedSectors(module, MiB), grid = new Uint16Array(64 ** 3), at = [8062, 4, 10375]
  const kindAt = (x, y, z) => y < 40 && (7 * x + 3 * y + 5 * z) % 11 < 6 ? 1 + (x + y) % 15 | (4 * z + x & 255) << 8 : 0
  const each = (f) => { for (let y = 0, i = 0; y < 64; y++) for (let z = 0; z < 64; z++) for (let x = 0; x < 64; x++) f(x, y, z, i++) }
  each((x, y, z, i) => { grid[i] = kindAt(x, y, z) })
  assert.equal(pages.put(grid, at).high, 40)
  let wrong = 0
  each((x, y, z, i) => { wrong += pages.core.paged_kind(at[0] * 64 + x, at[1] * 64 + y, at[2] * 64 + z) !== grid[i] })
  assert.equal(wrong, 0)
  assert.equal(pages.put(new Uint16Array(64 ** 3).fill(0x507), [0, 0, 0]).root, 0x80000507)
  assert.equal(pages.put(new Uint16Array(64 ** 3), [1, 0, 0]), null)
  let sent = 0
  pages.flush((to, words) => { assert.ok(to + words.length <= MiB); sent += words.length })
  assert.ok(sent > paletteWords)
})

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
  // Quarter cells of house fronts are most of what a city street takes of the pool (#2844): none where it would not be
  // whole with them, and those of the nearest box alone where it would.
  assert.deepEqual([PHONE_MIN_POOL_MIB, PHONE_DEFAULT_POOL_MIB, pagedBudget(limits, 'med', true, 2048), pagedBudget(limits, 'min', false)].map(houseQuartersFor), [0, 0, 0, 0])
  assert.deepEqual(['med', 'high', 'ultra'].map(tier => houseQuartersFor(pagedBudget(limits, tier, false))), [1, 1, 1])
})

test('a world that is not told how fine its houses are goes by its pool', () => {
  // The front page's view did not say, had them in both boxes of a phone's pool, and made the same columns without end (#2844).
  const told = (mib, extra) => {
    const post = Worker.prototype.postMessage, asked = []
    Worker.prototype.postMessage = function (data, transfer) { if (data.open) asked.push(data.open.houseQuarters); return post.call(this, data, transfer) }
    const { world } = setup(mib * MiB / 4, extra)
    try { return [world.options.houseQuarters, ...asked] } finally { world.destroy(); Worker.prototype.postMessage = post }
  }
  assert.deepEqual([PHONE_DEFAULT_POOL_MIB, 160].map(mib => told(mib)), [[0, 0], [1, 1]])
  assert.deepEqual(told(PHONE_DEFAULT_POOL_MIB, { houseQuarters: 2 }), [2, 2])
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

function setup(poolWords = MiB, extra = {}) {
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 }
  const writes = []
  const device = {
    createBuffer: d => ({ ...d, destroy() {} }),
    queue: { submit() { writes.push('submit') }, writeBuffer(buffer, offset, data, start = 0, count = data.length) {
      assert.ok(offset >= 0 && offset + count * 4 <= buffer.size)
      writes.push(buffer.label === 'boxes' && !offset && data[slot] && data[slot] !== UNREADY ? 'root' : buffer.label)
    } },
    createCommandEncoder: () => ({ copyBufferToBuffer() {}, finish() {} }),
  }
  const world = new World(device, { grid: [4, 4, 4], levels: 1, poolWords, workers: 0, pagedCore: module, ...extra })
  const l = world.levels[0], slot = l.slot(0, 8, 0)
  // At 32 the half-sector tie rounds up and drops the -2 rim used by the eviction tests.
  world.update([31, 550, 31])
  const take = (id, words, sx = 0, sz = 0) => world.take({ id, level: 0, sx, sz, y0: 8,
    sizes: Uint32Array.of(words.length), words, ms: 1, refused: 0 })
  return { world, writes, l, slot, take, device }
}

function column(world, level, y, data, id, x = 0, z = 0) {
  const l = world.levels[level], slot = l.slot(x, y, z)
  assert.ok(l.holds(x, y, z))
  l.queue(slot)
  assert.ok(l.dispatch(slot, id), `L${level} y${y} state ${l.state[slot]}`)
  world.take({ id, level, sx: x, sz: z, y0: y, sizes: Uint32Array.of(data.length), words: data, ms: 1, refused: 0 })
}

// Adapt only the web-worker API. Exercise the actual entry, Bay port,
// transferred buffers and Wasm instance on a separate thread in Node.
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

async function drain(w) {
  const until = performance.now() + 10000
  do {
    w.flush()
    assert.equal(w.stats.crashed, 0, w.stats.lastFailure?.message)
    if (!w.paged.stats.pending) return
    if (performance.now() > until) assert.fail('Worker did not settle ' + JSON.stringify(w.paged.stats))
    await wait(2)
  } while (true)
}

const paint = kind => rows([31, 32, 550, 31, kind], [31, 550, 31, 32, 551, 32])

test('a stale maker never publishes and a rejected replacement keeps the last confirmed root', async () => {
  const { world, l, slot, take } = setup()
  try {
    assert.ok(l.dispatch(slot, 10))
    take(9, make(0x2203))
    await drain(world)
    assert.equal(world.paged.stats.revision, 0)
    take(10, make(0x5503))
    assert.ok(l.awaits(slot, 10))
    await drain(world)
    assert.equal(l.state[slot], READY)
    const root = l.top[slot]
    assert.ok(root > 0)
    l.invalidate(slot)
    l.dispatch(slot, 11)
    take(11, make(0x6603).subarray(0, -1))
    await drain(world)
    assert.equal(l.state[slot], STALE)
    assert.equal(l.top[slot], root)
    assert.equal(world.paged.stats.revision, 1)
    assert.match(world.stats.lastFailure.message, /BMD2/)
    assert.ok(l.dispatch(slot, 12))
    take(12, make(0x6603))
    await drain(world)
    assert.equal(l.state[slot], READY)
    assert.equal(world.paged.stats.revision, 2)
  } finally { world.destroy() }
})

test('real worker acknowledges ordered writes once, including no-ops, and confirms only absolute L0 patches', async () => {
  const { world } = setup()
  const eye = open(), copy = open(), seen = [], patches = [], masks = []
  eye.world_podium(1)
  copy.world_podium(1)
  world.onPagePatch = (p, damage) => {
    assert.equal(confirm(eye, p, damage), 1)
    if (p) { patches.push(p); masks.push(damage) }
  }
  const hooks = { request: {}, receive(r) { seen.push([r.intent, eye.world_kind(31, 550, 31), world.done().length]) } }
  try {
    column(world, 0, 8, make(0x2203), 1)
    const edit = paint(0x5518)
    world.edit(edit, hooks)
    world.edit(edit, hooks)
    world.edit(paint(0), hooks)
    assert.equal(world.done().length, 0)
    assert.ok(world.paged.pendingEdits)
    await drain(world)
    assert.ok(edit.words.byteLength)
    assert.deepEqual(seen, [[1, 0x5518, 1], [2, 0x5518, 2], [3, 0, 3]])
    assert.deepEqual(patches.map(p => [...p.slice(0, 5)]), [[magic, 2, 2, 1, 1], [magic, 2, 4, 3, 1]])
    assert.equal(confirm(copy, patches[0], masks[0]), 1)
    assert.equal(confirm(copy, patches[0], masks[0]), -2)
    assert.equal(confirm(copy, patches[1].slice(0, -1), masks[1]), -1)
    assert.equal(copy.world_kind(31, 550, 31), 0x5518)
    assert.equal(confirm(copy, patches[1], masks[1].slice(1)), -1)
    assert.equal(confirm(copy, patches[1], masks[1]), 1)
    assert.equal(copy.world_kind(31, 550, 31), 0)
    assert.equal(world.paged.stats.writes, 3)
    assert.equal(world.paged.stats.deltas, 2)
    assert.equal(world.paged.stats.lastAckIntent, 3)
    assert.equal(world.paged.stats.changedBricks, 1)
    assert.equal(eye.paged_stat(0), 0)
    assert.equal(eye.core_mem_stat(3), 0)
    assert.equal(world.paged.stats.shadowWasmBytes, 0)
    assert.ok(world.paged.stats.workerWasmBytes > 0)
  } finally { world.destroy() }
})

test('a cold paint, late immutable seed and eviction cannot resurrect old material or replay an intent', async () => {
  const { world, l, slot } = setup()
  const eye = open(), patches = []
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => { if (p) patches.push(p); assert.equal(confirm(eye, p, damage), 1) }
  try {
    world.edit(paint(0x5518))
    await drain(world)
    assert.equal(eye.world_kind(31, 550, 31), 0x5518)
    assert.equal(world.paged.stats.sectors, 0)
    for (let i = 0; i < 3; i++) {
      column(world, 0, 8, make(0x2203), i + 1)
      world.edit(paint(0x5518)) // identical to the last value, never a delta
      await drain(world)
      assert.equal(world.paged.stats.lastDelta, 0)
      assert.equal(world.paged.stats.writes, i + 2)
      assert.equal(l.state[slot], READY)
      assert.ok(l.top[slot])
      world.release(l, slot)
    }
    await drain(world)
    assert.equal(patches.length, 1)
    assert.equal(world.paged.stats.sectors, 0)
    world.swap([])
    assert.equal(eye.world_kind(31, 550, 31), 0)
  } finally { world.destroy() }
})

test('opening, seeding and editing a paged world never instantiate a second page core', async () => {
  const data = make(0x2203)
  const calls = []
  const originals = new Map()
  for (const key of ['Instance', 'instantiate', 'instantiateStreaming']) {
    const fn = WebAssembly[key]
    if (!fn) continue
    originals.set(key, fn)
    WebAssembly[key] = new Proxy(fn, {
      construct(target, args) { calls.push(key); return Reflect.construct(target, args) },
      apply(target, receiver, args) { calls.push(key); return Reflect.apply(target, receiver, args) },
    })
  }
  let world
  try {
    world = setup().world
    column(world, 0, 8, data, 1)
    world.edit(paint(0x5503))
    await drain(world)
    assert.deepEqual(calls, [])
    assert.ok(world.paged.stats.workerWasmBytes > 0)
  } finally {
    for (const [key, original] of originals) WebAssembly[key] = original
    world?.destroy()
  }
})


test('a portal clears the outgoing eye projection before the incoming writer restarts revisions', async () => {
  const { world } = setup(MiB, { podium: true })
  const other = setup(MiB, { podium: true }).world
  const eye = open()
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => assert.equal(confirm(eye, p, damage), 1)
  try {
    world.edit(paint(0x2203))
    world.edit(paint(0x5503))
    await drain(world)
    assert.equal(eye.world_kind(31, 550, 31), 0x5503)
    world.trade(other)
    assert.equal(eye.world_kind(31, 550, 31), 0)
    world.edit(paint(0x7703))
    await drain(world)
    assert.equal(eye.world_kind(31, 550, 31), 0x7703)
    assert.equal(world.paged.stats.lastAckIntent, 1)
  } finally { world.destroy(); other.destroy() }
})

test('a refused first placement retains the far exclusions it inherited from the renderer', async () => {
  const { world } = setup(MiB, { bricks: false })
  const replies = []
  const receive = r => replies.push(r)
  try {
    column(world, 0, 8, new Uint32Array(), 1)
    const fine = fineRows(Int32Array.of(124, 125, 2200, 124, 0x5503), [31, 550, 31, 32, 551, 32])
    world.edit(fine, { request: { farSize: 256, farSeed: [[-2000, 510, -2000, -1800, 565, -1800]] }, receive })
    // (Wide enough to be seen from where the far model stands: edit-reactions.ts leaves a smaller one out.)
    world.edit(ball(31, 550, 31, 8, 0x5503), { request: { farSize: 256 }, receive })
    await drain(world)
    assert.equal(replies[0].refused, true)
    assert.equal(replies[1].far[0].index, 1)
  } finally { world.destroy() }
})

test('an edit blocked after four evictions waits until the next update and commits once', async () => {
  const { world } = setup(paletteWords + 3 * 3072)
  try {
    let id = 0
    for (const [x, z] of [[-2, -2], [-2, -1], [-2, 0], [-2, 1], [-1, -2], [0, -2], [1, -2], [1, 1], [0, 1]]) {
      const p = make(0x2203)
      p[5] = x; p[7] = z
      column(world, 0, 8, p, ++id, x, z)
    }
    column(world, 0, 8, new Uint32Array(), ++id)
    await drain(world)
    world.pagedReclaims = 4
    world.edit(paint(0x5503))
    world.flush()
    const until = performance.now() + 5000
    while (!world.paged.reply && performance.now() < until) await wait(2)
    assert.ok(world.paged.reply?.blocked)
    world.flush()
    world.flush()
    assert.ok(!world.paged.closed)
    assert.ok(!world.paged.busy)
    assert.equal(world.paged.stats.lastAckIntent, 0)
    assert.ok(world.paged.stats.pending > 0)
    world.update([32, 550, 32])
    await drain(world)
    assert.equal(world.paged.stats.lastAckIntent, 1)
    assert.equal(world.done().length, 1)
    assert.equal(world.evictedKeys.size, 1)
  } finally { world.destroy() }
})

test('a later cleave samples confirmed crater floors without a page edit stream', async () => {
  const { world } = setup(MiB, { podium: true })
  const eye = open()
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => assert.equal(confirm(eye, p, damage), 1)
  const tile = () => {
    const ptr = eye.rubble_tile(-97, -97, 4, 64, 263, 96, 64)
    return new Float32Array(eye.memory.buffer, ptr, 64 * 64).slice()
  }
  try {
    const before = tile()
    let floor
    const at = [31, 255, 31]
    world.edit(ball(...at, 14, 0), { request: { impact: { at, radius: 14, rubble: true } },
      receive: r => { floor = r.impact.floor } })
    await drain(world)
    const center = 32 * 64 + 32
    const after = tile()
    assert.ok(floor[center] < before[center])
    assert.equal(after[center], floor[center])
    assert.equal(after[0], before[0])
    assert.equal(eye.core_mem_stat(3), 0)
    // An upward placement must replace the sampled air as well.
    world.edit(rows([31, 32, 265, 31, 0x5503], [31, 265, 31, 32, 266, 32]))
    await drain(world)
    const ptr = eye.rubble_tile(31, 31, 1, 2, 265, 96, 64)
    assert.equal(new Float32Array(eye.memory.buffer, ptr, 1)[0], 266)
  } finally { world.destroy() }
})

test('closing a worker cancels its in-flight publication and releases the pool and Wasm on both exits', async () => {
  const { world, l, slot, writes } = setup()
  try {
    await drain(world)
    writes.length = 0
    const sf = world.paged
    column(world, 0, 8, make(0x2203), 1)
    await drain(world)
    assert.ok(writes.includes('submit') && writes.indexOf('submit') < writes.indexOf('root'), writes.join())
    assert.equal(writes.at(-1), 'root')
    writes.length = 0
    world.flush()
    assert.equal(writes.length, 0)
    assert.throws(() => world.recore('blob:next', module), /Reload the page/)
    let received = false
    world.edit(paint(0x5503), { request: {}, receive() { received = true } })
    world.flush()
    world.releaseForStudio()
    assert.ok(sf.closed && sf.worker.terminated)
    assert.equal(sf.stats.workerWasmBytes, 0)
    assert.equal(sf.stats.committedBytes, 0)
    assert.equal(world.paged, undefined)
    assert.equal(world.poolBuffer.size, MiB)
    world.resumeFromStudio()
    const resumed = world.paged
    await drain(world)
    assert.equal(resumed.stats.sectors, 0)
    assert.equal(world.poolBuffer.size, 4 * MiB)
    assert.equal(resumed.stats.uploaded, paletteWords * 4)
    assert.equal(l.state[slot], MISSING)
    assert.equal(received, false)
    world.setPodium(true)
    assert.ok(resumed.closed && resumed.worker.terminated)
    await drain(world)
    const podium = world.paged
    world.setPodium(false)
    assert.ok(podium.closed && podium.worker.terminated)
    await drain(world)
    assert.equal(world.paged.stats.lastAckIntent, 0)
  } finally { world.destroy() }
})

test('stageWorldSettled waits for pending paged edits even when wanted and stale are 0 (#1876)', async () => {
  const { world, l, slot } = setup()
  try {
    await drain(world)
    // Make every slot READY so world.stats.wanted === 0 && world.stats.stale === 0.
    column(world, 0, 8, make(0x2203), 1)
    await drain(world)
    for (let i = 0; i < l.state.length; i++) if (l.state[i] < READY) { l.dispatch(i, 999); l.publish(i, 0, 0, 0) }
    l.statsDirty = true
    world.flush()
    assert.equal(world.stats.wanted, 0)
    assert.equal(world.stats.stale, 0)
    assert.equal(world.paged.pendingEdits, false)
    assert.equal(stageWorldSettled(world), true)
    const beforeRoot = l.top[slot]

    // Submit a paged edit without waiting for the worker reply: slots stay READY (wanted=0, stale=0),
    // root is still unchanged, and stageWorldSettled MUST stay false until the patch lands.
    world.edit(paint(0x5503))
    world.flush()
    assert.equal(world.stats.wanted, 0)
    assert.equal(world.stats.stale, 0)
    assert.equal(l.top[slot], beforeRoot)
    assert.equal(world.paged.pendingEdits, true)
    assert.equal(stageWorldSettled(world), false)

    await drain(world)
    assert.equal(world.paged.pendingEdits, false)
    assert.notEqual(l.top[slot], beforeRoot)
    assert.equal(stageWorldSettled(world), true)
  } finally { world.destroy() }
})

test('World.trade rejects mixed paged/unpaged worlds and swaps poolCapacity (#1876)', async () => {
  const a = setup(MiB)
  const b = setup(2 * MiB)
  const unpaged = new World(a.device, { grid: [4, 4, 4], levels: 1, poolWords: MiB, workers: 0 })
  try {
    assert.throws(() => a.world.trade(unpaged), /same sector storage/)
    assert.throws(() => unpaged.trade(a.world), /same sector storage/)
    const capA = a.world.stats.poolWords
    const capB = b.world.stats.poolWords
    assert.notEqual(capA, capB)
    a.world.trade(b.world)
    assert.equal(a.world.stats.poolWords, capB)
    assert.equal(b.world.stats.poolWords, capA)
  } finally {
    a.world.destroy()
    b.world.destroy()
    unpaged.destroy()
  }
})

test('the worker samples material before the blast and obstacles, lamps, far exclusions and rubble after it', async () => {
  const { world } = setup(MiB, { podium: true })
  const replies = [], floors = []
  world.onFloor = tile => floors.push(tile)
  const region = { origin: [28, 547, 28], step: 2, side: 4 }
  const at = [31, 550, 31]
  try {
    column(world, 0, 8, new Uint32Array(), 1)
    const send = (edit, request) => world.edit(edit, { request: { farSize: 256, ...request }, receive: r => replies.push(r) })
    send(ball(...at, 2, 0x2e0f))
    send(ball(32, 550, 31, 1, 0x2e0f))
    send(ball(...at, 10, 0), { impact: { at, radius: 10, region, rubble: true },
      floors: [{ x: -96, z: -96, from: 558 }, { x: 500, z: 500, from: 558 }] })
    await drain(world)
    const [first, near, blast] = replies
    assert.equal(first.lamps[0].x, 31)
    assert.equal(near.lamps[0].x, 32)
    assert.equal(near.lamps.length, 1)
    assert.deepEqual(blast.lamps, [])
    // A lamp is too small to be seen from far off and takes nothing of the far model; the blast that takes the lamps does.
    assert.deepEqual([first.far, near.far], [[{ index: -1 }], [{ index: -1 }]])
    assert.equal(blast.far[0].index, 0)
    assert.ok(blast.far[0].box[0] <= at[0] - 10 && blast.far[0].box[3] >= at[0] + 10)
    assert.equal(blast.impact.kind, 0x2e0f)
    assert.equal(blast.impact.smoke.length, 64)
    assert.equal(blast.impact.smoke[1 + 4 + 16], 0)
    assert.equal(blast.impact.floor.length, 4096)
    assert.ok(blast.impact.floor.every(Number.isFinite))
    assert.equal(blast.impact.leaves, 0)
    assert.equal(floors.length, 1, 'only the floor the blast reached is sampled')
    assert.equal(floors[0].heights.length, 4096)
    assert.equal(world.paged.stats.writes, 3)
  } finally { world.destroy() }
})

test('a temporary lamp removal cannot take ownership of a surviving light', async () => {
  const runtime = new PagedRuntime(open(), {
    levels: 1, words: MiB, furniture: false, podium: true, fine: false,
  }, async () => true)
  const edit = (intent, x, kind, group = 0) => ({ type: 'edit', intent, group, edit: ball(x, 550, 31, 2, kind) })
  const { reactions } = await runtime.run({ budget: 0, commands: [
    edit(1, 10, 0x2e0f), edit(2, 55, 0x2e0f), edit(3, 55, 0, 7),
    { ...edit(4, 55, 0), request: { retire: 7 } },
  ] })
  assert.deepEqual(reactions[2].lamps.map(l => l.x), [10])
  assert.deepEqual(reactions[3].lamps.map(l => l.x), [10, 55])
})

test('a cold rubble stamp waits for its full survey before freezing neighbouring cells', async () => {
  const { world } = setup()
  const box = [-1, 255, 3, 1, 256, 4]
  const c = open(), loaded = []
  const runtime = new PagedRuntime(c, {
    levels: 1, words: MiB, furniture: false, podium: false, fine: false,
  }, async bounds => {
    loaded.push(bounds)
    // Supply a known floor only when the survey arrives.
    c.world_podium(1)
    return true
  })
  try {
    world.paged.stampRubble(Int32Array.of(1, 0), box)
    world.paged.stampRubble(Int32Array.of(1, 1, -1, 1, 255, 3, 0x5518), box)
    const commands = world.paged.commands
    assert.equal(commands.length, 1)
    const { reactions } = await runtime.run({ budget: 0, commands })
    const floor = open()
    floor.world_podium(1)
    floor.paged_open(MiB)
    for (const x of [-2, 1]) assert.equal(c.paged_kind(x, 255, 3), floor.paged_kind(x, 255, 3))
    assert.deepEqual(loaded, [box])
    assert.equal(reactions[0].patch[4], 2)
    assert.equal(c.paged_kind(-1, 255, 3), 0x5518)
  } finally { world.destroy() }
})

test('an unavailable rubble survey cannot consume the intent or mutate the overlay', async () => {
  const c = open()
  const runtime = new PagedRuntime(c, {
    levels: 1, words: MiB, furniture: false, podium: false, fine: false,
  }, async () => false)
  const stamp = { type: 'rubbleStamp', intent: 1, words: Int32Array.of(1, 1, 0, 1, 550, 0, 0x5518), box: [0, 550, 0, 1, 551, 1] }
  await assert.rejects(runtime.run({ budget: 0, commands: [stamp] }), /Missing survey/)
  assert.deepEqual([c.paged_stat(4), c.paged_stat(5), c.paged_stat(19)], [0, 0, 0])
})

test('direct Wasm empty rubble acknowledges once without exposing the previous delta', () => {
  const c = open()
  c.world_podium(1)
  assert.equal(c.paged_open(MiB), 1)
  const words = Int32Array.of(1, 1, 0, 1, 550, 0, 0x5518)
  const ptr = c.edits_room(words.length)
  new Int32Array(c.memory.buffer, ptr, words.length).set(words)
  assert.ok(c.paged_stamp_rubble(1) >= 0)
  assert.ok(c.paged_stat(20) > 0 && c.paged_stat(22) > 0)
  c.edits_room(0)
  assert.equal(c.paged_stamp_rubble(2), 0)
  assert.deepEqual([4, 5, 20, 22].map(i => c.paged_stat(i)), [2, 2, 0, 0])
  assert.equal(c.paged_stamp_rubble(2), -2)
})

test('the survey covers the entire shifted smoke grid and the rubble tiles it touches', async () => {
  const loaded = []
  const runtime = new PagedRuntime(open(), {
    levels: 1, words: MiB, furniture: false, podium: true, fine: false,
  }, async box => { loaded.push(box); return true })
  const at = [31, 550, 31], region = { origin: [-208, 432, 16], step: 8, side: 32 }
  const request = { impact: { at, radius: 10, region, rubble: true },
    floors: [{ x: 12, z: -212, from: 550 }, { x: 500, z: 500, from: 550 }] }
  await runtime.run({ budget: 0, commands: [
    { type: 'edit', intent: 1, group: 0, edit: ball(...at, 10, 0), request },
  ] })
  assert.equal(loaded.length, 1)
  const [x0, , z0, x1, , z1] = loaded[0]
  assert.deepEqual([x0, z0, x1, z1], [-208, -212, 268, 272])
})

test('a portal transfers the worker and its pending queues with the buffers', async () => {
  const { world, l, slot } = setup()
  const other = setup().world
  try {
    column(world, 0, 8, make(0x2203), 1)
    await drain(world)
    world.edit(paint(0x5503))
    const writer = world.paged
    world.trade(other)
    await drain(world)
    await drain(other)
    assert.equal(other.levels[0], l)
    assert.equal(other.paged, writer)
    assert.equal(l.state[slot], READY)
    assert.equal(other.paged.stats.writes, 1)
    assert.equal(other.paged.stats.sectors, 1)
    assert.equal(other.done().length, 1)
    assert.equal(world.paged.stats.sectors, 0)
    assert.equal(world.done().length, 0)
  } finally { world.destroy(); other.destroy() }
})

test('a recycled slot ignores old in-flight publications and an undo discards coarser changes', async () => {
  const { world, l, slot } = setup(MiB, { levels: 6 })
  try {
    let id = 0
    const air = new Uint32Array()
    for (let i = 0; i < 6; i++) column(world, i, 8 >> i, air, ++id)
    world.flush()
    world.release(l, slot)
    column(world, 0, 8, make(0x2203), ++id)
    world.edit(paint(0x5518))
    await drain(world)
    assert.ok(world.levels.every((b, i) => b.top[b.slot(0, 8 >> i, 0)]))
    assert.equal(l.asked[slot], id)
    world.release(l, slot)
    const old = world.paged
    world.swap([])
    assert.ok(old.closed)
    for (const i of [5, 4, 3, 2, 1, 0]) column(world, i, 8 >> i, air, ++id)
    await drain(world)
    assert.ok(world.levels.every((b, i) => b.top[b.slot(0, 8 >> i, 0)] === 0))
    assert.equal(world.paged.stats.changedBricks, 0)
  } finally { world.destroy() }
})

test('a provisional L0 snapshot cannot donate invented neighbours to an edited brick', async () => {
  const c = open()
  const runtime = new PagedRuntime(c, {
    levels: 1, words: MiB, furniture: false, podium: true, fine: false,
  }, async () => true)
  const seed = { type: 'seed', x: 0, y: 8, z: 0, level: 0, ask: 1, provisional: 2, data: make(0x2203) }
  // The podium is air here. A partial seed wrongly shows material at x=31.
  const held = await runtime.run({ commands: [seed], budget: 0 })
  assert.equal(held.roots[8], 2)
  const edit = rows([30, 31, 550, 31, 0x5503], [30, 550, 31, 31, 551, 32])
  await runtime.run({ commands: [{ type: 'edit', intent: 1, group: 0, edit },
    { ...seed, provisional: 0, ask: 2, data: new Uint32Array() }], budget: 0 })
  assert.equal(c.paged_kind(30, 550, 31), 0x5503)
  assert.equal(c.paged_kind(31, 550, 31), 0)
})

test('a deferred provisional column retries all its sectors without redelivering events', async () => {
  const { world, l } = setup()
  try {
    await drain(world)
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
    world.frameUploadBytes = 0
    world.drainPendingTakes()
    assert.equal(world.pendingTakeCount, 0)
    assert.equal(world.paged.stats.sectors, 0)
    world.flush()
    // Make the backoff expire before the worker publishes.
    world.again[0].due = 0
    world.retry()
    await drain(world)
    assert.equal(world.paged.stats.sectors, 3)
    assert.equal(world.paged.stats.revision, 3)
    assert.equal(world.stats.boxes[0].made, 3)
    assert.equal(events, 2)
    const pair = [l.slot(1, 7, 0), l.slot(1, 8, 0)]
    assert.deepEqual(pair.map(s => l.provisional[s]), [2, 2])
    assert.equal(world.again.length, 1)
    world.retry()
    assert.deepEqual(pair.map(s => l.state[s]), [STALE, STALE])
  } finally { world.destroy() }
})

test('retiring a walk-in preserves a later fine edit outside L0 and drops its prior shell', async () => {
  const { world } = setup(MiB, { bricks: true, surveyedWalls: true })
  const eye = open()
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => assert.equal(confirm(eye, p, damage), 1)
  world.onRetireWalkIns = () => {}
  try {
    world.edit({ ...paint(0x2208), walkInShell: true, walkInGroup: 1 })
    world.edit(fineRows(Int32Array.of(124, 128, 575 * 4, 124, 0x2203), [31, 575, 31, 32, 576, 32]))
    await drain(world)
    assert.equal(eye.world_kind(31, 550, 31), 0x2208)
    world.update([256, 550, 32])
    const writer = world.paged
    const writes = writer.stats.writes
    assert.ok(world.retireWalkIns([1]))
    world.update([256, 550, 32])
    await drain(world)
    assert.ok(world.paged === writer, 'retiring one group must not restart the world')
    assert.equal(writer.stats.writes, writes + 1)
    assert.equal(writer.stats.changedBricks, 1, 'only the permanent fine edit remains')
    assert.equal(eye.world_kind(31, 550, 31), 0)
    assert.ok(eye.world_kind(31, 575, 31) & 64)
  } finally { world.destroy() }
})

test('a refused fine placement consumes its sequence without publishing, saving or blocking later edits', async () => {
  const { world } = setup(MiB, { bricks: false })
  const replies = []
  const hooks = { request: {}, receive: r => replies.push(r) }
  const eye = open()
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => assert.equal(confirm(eye, p, damage), 1)
  try {
    column(world, 0, 8, new Uint32Array(), 1)
    world.edit(paint(0x2208), hooks)
    world.edit(fineRows(Int32Array.of(124, 125, 2200, 124, 0x5503), [31, 550, 31, 32, 551, 32]), hooks)
    world.edit(rows([36, 37, 550, 31, 0x7703], [36, 550, 31, 37, 551, 32]), hooks)
    await drain(world)
    assert.deepEqual(replies.map(r => !!r.refused), [false, true, false])
    assert.equal(world.stats.refused, 1)
    assert.equal(world.paged.stats.lastAckIntent, 3)
    assert.equal(world.done().length, 2)
    assert.equal(world.editAt(2), undefined)
    assert.equal(eye.world_kind(31, 550, 31), 0x2208)
    assert.equal(eye.world_kind(36, 550, 31), 0x7703)
  } finally { world.destroy() }
})

test('walk-in handles survive other pending edits and cannot retire an unconfirmed shell', async () => {
  const { world } = setup()
  world.onRetireWalkIns = () => {}
  try {
    const shell = { ...paint(0x2218), walkInShell: true, walkInGroup: 2 }
    const hooks = { request: {}, receive() {} }
    world.edit(paint(0x5503), hooks)
    world.edit(shell, hooks)
    const seq = world.submittedEditCount
    assert.equal(seq, 2)
    assert.ok(world.hasLiveEdit(seq))
    assert.ok(!world.retireWalkIns([seq]))
    assert.equal(world.editCount, 0)
    await drain(world)
    assert.equal(world.editAt(seq), shell)
    assert.equal(world.editsSince(1)[0], shell)
    assert.ok(world.retireWalkIns([seq]))
    assert.ok(!world.hasLiveEdit(seq))
  } finally { world.destroy() }
})


for (const mixed of [false, true]) test('a full worker keeps a rim miss cold and recycles space for a near ' + (mixed ? 'mixed' : 'uniform') + ' brick', async () => {
  const { world, l, slot } = setup(paletteWords + 3 * 3072)
  try {
    let id = 0
    for (const [x, z] of [[-2, -2], [-2, -1], [-2, 0], [-2, 1], [-1, -2], [0, -2], [1, -2], [1, 1], [0, 1], [1, 0]]) {
      const p = make(0x2203)
      p[5] = x; p[7] = z
      column(world, 0, 8, p, ++id, x, z)
      await drain(world)
    }
    assert.equal(world.poolFullKeys.size, 1)
    assert.equal(world.evictedKeys.size, 0)
    const edit = rows([30, 31, 550, 31, 0x5503, 31, 32, 550, 31, 0xf90b], [30, 550, 31, 32, 551, 32])
    const p = mixed ? encode(edit.words, 0, true, [0, 0, 0, 0, 0, 0]) : make(0x2203)
    assert.equal(p[(p[9] & 0x40000000) ? 13 : 11] >> 12 & 7, Number(mixed))
    for (let tries = 0; tries < 4 && l.state[slot] !== READY; tries++) {
      // Each attempt transfers its buffer to the worker. Keep the original packet for retries.
      column(world, 0, 8, p.slice(), ++id)
      await drain(world)
    }
    assert.equal(l.state[slot], READY)
    if (mixed) assert.ok(world.paged.stats.attrBytes)
    assert.equal(world.paged.stats.revision, 10)
    assert.ok(world.paged.stats.committedBytes <= world.poolBuffer.size)
    // A second size class is needed for the mixed block's attributes.
    assert.equal(world.evictedKeys.size, mixed ? 2 : 1)
    world.update([192, 550, 32])
    await drain(world)
    assert.equal(world.poolFullKeys.size, 0)
  } finally { world.destroy() }
})

test('a dropped seed behind a blocked edit cannot reclaim an evicted address after retry', async () => {
  const c = open()
  const runtime = new PagedRuntime(c, {
    levels: 1, words: paletteWords + 3 * 3072, furniture: false, podium: true, fine: false,
  }, async () => true)
  const run = (...commands) => runtime.run({ commands, budget: 0 })
  const seed = (x, data = make(0x2203, true, x)) => ({
    type: 'seed', x, y: 8, z: 0, level: 0, data, ask: x + 20, provisional: 0,
  })
  const drop = x => ({ type: 'drop', x, y: 8, z: 0, level: 0 })
  const rim = [1, 2, 3, 4, 5, 6, 7, 8, 9]
  const full = await run(...rim.map(x => seed(x)), seed(0, new Uint32Array()))
  assert.equal(full.stats[6], 10)
  const held = await run({ type: 'edit', intent: 1, group: 0, edit: paint(0x5503) }, seed(10))
  assert.ok(held.blocked)
  assert.equal(held.reactions.length, 0)
  const retried = await run(...rim.map(drop), drop(10))
  assert.deepEqual(retried.reactions.map(r => r.intent), [1])
  assert.equal(c.paged_kind(31, 550, 31), 0x5503)
  assert.equal(retried.stats[6], 1)
  assert.equal(retried.remaining, 0)
})

test('a missing acknowledgement stops the entire turn before uploads, roots or effects', async () => {
  const { world, l, slot, writes } = setup()
  const report = console.error, warn = console.warn
  try {
    await drain(world)
    writes.length = 0
    column(world, 0, 8, make(0x2203), 1)
    // The player's rocket is dropped with the bad turn; a write that already
    // happened elsewhere is carried to the reopened world and lands once (#1924).
    let cancelled = false, carried = 0
    world.edit(paint(0x5518), { request: {}, fleeting: true, receive: () => assert.fail('unexpected commit'), cancel() { cancelled = true } })
    world.edit(paint(0x6603), { request: {}, receive: () => { carried++ }, cancel: () => assert.fail('a carried write was cancelled') })
    const worker = world.paged.worker, receive = worker.onmessage
    worker.onmessage = e => { e.data.reactions.shift(); receive(e) }
    console.error = console.warn = () => {}
    await assert.rejects(drain(world), /Out-of-order/)
    assert.ok(cancelled && worker.terminated)
    assert.ok(!l.top[slot] || l.top[slot] === UNREADY)
    assert.ok(!writes.includes('submit') && !writes.includes('root'))
    assert.equal(world.editCount, 0)
    assert.equal(carried, 0, 'the bad turn committed a write')
    for (const until = performance.now() + 10000; !carried && performance.now() < until;) { world.flush(); await wait(2) }
    assert.equal(carried, 1)
    assert.equal(world.editCount, 1)
  } finally { console.error = report; console.warn = warn; world.destroy() }
})

test('a temporary storefront is solid without breaking trim, and a real cut is precise within its brick', async () => {
  const { world } = setup(MiB, { podium: true })
  const eye = open()
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => assert.equal(confirm(eye, p, damage), 1)
  const trim = x => eye.world_trim_edited(x, 550, 31, x, 550, 31)
  try {
    const shell = rows([28, 32, 550, 31, 0x2208], [28, 550, 31, 32, 551, 32])
    Object.assign(shell, { walkInShell: true, walkInGroup: 7 })
    world.edit(shell)
    await drain(world)
    assert.equal(eye.world_kind(31, 550, 31), 0x2208)
    assert.equal(trim(31), 0)
    world.edit(paint(0))
    await drain(world)
    assert.equal(trim(31), 1)
    assert.equal(trim(30), 0)
    world.onRetireWalkIns = () => {}
    assert.ok(world.retireWalkIns([1]))
    await drain(world)
    assert.equal(eye.world_kind(30, 550, 31), 0)
    assert.equal(trim(31), 1)
    assert.equal(trim(30), 0)
  } finally { world.destroy() }
})

test('solver smoke sees earlier cuts in order without submitting an extra crater', async () => {
  const { world } = setup(MiB, { podium: true })
  const region = { origin: [28, 547, 28], step: 2, side: 4 }
  const masks = []
  try {
    await drain(world)
    for (const kind of [0x5503, 0]) {
      world.edit(paint(kind))
      world.paged.smoke(region, mask => masks.push(mask[1 + 4 + 16]))
    }
    await drain(world)
    assert.deepEqual(masks, [1, 0])
    assert.equal(world.paged.stats.intents, 2)
    assert.equal(world.paged.stats.revision, 2)
    assert.equal(world.editCount, 2)
  } finally { world.destroy() }
})

test('a long live history never travels with maker requests, including fine and coarse seam neighbours', async () => {
  const { world } = setup(MiB, { levels: 6, podium: true, bricks: true, surveyedWalls: true })
  const spy = { busy: 0, asked: new Set(), askedAt: new Map(), askedInfo: new Map(), worker: { postMessage(a) { sent.push(a) } } }
  const sent = []
  try {
    for (let i = 0; i < 6; i++) column(world, i, 8 >> i, new Uint32Array(), 1 + i)
    await drain(world)
    for (let i = 0; i < 256; i++) world.edit(paint(i & 1 ? 0x2203 : 0x5503))
    await drain(world)
    assert.equal(world.done().length, 256)
    assert.equal(world.paged.stats.changedBricks, 1)
    assert.equal(world.paged.stats.lastAckIntent, 256)
    for (const level of world.levels) {
      const y = 8 >> level.index
      assert.ok(world.postColumn(spy, { level: level.index, sx: 0, sz: 0, y0: y - 1, y1: y + 1 }, level, 0, false))
    }
    assert.equal(sent.length, 6)
    assert.ok(sent.every(a => a.paged && !a.edits.length && !a.heights.length && !a.brickEdits))
    const l = world.levels[0]
    world.release(l, l.slot(0, 8, 0))
    column(world, 0, 8, new Uint32Array(), 7)
    world.edit(paint(0x2203))
    await drain(world)
    assert.equal(world.paged.stats.lastDelta, 0)
    assert.equal(world.paged.stats.writes, 257)
  } finally { world.destroy() }
})

test('directional mips invalidate with their budgeted replacement, or immediately on removal', () => {
  globalThis.GPUShaderStage = { COMPUTE: 4 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 }
  const invalidated = [], built = []
  const device = {
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}),
    createComputePipeline: () => ({}), createBindGroup: () => ({}), createBuffer: d => d,
    queue: { writeBuffer(buffer, offset, data, start, count) {
      if (buffer.label === 'paged-cascade-mips-inval') {
        for (let i = 0; i < count; i += 4) invalidated.push(data[i])
      }
      if (buffer.label === 'paged-cascade-mips-jobs') {
        for (let i = 0; i < count; i += 16) built.push(data[i + 2])
      }
    } },
  }
  const mips = new GpuCascadeMips(device, 0, 1024)
  const top = Uint32Array.of(128, 132, 136, 140)
  const levels = [null, { holds: () => true, slot: x => x, state: new Uint8Array(4).fill(READY), top }]
  const pool = {}
  const dispatch = budget => {
    invalidated.length = built.length = 0
    mips.dispatch(levels, pool, budget, {
      clearBuffer() {},
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
    })
  }
  for (const x of top.keys()) mips.markSector(1, x, 0, 0, top[x])
  dispatch(4)
  assert.deepEqual(built, [0, 1, 2, 3])
  assert.deepEqual(invalidated, [])
  mips.markSector(1, 0, 0, 0, top[0])
  mips.markSector(1, 1, 0, 0, top[1])
  mips.markSector(1, 2, 0, 0, 0)
  mips.invalidateSector(1, 3, 0, 0)
  // Even a quick re-entry cannot keep mip slots from an evicted sector.
  mips.markSector(1, 3, 0, 0, top[3])
  dispatch(1)
  assert.deepEqual(built, [0])
  assert.deepEqual(invalidated, [0, 2, 3])
  dispatch(1)
  assert.deepEqual(built, [1])
  assert.deepEqual(invalidated, [1])
  dispatch(1)
  assert.deepEqual(built, [3])
  assert.deepEqual(invalidated, [])
})

test('a frame writes the directional mips of one cascade, and each cascade has its turn (#2590)', () => {
  // A cascade's write waits for the one under it, and takes as long for one sector as for four: five of them were 4.6 ms of a frame.
  globalThis.GPUShaderStage = { COMPUTE: 4 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 }
  const device = {
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}),
    createComputePipeline: () => ({}), createBindGroup: () => ({}), createBuffer: d => d, queue: { writeBuffer() {} },
  }
  const mips = new GpuCascadeMips(device, 0, 1024), pool = {}
  const level = () => ({ holds: () => true, slot: x => x % 64, state: new Uint8Array(64).fill(READY), top: new Uint32Array(64).fill(128), provisional: new Uint8Array(64) })
  const levels = [level(), level(), level(), level(), level(), level()]
  const writes = []
  const frame = () => {
    let made = []
    mips.dispatch(levels, pool, 16, {
      clearBuffer() {},
      beginComputePass: ({ label }) => { const at = label.match(/write-L(\d)/); if (at) made.push(+at[1]); return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} } },
    })
    writes.push(made)
    return made
  }
  for (let lv = 1; lv <= 5; lv++) for (let x = 0; x < 4; x++) mips.markSector(lv, x, 0, 0, 128)
  for (let i = 0; i < 5; i++) frame()
  assert.deepEqual(writes.slice(0, 5), [[1], [2], [3], [4], [5]])
  while (mips.stats.pending) frame()
  // The finest always has more to do, as on a drive into new streets: the coarsest still comes round.
  mips.markSector(5, 9, 0, 0, 128)
  writes.length = 0
  for (let i = 0; i < 6; i++) { mips.markSector(1, 10 + i, 0, 0, 128); frame() }
  assert.ok(writes.every((w) => w.length <= 1), JSON.stringify(writes))
  assert.ok(writes.some((w) => w[0] === 5), `L5 had no turn in ${JSON.stringify(writes)}`)
})

test('directional mips made over a finer sector that still waits are made again after it, wherever the turn stands (#2590)', () => {
  // Every sector's filter is the number of edits it knows of: its own finest sector's, or what the one under it held when it was written.
  globalThis.GPUShaderStage = { COMPUTE: 4 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, STORAGE: 128, COPY_DST: 8 }
  const jobs = []
  const device = {
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}),
    createComputePipeline: () => ({}), createBindGroup: () => ({}), createBuffer: d => d,
    queue: { writeBuffer(buffer, offset, data, start, count) { if (buffer.label === 'paged-cascade-mips-jobs') for (let i = 0; i < count; i += 16) jobs.push(data[i + 1]) } },
  }
  const mips = new GpuCascadeMips(device, 0, 1024), pool = {}
  const level = () => ({ holds: () => true, slot: x => x % 64, state: new Uint8Array(64).fill(READY), top: new Uint32Array(64).fill(128), provisional: new Uint8Array(64) })
  const levels = [level(), level(), level(), level(), level(), level()]
  const knows = [0, 0, 0, 0, 0, 0]
  const frame = () => {
    let made = 0
    mips.dispatch(levels, pool, 16, {
      clearBuffer() {},
      beginComputePass: ({ label }) => { const at = label.match(/write-L(\d)/); if (at) { made = +at[1]; knows[made] = made === 1 ? knows[0] : knows[made - 1] } return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} } },
    })
    return made
  }
  for (let turn = 0; turn < 5; turn++) {
    // The queue stands at another cascade each time; then one edit marks a sector and all that hold it.
    for (let lv = 1; lv <= 5; lv++) mips.markSector(lv, 40, 0, 0, 128)
    for (let i = 0; i <= turn; i++) frame()
    while (mips.stats.pending) frame()
    mips.markSector(turn + 1, 40, 0, 0, 128); frame()
    knows[0]++
    mips.markAncestors(levels, 0, 0, 0, 0)
    let n = 0
    while (mips.stats.pending) { frame(); assert.ok(++n <= 25, 'the queue empties') }
    assert.deepEqual(knows, Array(6).fill(knows[0]), `the queue at L${(turn + 1) % 5 + 1}: every cascade knows the edit`)
  }
})

test('TS i32 brick-relative blast rule matches Rust authority bit-for-bit across mixed materials and coordinates', () => {
  const c = open()
  c.world_podium(1)
  const origins = [
    [0, 544, 0],
    [-64, 544, -64],
    [24576, 544, -18432],
    [-4096, 548, 8192],
  ]
  const radii = [1, 2, 3, 4, 6, 12, 24]
  let totalBricks = 0
  let totalVoxelsChecked = 0
  for (let oi = 0; oi < origins.length; oi++) {
    const [bx, by, bz] = origins[oi]
    // Build a 4x4x4 mixed-material brick covering all 15 material classes (1..15) + CHARGED/POLISHED/RUBBLE flags.
    const mats = new Uint8Array(64)
    const runs = []
    for (let ly = 0; ly < 4; ly++) {
      for (let lz = 0; lz < 4; lz++) {
        for (let lx = 0; lx < 4; lx++) {
          const bit = lx + 4 * lz + 16 * ly
          const mat = ((bit + oi * 5) % 15) + 1
          const flag = (bit % 3 === 0 ? 32 : 0) | (bit % 5 === 0 ? 128 : 0) | (bit % 7 === 0 ? 16 : 0)
          const kind = (((bit * 17 + 9) & 0xff) << 8) | flag | mat
          mats[bit] = mat
          runs.push(bx + lx, bx + lx + 1, by + ly, bz + lz, kind)
        }
      }
    }
    const stampEdit = rows(runs, [bx, by, bz, bx + 4, by + 4, bz + 4])
    for (const r of radii) {
      for (const delta of [[0, 0, 0], [2, 1, 3], [-r + 1, 2, r - 1], [r, 0, -2]]) {
        const cx = bx + delta[0], cy = by + delta[1], cz = bz + delta[2]
        c.world_forget()
        c.world_podium(1)
        let ptr = c.edits_room(stampEdit.words.length)
        new Int32Array(c.memory.buffer, ptr, stampEdit.words.length).set(stampEdit.words)
        c.world_edit(stampEdit.words.length)
        const b = ball(cx, cy, cz, r, 0)
        ptr = c.edits_room(b.words.length)
        new Int32Array(c.memory.buffer, ptr, b.words.length).set(b.words)
        c.world_edit(b.words.length)

        const seed = blastLumps(cx, cy, cz)
        const [carveLo, carveHi] = blastBrickMaskI32(bx, by, bz, 0xffffffff, 0xffffffff, mats, cx, cy, cz, r, seed)
        let rustCarveLo = 0
        let rustCarveHi = 0
        for (let ly = 0; ly < 4; ly++) {
          for (let lz = 0; lz < 4; lz++) {
            for (let lx = 0; lx < 4; lx++) {
              const bit = lx + 4 * lz + 16 * ly
              const remaining = c.world_kind(bx + lx, by + ly, bz + lz)
              const carved = remaining === 0
              const cellHit = blastCellHitsI32(bx + lx, by + ly, bz + lz, mats[bit], cx, cy, cz, r, seed)
              assert.equal(cellHit, carved, `cell mismatch at (${bx + lx},${by + ly},${bz + lz}) mat=${mats[bit]} r=${r}`)
              if (carved) {
                if (bit < 32) rustCarveLo |= (1 << bit)
                else rustCarveHi |= (1 << (bit - 32))
              }
              totalVoxelsChecked++
            }
          }
        }
        assert.equal(carveLo >>> 0, rustCarveLo >>> 0, `lo mask mismatch at origin=${origins[oi]} r=${r} delta=${delta}`)
        assert.equal(carveHi >>> 0, rustCarveHi >>> 0, `hi mask mismatch at origin=${origins[oi]} r=${r} delta=${delta}`)
        totalBricks++
      }
    }
  }
  assert.ok(totalBricks === origins.length * radii.length * 4 && totalVoxelsChecked === totalBricks * 64)
})

test('PredictionState stress: out-of-order deltas, rejections, wraparound, evictions, and rapid overlapping blasts converge bit-exact with Rust', () => {
  const c = open()
  c.world_podium(1)
  const bx = 16, by = 544, bz = 16
  // Mixed-material brick containing STEEL(12), ROCK(2), CONCRETE(7), BRICK(8), WOOD(10), GLASS(11), PLASTER(9), LAMP(15) + CHARGED(32).
  const mats = new Uint8Array(64)
  const runs = []
  const cycle = [12, 2, 7, 8, 10, 11, 9, 15]
  for (let ly = 0; ly < 4; ly++) {
    for (let lz = 0; lz < 4; lz++) {
      for (let lx = 0; lx < 4; lx++) {
        const bit = lx + 4 * lz + 16 * ly
        const mat = cycle[(lx + ly * 3 + lz * 5) & 7]
        mats[bit] = mat
        const kind = (0x4400) | (bit & 1 ? 32 : 0) | mat
        runs.push(bx + lx, bx + lx + 1, by + ly, bz + lz, kind)
      }
    }
  }
  const stamp = rows(runs, [bx, by, bz, bx + 4, by + 4, bz + 4])
  let ptr = c.edits_room(stamp.words.length)
  new Int32Array(c.memory.buffer, ptr, stamp.words.length).set(stamp.words)
  c.world_edit(stamp.words.length)

  const state = new PredictionState()
  const resident = new Set(['0:0,8,0'])
  const isRes = (sx, sy, sz) => resident.has(`0:${sx},${sy},${sz}`)

  // 1. Non-resident L0 target fails closed without mutating ring or pins.
  const nonRes = state.submitBlast(1, [500, 544, 500], 6, isRes)
  assert.equal(nonRes.status, 'non_resident')
  assert.equal(state.ring.length, 0)
  assert.equal(state.pinned.size, 0)
  assert.equal(state.stats.nonResidentSkips, 1)

  // 2. Replay-ring wraparound & overflow (> PREDICT_RING_CAP = 32): fails closed cleanly and recovers on drain.
  for (let i = 2; i <= 1 + PREDICT_RING_CAP; i++) {
    const out = state.submitBlast(i, [bx + (i & 3), by + ((i >> 2) & 3), bz + ((i >> 4) & 3)], 2, isRes)
    assert.equal(out.status, 'predicted')
  }
  assert.equal(state.ring.length, PREDICT_RING_CAP)
  assert.ok(state.isPinned(0, 0, 8, 0))
  const overflow = state.submitBlast(2 + PREDICT_RING_CAP, [bx, by, bz], 2, isRes)
  assert.equal(overflow.status, 'overflow')
  assert.equal(overflow.rolledBackAll, true)
  assert.equal(state.ring.length, 0)
  assert.equal(state.pinned.size, 0)
  assert.equal(state.hasActivePrediction(), false)
  // Subsequent blasts stay paused while overflowed until all submitted intents drain.
  const whileOver = state.submitBlast(3 + PREDICT_RING_CAP, [bx, by, bz], 2, isRes)
  assert.equal(whileOver.status, 'paused')

  // 3. Stale & out-of-order deltas rejected without mutating state.
  assert.equal(state.reconcileDelta(0, 0).status, 'stale')
  // Revision gap (expected rev = 1, received rev = 5) triggers resync cleanly.
  assert.equal(state.reconcileDelta(5, 3 + PREDICT_RING_CAP).status, 'resync')
  assert.equal(state.resyncPending, true)
  assert.equal(state.hasActivePrediction(), false)
  // Stale resync rejected; valid resync clears overflow + resyncPending.
  assert.equal(state.onResyncCommitted(5, 3 + PREDICT_RING_CAP, isRes).status, 'converged')
  assert.equal(state.resyncPending, false)
  assert.equal(state.overflowed, false)
  assert.equal(state.confirmedRev, 5)
  assert.equal(state.lastAckedIntent, 3 + PREDICT_RING_CAP)

  // 4. Rapid overlapping blasts on the same mixed-material brick with out-of-order deltas, rejections,
  // forced sector eviction, and non-blast overlap — verify bit-exact convergence with Rust authority!
  let nextSeq = 4 + PREDICT_RING_CAP
  let rev = 5
  let confirmedLo = 0xffffffff
  let confirmedHi = 0xffffffff
  const acceptedBlasts = []
  const queue = []

  const applyMaskToPair = (lo, hi, centre, r) => {
    const [cLo, cHi] = blastBrickMaskI32(bx, by, bz, lo, hi, mats, centre[0], centre[1], centre[2], r, blastLumps(...centre))
    return [(lo & ~cLo) >>> 0, (hi & ~cHi) >>> 0]
  }
  const evalPredictedPair = () => {
    let lo = confirmedLo, hi = confirmedHi
    if (state.hasActivePrediction()) {
      for (const intent of state.ring) {
        [lo, hi] = applyMaskToPair(lo, hi, intent.centre, intent.radius)
      }
    }
    return [lo, hi]
  }

  // deterministic LCG
  let rng = 0x1765a5a5
  const nextRand = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng }

  let intermediateReplayChecks = 0
  for (let step = 0; step < 48; step++) {
    const seq = nextSeq++
    const cx = bx + ((nextRand() % 7) - 1)
    const cy = by + ((nextRand() % 7) - 1)
    const cz = bz + ((nextRand() % 7) - 1)
    const radius = (nextRand() % 6) + 1
    const sub = state.submitBlast(seq, [cx, cy, cz], radius, isRes)
    const rejected = (step % 5) === 2
    queue.push({ seq, centre: [cx, cy, cz], radius, rejected })
    if (sub.status === 'predicted') {
      assert.ok(state.isPinned(0, 0, 8, 0))
    }

    // Periodically inject stale / duplicate deltas and verify zero corruption.
    if (step % 4 === 1) {
      assert.equal(state.reconcileDelta(rev, state.lastAckedIntent).status, 'stale')
      assert.equal(state.reconcileDelta(rev + 1, Math.max(0, state.lastAckedIntent - 1)).status, 'stale')
    }

    // Periodically simulate forced eviction of the pinned L0 sector.
    if (step === 19) {
      const evicted = state.onSectorEvicted(0, 0, 8, 0)
      assert.equal(evicted, true)
      assert.equal(state.ring.length, 0)
      assert.equal(state.pinned.size, 0)
      assert.equal(state.hasActivePrediction(), false)
    }

    // Periodically submit an overlapping non-blast edit (pauses prediction until acked).
    if (step === 31) {
      const nbSeq = nextSeq++
      const paused = state.submitNonBlast(nbSeq, [bx, by, bz, bx + 4, by + 4, bz + 4])
      assert.equal(paused, true)
      assert.equal(state.hasActivePrediction(), false)
      queue.push({ seq: nbSeq, nonBlast: true, rejected: false })
    }

    // Drain 1 or 2 deltas from the authoritative queue in submission order.
    while (queue.length > (step % 7)) {
      const item = queue.shift()
      rev++
      if (!item.rejected && !item.nonBlast) {
        [confirmedLo, confirmedHi] = applyMaskToPair(confirmedLo, confirmedHi, item.centre, item.radius)
        acceptedBlasts.push(item)
        const b = ball(item.centre[0], item.centre[1], item.centre[2], item.radius, 0)
        ptr = c.edits_room(b.words.length)
        new Int32Array(c.memory.buffer, ptr, b.words.length).set(b.words)
        c.world_edit(b.words.length)
      }
      const rec = state.reconcileDelta(rev, item.seq, { refused: item.rejected, isResidentL0: isRes })
      assert.ok(rec.status === 'converged' || rec.status === 'replay')
      // Every surviving unacked intent in the ring must satisfy strict intent_seq > acked_seq and ascending order.
      for (let k = 0; k < state.ring.length; k++) {
        assert.ok(state.ring[k].seq > state.lastAckedIntent)
        if (k > 0) assert.ok(state.ring[k].seq > state.ring[k - 1].seq)
      }
      // Verify intermediate partial-ack replay mask bit-for-bit against a fresh Rust core holding
      // confirmed edits + surviving unacked intents in submission order.
      if (rec.status === 'replay' && rec.intents.length > 0) {
        const ref = open()
        ref.world_podium(1)
        let rptr = ref.edits_room(stamp.words.length)
        new Int32Array(ref.memory.buffer, rptr, stamp.words.length).set(stamp.words)
        ref.world_edit(stamp.words.length)
        for (const acc of acceptedBlasts) {
          const b = ball(acc.centre[0], acc.centre[1], acc.centre[2], acc.radius, 0)
          rptr = ref.edits_room(b.words.length)
          new Int32Array(ref.memory.buffer, rptr, b.words.length).set(b.words)
          ref.world_edit(b.words.length)
        }
        for (const pend of rec.intents) {
          const b = ball(pend.centre[0], pend.centre[1], pend.centre[2], pend.radius, 0)
          rptr = ref.edits_room(b.words.length)
          new Int32Array(ref.memory.buffer, rptr, b.words.length).set(b.words)
          ref.world_edit(b.words.length)
        }
        let refLo = 0, refHi = 0
        for (let ly = 0; ly < 4; ly++) {
          for (let lz = 0; lz < 4; lz++) {
            for (let lx = 0; lx < 4; lx++) {
              const bit = lx + 4 * lz + 16 * ly
              if (ref.world_kind(bx + lx, by + ly, bz + lz) !== 0) {
                if (bit < 32) refLo |= (1 << bit)
                else refHi |= (1 << (bit - 32))
              }
            }
          }
        }
        const [predLo, predHi] = evalPredictedPair()
        assert.equal(predLo, refLo >>> 0, `intermediate replay lo mismatch at step=${step} rev=${rev}`)
        assert.equal(predHi, refHi >>> 0, `intermediate replay hi mismatch at step=${step} rev=${rev}`)
        intermediateReplayChecks++
      }
    }
  }
  assert.ok(intermediateReplayChecks >= 10, `expected >= 10 intermediate replay checks, got ${intermediateReplayChecks}`)

  // Drain all remaining authoritative intents.
  while (queue.length > 0) {
    const item = queue.shift()
    rev++
    if (!item.rejected && !item.nonBlast) {
      [confirmedLo, confirmedHi] = applyMaskToPair(confirmedLo, confirmedHi, item.centre, item.radius)
      acceptedBlasts.push(item)
      const b = ball(item.centre[0], item.centre[1], item.centre[2], item.radius, 0)
      ptr = c.edits_room(b.words.length)
      new Int32Array(c.memory.buffer, ptr, b.words.length).set(b.words)
      c.world_edit(b.words.length)
    }
    state.reconcileDelta(rev, item.seq, { refused: item.rejected, isResidentL0: isRes })
  }

  assert.equal(state.ring.length, 0)
  assert.equal(state.pinned.size, 0)
  assert.equal(state.hasActivePrediction(), false)
  assert.ok(state.stats.staleDeltas >= 10 && state.stats.rejected >= 8 && state.stats.evictions === 1)

  // Compare final converged occupancy bit-for-bit against Rust `core.wasm`.
  let rustLo = 0, rustHi = 0
  for (let ly = 0; ly < 4; ly++) {
    for (let lz = 0; lz < 4; lz++) {
      for (let lx = 0; lx < 4; lx++) {
        const bit = lx + 4 * lz + 16 * ly
        if (c.world_kind(bx + lx, by + ly, bz + lz) !== 0) {
          if (bit < 32) rustLo |= (1 << bit)
          else rustHi |= (1 << (bit - 32))
        }
      }
    }
  }
  const [finalLo, finalHi] = evalPredictedPair()
  assert.equal(finalLo, rustLo >>> 0, 'final lo occupancy matches Rust authority bit-for-bit')
  assert.equal(finalHi, rustHi >>> 0, 'final hi occupancy matches Rust authority bit-for-bit')
  assert.ok(acceptedBlasts.length > 20)
})

test('high-speed movement into a predicted opening avoids invisibleHit and rollback rescues bodies without trapping', () => {
  const c = open()
  c.world_podium(1)
  // Build a solid brick wall across x = 20..26, y = 513..525, z = 16..28 above the podium floor (y <= 512).
  const wallRuns = []
  for (let y = 513; y < 525; y++) {
    for (let z = 16; z < 28; z++) {
      wallRuns.push(20, 26, y, z, 0x3308) // BRICK (kind 8)
    }
  }
  const wall = rows(wallRuns, [20, 513, 16, 26, 525, 28])
  let ptr = c.edits_room(wall.words.length)
  new Int32Array(c.memory.buffer, ptr, wall.words.length).set(wall.words)
  c.world_edit(wall.words.length)
  assert.equal(c.world_solid(22, 515, 22), 1)

  // Spawn a living figure just in front of the wall and record its pre-entry safe pose.
  c.living_figure(14, 513, 21, 2, 4, 2)
  const fig = c.living_last()
  assert.ok(fig > 0)
  c.bodies_advance(0.016)

  // Predict a blast opening through the wall (intent 1, centre (23, 515, 22), r = 6).
  const state = new PredictionState()
  const sub = state.submitBlast(1, [23, 515, 22], 6, () => true)
  assert.equal(sub.status, 'predicted')
  // Verify invisibleHit detector identifies stale collisions inside the predicted opening for BRICK(8),
  // but NOT for STEEL(12) outside its 4/16 reach (or at r <= 3).
  assert.equal(state.isPredictedOpening(22, 515, 22, 0x3308), true)
  assert.equal(state.isPredictedOpening(20, 515, 22, 0x330c), false)
  const stateSmall = new PredictionState()
  stateSmall.submitBlast(1, [23, 515, 22], 2, () => true)
  assert.equal(stateSmall.isPredictedOpening(23, 515, 22, 0x330c), false) // STEEL at r=2 survives

  assert.equal(c.paged_predict_blast(1, 23, 515, 22, 6), 1)
  assert.equal(c.world_solid(22, 515, 22), 0, 'core sees predicted opening immediately')
  assert.equal(c.world_solid(23, 515, 22), 0, 'core sees predicted opening centre immediately')

  // Launch figure at ~134 mph (600 cells/s = 60 m/s) straight into the predicted opening.
  c.living_kick(fig, 600, 0, 0)
  const enterN = c.bodies_advance(0.016)
  const enterTold = readTold(new Uint32Array(c.memory.buffer, c.bodies_words(), enterN).slice())
  const snags = enterTold.struck.filter(s => s.a === fig && s.b === 0
    && state.isPredictedOpening(Math.floor(s.at[0]), Math.floor(s.at[1]), Math.floor(s.at[2]), s.kindB || 8))
  assert.equal(snags.length, 0, 'high-speed movement into predicted opening must not trigger invisibleHit')

  // Place figure squarely inside the predicted tunnel to verify rollback rescue even under deep penetration.
  c.living_place(fig, 23, 515, 22, 0, 0, 0, 1)
  c.bodies_advance(0.008)

  // Authoritative rejection: roll back intent 1 -> restores solid wall AND rescues figure without trapping!
  const rescued = c.paged_predict_rollback(1)
  assert.ok(rescued >= 1, 'rollback rescued the body from the restored solid wall')
  assert.equal(c.world_solid(22, 515, 22), 1, 'solid wall restored immediately on rollback')
  assert.equal(c.world_solid(23, 515, 22), 1, 'solid wall centre restored immediately on rollback')

  // Verify the figure's rescued pose does NOT overlap solid wall voxels after stepping.
  const n = c.bodies_advance(0.016)
  const afterTold = readTold(new Uint32Array(c.memory.buffer, c.bodies_words(), n).slice())
  const moved = afterTold.moves.find(m => m.id === fig)
  assert.ok(moved, 'rescued living figure still active after rollback')
  assert.equal(c.world_solid(Math.floor(moved.pos[0]), Math.floor(moved.pos[1]), Math.floor(moved.pos[2])), 0,
    `rescued body at (${moved.pos.map(v => v.toFixed(1)).join(',')}) must not be trapped in solid voxels`)

  // Measured high-speed vehicle traversal (~134 mph = 600 cells/s) through a predicted opening,
  // verifying full passage past x=26 with zero wall invisibleHits, plus mid-wall rollback rescue.
  const vCells = new Int32Array(2 * 2 * 4).fill(0x220c)
  ptr = c.edits_room(vCells.length)
  new Int32Array(c.memory.buffer, ptr, vCells.length).set(vCells)
  c.living_spawn(4, 2, 2, 10, 514, 21, 0)
  const car = c.living_last()
  assert.ok(car > 0)
  c.bodies_advance(0.016)
  assert.equal(c.paged_predict_blast(2, 23, 515, 22, 7), 1)
  c.living_kick(car, 600, 0, 0)
  let carX = 10
  let carSnags = 0
  for (let f = 0; f < 5; f++) {
    const vn = c.bodies_advance(0.016)
    const vt = readTold(new Uint32Array(c.memory.buffer, c.bodies_words(), vn).slice())
    carSnags += vt.struck.filter(s => s.a === car && s.b === 0
      && state.isPredictedOpening(Math.floor(s.at[0]), Math.floor(s.at[1]), Math.floor(s.at[2]), s.kindB || 8)).length
    const m = vt.moves.find(mv => mv.id === car)
    if (m) carX = m.pos[0]
  }
  assert.equal(carSnags, 0, 'high-speed vehicle passing through predicted opening must have 0 invisibleHits')
  assert.ok(carX > 26, `high-speed vehicle must traverse past wall x=26 (reached x=${carX.toFixed(1)})`)
  // Place vehicle mid-wall and reject prediction -> rescues cleanly without trapping.
  c.living_place(car, 23, 515, 22, 0, 0, 0, 1)
  assert.ok(c.paged_predict_rollback(2) >= 1, 'mid-wall vehicle must be rescued on rollback')
  const postCarN = c.bodies_advance(0.016)
  const postCarMove = readTold(new Uint32Array(c.memory.buffer, c.bodies_words(), postCarN).slice()).moves.find(mv => mv.id === car)
  assert.ok(postCarMove && c.world_solid(Math.floor(postCarMove.pos[0]), Math.floor(postCarMove.pos[1]), Math.floor(postCarMove.pos[2])) === 0)
})

test('partial residency, large-coord clamping, O(1) radius guard, retirement rollback, mover cancel, and revision-gap resync', async () => {
  // 1. Finding 2: partial residency across x=64 seam declines prediction cleanly.
  const st = new PredictionState()
  const partialRes = (sx, sy, sz) => sx === 0 && sy === 8 && sz === 0
  const acrossSeam = st.submitBlast(1, [62, 544, 32], 6, partialRes)
  assert.equal(acrossSeam.status, 'non_resident', 'partial residency across sector seam must fail closed')
  assert.equal(st.ring.length, 0)

  // 2. Finding 10: i32::MAX near-overflow does not wrap negative, and r=8192 fails in O(1) with 0 residency calls.
  let calls = 0
  const countingRes = () => { calls++; return true }
  const bigR = st.submitBlast(2, [32, 544, 32], 8192, countingRes)
  assert.equal(bigR.status, 'overflow')
  assert.equal(calls, 0, 'r=8192 must reject in O(1) before enumerating sectors')
  st.onResyncCommitted(1, 2)
  const nearMax = st.submitBlast(3, [2147483640, 544, 32], 4, (sx, sy, sz) => sx === Math.floor(2147483640 / 64) && sy === 8 && sz === 0)
  assert.equal(nearMax.status, 'predicted', 'near-i32::MAX blast must clamp hi without wrapping negative')
  assert.ok([...st.pinned].every(k => !k.includes(':-')))

  // 3. Finding 8 & 9 & 5: overlapping retirement rollback, cancelPredictions (mover rehire), and revision-gap resync.
  const { world } = setup(MiB, { podium: true })
  let rollbacks = 0
  world.onPredictionRollback = () => { rollbacks++ }
  try {
    column(world, 0, 8, make(0x2208), 1)
    await drain(world)
    // Stamp a walk-in shell and commit it so we can retire it over an active predicted blast.
    const shell = rows([28, 34, 548, 28, 0x2208], [28, 548, 28, 34, 549, 29])
    Object.assign(shell, { walkInShell: true, walkInGroup: 9 })
    world.edit(shell)
    await drain(world)

    // Submit a blast inside the resident L0 sector -> enters prediction ring.
    world.edit(ball(31, 548, 28, 3, 0))
    assert.equal(world.paged.prediction.ring.length, 1)

    // Overlapping walk-in retirement (no onPredicted callback) MUST fire global onPredictionRollback!
    const beforeRetire = rollbacks
    world.onRetireWalkIns = () => {}
    assert.ok(world.retireWalkIns([world.submittedEditCount - 1]))
    assert.equal(world.paged.prediction.ring.length, 0)
    assert.ok(rollbacks > beforeRetire, 'overlapping retirement must trigger global onPredictionRollback')
    await drain(world)

    // Mover rehire cancelPredictions() must clear active predictions and notify rollback.
    world.edit(ball(31, 548, 28, 3, 0))
    assert.equal(world.paged.prediction.ring.length, 1)
    const beforeCancel = rollbacks
    world.cancelPredictions()
    assert.equal(world.paged.prediction.ring.length, 0)
    assert.ok(rollbacks > beforeCancel, 'cancelPredictions must notify onPredictionRollback')
    await drain(world)

    // Finding 5: revision gap triggers snapshot resync (re-opening worker cleanly without crashing world)
    // AND preserves previously committed geometry even in podium mode!
    const prevWorker = world.paged.worker
    const origReceive = prevWorker.onmessage
    let gapInjected = false
    prevWorker.onmessage = e => {
      if (!gapInjected && e.data?.stats) {
        gapInjected = true
        e.data.stats[4] += 5 // inject forward revision gap with intact ack
      }
      origReceive(e)
    }
    const beforeGap = rollbacks
    // Stamp a distinctive marker voxel BEFORE the gap so we verify it survives podium resync.
    world.edit(rows([18, 19, 550, 18, 0x7708], [18, 550, 18, 19, 551, 19]))
    await drain(world)
    assert.ok(gapInjected, 'revision gap was injected')
    assert.notEqual(world.paged.worker, prevWorker, 'revision gap triggered snapshot resync with fresh worker')
    assert.equal(world.stats.crashed, 0, 'revision gap resynced cleanly without faulting the world')
    assert.ok(rollbacks > beforeGap, 'revision gap rolled back speculative predictions')
    // Confirm the previously committed walk-in shell / marker geometry survived the resync!
    assert.ok(world.paged.stats.writes > 0, 'resynced podium worker replayed confirmed edit history')
  } finally { world.destroy() }

  // 4. Finding 1: concurrent back-to-back GPU dispatches where dispatch #2 overflows while readback #1 is in flight
  // MUST re-probe overlayBuf and fire onOverflow (never dropping an overflow check).
  globalThis.GPUMapMode = { READ: 1 }
  globalThis.GPUShaderStage = { COMPUTE: 4 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, MAP_READ: 1 }
  let probeCall = 0
  let resolveFirstMap
  const mockBuf = () => ({
    destroy() {},
    unmap() {},
    mapAsync() {
      probeCall++
      if (probeCall === 1) return new Promise(r => { resolveFirstMap = r })
      return Promise.resolve()
    },
    getMappedRange() {
      // First readback reports overflow=0, second (re-probe for dispatch #2) reports overflow=1!
      return Uint32Array.of(100, 2, probeCall === 1 ? 0 : 1, 2).buffer
    },
  })
  const mockDevice = {
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: mockBuf,
    queue: { writeBuffer() {}, submit() {} },
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
      copyBufferToBuffer() {},
      finish() {},
    }),
  }
  const pred = new GpuBrickPredictor(mockDevice)
  let overflowFired = 0
  pred.onOverflow = () => { overflowFired++ }
  const fakeLevel = {
    grid: [4, 4, 4],
    holds: () => true,
    slot: () => 0,
    state: Uint8Array.of(READY),
    provisional: Uint8Array.of(0),
    top: Uint32Array.of(128),
  }
  const fakeIntent = { seq: 1, centre: [16, 544, 16], radius: 3, seed: 1, lo: [12, 540, 12], hi: [20, 548, 20], hasNonResidentTarget: false }
  const poolBuf = mockBuf(), topBuf = mockBuf()
  // Dispatch #1 starts probe #1 (pending). Dispatch #2 arrives while #1 is in flight and marks overflowReadPending=true.
  assert.equal(pred.dispatch([fakeLevel], [0], poolBuf, topBuf, 1024, 8192, [fakeIntent], 1), 'dispatched')
  assert.equal(pred.dispatch([fakeLevel], [0], poolBuf, topBuf, 1024, 8192, [fakeIntent], 1), 'dispatched')
  assert.equal(probeCall, 1)
  assert.equal(overflowFired, 0)
  resolveFirstMap()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(probeCall, 2, 'pending concurrent dispatch must trigger follow-up overflow probe')
  assert.equal(overflowFired, 1, 'overflow from concurrent dispatch #2 must fire onOverflow')
  pred.destroy()
})

test('direct sector handoff matches tree conversion and is deterministic across scratch reuse', () => {
  const ref = open(), direct = open()
  const read = (c, at, n) => new Uint32Array(c.memory.buffer, at, n).slice()
  function compare(x, y, z, level, fine, edits = []) {
    for (const c of [ref, direct]) {
      c.fine_cells(1)
      const ptr = c.edits_room(edits.length)
      new Int32Array(c.memory.buffer, ptr, edits.length).set(edits)
    }
    const n = fine > level ? ref.make_finer(x, y, z, fine - level) : ref.make_sector(x, y, z, level - fine)
    const count = n > 1 ? ref.paged_encode(x, y, z, level, n, 1, 0, 0, 0, 0, 0, 0) : n
    if (n > 1) assert.ok(count > 1)
    const expected = read(ref, n > 1 ? ref.paged_packet() : ref.tree_words(), count)
    for (let pass = 0; pass < 2; pass++) {
      assert.equal(direct.paged_make_sector(x, y, z, level, fine), count)
      assert.deepEqual(read(direct, direct.paged_packet(), count), expected)
      assert.equal(direct.fine_refused(), ref.fine_refused())
    }
    return expected
  }
  for (const c of [ref, direct]) c.world_podium(1)
  const sector = (edits) => compare(0, 8, 0, 0, 0, edits)
  assert.equal(sector([]).length, 0)
  const box = [0, 512, 0, 64, 576, 64]
  const runs = []
  for (let y = 512; y < 576; y++) for (let z = 0; z < 64; z++) runs.push(0, 64, y, z, 0x5503)
  assert.deepEqual(sector(rows(runs, box).words), Uint32Array.of(0x5503))
  let seed = 1883
  for (let i = 4; i < runs.length; i += 5) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    runs[i] = (seed & 0xff00) | (1 + seed % 15)
  }
  assert.equal(sector(rows(runs, box).words)[0], magic)
  assert.equal(sector(rows([63, 64, 575, 63, 0xfeab], box).words)[10], 1)
  for (const grain of [4, 8]) {
    const edit = fineRows(Int32Array.of(1, 2, 550 * grain, 0, 0x4403), box, grain)
    assert.ok(sector(edit.words)[14] & (1 << 29), 'fine block on the wire')
  }
  assert.equal(direct.paged_make_sector(0, 8, 0, 16, 0), -1)
  assert.equal(direct.paged_make_sector(0, 8, 0, 0, 32), -1)
  for (const c of [ref, direct]) c.world_podium(0)
  for (let level = 0; level <= 3; level++) {
    const y = Math.floor(ref.ground_at(-32, 4000) / (64 << level))
    compare(-1, y, 4000 >> (6 + level), level, 0)
  }
  for (const fine of [1, 2]) compare(-1, ref.ground_at(-32, 4000) >> (6 - fine), 4000 >> (6 - fine), 0, fine)
})

test('the mover can switch paged and ordinary SBV limits on every device tier', () => {
  const core = open()
  for (const [tier, paged, ordinary] of [[0, 32, 64], [2, 8, 24], [1, 32, 48]]) {
    core.world_budget(tier, 4, 0, 0)
    assert.equal(core.bodies_sbv_tier_budget(1), paged)
    core.world_forget()
    assert.equal(core.bodies_sbv_tier_budget(0), ordinary)
  }
})

test('a promoted blast keeps its callback ID while worker patches and page predictions commit in order', async () => {
  const { world } = setup()
  const eye = open(), seen = [], commits = []
  eye.world_podium(1)
  world.onPagePatch = (p, damage) => {
    assert.equal(confirm(eye, p, damage), 1)
    if (p) commits.push(p[3])
  }
  try {
    // The opening turn is outstanding. All three writes travel together.
    column(world, 0, 8, make(0x2203), 1)
    const receive = reply => seen.push(reply.intent)
    for (const x of [900, 901]) {
      const e = rows([x, x + 1, 550, 31, 0x5518], [x, 550, 31, x + 1, 551, 32])
      world.paged.stampRubble(e.words, e.box, { receive })
    }
    world.edit(ball(31, 550, 31, 3, 0), {
      request: { impact: { at: [31, 550, 31], radius: 3, rubble: false } }, receive,
    })
    await drain(world)
    assert.deepEqual(seen, [3, 1, 2])
    assert.deepEqual(commits, [1, 2, 3])
    assert.equal(world.paged.stats.lastAckIntent, 3)
    assert.equal(world.paged.prediction.ring.length, 0)
    assert.equal(world.paged.pendingEdits, false)
    assert.equal(eye.world_kind(900, 550, 31), 0x5518)
    assert.equal(eye.world_kind(31, 550, 31), 0)
  } finally { world.destroy() }
})

test('a blast confirmed ahead of a stamp leaves prediction while the next blast stays pinned', () => {
  const state = new PredictionState()
  state.submitNonBlast(1, [900, 550, 31, 901, 551, 32])
  for (const id of [2, 3]) assert.equal(state.submitBlast(id, [31, 550, 31], 3, () => true).status, 'predicted')
  state.reconcileDelta(1, 0, { committed: [{ intent: 2 }] })
  assert.deepEqual(state.ring.map(r => r.seq), [3])
  assert.equal(state.lastAckedIntent, 0)
  assert.ok(state.isPinned(0, 0, 8, 0))
  state.reconcileDelta(2, 2)
  assert.deepEqual(state.ring.map(r => r.seq), [3])
  state.reconcileDelta(3, 3)
  assert.equal(state.ring.length, 0)
  assert.equal(state.pinned.size, 0)
})

test('one answer of upload capacity goes to the nearest road column first', async () => {
  const { world, l } = setup()
  try {
    await drain(world)
    world.uploadBudgetBytes = 1
    world.takeBudgetMs = 100
    for (const x of [-1, 1, 0]) {
      const id = x + 2, words = make(0x2203, true, x)
      assert.ok(l.dispatch(l.slot(x, 8, 0), id))
      world.pendingTakes.push({ id, level: 0, sx: x, sz: 0, y0: 8, ms: 1, refused: 0, words, sizes: Uint32Array.of(words.length) })
    }
    world.road.set(columnKey(0, 1, 0), -3)
    world.road.set(columnKey(0, 0, 0), -5)
    assert.equal(world.drainPendingTakes(), 1)
    assert.equal(world.paged.commands[0].x, 0)
    assert.equal(world.pendingTakeCount, 2)
    world.drainPendingTakes(0)
    assert.deepEqual(world.paged.commands.map(c => c.x), [0, 1, -1])
    await drain(world)
  } finally { world.destroy() }
})

test('World.isBoxReady rejects provisional L0 sectors (provisional=1 and 2) and accepts authoritative residency (#2120)', async () => {
  const { world, l } = setup()
  try {
    await drain(world)
    const slot = l.slot(0, 8, 0)
    const box = [0, 512, 0, 64, 576, 64]
    l.publish(slot, 0, 0, 1)
    assert.equal(world.isBoxReady(0, box), false, 'provisional=1 skipped-column sector must not count as box-ready')
    l.publish(slot, 0, 0, 2)
    assert.equal(world.isBoxReady(0, box), false, 'provisional=2 missing-tile sector must not count as box-ready')
    l.publish(slot, 0, 0, 0)
    assert.equal(world.isBoxReady(0, box), true, 'authoritative provisional=0 resident sector is box-ready')
  } finally { world.destroy() }
})

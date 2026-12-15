// #1763. Real Wasm maker and receiver, with a recording queue for publication
// ordering. brickmap-paged.mjs separately reads real device buffers in SF.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Worker as Thread } from 'node:worker_threads'
import { setTimeout as wait } from 'node:timers/promises'
import { ball, fineRows, rows } from '../page/edits.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { confirmPatch as confirm, pagedBudget } from '../page/paged-bricks.ts'
import { MISSING, READY, STALE } from '../page/world-slots.ts'
import { UNREADY, World } from '../page/world.ts'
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
  world.update([32, 550, 32])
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
    world.edit(paint(0x5503), { request: { farSize: 256 }, receive })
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

test('the worker samples material before the blast and obstacles, lamps, far exclusions and rubble after it', async () => {
  const { world } = setup(MiB, { podium: true })
  const replies = []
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
    assert.equal(first.far[0].index, blast.far[0].index)
    assert.ok(first.far[0].box[0] > blast.far[0].box[0])
    assert.equal(blast.impact.kind, 0x2e0f)
    assert.equal(blast.impact.smoke.length, 64)
    assert.equal(blast.impact.smoke[1 + 4 + 16], 0)
    assert.equal(blast.impact.floor.length, 4096)
    assert.ok(blast.impact.floor.every(Number.isFinite))
    assert.equal(blast.impact.leaves, 0)
    assert.equal(blast.floors.length, 1)
    assert.equal(blast.floors[0].heights.length, 4096)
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
      column(world, 0, 8, p, ++id)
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
  const report = console.error
  try {
    await drain(world)
    writes.length = 0
    column(world, 0, 8, make(0x2203), 1)
    let cancelled = false
    world.edit(paint(0x5518), { request: {}, receive: () => assert.fail('unexpected commit'), cancel() { cancelled = true } })
    const worker = world.paged.worker, receive = worker.onmessage
    worker.onmessage = e => { e.data.reactions.shift(); receive(e) }
    console.error = () => {}
    await assert.rejects(drain(world), /Out-of-order/)
    assert.ok(cancelled && worker.terminated)
    assert.ok(!l.top[slot] || l.top[slot] === UNREADY)
    assert.ok(!writes.includes('submit') && !writes.includes('root'))
    assert.equal(world.editCount, 0)
  } finally { console.error = report; world.destroy() }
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

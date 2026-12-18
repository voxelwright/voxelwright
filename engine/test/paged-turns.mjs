// #1658/#1924: one paged world turn is bounded. A seed flood past the upload
// budget no longer holds a rocket's write, a survey still on its way no longer
// holds the seeds or the reply, and seeds and writes may pass each other
// because the overlay restores every write onto a later pristine seed.
// Real Wasm core, real PagedRuntime, no GPU.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { ball, rows } from '../page/edits.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'

const MiB = 1 << 20
const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const open = () => new WebAssembly.Instance(module).exports
const maker = open()
maker.world_podium(1)

/** A pristine maker snapshot of sector (sx, 8, 0) with one painted cell, as a maker sends it. */
function make(kind, sx = 0) {
  const x = sx * 64 + 31
  const { words } = rows([x, x + 1, 550, 31, kind], [x, 550, 31, x + 1, 551, 32])
  const ptr = maker.edits_room(words.length)
  new Int32Array(maker.memory.buffer, ptr, words.length).set(words)
  const n = maker.make_sector(sx, 8, 0, 0)
  const count = maker.paged_encode(sx, 8, 0, 0, n, 1, 31, 38, 31, 32, 39, 32)
  assert.ok(count > 0)
  return new Uint32Array(maker.memory.buffer, maker.paged_packet(), count).slice()
}
const seed = (x, ask = x + 1) => ({ type: 'seed', x, y: 8, z: 0, level: 0, data: make(0x2203, x), ask, provisional: 0 })
const drop = x => ({ type: 'drop', x, y: 8, z: 0, level: 0 })
const paint = (intent, x, kind) => ({
  type: 'edit', intent, group: 0,
  edit: rows([x, x + 1, 550, 31, kind], [x, 550, 31, x + 1, 551, 32]),
})
const rocket = (intent, x) => ({ type: 'edit', intent, group: 0, edit: ball(x, 550, 31, 3, 0), request: {} })
const runtime = (load = async () => true, words = 4 * MiB) => {
  const c = open()
  return { c, r: new PagedRuntime(c, { levels: 1, words, furniture: false, podium: true, fine: false }, load) }
}

test('a write behind a seed flood past the upload budget lands in the same turn', { timeout: 5000 }, async () => {
  const { r } = runtime()
  // The first seed of a turn always goes in. The budget holds every other one.
  const flood = Array.from({ length: 40 }, (_, i) => seed(i))
  const turn = await r.run({ budget: 1, commands: [...flood, rocket(1, 31)] })
  assert.deepEqual(turn.reactions.map(x => x.intent), [1], 'the rocket waited behind the seed flood')
  assert.equal(turn.roots.length / 9 >= 1, true)
  assert.equal(turn.remaining, 39, 'held seeds stay queued in order')
  // The held seeds follow, one budget at a time, and keep their asks.
  const asks = []
  for (let i = 0; i < 60 && asks.length < 39; i++) {
    const next = await r.run({ budget: 1, commands: [] })
    for (let k = 7; k < next.roots.length; k += 9) if (next.roots[k] !== -1) asks.push(next.roots[k])
  }
  assert.deepEqual(asks, Array.from({ length: 39 }, (_, i) => i + 2))
})

test('a write waiting on a slow survey holds neither the seeds behind it nor the reply', { timeout: 5000 }, async () => {
  let release
  const slow = new Promise(done => { release = done })
  const { r } = runtime(() => slow)
  const begun = performance.now()
  const first = await r.run({ budget: 0, commands: [rocket(1, 31), seed(3), seed(4)] })
  const took = performance.now() - begun
  assert.ok(took < 1000, `the turn waited ${took.toFixed(0)} ms for the survey`)
  assert.equal(first.reactions.length, 0)
  assert.deepEqual([7, 16].map(k => first.roots[k]), [4, 5], 'seeds behind the write went in')
  assert.equal(first.remaining, 1)
  // A second write keeps its order behind the first.
  const second = await r.run({ budget: 0, commands: [rocket(2, 95)] })
  assert.equal(second.reactions.length, 0)
  assert.equal(second.remaining, 2)
  release(true)
  await wait(1)
  const third = await r.run({ budget: 0, commands: [] })
  assert.deepEqual(third.reactions.map(x => x.intent), [1, 2])
  assert.equal(third.remaining, 0)
})

test('a survey that never comes still fails the write instead of waiting for ever', { timeout: 5000 }, async () => {
  const { r } = runtime(async () => false)
  await assert.rejects(r.run({ budget: 0, commands: [rocket(1, 31)] }), /Missing survey for paged edit 1/)
})

test('a seed and a write give the same sector in either order', { timeout: 5000 }, async () => {
  const forward = runtime(), backward = runtime()
  const a = await forward.r.run({ budget: 0, commands: [seed(0), paint(1, 33, 0x5518), rocket(2, 20)] })
  const b = await backward.r.run({ budget: 0, commands: [paint(1, 33, 0x5518), rocket(2, 20), seed(0)] })
  assert.deepEqual(a.reactions.map(x => x.intent), [1, 2])
  assert.deepEqual(b.reactions.map(x => x.intent), [1, 2])
  let differ = 0, solid = 0
  for (let y = 512; y < 576; y++) for (let z = 0; z < 64; z++) for (let x = 0; x < 64; x++) {
    const k = forward.c.paged_kind(x, y, z)
    if (k) solid++
    if (k !== backward.c.paged_kind(x, y, z)) differ++
  }
  assert.equal(differ, 0)
  assert.ok(solid > 0)
  assert.equal(forward.c.paged_kind(33, 550, 31), 0x5518)
  assert.equal(forward.c.paged_stat(6), backward.c.paged_stat(6))
})

test('a drop never lets a seed held before it resurrect the sector, and waits for a held write', { timeout: 5000 }, async () => {
  const { c, r } = runtime()
  await r.run({ budget: 0, commands: [seed(0)] })
  assert.equal(c.paged_stat(6), 1)
  // Seed 1 goes in free, seed 2 is held by the budget, then the page drops 2.
  const turn = await r.run({ budget: 1, commands: [seed(1), seed(2), drop(2)] })
  assert.equal(turn.remaining, 0)
  assert.equal(c.paged_stat(6), 2)
  for (let k = 7; k < turn.roots.length; k += 9) assert.notEqual(turn.roots[k], 3)
  // A drop behind a write that waits on its survey keeps its place behind it.
  let release
  const slow = runtime(() => new Promise(done => { release = done }))
  await slow.r.run({ budget: 0, commands: [seed(0)] })
  const held = await slow.r.run({ budget: 0, commands: [paint(1, 31, 0x5518), drop(0), seed(5)] })
  assert.equal(held.remaining, 3)
  assert.equal(slow.c.paged_stat(6), 1, 'the drop passed the write')
  release(true)
  await wait(1)
  const done = await slow.r.run({ budget: 0, commands: [] })
  assert.deepEqual(done.reactions.map(x => x.intent), [1])
  assert.equal(done.remaining, 0)
})

test('a turn stops starting writes once it has spent its time, and the rest follow next turn', { timeout: 5000 }, async () => {
  const { r } = runtime()
  const saved = PagedRuntime.turnMs
  PagedRuntime.turnMs = 0
  try {
    const first = await r.run({ budget: 0, commands: [rocket(1, 31), rocket(2, 95), seed(3)] })
    assert.deepEqual(first.reactions.map(x => x.intent), [1])
    assert.equal(first.remaining, 1)
    assert.ok(first.roots.length >= 9, 'a seed behind the held write still went in')
    const second = await r.run({ budget: 0, commands: [] })
    assert.deepEqual(second.reactions.map(x => x.intent), [2])
  } finally { PagedRuntime.turnMs = saved }
})

test('no op starts once seed installs have spent the turn, though the first always runs', { timeout: 5000 }, async () => {
  // A fake clock: every seed install costs 30 ms, writes cost nothing.
  let now = 0
  const real = Object.getOwnPropertyDescriptor(performance, 'now')
  Object.defineProperty(performance, 'now', { value: () => now, configurable: true })
  try {
    const exports = open()
    const c = Object.assign(Object.create(null), exports)
    c.paged_install = (...a) => { now += 30; return exports.paged_install(...a) }
    const r = new PagedRuntime(c, { levels: 1, words: 4 * MiB, furniture: false, podium: true, fine: false }, async () => true)
    const first = await r.run({ budget: 0, commands: [rocket(1, 31), seed(3), rocket(2, 95)] })
    assert.deepEqual(first.reactions.map(x => x.intent), [1], 'a write started after the turn had spent its time')
    assert.equal(first.remaining, 1)
    const second = await r.run({ budget: 0, commands: [] })
    assert.deepEqual(second.reactions.map(x => x.intent), [2])
  } finally {
    if (real) Object.defineProperty(performance, 'now', real)
    else delete performance.now
  }
})

test('a read of a sector whose seed is held answers from that seed, not the survey', { timeout: 5000 }, async () => {
  // Seed 1 holds the only solid cell of sector 1 (x 95). The budget holds
  // it behind seed 0; the smoke sample over sector 1 must still see it.
  const region = { origin: [64, 512, 0], step: 1, side: 64 }
  const solid = mask => mask.reduce((n, v) => n + (v ? 1 : 0), 0)
  const free = runtime(), tight = runtime()
  const a = await free.r.run({ budget: 0, commands: [seed(0), seed(1), { type: 'smoke', region }] })
  const b = await tight.r.run({ budget: 1, commands: [seed(0), seed(1), { type: 'smoke', region }] })
  assert.equal(a.samples.length, 1)
  assert.equal(b.samples.length, 1)
  assert.ok(solid(a.samples[0]) > 0)
  assert.equal(solid(b.samples[0]), solid(a.samples[0]), 'the sample read the cold survey past a held seed')
  assert.equal(tight.c.paged_kind(95, 550, 31), free.c.paged_kind(95, 550, 31))
})

test('a furniture switch past the turn time still stops the seeds behind it', { timeout: 5000 }, async () => {
  let now = 0
  const real = Object.getOwnPropertyDescriptor(performance, 'now')
  Object.defineProperty(performance, 'now', { value: () => now, configurable: true })
  try {
    const exports = open()
    const c = Object.assign(Object.create(null), exports)
    c.paged_install = (...a) => { now += 30; return exports.paged_install(...a) }
    const r = new PagedRuntime(c, { levels: 1, words: 4 * MiB, furniture: false, podium: true, fine: false }, async () => true)
    // Seed 4 was made in the new style: it must not go in before the switch.
    const first = await r.run({ budget: 0, commands: [rocket(1, 31), seed(3), { type: 'furniture' }, seed(4)] })
    const asks = []
    for (let k = 7; k < first.roots.length; k += 9) if (first.roots[k] !== -1) asks.push(first.roots[k])
    assert.deepEqual(asks, [4], 'a new-style seed passed the furniture switch')
    assert.equal(first.remaining, 2)
  } finally {
    if (real) Object.defineProperty(performance, 'now', real)
    else delete performance.now
  }
})

test('an impact whose smoke reaches above the crater reads the held seed there', { timeout: 5000 }, async () => {
  // The crater is in sector (1, 7, 0); its smoke box covers sector (1, 8, 0),
  // whose only solid cell is in the held seed 1.
  const region = { origin: [64, 512, 0], step: 1, side: 64 }
  const blast = intent => ({ type: 'edit', intent, group: 0, edit: ball(95, 480, 31, 3, 0),
    request: { impact: { at: [95, 480, 31], radius: 3, region, rubble: false } } })
  const solid = mask => mask.reduce((n, v) => n + (v ? 1 : 0), 0)
  const free = runtime(), tight = runtime()
  const a = await free.r.run({ budget: 0, commands: [seed(0), seed(1), blast(1)] })
  const b = await tight.r.run({ budget: 1, commands: [seed(0), seed(1), blast(1)] })
  const sa = a.reactions[0].impact?.smoke, sb = b.reactions[0].impact?.smoke
  assert.ok(sa && sb)
  assert.ok(solid(sa) > 0)
  assert.equal(solid(sb), solid(sa), 'the impact sampled the cold survey past a held seed')
})

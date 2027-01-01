// #1658/#1924: one paged world turn is bounded. A seed flood past the upload
// budget no longer holds a rocket's write, a survey still on its way no longer
// holds the seeds or the reply, and seeds and writes may pass each other
// because the overlay restores every write onto a later pristine seed.
// Real Wasm core, real PagedRuntime, no GPU.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { ball, boxes, rows } from '../page/edits.ts'
import { rubbleFloorOf } from '../page/paged-effects.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { fold, prioritizeRoad, promote } from '../page/paged-schedule.ts'
import { columnKey } from '../page/world-types.ts'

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

test('a write waiting on a slow survey holds neither the seeds behind it nor the reply', { timeout: 5000 }, async t => {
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
  // Test the order after release with both writes inside the same slice.
  // The timeout and survey wait above still use the real clock.
  t.mock.method(performance, 'now', () => 0)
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
  assert.equal(held.remaining, 2)
  assert.equal(held.roots[7], 6)
  assert.equal(slow.c.paged_stat(6), 2, 'the drop passed the write')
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

function stamp(intent, x) {
  const { words, box } = paint(intent, x, 0x5518).edit
  return { type: 'rubbleStamp', intent, words, box }
}
function impact(intent, x) {
  return { ...rocket(intent, x), request: { impact: { at: [x, 550, 31], radius: 3, rubble: false } } }
}

test('a blast passes 200 unrelated stamps and 5,000 expired seeds on a one-op turn', async () => {
  const { r } = runtime()
  const saved = PagedRuntime.turnMs
  PagedRuntime.turnMs = 0
  try {
    const commands = [seed(2), seed(3)]
    for (let i = 0; i < 200; i++) {
      commands.push(stamp(i + 1, 1000 + i))
      for (let j = 0; j < 25; j++) {
        const x = 100 + 25 * i + j
        commands.push({ ...drop(x), type: 'seed', ask: x, provisional: 0, data: new Uint32Array() }, drop(x))
      }
    }
    commands.push(impact(201, 31))
    const first = await r.run({ commands, budget: 1 })
    console.log('flood: first reaction', first.reactions[0]?.intent, 'remaining', first.remaining)
    assert.equal(first.reactions[0]?.intent, 201)
    assert.ok(first.reactions[0].impact)
    assert.equal(first.remaining, 201)
    assert.deepEqual(r.queue.byType, { seed: 1, rubbleStamp: 200 })
  } finally { PagedRuntime.turnMs = saved }
})

// The owner's report (#2443): a volley into a building already coming down.
// Every piece is inside the blast's 51 m rubble column, none in its crater.
for (const [form, piece] of [
  ['rows', (x, y, z) => rows([x, x + 4, y, z, 0], [x, y, z, x + 4, y + 1, z + 1])],
  ['boxes', (x, y, z) => boxes(Int32Array.of(x, x + 4, y, y + 1, z, z + 1, 0), [x, y, z, x + 4, y + 1, z + 1])],
]) test(`eight rockets pass 2,500 ${form} of debris falling beside them`, async () => {
  const { r } = runtime()
  const saved = PagedRuntime.turnMs
  PagedRuntime.turnMs = 0
  try {
    const debris = Array.from({ length: 2500 }, (_, i) => ({ type: 'edit', intent: i + 1, group: 0,
      edit: piece(200 + i % 60, 520 + i % 40, i % 64), request: { upper: false } }))
    const volley = Array.from({ length: 8 }, (_, i) => {
      const at = [10 + i, 550, 31]
      return { type: 'edit', intent: 3001 + i, group: 0, edit: ball(...at, 12, 0),
        request: { upper: true, impact: { at, radius: 12, rubble: true } } }
    })
    const landed = []
    let turn = await r.run({ commands: [...debris, ...volley], budget: 0 })
    for (let i = 0; i < 8; i++) {
      landed.push(...turn.reactions.map(x => x.intent))
      turn = await r.run({ commands: [], budget: 0 })
    }
    assert.deepEqual(landed, volley.map(v => v.intent), 'one rocket lands a turn, ahead of the debris')
  } finally { PagedRuntime.turnMs = saved }
})

// A fire writes one edit a sector ten times a second for as long as it burns (#2443). One commit a write let the
// queue grow for minutes after the last rocket.
test('a fire that has queued 2,000 writes over eight sectors catches up in a few commits', async () => {
  const { r, c } = runtime()
  const saved = PagedRuntime.turnMs
  PagedRuntime.turnMs = 0
  try {
    const burnt = Array.from({ length: 2000 }, (_, i) => {
      const x = i % 8 * 64 + (i >> 3) % 60, y = 520 + (i >> 3) % 40
      return { type: 'edit', intent: i + 1, group: 0, request: { upper: false },
        edit: rows([x, x + 1, y, 31, i % 5 ? 0 : 0x5518], [x, y, 31, x + 1, y + 1, 32]) }
    })
    const answered = []
    let turns = 0
    for (let commands = burnt; turns < 8 && answered.length < 2000; commands = [], turns++) {
      answered.push(...(await r.run({ commands, budget: 0 })).reactions.map(x => x.intent))
    }
    assert.equal(answered.length, 2000, `only ${answered.length} of 2,000 writes landed in ${turns} one-op turns`)
    assert.deepEqual(answered.toSorted((a, b) => a - b), burnt.map(b => b.intent), 'a write was answered twice or not at all')
    assert.equal(c.paged_stat(5), 2000, 'every write acknowledges one intent')
  } finally { PagedRuntime.turnMs = saved }
})

test('folded debris leaves the world as the writes in order would', async () => {
  let state = 7
  const random = n => (state = Math.imul(state, 1103515245) + 12345 >>> 0) % 65521 % n
  const some = Array.from({ length: 1500 }, (_, i) => {
    const kind = random(3) ? 0 : 0x5518 + (random(2) << 8), wide = random(20) === 0
    const x = random(780), y = 545 + random(8), z = 24 + random(10), w = 1 + random(wide ? 180 : 40), d = 1 + random(6)
    const box = [x, y, z, x + w, y + d, z + d]
    if (random(9) === 0) return { type: 'rubbleStamp', intent: i + 1, words: rows([x, x + w, y, z, 0x5518], box).words, box: [x, y, z, x + w, y + 1, z + 1] }
    if (random(40) === 0) return { type: 'edit', intent: i + 1, group: 0, edit: ball(x, y, z, 4, 0), request: { upper: false } }
    return { type: 'edit', intent: i + 1, group: 0, request: { upper: false },
      edit: random(2) ? boxes(Int32Array.of(x, x + w, y, y + d, z, z + d, kind), box) : rows([x, x + w, y, z, kind], [x, y, z, x + w, y + 1, z + 1]) }
  })
  const world = async batches => {
    const { r, c } = runtime()
    let commits = 0
    for (const commands of batches) {
      const turn = await r.run({ commands: structuredClone(commands), budget: 0 })
      commits += turn.reactions.length
      for (let left = turn.remaining; left;) { const next = await r.run({ commands: [], budget: 0 }); commits += next.reactions.length; left = next.remaining }
    }
    assert.equal(commits, some.length)
    const cells = []
    for (let y = 540; y < 562; y++) for (let z = 20; z < 42; z++) for (let x = 0; x < 1000; x++) cells.push(c.paged_kind(x, y, z))
    return cells
  }
  const between = i => i % 50 ? [] : i % 100 ? [seed(i / 50 % 4)] : [drop(i / 100 % 4)]
  const queue = some.flatMap((cmd, i) => [...between(i), cmd])
  const [alone, folded] = [await world(queue.map(c => [c])), await world([queue])]
  assert.equal(folded.findIndex((k, i) => k !== alone[i]), -1, 'folding changed a cell')
})

test('debris inside the crater still lands before the rocket', async () => {
  const { r, c } = runtime()
  const at = [31, 550, 31]
  const lay = { type: 'edit', intent: 1, group: 0, edit: paint(1, 31, 0x5518).edit, request: { upper: false } }
  const blast = { type: 'edit', intent: 2, group: 0, edit: ball(...at, 12, 0), request: { upper: true, impact: { at, radius: 12, rubble: true } } }
  const turn = await r.run({ commands: [lay, blast], budget: 0 })
  assert.deepEqual(turn.reactions.map(x => x.intent), [1, 2])
  assert.equal(c.paged_kind(...at), 0, 'rubble laid before the blast was left standing in the crater')
})

test('a rubble floor is sampled once for all the writes that reached it, a few a turn', async () => {
  const { r, c } = runtime()
  const floors = Array.from({ length: 16 }, (_, i) => ({ x: -128 + i, z: -97, from: 560 }))
  const falling = Array.from({ length: 100 }, (_, i) => ({ type: 'edit', intent: i + 1, group: 0,
    edit: paint(i + 1, 20 + i % 30, i === 99 ? 0x5518 : 0).edit, request: { upper: false, floors } }))
  const savedTurn = PagedRuntime.turnMs, savedFloor = PagedRuntime.floorMs
  PagedRuntime.turnMs = Infinity
  PagedRuntime.floorMs = 0
  try {
    const first = await r.run({ commands: falling, budget: 0 })
    assert.equal(first.reactions.length, 100)
    assert.equal(first.floors.length, 1, 'a floor past the budget was sampled in the same turn')
    assert.equal(first.floorsDue, true)
    const seen = [...first.floors]
    for (let i = 0; i < 40; i++) {
      const next = await r.run({ commands: [], budget: 0 })
      seen.push(...next.floors)
      if (!next.floorsDue) break
    }
    assert.deepEqual(seen.map(f => f.x), floors.map(f => f.x), 'each floor comes once, the longest waiting first')
    // The painted cell (29, 550, 31) is the last write. The floor that samples it has it.
    assert.equal(c.paged_kind(29, 550, 31), 0x5518)
    const f = seen.find(f => (29 - f.x) % 4 === 0)
    assert.equal(f.heights[(31 - f.z) / 4 * 64 + (29 - f.x) / 4], 551)
  } finally { PagedRuntime.turnMs = savedTurn; PagedRuntime.floorMs = savedFloor }
})

test('a pending stamp holds only its own drop and re-ask, and an overlapping cut observes the stamp', async () => {
  let release
  const slow = new Promise(resolve => { release = resolve })
  const { r, c } = runtime(box => box[0] === 31 ? slow : Promise.resolve(true))
  await r.run({ commands: [seed(0), seed(2)], budget: 0 })
  const a = await r.run({ commands: [stamp(1, 31), drop(0), seed(0, 20), drop(2), seed(3)], budget: 0 })
  assert.equal(a.remaining, 3)
  assert.equal(a.roots[7], 4)
  assert.equal(c.paged_stat(6), 2)
  const b = await r.run({ commands: [impact(2, 31)], budget: 0 })
  assert.equal(b.reactions.length, 0)
  release(true)
  const d = await r.run({ commands: [], budget: 0 })
  assert.deepEqual(d.reactions.map(rx => rx.intent), [1, 2])
  assert.equal(d.reactions[1].impact.kind, 0x5518)
  assert.equal(c.paged_kind(31, 550, 31), 0)
  assert.equal(d.remaining, 0)
})

test('a blast can interrupt an unrelated pending rubble survey across turns', async () => {
  let release
  const slow = new Promise(resolve => { release = resolve })
  const { r } = runtime(box => box[0] === 900 ? slow : Promise.resolve(true))
  await r.run({ commands: [stamp(1, 900)], budget: 0 })
  const blast = await r.run({ commands: [impact(2, 31)], budget: 0 })
  assert.deepEqual(blast.reactions.map(rx => rx.intent), [2])
  release(true)
  const last = await r.run({ commands: [], budget: 0 })
  assert.deepEqual(last.reactions.map(rx => rx.intent), [1])
  assert.equal(last.reactions[0].patch[3], 2)
})

test('held uploads follow a new L0 road plan before an older peripheral ask', async () => {
  const { r } = runtime()
  await r.run({ commands: [seed(0), seed(1), seed(2)], budget: 1 })
  const road = new Map([[columnKey(0, 3, 0), -3.5], [columnKey(0, 2, 0), -2.5]])
  const next = await r.run({ commands: [seed(3)], budget: 1, road, eyeY: 8 })
  assert.equal(next.roots[7], 4)
  assert.equal(next.remaining, 2)
  const changed = await r.run({ commands: [], budget: 1, road, eyeY: 8 })
  assert.equal(changed.roots[7], 3)
  const last = await r.run({ commands: [], budget: 1 })
  assert.equal(last.roots[7], 2)
})

// A maker answer is still FLYING until the worker installs it. Thousands of
// commands were waiting on the Potrero drive, with no pool or tile misses.
for (const express of [true, false]) test(`Potrero road and fallback pass a held seed backlog ${express ? 'at speed' : 'after braking'} (#3191)`, async t => {
  const core = open()
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const r = new PagedRuntime({ ...core, paged_install(...args) {
    now += 0.5 // deterministic install cost, independent of CPU load
    return core.paged_install(...args)
  } }, { levels: 5, words: 4 * MiB, podium: true }, async () => true)
  const eye = [521864, 700062], eyeY = 3
  const sector = (level, x, y, z, ask) => ({
    type: 'seed', level, ask, provisional: 0, data: Uint32Array.of(3),
    x, y, z,
  })
  const backlog = []
  for (let level = 0; level < 5; level++) {
    const sx = eye[0] >> (6 + level), sy = eyeY >> level, sz = eye[1] >> (6 + level)
    for (let x = -8; x < 8; x++) for (let z = -8; z < 8; z++) {
      if (level < 3 && Math.abs(x) < 6 && Math.abs(z) < 6) continue
      for (let y = -4; y < 4; y++) backlog.push(sector(level, sx + x, sy + y, sz + z, backlog.length + 10))
    }
  }
  // One patch of road 9.2 m ahead and 2 m below the camera, at all three resolutions.
  const front = [0, 1, 2].map(level => {
    const shift = 6 + level
    return sector(level, eye[0] >> shift, 175 >> shift, 699970 >> shift, level + 1)
  })
  const first = await r.run({ commands: [...backlog, ...front], budget: 0 })
  assert.ok(first.remaining > 7200 && !first.blocked)
  const road = express ? new Map([[columnKey(0, front[0].x, front[0].z), -4.8]]) : undefined
  const published = new Set()
  for (let frame = 0; frame < 2; frame++) {
    const turn = await r.run({ commands: [], budget: 0, eye, eyeY, road })
    assert.equal(turn.rejected.length, 0)
    for (let k = 7; k < turn.roots.length; k += 9) published.add(turn.roots[k])
  }
  assert.deepEqual(front.filter(s => !published.has(s.ask)).map(s => s.level), [], 'levels still waiting behind peripheral seeds')
})

test('near seeds pass only independent work and stay behind drops and style switches', () => {
  const far = seed(12), read = paint(1, 31, 0x5518), local = seed(0)
  const release = drop(1), replacement = seed(1), change = { type: 'furniture' }, later = seed(3)
  const first = seed(2, 20), second = seed(2, 21)
  const queue = [far, read, local, release, replacement, first, second, change, later]
  prioritizeRoad(queue, undefined, 8, [31, 31])
  assert.deepEqual(queue, [first, second, far, read, local, release, replacement, change, later])
})

test('overlapping rubble, cut and later stamp stay ordered', async () => {
  const { r, c } = runtime()
  const commands = [stamp(1, 31), impact(2, 31), stamp(3, 31), impact(4, 31)]
  const result = await r.run({ commands, budget: 0 })
  assert.deepEqual(result.reactions.map(rx => rx.intent), [1, 2, 3, 4])
  assert.equal(result.reactions[1].impact.kind, 0x5518)
  assert.equal(result.reactions[3].impact.kind, 0x5518)
  assert.equal(c.paged_kind(31, 550, 31), 0)
})

test('an expiring seed still supplies the pre-image to a blast before its drop', async () => {
  const { r, c } = runtime()
  const turn = await r.run({ commands: [seed(2), seed(0), impact(1, 31), drop(0)], budget: 0 })
  assert.equal(turn.reactions[0].impact.kind, 0x2203)
  assert.equal(turn.remaining, 0)
  assert.equal(c.paged_stat(6), 1)
})

test('a full arena can reclaim an overlapping address and still finish the logical drop after retry', async () => {
  const core = open()
  let full = true
  const c = { ...core,
    paged_edit: (...args) => full && args[0] === 2 ? -4 : core.paged_edit(...args),
    paged_drop: (...args) => { full = false; return core.paged_drop(...args) },
  }
  const r = new PagedRuntime(c, { levels: 1, words: 4 * MiB, podium: true }, async () => true)
  // A real edit (unlike a maker-only fixture colour) must survive eviction
  // via the cold overlay. It must still be cut when the sector returns.
  const first = await r.run({ commands: [seed(0), paint(1, 31, 0x5518), impact(2, 31)], budget: 0 })
  assert.ok(first.blocked)
  const retry = await r.run({ commands: [drop(0), seed(0, 8)], budget: 0 })
  assert.equal(retry.blocked, false)
  assert.equal(retry.reactions[0].impact.kind, 0x5518)
  assert.equal(retry.remaining, 0)
  assert.equal(retry.roots.at(-2), 8)
  assert.equal(c.paged_kind(31, 550, 31), 0)
})

test('a blast skips trailing debris and floor sweeps on its own turn (#2443)', async () => {
  const { r } = runtime()
  const floor = { x: -128, z: -97, from: 560 }
  const savedTurn = PagedRuntime.turnMs, savedFloor = PagedRuntime.floorMs
  PagedRuntime.turnMs = Infinity
  PagedRuntime.floorMs = 100
  try {
    // Queue a non-overlapping debris edit (marks the rubble floor stale), a blast, and 100 trailing debris edits.
    const at = [31, 550, 31]
    const blast = { type: 'edit', intent: 1, group: 0, edit: ball(...at, 12, 0), request: { upper: true, floors: [floor], impact: { at, radius: 12, rubble: true } } }
    const trailing = Array.from({ length: 100 }, (_, i) => ({
      type: 'edit', intent: i + 2, group: 0,
      edit: paint(i + 2, 1200 + (i % 50) * 64, 0x5518).edit,
      request: { upper: false, floors: [floor] },
    }))
    const first = await r.run({ commands: [blast, ...trailing], budget: 0 })
    assert.deepEqual(first.reactions.map(x => x.intent), [1], 'blast replies immediately without running trailing debris')
    assert.equal(first.floors.length, 0, 'floor sweeps defer off the blast turn')
    assert.equal(first.floorsDue, true)
    assert.equal(first.remaining, 100)
    // Next turn drains the deferred stale floor and trailing debris.
    let drained = 0, gotFloors = 0
    for (let i = 0; i < 20; i++) {
      const next = await r.run({ commands: [], budget: 0 })
      drained += next.reactions.length
      gotFloors += next.floors.length
      if (!next.remaining && !next.floorsDue) break
    }
    assert.equal(drained, 100)
    assert.equal(gotFloors, 1)
  } finally { PagedRuntime.turnMs = savedTurn; PagedRuntime.floorMs = savedFloor }
})

test('a blast pulls an overlapping debris edit ahead of thousands of unrelated debris writes (#2443)', async () => {
  const { r, c } = runtime()
  const savedTurn = PagedRuntime.turnMs
  PagedRuntime.turnMs = Infinity
  try {
    const unrelated = Array.from({ length: 2000 }, (_, i) => ({
      type: 'edit', intent: i + 1, group: 0,
      edit: paint(i + 1, 1200 + (i % 40) * 64, 0x5518).edit,
      request: { upper: false },
    }))
    const overlap = { type: 'edit', intent: 2001, group: 0, edit: paint(2001, 31, 0x5518).edit, request: { upper: false } }
    const at = [31, 550, 31]
    const blast = { type: 'edit', intent: 2002, group: 0, edit: ball(...at, 12, 0), request: { upper: true, impact: { at, radius: 12, rubble: true } } }
    const turn = await r.run({ commands: [...unrelated, overlap, blast], budget: 0 })
    assert.deepEqual(turn.reactions.map(x => x.intent), [2001, 2002], 'overlapping debris and blast jump ahead of 2,000 unrelated writes in order')
    assert.equal(turn.remaining, 2000)
    assert.equal(c.paged_kind(...at), 0, 'blast crater clears the overlapping debris')
  } finally { PagedRuntime.turnMs = savedTurn }
})

test('fold cannot enlarge a sparse tower wave past 256 occupied sectors', () => {
  // The two full layers touch 240 sectors. The narrow top strip touches
  // another 16. A write next to the strip fits the bounds but adds sector 257.
  const request = { upper: false }
  const wave = { type: 'edit', intent: 1, group: 0, request,
    edit: boxes(Int32Array.of(0, 768, 0, 128, 0, 640, 0, 0, 8, 128, 1152, 0, 8, 0), [0, 0, 0, 768, 1152, 640]) }
  const row = { ...paint(2, 100, 1), request }
  const queue = [wave, row]
  assert.equal(fold(queue, 0).length, 0)
  assert.deepEqual(queue, [wave, row])
})

test('a tower of permanent air stays compact and survives a fresh sector seed', () => {
  const c = open()
  assert.equal(c.paged_open(4 * MiB), 1)
  c.paged_levels(1)
  const seed = x => {
    const at = c.paged_room(1)
    new Uint32Array(c.memory.buffer, at, 1)[0] = 0x2108
    assert.equal(c.paged_install(x, 8, 0, 0, 0, 0), 1)
  }
  const clear = x => {
    seed(x)
    assert.equal(c.paged_kind(x * 64, 512, 0), 0x2108)
    const words = [5, 1, x * 64, x * 64 + 64, 512, 576, 0, 64, 0]
    const at = c.edits_room(words.length)
    new Int32Array(c.memory.buffer, at, words.length).set(words)
    assert.equal(c.paged_edit(x + 1, 0), 1)
  }
  clear(0)
  clear(1)
  const warm = c.memory.buffer.byteLength
  for (let x = 2; x < 18; x++) clear(x)
  const growth = (c.memory.buffer.byteLength - warm) / MiB
  assert.equal(c.paged_stat(19), 18 * 4096)
  seed(0)
  assert.equal(c.paged_kind(0, 512, 0), 0)
  assert.equal(c.paged_kind(63, 575, 63), 0)
  // After warm-up, leave 256 bytes per cleared brick for staging and all
  // worker overhead. A retained full-resolution image alone exceeds that.
  assert.ok(growth <= 16, `16 cleared sectors grew Wasm by ${growth} MiB`)
})

test('deferFloor and deferSmoke skip sync floor/smoke on blast turn and deliver snapped floor next turn (#2855)', async () => {
  const { r } = runtime()
  const at = [31, 550, 31]
  const region = { origin: [0, 520, 0], step: 4, side: 16 }
  const blast = {
    type: 'edit', intent: 1, group: 0, edit: ball(...at, 12, 0),
    request: { upper: true, impact: { at, radius: 12, rubble: true, region, deferFloor: true, deferSmoke: true } },
  }
  const first = await r.run({ commands: [blast], budget: 0 })
  assert.equal(first.reactions.length, 1)
  assert.equal(first.reactions[0].impact?.floor, undefined, 'deferred floor must not run synchronously on blast turn')
  assert.equal(first.reactions[0].impact?.smoke, undefined, 'deferred smoke must not run synchronously on blast turn')
  assert.equal(first.floors.length, 0)
  assert.equal(first.floorsDue, true)
  const next = await r.run({ commands: [], budget: 0 })
  const snapped = rubbleFloorOf(at, true)
  assert.equal(next.floors.length, 1)
  assert.deepEqual({ x: next.floors[0].x, z: next.floors[0].z, from: next.floors[0].from }, snapped)
  assert.equal(next.floorsDue, false)
})

test('promote jumps smoke ops and pulls an impact behind a retire edit past unrelated debris (#2855)', () => {
  const at = [31, 550, 31]
  const smoke = { type: 'smoke', region: { origin: [0, 520, 0], step: 4, side: 16 } }
  const retire = { type: 'edit', intent: 1, group: 0, edit: paint(1, 500, 0).edit, request: { retire: 1 } }
  const debris = { type: 'edit', intent: 2, group: 0, edit: paint(2, 1200, 0x5518).edit, request: { upper: false } }
  const blast = { type: 'edit', intent: 3, group: 0, edit: ball(...at, 12, 0), request: { upper: true, impact: { at, radius: 12 } } }
  const queue = [retire, smoke, debris, blast]
  promote(queue)
  assert.deepEqual(queue.map(c => c.type === 'edit' ? c.intent : c.type), [1, 3, 'smoke', 2])
})

test('impact after slow overlapping debris commits in same turn and yields trailing seeds without letting drop bypass heldSeeds (#2855)', async () => {
  const { r, c } = runtime()
  const savedTurn = PagedRuntime.turnMs
  PagedRuntime.turnMs = 0.0001
  try {
    const at = [31, 550, 31]
    const overlap = { type: 'edit', intent: 1, group: 0, edit: paint(1, 31, 0x5518).edit, request: { upper: false } }
    const blast = { type: 'edit', intent: 2, group: 0, edit: ball(...at, 12, 0), request: { upper: true, impact: { at, radius: 12 } } }
    const trailingWrite = { type: 'edit', intent: 3, group: 0, edit: paint(3, 3 * 64 + 31, 0x5518).edit, request: { upper: false } }
    const turn = await r.run({ commands: [overlap, blast, seed(3), trailingWrite, drop(3), seed(4)], budget: 0 })
    assert.deepEqual(turn.reactions.map(rx => rx.intent), [1, 2], 'impact must still commit in the same turn after overlapping debris')
    assert.equal(turn.remaining, 4, 'trailing seeds, write, and drop must stay held in order behind the blast')
    PagedRuntime.turnMs = 100
    const follow = await r.run({ commands: [], budget: 0 })
    assert.deepEqual(follow.reactions.map(rx => rx.intent), [3])
    assert.equal(follow.remaining, 0)
    assert.equal(c.paged_kind(4 * 64 + 31, 550, 31), 0x2203, 'held trailing seed installs on follow-up turn')
  } finally { PagedRuntime.turnMs = savedTurn }
})

test('a later seed cannot supply the neighbours of a held cold brick write (#2855)', async () => {
  const { r, c } = runtime()
  const saved = PagedRuntime.turnMs
  PagedRuntime.turnMs = 0
  try {
    // Marker (95,550,31) shares its 4³ brick with the stamp, but is absent from the cold survey.
    const first = await r.run({ commands: [stamp(1, 800), stamp(2, 94), seed(1)], budget: 0 })
    assert.equal(first.remaining, 2)
    const next = await r.run({ commands: [], budget: 0 })
    assert.equal(next.remaining, 0)
    assert.equal(c.paged_kind(94, 550, 31), 0x5518)
    assert.equal(c.paged_kind(95, 550, 31), 0)
  } finally { PagedRuntime.turnMs = saved }
})

test('folding preserves the pre-image of a write after a seed (#2855)', async () => {
  const { r, c } = runtime()
  const debris = (id, x) => ({ ...paint(id, x, 0x5518), request: { upper: false } })
  await r.run({ commands: [debris(1, 31), seed(1), debris(2, 94)], budget: 0 })
  assert.equal(c.paged_kind(95, 550, 31), 0x2203)
})

test('two overlapping stamps can precede a blast without a page round trip (#2855)', async () => {
  const real = Object.getOwnPropertyDescriptor(performance, 'now')
  let now = 0
  Object.defineProperty(performance, 'now', { value: () => now, configurable: true })
  try {
    const core = open()
    const timed = { ...core, paged_stamp_rubble(...args) { now += 4; return core.paged_stamp_rubble(...args) } }
    const runtime = new PagedRuntime(timed, { levels: 1, words: 4 * MiB, furniture: false, podium: true, fine: false }, async () => true)
    const turn = await runtime.run({ commands: [stamp(1, 31), stamp(2, 32), impact(3, 31), seed(5)], budget: 0 })
    assert.deepEqual(turn.reactions.map(rx => rx.intent), [1, 2, 3])
    assert.equal(turn.reactions[2].impact.kind, 0x5518)
    assert.equal(turn.reactions[2].work.beforeImpact, 8)
    assert.equal(turn.reactions[2].work.priorTurns, 0)
    assert.equal(turn.remaining, 1)

    // Bound the extra work. A third slow dependency must yield before the blast.
    const busy = await runtime.run({ commands: [stamp(4, 31), stamp(5, 32), stamp(6, 33), impact(7, 31)], budget: 0 })
    assert.deepEqual(busy.reactions.map(rx => rx.intent), [4, 5])
    now += 12
    const next = await runtime.run({ commands: [], budget: 0 })
    assert.deepEqual(next.reactions.map(rx => rx.intent), [6, 7])
    assert.equal(next.reactions[1].work.priorTurns, 20)
    assert.equal(next.reactions[1].work.beforeImpact, 4)
  } finally {
    if (real) Object.defineProperty(performance, 'now', real)
    else delete performance.now
  }
})

test('a seed pulled forward for a blast stays behind earlier writes to that sector (#2855)', () => {
  const commands = [stamp(1, 94), seed(1), impact(2, 140)]
  promote(commands)
  assert.deepEqual(commands.map(c => c.type), ['rubbleStamp', 'seed', 'edit'])
})

test('a blast waiting on its survey lets a later L1 seed through (#2855)', async () => {
  let release
  const slow = new Promise(done => { release = done })
  const r = new PagedRuntime(open(), { levels: 2, words: 4 * MiB, podium: true }, () => slow)
  const coarse = { ...seed(3), level: 1, data: Uint32Array.of(0x2203) }
  const first = await r.run({ commands: [impact(1, 31), coarse], budget: 0 })
  assert.equal(first.remaining, 1)
  assert.equal(first.roots[3], 1)
  assert.equal(first.roots[7], coarse.ask)
  assert.equal(first.reactions.length, 0)
  release(true)
  const next = await r.run({ commands: [], budget: 0 })
  assert.equal(next.reactions[0].intent, 1)
  assert.equal(next.remaining, 0)
})

test('a blast settling a replacement seed also settles its earlier drop (#2855)', async () => {
  const { r, c } = runtime()
  const commands = [seed(2, 1), seed(2, 2), impact(1, 110), drop(2), seed(2, 3), impact(2, 110)]
  const turn = await r.run({ commands, budget: 1 })
  assert.deepEqual(turn.reactions.map(rx => rx.intent), [1, 2])
  const next = await r.run({ commands: [], budget: 1 })
  assert.equal(next.remaining, 0)
  assert.equal(c.paged_kind(159, 550, 31), 0x2203, 'a stale drop deleted the replacement')
  assert.equal(turn.remaining, 0)
})

test('an arena retry keeps the original survey and prepare timing (#2855)', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const core = open()
  let full = true
  const timed = { ...core,
    paged_kind(...args) { if (full) now += 2; return core.paged_kind(...args) },
    paged_edit(...args) {
      if (full) { full = false; now += 4; return -4 }
      now += 1
      return core.paged_edit(...args)
    },
  }
  const r = new PagedRuntime(timed, { levels: 1, words: 4 * MiB, podium: true }, async () => { now += 3; return true })
  const first = await r.run({ commands: [seed(0), impact(1, 31)], budget: 0 })
  assert.equal(first.blocked, true)
  now += 8
  const next = await r.run({ commands: [], budget: 0 })
  assert.deepEqual(next.reactions[0].work, {
    priorTurns: 0, beforeImpact: 0, survey: 3, prepare: 2, retry: 12, mutation: 1, effects: 0, pack: 0,
  })
})

// Architectural fittings off the GPU (#2647, Slice B3): the wire, the worker's tile transport, what the store holds and
// chooses, how the view lays it out, the sign pass that letters it, and the shader through naga.
//
//   node --test engine/test/fittings.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fallenFittings, FITTING_BUDGETS, FITTING_STRIDE, FITTING_TILE, fittingWire, Fittings, INSTANCE_WORDS, SORT } from '../page/fittings.ts'
import { tenantBoards } from '../page/fitting-wire.ts'
import { awningMesh, NOMINAL, railingMesh, signMesh, VERTEX_WORDS } from '../page/fittings-mesh.ts'
import { buildFittingTemplates, createFittingLayout, createFittingsView, FITTINGS_FINISH, fittingsWgsl, fittingWetCover, warmFittingPipelines } from '../page/fittings-view.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { getPipelineRegistrySnapshot, initPipelineRegistry, markLoaderDismissed } from '../page/pipeline-registry.ts'
import { signLight } from '../page/sign-light.ts'
import { createStorefrontSigns } from '../page/storefront-signs.ts'

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

const PAINT = 9 | 40 << 8, INK = 9 | 1 << 8, IRON = 12 | 12 << 8
let serial = 1
/** A fitting in cells, as a maker's core would tell it. */
const fitting = (sort, x, z, more = {}) => ({
  id: serial++, sort, form: 0, flags: 0, x, y: 60, z, yaw: 0, mirrored: false, size: [20, 8, 6],
  kinds: [PAINT, INK, IRON], text: '', seed: 77, ...more,
})
/** Packs them as fittings.rs `pack_wire` does. */
function wire(list) {
  const words = new Int32Array(list.length * FITTING_STRIDE), bytes = []
  list.forEach((f, i) => {
    const text = new TextEncoder().encode(f.text), quarter = f.size.map(v => Math.round(v * 4) & 65535)
    words.set([
      f.id, f.sort | f.form << 8 | 2 << 16 | f.flags << 24, Math.round(f.x * 32), Math.round(f.y * 32), Math.round(f.z * 32),
      f.yaw | (f.mirrored ? 65536 : 0), quarter[0] | quarter[1] << 16, quarter[2] | 90 << 16,
      f.kinds[0] | f.kinds[1] << 16, f.kinds[2], text.length ? bytes.length : 0, text.length,
      (-4 & 65535) | -11 << 16, 4 | -5 << 16, f.seed, 0,
    ], i * FITTING_STRIDE)
    bytes.push(...text)
  })
  return { words, text: Uint8Array.from(bytes) }
}
/** Answers every tile the store asks for from `city`. */
function serve(store, city, most = Infinity) {
  let asked = 0, ask
  while (asked < most && (ask = store.nextRequest(1e9))) {
    asked++
    const inside = city.filter(f => f.x >= ask.x && f.x < ask.x + ask.size && f.z >= ask.z && f.z < ask.z + ask.size)
    store.hear({ kind: 'fittings', id: ask.id, ...wire(inside) }, 1e9)
  }
  return asked
}
function standing(tier, city, x, z) {
  const store = new Fittings(tier)
  store.update(x, z)
  serve(store, city)
  store.pack()
  return store
}
const sortsOf = store => Array.from({ length: store.count }, (_, i) => (store.uints[i * INSTANCE_WORDS + 3] >>> 20) & 15)

test('a record comes back exactly at city coordinates, with its lettering in UTF-8', () => {
  const [x, y, z] = [516_022 + 1 / 32, 71 + 17 / 32, -664_009 - 5 / 32]
  const list = [
    fitting(SORT.Awning, x, z, { y, form: 2, yaw: 49152, mirrored: true, size: [31.25, 9.5, 12.75] }),
    fitting(SORT.Fascia, x, z, { flags: 1, text: 'Café 茶 ☕' }),
    fitting(SORT.Blade, x, z, { flags: 2, text: 'Bar' }),
  ]
  const { words, text } = wire(list)
  const first = fittingWire(words, text)
  assert.deepEqual([first.x, first.y, first.z], [x, y, z])
  assert.deepEqual([first.width, first.height, first.out], [31.25, 9.5, 12.75])
  assert.deepEqual([first.sort, first.form, first.proxy, first.yawTurns, first.mirrored, first.mass], ['Awning', 2, 'SolverOnly', 0.75, true, 90])
  assert.deepEqual([first.kinds, first.anchor, first.seed], [[PAINT, INK, IRON], [-4, -11, 4, -5], 77])
  const [second, third] = [1, 2].map(i => fittingWire(words, text, i))
  assert.deepEqual([second.text, second.lit, second.fallen], ['Café 茶 ☕', true, false])
  assert.deepEqual([third.text, third.lit, third.fallen], ['Bar', false, true])
  assert.throws(() => fittingWire(words, text, 3), /index/)
  assert.throws(() => fittingWire(words, text.subarray(0, 4), 1), /text/)

  // The anchor leaves in f64. As f32 the city's coordinate alone would be 1/32 off.
  assert.notEqual(Math.fround(z), z)
  const store = standing('desktop', list, x + 3, z + 4)
  assert.equal(store.count, 2, 'the fallen blade is not drawn')
  for (let i = 0; i < 2; i++) {
    const o = i * INSTANCE_WORDS
    assert.deepEqual([store.anchorX + store.floats[o], store.floats[o + 1], store.anchorZ + store.floats[o + 2]], [x, i ? 60 : y, z])
  }
  assert.deepEqual([...store.floats.subarray(4, 7)], [31.25, 9.5, 12.75])
})

test('a broken tile is refused aloud', () => {
  const ask = () => { const s = new Fittings('desktop'); s.update(0, 0); return [s, s.nextRequest()] }
  const { words, text } = wire([fitting(SORT.Fascia, 1, 1, { text: 'Tea' })])
  const [a, one] = ask()
  assert.throws(() => a.hear({ kind: 'fittings', id: one.id, words: words.slice(0, 15), text }), /Truncated/)
  const [b, two] = ask(), odd = words.slice()
  odd[1] = 9
  assert.throws(() => b.hear({ kind: 'fittings', id: two.id, words: odd, text }), /Invalid/)
  const [c, three] = ask()
  assert.throws(() => c.hear({ kind: 'fittings', id: three.id, words, text: text.slice(0, 1) }), /text/)
})

test('the maker answers on the port it was handed, copies both pools, and reads neither when there is nothing', async t => {
  const { words, text } = wire([fitting(SORT.Fascia, 130, 130, { text: 'Dim Sum 點心' }), fitting(SORT.Bracket, 140, 130)])
  const memory = new WebAssembly.Memory({ initial: 1 })
  let told = 0
  const core = {
    memory,
    fittings(x, z, size) { assert.deepEqual([x, z, size], [0, 0, FITTING_TILE]); return 2 },
    // The memory moves between the count and the read, as it does when a core grows.
    fittings_told() { told++; memory.grow(1); new Int32Array(memory.buffer, 65536, words.length).set(words); return 65536 },
    fittings_text() { told++; new Uint8Array(memory.buffer, 70000, text.length).set(text); return 70000 },
    fittings_text_len: () => text.length,
  }
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array()))
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ instance: { exports: core } }))
  const previous = globalThis.self
  t.after(() => { globalThis.self = previous })
  globalThis.self = { addEventListener() {}, postMessage() { assert.fail('a fitting reply reached the sector handler') } }
  await import('../page/worker.ts?fittings')
  const worker = { postMessage(msg, transfer) { self.onmessage({ data: structuredClone(msg, { transfer }) }) } }
  async function query() {
    const store = new Fittings('desktop')
    store.update(130, 130)
    const answer = await new Promise(resolve => assert.ok(store.request(worker, resolve)))
    store.pack()
    return { store, answer }
  }
  const { store, answer } = await query()
  assert.equal(store.count, 2, answer.failed)
  new Uint8Array(memory.buffer).fill(0)
  assert.deepEqual([answer.words, answer.text], [words, text])
  assert.deepEqual([answer.words.buffer.byteLength, answer.text.buffer.byteLength], [128, text.length], 'copies of their own, not the core\'s memory')
  assert.equal(store.signs()[0].title, 'Dim Sum 點心')

  told = 0
  core.fittings = () => 0
  const none = await query()
  assert.deepEqual([none.answer.words.length, none.answer.text.length, told], [0, 0, 0])
  core.fittings = () => { throw new Error('query failed') }
  assert.match((await query()).answer.failed, /query failed/)
  delete core.fittings_text
  const missing = await query()
  assert.ok(missing.answer.unavailable)
  assert.equal(missing.store.nextRequest(), undefined, 'a core without fittings is not asked again')
})

test('only a maker told that the page draws fittings leaves their cells out of its picture', async t => {
  const drawn = [], memory = new WebAssembly.Memory({ initial: 1 })
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array()))
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ instance: { exports: { memory, fittings_drawn: on => drawn.push(on) } } }))
  const previous = [globalThis.self, globalThis.location]
  t.after(() => { [globalThis.self, globalThis.location] = previous })
  globalThis.self = { addEventListener() {}, postMessage() {} }
  for (const [search, told] of [['', []], ['?fittings=0', []], ['?fittings=1', [1]]]) {
    globalThis.location = { search, href: `http://test/${search}` }
    await import(`../page/worker.ts?drawn${search.slice(1)}`)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(drawn, told, search)
  }
})

test('tiles come nearest first, retry when their survey is missing, and stale answers are dropped', () => {
  const store = new Fittings('desktop')
  store.update(125, 125)
  const first = store.nextRequest(0)
  assert.deepEqual([first.x, first.z], [0, 0])
  assert.equal(store.nextRequest(0), undefined, 'one at a time')
  store.hear({ kind: 'fittings', id: first.id, lacking: true }, 0)
  const second = store.nextRequest(1)
  assert.notDeepEqual([second.x, second.z], [0, 0])
  store.hear({ kind: 'fittings', id: second.id, ...wire([]) }, 1)
  const again = store.nextRequest(1001)
  assert.deepEqual([again.x, again.z], [0, 0])
  store.update(90_125, 125)
  assert.equal(store.hear({ kind: 'fittings', id: again.id, ...wire([fitting(SORT.Awning, 1, 1)]) }), false)
  assert.equal(store.pack() && store.count, 0)
})

/** A shopping street 2 km long: more on every 25 m than a tile's share of either budget. */
function street() {
  const city = []
  for (let x = 0; x < 22_000; x += 60) for (const [z, yaw] of [[100, 0], [220, 32768]]) {
    city.push(fitting(SORT.Awning, x, z, { yaw, form: x / 60 % 3 }), fitting(SORT.Railing, x + 9, z, { yaw, size: [14, 8, 3] }))
    if (x % 180 === 0) city.push(fitting(SORT.FireEscape, x + 20, z, { yaw, size: [30, 30, 11] }), fitting(SORT.Fascia, x + 5, z, { yaw, flags: 1, text: `Shop ${x}` }))
    for (let k = 0; k < 5; k++) city.push(fitting(SORT.Bracket, x + k * 12, z, { yaw, size: [2, 4, 6] }))
  }
  return city
}

test('a 2 km trip and back stays inside each tier\'s budget and ends as it began', () => {
  const city = street()
  for (const tier of ['desktop', 'phone']) {
    const budget = FITTING_BUDGETS[tier], { corners, ranges } = buildFittingTemplates()
    const store = new Fittings(tier), layout = createFittingLayout(tier, ranges)
    const gpu = corners.byteLength + layout.floats.byteLength + 160 + 288 * 16
    let home, peak = 0
    const stops = Array.from({ length: 101 }, (_, i) => 1000 + 200 * i)
    for (const x of [...stops, ...stops.toReversed()]) {
      store.update(x, 160)
      serve(store, city)
      store.pack()
      const { records, bytes } = store.stats(), { instances, triangles } = layout.lay(store)
      peak = Math.max(peak, bytes)
      assert.ok(store.count <= budget.fittings && instances <= budget.instances, `${tier}: ${store.count} fittings, ${instances} instances`)
      assert.ok(records <= 2 * budget.fittings, `${tier}: holds ${records} records`)
      assert.ok(triangles <= budget.triangles, `${tier}: ${triangles} triangles`)
      assert.ok(layout.batches.filter(b => b.count).length <= budget.draws)
      // The layout keeps a second copy of its instances on the page.
      assert.ok(gpu + bytes + layout.floats.byteLength <= budget.bytes, `${tier}: ${gpu + bytes} bytes`)
      home ??= { count: store.count, words: store.uints.slice(0, store.count * INSTANCE_WORDS), stats: store.stats() }
    }
    assert.ok(home.count > budget.fittings / 2, `${tier}: the street fills the budget (${home.count})`)
    assert.deepEqual({ count: store.count, words: store.uints.slice(0, store.count * INSTANCE_WORDS), stats: store.stats() }, home)
    assert.ok(peak < 1.6 * home.stats.bytes, `${tier}: ${peak} bytes at most, ${home.stats.bytes} at home`)
    assert.equal(store.nextRequest(1e9), undefined, 'and it is not still fetching and dropping the same tiles')
  }
})

test('small trim gives way to what is seen from afar, and is asked for again on the way in', () => {
  const far = [fitting(SORT.Bracket, 1500, 100), fitting(SORT.FireEscape, 1500, 100), fitting(SORT.Railing, 1500, 100)]
  const store = standing('desktop', far, 0, 100)
  assert.deepEqual(sortsOf(store), [SORT.FireEscape])
  store.update(700, 100)
  assert.ok(serve(store, far) > 0)
  store.pack()
  assert.deepEqual(sortsOf(store), [SORT.FireEscape, SORT.Railing])
  store.update(1300, 100)
  serve(store, far)
  store.pack()
  assert.deepEqual(sortsOf(store).toSorted(), [SORT.FireEscape, SORT.Railing, SORT.Bracket])
  // Past the budget the last one chosen dissolves where the next would have been.
  const crowd = Array.from({ length: 200 }, (_, i) => fitting(SORT.Awning, i * 4, 0))
  const full = standing('phone', crowd, 0, 0), o = (full.count - 1) * INSTANCE_WORDS
  assert.equal(full.count, 128)
  assert.equal(full.floats[o + 7], 128 * 4)
  assert.equal(full.floats[o], 127 * 4)
})

test('nothing is chosen or uploaded again until something changes, and a fall takes a fitting away for good', () => {
  const list = [fitting(SORT.Awning, 100, 100), fitting(SORT.FireEscape, 140, 100, { size: [30, 30, 11] })]
  const store = standing('desktop', list, 100, 100)
  const revision = store.pack()
  store.update(101, 102)
  assert.equal(store.pack(), revision)
  const other = new Fittings('desktop')
  assert.equal(fallenFittings.felled({ what: 3, how: 1 }), false, 'a street lamp\'s fall is the furniture\'s')
  assert.equal(fallenFittings.felled({ what: list[1].id, how: 256 | 2 }), true)
  store.update(101, 102)
  assert.notEqual(store.pack(), revision)
  assert.deepEqual(sortsOf(store), [SORT.Awning])
  // Listed again by a maker that knows nothing of it.
  store.update(50_000, 100)
  store.update(100, 100)
  serve(store, list)
  store.pack()
  assert.deepEqual(sortsOf(store), [SORT.Awning])
  other.update(100, 100)
  serve(other, list)
  other.pack()
  assert.deepEqual(sortsOf(other), [SORT.Awning])
})

const { corners, ranges } = buildFittingTemplates()
/** Where the shader puts a template's corners: `base + slope * size` (WGSL fitCorner). */
function pulled({ first, count }, size) {
  return Array.from({ length: count }, (_, i) => [0, 1, 2].map(k => corners[(first + i) * 8 + k] + corners[(first + i) * 8 + 4 + k] * size[k]))
}
const near = (a, b, why) => assert.ok(a.every((v, k) => Math.abs(v - b[k]) < 1e-3), `${why}: ${a} is not ${b}`)

test('one template grows into every awning the mesh maker can cut, without stretching its trim', () => {
  assert.equal(ranges.length, 22)
  for (const form of [0, 1, 2]) for (const lod of [0, 1]) for (const size of [[6, 3, 4], [23.5, 8, 14], [90, 20, 9]]) {
    const mesh = awningMesh(form, lod, ...size), at = pulled(ranges[form * 2 + lod], size)
    assert.equal(at.length * VERTEX_WORDS, mesh.length)
    at.forEach((p, i) => near(p, mesh.subarray(i * VERTEX_WORDS, i * VERTEX_WORDS + 3), `awning ${form}/${lod}`))
  }
  signMesh('Blade', 0).forEach((_, i, mesh) => {
    if (i % VERTEX_WORDS === 0) near(pulled(ranges[8], NOMINAL.Blade)[i / VERTEX_WORDS], mesh.subarray(i, i + 3), 'blade')
  })
})

/** Every corner a laid-out fitting draws, in the world (WGSL vs, without the wind). */
function drawn(store) {
  const layout = createFittingLayout('desktop', ranges), { instances } = layout.lay(store), out = []
  for (let i = 0; i < instances; i++) {
    const o = i * INSTANCE_WORDS, turn = layout.uints[o + 3], range = layout.uints[o + 11]
    const a = (turn & 65535) * Math.PI / 32768, s = Math.sin(a), c = Math.cos(a), m = turn & 65536 ? -1 : 1
    for (const p of pulled({ first: range & 65535, count: range >>> 16 }, layout.floats.subarray(o + 4, o + 7))) {
      out.push([layout.floats[o] + c * m * p[0] + s * p[2], layout.floats[o + 1] + p[1], layout.floats[o + 2] - s * m * p[0] + c * p[2]])
    }
  }
  return { out, instances }
}
const box = points => [0, 1, 2].flatMap(k => [Math.min(...points.map(p => p[k])), Math.max(...points.map(p => p[k]))])

test('a balcony\'s railing runs its width and returns to the wall, and a stoop\'s runs straight out', () => {
  // The wall stands at z = 100 and faces +z. The anchor is (100, 100).
  const balcony = drawn(standing('desktop', [fitting(SORT.Railing, 100, 100, { size: [20, 8, 3] })], 100, 100))
  assert.equal(balcony.instances, 4)
  near(box(balcony.out), [-10, 10, 52, 60, 0, 3], 'balcony')
  const stoop = drawn(standing('desktop', [fitting(SORT.Railing, 100, 100, { size: [2, 10, 10] })], 100, 100))
  assert.equal(stoop.instances, 1)
  near(box(stoop.out), [-0.3, 0.3, 50, 60, 0, 10], 'stoop')
  for (const mirrored of [false, true]) {
    const turned = drawn(standing('desktop', [fitting(SORT.Railing, 100, 100, { size: [20, 8, 3], yaw: 16384, mirrored })], 100, 100))
    near(box(turned.out), [0, 3, 52, 60, -10, 10], 'balcony on a wall that faces +x')
  }
  assert.equal(railingMesh(0, 0).length / VERTEX_WORDS, ranges[14].count)
})

test('lowest and short-drop fire escapes draw balcony-only while upper landings connect storey-to-storey', () => {
  const upper = drawn(standing('desktop', [fitting(SORT.FireEscape, 100, 100, { form: 0, size: [30, 32, 11] })], 100, 100))
  const bottom = drawn(standing('desktop', [fitting(SORT.FireEscape, 100, 100, { form: 1, size: [30, 32, 11] })], 100, 100))
  const squashed = drawn(standing('desktop', [fitting(SORT.FireEscape, 100, 100, { form: 0, size: [30, 14, 11] })], 100, 100))
  const [, , upperMinY] = box(upper.out)
  const [, , bottomMinY] = box(bottom.out)
  const [, , squashedMinY] = box(squashed.out)
  // Upper landing drops a full storey (32 cells) below its deck at y=50 (60 - 10).
  assert.ok(upperMinY < 20, `upper landing stair reaches lower storey (minY=${upperMinY.toFixed(2)})`)
  // Bottom (`form=1`) and squashed (`size.y < 20`) balconies stay above y = deck - 3.0 (zero hanging drop-stair).
  assert.ok(bottomMinY >= 47.5, `lowest balcony omits downward stair (minY=${bottomMinY.toFixed(2)})`)
  assert.ok(squashedMinY >= 54.0, `short-drop fire escape falls back to balcony-only (minY=${squashedMinY.toFixed(2)})`)
})

test('no mixture of fittings breaks a tier\'s triangles, instances or draws', () => {
  const make = {
    a: (x) => fitting(SORT.Awning, x, 0), f: (x) => fitting(SORT.FireEscape, x, 0, { size: [30, 30, 11] }), s: (x) => fitting(SORT.Blade, x, 0),
    r: (x) => fitting(SORT.Railing, x, 0, { size: [80, 8, 3] }), b: (x) => fitting(SORT.Bracket, x, 0),
  }
  for (const tier of ['desktop', 'phone']) for (const mix of ['a', 'f', 's', 'r', 'b', 'fr', 'ffffffr', 'afsrb']) {
    const budget = FITTING_BUDGETS[tier]
    const store = standing(tier, Array.from({ length: budget.fittings }, (_, i) => make[mix[i % mix.length]](i % 200)), 100, 0)
    const layout = createFittingLayout(tier, ranges), { instances, triangles } = layout.lay(store)
    const submitted = layout.batches.reduce((n, b) => n + b.count * b.vertices / 3, 0)
    assert.equal(submitted, triangles)
    assert.equal(layout.batches.reduce((n, b) => n + b.count, 0), instances)
    assert.ok(triangles <= budget.triangles && instances <= budget.instances, `${tier} ${mix}: ${triangles} triangles, ${instances} instances`)
    assert.ok(layout.batches.length <= budget.draws)
  }
})

function stubDevice() {
  const buffers = [], textures = [], groups = [], writes = [], compiled = []
  const device = {
    features: new Set(), limits: { maxTextureDimension2D: 8192 }, buffers, textures, groups, writes, compiled,
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (d) => d, createPipelineLayout: (d) => d, createSampler: (d) => ({ ...d }),
    createBindGroup(d) { groups.push(d); return d },
    createBuffer(d) { const b = { ...d, destroyed: false, destroy() { this.destroyed = true } }; buffers.push(b); return b },
    createTexture(d) { const x = { ...d, destroyed: false, createView: () => ({ of: d.label }), destroy() { this.destroyed = true } }; textures.push(x); return x },
    async createRenderPipelineAsync(d) { compiled.push(d); return { label: d.label, getBindGroupLayout: () => ({}) } },
    queue: {
      writeBuffer(buffer, offset, data, from = 0, size) { writes.push({ label: buffer.label, offset, data: data.slice(from, size === undefined ? undefined : from + size) }) },
      writeTexture() {}, copyExternalImageToTexture() {}, submit() {}, async onSubmittedWorkDone() {},
    },
  }
  initPipelineRegistry(device)
  return device
}
const world = () => ({
  globals: { label: 'globals' }, shadeExtra: { label: 'shadeExtra' }, skySh: { label: 'skySh' }, aerialView: {},
  sun: { all: {} }, localLights: { buffer: { label: 'lights' } }, fineScale: 1, direct: 1,
  gtaoView: {}, giView: {}, vis1View: {}, dynShadowSource: () => null,
})
const cam = { eye: [100, 40, 200], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
const target = { color: {}, depth: {}, size: [1280, 720] }

test('boards are lettered in the street\'s one atlas, lit ones light the street, and both go when the board does', async () => {
  const device = stubDevice(), painted = []
  const painter = { paint: async (job) => { painted.push(job); return { close() {} } } }
  const march = { ...world(), dynShadowSource: (d => () => d)({ uniform: {}, view: {}, sampler: {} }) }
  const signs = await createStorefrontSigns(device, 'rgba16float', { rows: 2, painter, march })
  const board = fitting(SORT.Fascia, 100, 100, { flags: 1, text: 'Laundry', size: [36, 7, 1.5] })
  const blade = fitting(SORT.Blade, 130, 100, { flags: 1, text: 'Tea House', size: [1.5, 11, 9] })
  const dark = fitting(SORT.Fascia, 160, 100, { text: 'Closed', size: [36, 7, 1.5] })
  const store = standing('desktop', [board, blade, dark, fitting(SORT.Awning, 100, 100, { text: 'no board' })], 110, 110)
  const list = store.signs()
  assert.deepEqual(list.map(s => s.title), ['Laundry', 'Tea House', 'Closed'])

  // The print lies on the board's own panel, and a lit blade's hu points out at the road as sign-light.ts needs.
  const face = drawn(standing('desktop', [board], 100, 100)).out, [, , , , , front] = box(face)
  const laundry = list[0]
  assert.ok(Math.abs(laundry.at[2] - 100 - front) < 1e-4 && laundry.at[1] === 60 - 3.5)
  assert.ok(laundry.hu[0] > 17 && laundry.hu[0] < 18 && laundry.hv[1] < 3.5)
  const [hx, , hz] = list[1].hu
  assert.ok(Math.abs(hx) < 1e-9 && hz > 3 && list[1].at[2] > 105, 'the blade reads along its reach')

  const own = (id, x) => ({
    id, title: id, category: 'cafe', kind: 'fascia', at: [x, 56, 101], hu: [17, 0, 0], hv: [0, 3, 0], normal: [0, 0, 1], both: false,
    style: { bg: '#ffffff', ink: '#000000', accent: '#ff0000', trim: '#000000', font: 'bold', glow: true },
  })
  const settle = async () => {
    for (let i = 0; i < 4; i++) { signs.prepare(target, cam, [0, 1, 0], 1, 0); await new Promise(setImmediate) }
    signs.prepare(target, cam, [0, 1, 0], 1, 0)
  }
  signs.sync([own('same place', 101), own('next door', 300)])
  await settle()
  assert.equal(signs.count, 2)
  signs.lend(list.slice(0, 2))
  await settle()
  assert.equal(signs.count, 3, 'two boards, and next door. The street\'s own sign on the laundry gives way')
  assert.equal(signLight.count, 3, 'one light each, both faces of the blade together')
  const last = device.writes.findLast(w => w.data.length === 4 * 20)
  assert.ok(last, 'the blade is printed on both sides')
  const [front2, back] = [last.data.subarray(20, 40), last.data.subarray(40, 60)]
  assert.ok(Math.abs(Math.abs(front2[0] - back[0]) - 1.5) < 1e-5, 'a face on either side of the board')
  assert.deepEqual([front2[7], back[7], front2[12]], [0, 0, -back[12]])
  assert.deepEqual(painted.filter(j => j.words).map(j => [j.words.text, j.words.aspect > 1]), [['Laundry', true], ['Tea\nHouse', false]])

  // The street syncs again on its own time, and the boards stay. Then the store loses one, and then all of them.
  signs.sync([own('next door', 300)])
  await settle()
  assert.deepEqual([signs.count, signLight.count], [3, 3])
  signs.lend(list.slice(0, 1))
  await settle()
  assert.deepEqual([signs.count, signLight.count], [2, 2])
  signs.lend([])
  await settle()
  assert.deepEqual([signs.count, signLight.count], [1, 1])
  assert.equal(device.textures.length, 1, 'one atlas throughout')

  const seen = store.signRevision
  store.update(150, 110)
  store.pack()
  assert.equal(store.signRevision, seen, 'walking by does not letter them again')
  fallenFittings.felled({ what: board.id, how: 256 })
  store.update(150, 110)
  store.pack()
  assert.notEqual(store.signRevision, seen)
  assert.deepEqual(store.signs().map(s => s.title).toSorted(), ['Closed', 'Tea House'])

  // Whoever the city's directory has in the shop: its own name on the building's board, until the building goes.
  const closed = store.signs().find(s => s.title === 'Closed'), before = store.signRevision
  tenantBoards.let(160.3, 60.2, 99.8, { name: 'The Plant Fairies', bg: '#123456' })
  store.update(150, 110)
  store.pack()
  assert.ok(store.signRevision > before)
  const let_ = store.signs().find(s => s.title === 'The Plant Fairies')
  assert.ok(let_ && let_.id !== closed.id && let_.style.bg === '#123456')
  assert.deepEqual(let_.at, closed.at)
  assert.equal(store.signs().filter(s => s.title === 'Tea House').length, 1, 'and on no other')
  tenantBoards.clear()
  store.update(150, 110)
  store.pack()
  assert.ok(store.signs().some(s => s.title === 'Closed'))
  signs.destroy()
  assert.equal(signLight.count, 0)
})

function naga() {
  const own = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find(p => p && existsSync(p))
  return own ?? (spawnSync('naga', ['--version']).status === 0 ? 'naga' : null)
}

test('the shader passes naga, and each of its functions has one way out', () => {
  const wgsl = fittingsWgsl()
  assert.equal(wgsl, fittingsWgsl(), 'the same text every time')
  for (const name of ['fitBayer4x4', 'fitCorner', 'fitSway', 'fitWetCover', 'vs', 'fitColour', 'fitVelocity', 'fs', 'fs_vel', 'shopDepthGate', 'sampleShopLight', 'shopIndirectFill']) {
    const start = wgsl.search(new RegExp(`\\bfn ${name}\\(`))
    assert.ok(start >= 0, name)
    const body = wgsl.slice(start, wgsl.indexOf('\n}', start) + 2)
    // (A one-line function ends on its own line.)
    const text = body.split('\n')[0].endsWith('}') ? body.split('\n')[0] : body
    assert.equal(text.match(/\breturn\b/g)?.length, 1, `${name} returns once`)
  }
  for (const used of [/surfaceSkySH\(n\)/, /sunlit\(receiver/, /sampleShopLight\(vec2i/, /surfaceAir\(/, /inFog\(/, /localIrradiance\(/, /windInfo/, /g\.weather\.x/, /fitWetCover\(/, /unlitFloor/]) assert.match(wgsl, used)
  const tool = naga()
  assert.ok(tool, 'naga must be installed to validate the shader')
  const run = spawnSync(tool, ['--stdin-file-path', 'fittings.wgsl'], { input: wgsl, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr + run.stdout)
})

test('rain wetness, roughness matrix, default-ON switch, paged core wiring and nearFittings hold', () => {
  assert.deepEqual(FITTINGS_FINISH.awning, { dryRough: 0.86, wetRough: 0.45, wetDarken: 0.62 })
  assert.deepEqual(FITTINGS_FINISH.enamel, { dryRough: 0.32, wetRough: 0.12, wetDarken: 1.0 })
  assert.deepEqual(FITTINGS_FINISH.ironwork, { dryRough: 0.52, wetRough: 0.25, wetDarken: 1.0, metallic: 0.24 })
  assert.equal(FITTINGS_FINISH.trim.woodDryRough, 0.62)
  assert.equal(FITTINGS_FINISH.trim.plasterDryRough, 0.78)
  assert.equal(FITTINGS_FINISH.unlitSignAmbientFloor, 0.22)

  assert.equal(fittingWetCover(0, 1, true), 0)
  assert.equal(fittingWetCover(0.85, 0.9, true), 1)
  assert.equal(fittingWetCover(0.85, -0.3, true), 0, 'awning underside stays dry')
  assert.equal(fittingWetCover(1.0, -1.0, false), 0, 'ironwork underside stays dry')
  assert.ok(fittingWetCover(0.85, 0, true) > 0.85, 'awning valance dampens')
  assert.ok(fittingWetCover(0.85, 0, false) > 0.75, 'vertical enamel and ironwork pick up wet film')

  // Default-ON switch in bay.ts (`?fittings=0` disables for A/B) and paged-core forwarding in world.ts.
  const baySrc = readFileSync(new URL('../page/bay.ts', import.meta.url), 'utf8')
  assert.match(baySrc, /export const FITTINGS_ON = query\.get\('fittings'\) !== '0'/)
  const worldSrc = readFileSync(new URL('../page/world.ts', import.meta.url), 'utf8')
  assert.match(worldSrc, /fittings:\s*BAY_ON && FITTINGS_ON/)

  // PagedRuntime propagates fittings_drawn(1) only when options.fittings is true.
  const calls = []
  const makeCore = () => ({
    paged_open: () => 1,
    paged_levels() {},
    fine_cells() {},
    house_quarters() {},
    bay_furniture_drawn() {},
    tree_trunks_drawn() {},
    fittings_drawn(on) { calls.push(on) },
  })
  new PagedRuntime(makeCore(), { levels: 3, words: 1024, furniture: true, podium: false, fine: true, fittings: false }, async () => true)
  assert.deepEqual(calls, [])
  new PagedRuntime(makeCore(), { levels: 3, words: 1024, furniture: true, podium: false, fine: true, fittings: true }, async () => true)
  assert.deepEqual(calls, [1])

  // nearFittings returns sorted packed records within radius.
  const store = standing('desktop', [
    fitting(SORT.FireEscape, 140, 100, { size: [30, 30, 11] }),
    fitting(SORT.Fascia, 110, 100, { flags: 0, text: 'LAUNDRY' }),
    fitting(SORT.Bracket, 600, 100),
  ], 100, 100)
  const near = store.nearFittings(100, 100, 100)
  assert.deepEqual(near.map(f => f.sortName), ['Fascia', 'FireEscape'])
  assert.equal(near[0].lit, false)
})

class Pass {
  draws = []; pipelines = []
  setPipeline(p) { this.pipelines.push(p) }
  setBindGroup() {} setVertexBuffer() {} end() {}
  draw(...d) { this.draws.push(d) }
}

test('the view draws within budget, uploads only on change, and gives everything back', async () => {
  for (const tier of ['desktop', 'phone']) {
    const device = stubDevice(), budget = FITTING_BUDGETS[tier]
    const view = await createFittingsView(device, 'rg11b10ufloat', { tier })
    assert.equal(getPipelineRegistrySnapshot(device).byPhase.first5m, 2)
    const { corners: own } = buildFittingTemplates()
    assert.equal(view.stats.bufferBytes, device.buffers.reduce((n, b) => n + b.size, 0))
    assert.ok(own.byteLength < view.stats.bufferBytes && view.stats.bufferBytes < budget.bytes)

    const here = world(), empty = new Fittings(tier)
    empty.update(100, 100)
    assert.equal(view.prepare(target, cam, empty, here, 1), false)
    const none = new Pass()
    view.record(none)
    assert.equal(none.draws.length, 0)

    const all = [100, 700].flatMap(x => [
      fitting(SORT.Awning, x, 100), fitting(SORT.Fascia, x, 100, { text: 'A' }), fitting(SORT.Blade, x, 100), fitting(SORT.FireEscape, x, 100),
      fitting(SORT.Railing, x, 100, { size: [20, 8, 3] }), fitting(SORT.Bracket, x > 600 ? 640 : x, 100),
    ])
    const store = standing(tier, all, 100, 100)
    const before = { prevView: { ...cam, eye: [99, 40, 200] }, prevAspect: 16 / 9, ndcJitter: [0.001, 0], writeVelocity: true }
    assert.equal(view.prepare(target, cam, store, here, 2, before), true)
    const pass = new Pass()
    view.record(pass)
    assert.equal(pass.pipelines[0].label, 'fittings-vel')
    assert.equal(pass.draws.length, view.stats.draws)
    assert.ok(pass.draws.length > 2 && pass.draws.length <= budget.draws, `${pass.draws.length} draws`)
    assert.equal(pass.draws.reduce((n, d) => n + d[1], 0), view.stats.instances)
    const frame = device.writes.findLast(w => w.label === 'fittings-u').data
    assert.deepEqual([...frame.subarray(0, 3), ...frame.subarray(16, 20)], [0, -40, -100, 1, 0, 0, 1])

    const groups = device.groups.length
    for (let i = 0; i < 5; i++) assert.equal(view.prepare(target, cam, store, here, 3 + i), true)
    assert.equal(view.stats.uploads, 1)
    assert.equal(device.groups.length, groups, 'no bind group a frame')
    view.prepare(target, cam, store, { ...here, giView: {} }, 9)
    assert.equal(device.groups.length, groups + 1, 'a resized scene light is bound again')
    fallenFittings.felled({ what: all[0].id, how: 256 })
    store.update(100, 100)
    assert.equal(view.prepare(target, cam, store, here, 10), true)
    assert.equal(view.stats.uploads, 2)

    // An upload that fails is made again.
    const write = device.queue.writeBuffer
    fallenFittings.felled({ what: all[1].id, how: 256 })
    store.update(100, 100)
    device.queue.writeBuffer = () => { throw new Error('lost') }
    assert.throws(() => view.prepare(target, cam, store, here, 11), /lost/)
    device.queue.writeBuffer = write
    assert.equal(view.prepare(target, cam, store, here, 12), true)
    assert.equal(view.stats.uploads, 3)

    // A march with no scene light yet.
    assert.equal(device.textures.length, 0)
    const { gtaoView: _a, giView: _b, vis1View: _c, ...bare } = here
    assert.equal(view.prepare(target, cam, store, bare, 13), true)
    assert.equal(device.textures.length, 1)

    view.destroy()
    view.destroy()
    assert.ok([...device.buffers, ...device.textures].every(b => b.destroyed))
    assert.equal(view.prepare(target, cam, store, here, 14), false)
    const after = new Pass()
    view.record(after)
    assert.equal(after.draws.length, 0)
  }
})

test('both pipelines are made and drawn once before the loader goes, and none is made after', async t => {
  const previous = globalThis.GPURenderPassEncoder
  globalThis.GPURenderPassEncoder = Pass
  t.after(() => { globalThis.GPURenderPassEncoder = previous })
  const device = stubDevice()
  await warmFittingPipelines(device, 'rg11b10ufloat')
  assert.deepEqual([device.buffers.length, device.compiled.length], [0, 2])
  for (const { depthStencil } of device.compiled) assert.deepEqual([depthStencil.format, depthStencil.depthCompare, depthStencil.depthWriteEnabled], ['depth32float', 'greater', true])
  assert.deepEqual(device.compiled.map(p => p.fragment.targets.map(x => x.format)).toSorted((a, b) => a.length - b.length), [['rg11b10ufloat'], ['rg11b10ufloat', 'rg16float']])
  const view = await createFittingsView(device, 'rg11b10ufloat', { tier: 'phone' }), passes = []
  const encoder = { beginRenderPass() { passes.push(new Pass()); return passes.at(-1) } }
  assert.equal(view.warmDraw(encoder, { colorView: {}, velocityView: {}, depthView: {} }, world()), true)
  assert.deepEqual(passes.map(p => p.pipelines[0].label), ['fittings-vel', 'fittings'])
  markLoaderDismissed(device)
  const again = await createFittingsView(device, 'rg11b10ufloat')
  assert.equal(device.compiled.length, 2)
  const { latePipelineCompiles, coldDrawCount } = getPipelineRegistrySnapshot(device)
  assert.deepEqual([latePipelineCompiles, coldDrawCount], [0, 0])
  view.destroy()
  again.destroy()
  assert.equal(view.warmDraw(encoder, {}, world()), false)
})

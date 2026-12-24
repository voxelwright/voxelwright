import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { collapseMeshByMask, lobeMesh, palmMesh, VERTEX_WORDS } from '../page/street-tree-mesh.ts'
import { StreetTrees, treeWire, TREE_BUDGETS, TREE_STRIDE, TREE_TILE, TRUNK_BOX_FLOATS, TRUNK_SHADOWS, INSTANCE_WORDS } from '../page/street-trees.ts'

const intact = 0xffffffff, fullId = 0xfee10bad
const record = (id, x, z, part = 2, form = 0, index = 0) => [
  id, part | form << 8 | index << 16 | 7 << 24, x * 32, 100 * 32 + 17, z * 32,
  40 * 32, 32 * 32, part === 1 ? 3 : 40 * 32, 16384, 0xfedcba98, 0xcafeabcd, 150 << 16 | 0xfff1,
]
const words = (...records) => Int32Array.from(records.flat())
function accept(store, ask, data) {
  return store.hear({ kind: 'trees', id: ask.id, words: data })
}
function fixture(data, x = 250, z = 250) {
  const store = new StreetTrees('desktop')
  store.update(x, z)
  assert.ok(accept(store, store.nextRequest(), data))
  store.pack()
  return store
}
const ids = store => Array.from({ length: store.count }, (_, i) => store.uints[i * INSTANCE_WORDS + 8])

test('TreeWire preserves 12 words, signed veil heights, species, yaw, lean and unsigned bits', () => {
  assert.equal(TREE_STRIDE, 12)
  assert.equal(INSTANCE_WORDS, 12)
  for (const base of [50000, 1000000]) {
    const x = base + 250 + 1 / 32, z = -base + 250 - 1 / 32
    const data = words(record(fullId, x, z, 1), record(fullId, x, z, 2, 4, 10), record(2, x, z, 3, 5), record(3, x, z, 3, 6))
    assert.deepEqual(treeWire(data, 1), {
      treeId: fullId, part: 'lobe', form: 'cypress', partIndex: 10, flags: 7, x, y: 100 + 17 / 32, z,
      rx: 40, ry: 32, rz: 40, yawTurns: 0.25, seed: 0xfedcba98, leafKind: 0xabcd, barkKind: 0xcafe, foot: -15, top: 150,
    })
    const s = fixture(data, base + 250, -base + 250)
    assert.deepEqual(s.groups.filter(g => g.count).map(g => [g.family, g.first, g.count]),
      [['cypress', 0, 1], ['fan', 1, 1], ['feather', 2, 1], ['stem', 3, 1]])
    assert.deepEqual([...s.floats.slice(0, 7)], [1 / 32, 100 + 17 / 32, -1 / 32, 0.25, 40, 32, 40])
    assert.equal(s.floats[3 * 12 + 6], 3 / 32)
    assert.deepEqual([...s.uints.slice(7, 12)], [intact, fullId, data[13], 0xfedcba98, 0xcafeabcd])
    const revision = s.pack(), buffer = s.floats.buffer
    s.update(base + 250, -base + 250)
    assert.equal(s.pack(), revision)
    assert.equal(s.uints.buffer, buffer)
    assert.equal(s.floats.buffer, buffer)
  }
  assert.throws(() => fixture(new Int32Array(11)), /Truncated/)
})

test('real maker FIFO replies on the transferred port, including growth, empty and missing exports', async t => {
  const data = words(record(1, 250, 250), record(2, 260, 250))
  const memory = new WebAssembly.Memory({ initial: 1 })
  const core = {
    memory, bay_style() {},
    bay_trees(x, z, size) {
      assert.deepEqual([x, z, size], [0, 0, TREE_TILE])
      return 2
    },
    bay_trees_told() {
      memory.grow(1)
      new Int32Array(memory.buffer, 65536, data.length).set(data)
      return 65536
    },
  }
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array()))
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ instance: { exports: core } }))
  const previous = globalThis.self
  t.after(() => { globalThis.self = previous })
  globalThis.self = { addEventListener() {}, postMessage() { assert.fail('tree reply leaked to sector handler') } }
  await import('../page/worker.ts?trees')
  const worker = { postMessage(msg, transfer) { self.onmessage({ data: structuredClone(msg, { transfer }) }) } }
  async function query() {
    const s = new StreetTrees('desktop')
    s.update(250, 250)
    const answer = await new Promise(resolve => assert.ok(s.request(worker, resolve)))
    s.pack()
    return { s, answer }
  }
  const { s, answer } = await query()
  assert.equal(s.count, 2, JSON.stringify(answer.failed))
  assert.equal(answer.words.buffer.byteLength, 96)
  new Int32Array(memory.buffer).fill(0)
  assert.deepEqual(answer.words, data)
  core.bay_trees = () => 0
  assert.equal((await query()).answer.words.length, 0)
  core.bay_trees = () => { throw new Error('query failed') }
  assert.match((await query()).answer.failed, /query failed/)
  delete core.bay_trees_told
  const missing = await query()
  assert.ok(missing.answer.unavailable)
  assert.equal(missing.s.nextRequest(), undefined)
})

test('stale work cannot revive a tile or its veil, missing surveys retry', () => {
  const s = new StreetTrees('phone')
  s.update(250, 250)
  const old = s.nextRequest()
  assert.equal(s.nextRequest(), undefined)
  s.update(20250, 250)
  s.update(250, 250)
  assert.equal(accept(s, old, words(record(1, 250, 250))), false)
  const ask = s.nextRequest(0)
  s.hear({ kind: 'trees', id: ask.id, lacking: true }, 0)
  const other = s.nextRequest(1)
  assert.notDeepEqual([other.x, other.z], [0, 0])
  accept(s, other, words())
  const retry = s.nextRequest(1001)
  assert.deepEqual([retry.x, retry.z], [0, 0])
  accept(s, retry, words(record(1, 250, 250)))
  const revision = s.pack()
  assert.equal(s.uploaded('0_0'), false)
  s.markUploaded(revision)
  assert.equal(s.uploaded('0_0'), true)
  assert.deepEqual([...s.readyTiles.get('0_0').slots], [0])
  s.update(20250, 250)
  s.markUploaded(revision)
  assert.equal(s.readyTiles.size, 0)
})

test('hide and restore the whole tree, preserve neighbours and reject outdated uploads', () => {
  const s = fixture(words(record(fullId, 250, 250, 1), record(fullId, 250, 250), record(fullId, 260, 250, 2, 0, 1), record(2, 300, 250)))
  const before = s.uints.slice(0, s.count * 12), revision = s.pack()
  s.hideTree(fullId)
  s.pack()
  assert.deepEqual(ids(s), [2])
  s.markUploaded(revision)
  assert.equal(s.readyTiles.size, 0)
  s.markUploaded(s.pack())
  assert.deepEqual([...s.readyTiles.get('0_0').slots], [-1, -1, -1, 0])
  s.restoreTree(fullId)
  s.pack()
  assert.deepEqual(s.uints.slice(0, s.count * 12), before)
})

// Read each labelled patch from the actual L0 mesh and rotate a quarter turn
// about Y, as encoded in the fixture. Probe all seven cells around its mean.
function samples(mesh, id) {
  const points = []
  for (let i = 0; i < mesh.length; i += VERTEX_WORDS) if (mesh[i + 7] === id) points.push(mesh.slice(i, i + 3))
  const avg = axis => points.reduce((sum, p) => sum + p[axis], 0) / points.length
  const x = Math.floor(250 - avg(2) * 40), y = Math.floor(100 + 17 / 32 + avg(1) * 32), z = Math.floor(250 + avg(0) * 40)
  return [[x, y, z], [x + 1, y, z], [x - 1, y, z], [x, y + 1, z], [x, y - 1, z], [x, y, z + 1], [x, y, z - 1]]
}
function shuffled(list, seed) {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const j = seed % (i + 1)
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}
for (const [form, name] of [[0, 'broadleaf'], [5, 'fan'], [6, 'feather']]) {
  const mesh = form ? palmMesh(name, 0) : lobeMesh(name, 0)
  test(`form ${form} tears by cell membership in any order, including bit 31, undo and collapse`, () => {
    const s = fixture(words(record(1, 250, 250, form ? 3 : 2, form), record(2, 400, 250)))
    const offset = s.groups.find(g => g.family === name).first * 12 + 7
    const mask = () => { s.pack(); return s.uints[offset] }
    const edits = [0, 7, 9, 16, 24, 31].flatMap(id => samples(mesh, id).slice(0, 4))
    const expected = 0x7efefd7e
    const first = edits.slice(0, 3)
    for (const p of [...first, ...first]) s.editLeaf(...p)
    assert.equal(mask(), intact)
    for (const order of [edits, edits.toReversed(), ...Array.from({ length: 12 }, (_, seed) => shuffled(edits, seed))]) {
      for (const p of order) s.editLeaf(...p)
      assert.equal(mask(), expected)
      for (const p of edits) s.editLeaf(...p, false)
      assert.equal(mask(), intact)
      assert.equal(s.stats().tears, 0)
    }
    for (let i = 0; i < 32; i++) for (const p of samples(mesh, i)) s.editLeaf(...p)
    assert.equal(mask(), 0)
    assert.equal(collapseMeshByMask(mesh, mask()).length, 0)
    assert.equal(s.uints[offset === 7 ? 19 : 7], intact)
  })
}

function drain(s, produce) {
  let n = 0, ask
  while ((ask = s.nextRequest())) {
    assert.ok(++n <= 144, 'no re-fetch loop')
    accept(s, ask, produce(ask))
  }
  s.markUploaded(s.pack())
}

for (const [tier, reach, maxTrees, maxInstances, bytes, maxTiles] of [
  ['desktop', 2600, 1280, 8192, 3000000, 144], ['phone', 1200, 320, 1536, 800000, 36],
]) {
  test(`${tier} exact reach, tree and instance caps, whole trees under pressure`, () => {
    const s = new StreetTrees(tier)
    s.update(250, 250)
    drain(s, ({ x, z }) => x <= 250 + reach && x + TREE_TILE > 250 + reach && !z
      ? words(record(1, 250 + reach, 250), record(2, 251 + reach, 250)) : words())
    assert.deepEqual(ids(s), [1])
    s.update(251, 250)
    s.pack()
    assert.deepEqual(ids(s), [1, 2])
    for (const [roots, parts, expected] of [[maxTrees + 1, 1, maxTrees], [maxInstances / 8 + 1, 8, maxInstances],
      ...(tier === 'desktop' ? [[826, 8, 6608]] : [])]) {
      const trees = new StreetTrees(tier)
      trees.update(250, 250)
      const data = []
      for (let id = 1; id <= roots; id++) for (let i = 0; i < parts; i++) {
        data.push(record(id, 200 + id % 50, 200 + Math.floor(id / 50), i ? 2 : 1, 0, Math.max(0, i - 1)))
      }
      assert.ok(accept(trees, trees.nextRequest(), words(...data)))
      trees.pack()
      assert.equal(trees.count, expected)
      assert.equal(new Set(ids(trees)).size, expected / parts)
      assert.equal(trees.uints.byteLength, (maxInstances + TREE_BUDGETS[tier].hedges) * 48)
      assert.ok(trees.uints.byteLength <= bytes)
      // Fill more tiles past both residency and draw limits.
      let nextId = roots
      drain(trees, ({ x, z }) => {
        const extra = []
        for (let n = 0; n < 100; n++) {
          nextId++
          for (let i = 0; i < parts; i++) extra.push(record(nextId, x + n, z + 100, i ? 2 : 1, 0, Math.max(0, i - 1)))
        }
        return words(...extra)
      })
      assert.ok(trees.stats().records <= maxInstances * 2)
      assert.ok(trees.stats().trees <= maxTrees * 2)
      assert.equal(trees.count, Math.min(maxTrees * parts, maxInstances))
    }
  })

  test(`${tier} 20,000 cells out and back, bounded tiles, masks, hidden trees and storage`, t => {
    const s = new StreetTrees(tier), buffer = s.uints.buffer
    const peak = {}, cells = samples(lobeMesh('broadleaf', 0), 31)
    let baseline
    const idAt = (x, z) => 1000000 + x * 2 + z / TREE_TILE * 2
    for (let step = 0; step <= 160; step++) {
      const travel = (80 - Math.abs(80 - step)) * 250
      s.update(250 + travel, 250)
      drain(s, ({ x, z }) => {
        const id = idAt(x, z)
        return words(record(id, x + 250, z + 250), record(id + 1, x + 400, z + 250))
      })
      // Edit every visited centre tile. At the start and finish no edited
      // tiles are in reach, so leaked state would change the baseline.
      if (travel >= 4000 && travel % TREE_TILE === 0) {
        for (const [x, y, z] of cells) s.editLeaf(x + travel, y, z)
        s.hideTree(idAt(travel, 0) + 1)
        s.markUploaded(s.pack())
      }
      const stats = s.stats()
      if (!step) baseline = stats
      for (const [key, value] of Object.entries(stats)) peak[key] = Math.max(peak[key] ?? 0, value)
      assert.ok(stats.tiles <= maxTiles && s.readyTiles.size <= stats.tiles)
      assert.equal(stats.trees, stats.tiles * 2)
      assert.equal(stats.records, stats.trees)
      assert.ok(stats.instances <= stats.records && stats.tears <= stats.tiles && stats.hidden <= stats.tiles)
      assert.equal(buffer, s.uints.buffer)
    }
    assert.ok(peak.tears > 0 && peak.hidden > 0 && peak.instances > 0)
    assert.deepEqual(s.stats(), baseline)
    t.diagnostic(`peak ${JSON.stringify(peak)}, final ${JSON.stringify(s.stats())}`)
  })
}

// A hedge lobe as bay/trees.rs shapes it over a 1 m square of leaves 12 cells tall standing at y = 101:
// radii 1.42 of the half extents, middle 0.4 and half height 0.68 of the leaf height.
const FOOT = 101
const hedge = (id, x0, z0, yaw = 0) => [
  id, 2 | 7 << 8, (x0 + 5) * 32, Math.round((FOOT + 4.8) * 32), (z0 + 5) * 32,
  227, 261, 227, yaw, 0x1234567, 0xcafeabcd, 112 << 16 | FOOT,
]
const box = (x0, z0, wide = 10) => {
  const cells = []
  for (let x = x0; x < x0 + wide; x++) for (let z = z0; z < z0 + 10; z++) {
    for (let y = FOOT; y < FOOT + 12; y++) cells.push([x, y, z])
  }
  return cells
}

for (const [tier, hedgeReach, cap] of [['desktop', 800, 4096], ['phone', 400, 512]]) {
  test(`${tier} hedges have their own reach and cap, nearest first, beside the trees`, () => {
    assert.equal(TREE_BUDGETS[tier].hedgeReach, hedgeReach)
    assert.equal(TREE_BUDGETS[tier].hedges, cap)
    assert.ok(cap * 48 <= (tier === 'desktop' ? 197_000 : 25_000))
    const s = new StreetTrees(tier)
    s.update(250, 250)
    drain(s, ({ x, z }) => z === 0 && x <= 250 + hedgeReach && x + TREE_TILE > 250 + hedgeReach
      ? words(hedge(1, 245 + hedgeReach, 245), hedge(2, 246 + hedgeReach, 245), record(3, 251 + hedgeReach, 250))
      : words())
    assert.deepEqual(ids(s).sort(), [1, 3], 'a hedge at its reach is drawn, one cell past it is not; a tree is')
    s.update(251, 250)
    s.pack()
    assert.deepEqual(ids(s).sort(), [1, 2, 3])
    assert.deepEqual(s.groups.map(g => g.count), [3, 0, 0, 0, 0, 0, 0, 0, 0], 'shrubs draw with the broadleaf lobe')

    // Trees to their lobe cap and hedges past theirs, listed farthest first.
    const full = new StreetTrees(tier)
    full.update(250, 250)
    const records = []
    for (let id = 1; id <= TREE_BUDGETS[tier].trees + 100; id++) records.push(record(id, 250, 250))
    const step = (hedgeReach - 10) / (cap + 300)
    for (let n = cap + 300; n > 0; n--) records.push(hedge(100000 + n, 245 + Math.round(n * step), 245))
    assert.ok(accept(full, full.nextRequest(), words(...records)))
    full.pack()
    const drawn = ids(full)
    assert.equal(drawn.filter(id => id > 100000).length, cap)
    assert.equal(drawn.filter(id => id <= 100000).length, TREE_BUDGETS[tier].trees, 'hedges take no tree slot')
    assert.equal(full.count, TREE_BUDGETS[tier].trees + cap)
    const farthest = Math.max(...drawn.filter(id => id > 100000)) - 100000
    assert.ok(farthest <= cap + (cap + 300) / 32, `the far hedges wait: drew number ${farthest} of ${cap}`)
  })
}

test('hedge clumps tear with the cells, the same in any order, and only where they were torn', () => {
  for (const yaw of [0, 32768]) {
    const s = fixture(words(hedge(1, 240, 240, yaw), hedge(2, 290, 240), record(3, 400, 250)))
    const mask = id => { s.pack(); return s.uints[ids(s).indexOf(id) * INSTANCE_WORDS + 7] }
    const cells = box(240, 240)
    let whole
    for (const order of [cells, cells.toReversed(), shuffled(cells, 7), shuffled(cells, 11)]) {
      for (const p of order) s.editLeaf(...p)
      whole ??= mask(1)
      assert.equal(mask(1), whole)
      assert.deepEqual([mask(2), mask(3)], [intact, intact])
      for (const p of order) s.editLeaf(...p, false)
      assert.equal(mask(1), intact)
      assert.equal(s.stats().tears, 0)
    }
    // All its leaves gone, so is the lobe, but for tufts that hung under the ground or past the leaves.
    const left = m => { let n = 0; for (; m; m &= m - 1) n++; return n }
    assert.ok(left(whole) <= 4, `${left(whole)} of 32 clumps left on a hedge torn away`)
    // Half torn: the clumps over the other half stay.
    for (const p of box(240, 240, 5)) s.editLeaf(...p)
    const half = left(mask(1))
    assert.ok(half >= 10 && half <= 22, `${half} of 32 clumps left on a hedge torn in half`)
  }
})

test('hedges dropped for distance come back with the tree tears and hides kept, records in any order', () => {
  const s = new StreetTrees('phone')
  s.update(250, 250)
  // The hedge is listed before the tree.
  const reply = () => words(hedge(7, 245, 245), record(8, 250, 250), record(9, 260, 250))
  const produce = ({ x, z }) => x === 0 && z === 0 ? reply() : words()
  drain(s, produce)
  assert.deepEqual(ids(s).sort(), [7, 8, 9])
  for (const p of samples(lobeMesh('broadleaf', 0), 31)) s.editLeaf(...p)
  s.hideTree(9)
  s.pack()
  const torn = () => s.uints[ids(s).indexOf(8) * INSTANCE_WORDS + 7]
  const mask = torn()
  assert.notEqual(mask, intact)

  s.update(1150, 250)
  drain(s, produce)
  assert.deepEqual([s.stats().hedges, s.stats().trees, s.stats().hidden], [0, 2, 1], 'out of hedge reach, in tree reach')
  assert.deepEqual(ids(s), [8])
  assert.equal(torn(), mask)

  s.update(250, 250)
  const ask = s.nextRequest()
  assert.deepEqual([ask.x, ask.z], [0, 0], 'fetched again for its hedges')
  s.hear({ kind: 'trees', id: ask.id, lacking: true }, 0)
  s.pack()
  assert.deepEqual(ids(s), [8], 'trees stay while it waits')
  accept(s, s.nextRequest(performance.now() + 2000), reply())
  s.pack()
  assert.deepEqual(ids(s).sort(), [7, 8])
  assert.equal(torn(), mask)
  assert.equal(s.stats().hidden, 1)
  drain(s, ({ x, z }) => {
    assert.notDeepEqual([x, z], [0, 0], 'the held tile is not asked a third time')
    return words()
  })
})

for (const tier of ['desktop', 'phone']) {
  test(`${tier} 2 km out and back with trees and hedges keeps storage flat`, t => {
    const s = new StreetTrees(tier), buffer = s.uints.buffer, budget = TREE_BUDGETS[tier]
    // A green tile: 40 trees and 600 hedge lobes, ids fixed by place.
    const produce = ({ x, z }) => {
      const tile = (x / TREE_TILE + 100) * 1000 + z / TREE_TILE + 100
      const records = []
      for (let n = 0; n < 40; n++) records.push(record(tile * 1000 + n + 1, x + 5 + n * 12, z + 250))
      for (let n = 0; n < 600; n++) records.push(hedge(tile * 1000 + 100 + n, x + n % 30 * 16, z + Math.floor(n / 30) * 25))
      return words(...records)
    }
    const peak = {}
    let baseline
    for (let step = 0; step <= 160; step++) {
      const travel = (80 - Math.abs(80 - step)) * 250
      s.update(250 + travel, 250)
      // drain() itself fails on a tile that is fetched and dropped for ever.
      drain(s, produce)
      if (travel % TREE_TILE === 0) {
        for (const p of box(240 + travel, 240)) s.editLeaf(...p)
        s.markUploaded(s.pack())
      }
      const stats = s.stats()
      if (!step) baseline = stats
      for (const [key, value] of Object.entries(stats)) peak[key] = Math.max(peak[key] ?? 0, value)
      assert.ok(stats.hedges <= 2 * budget.hedges + 600, `holds ${stats.hedges} hedge lobes`)
      assert.ok(stats.trees <= 2 * budget.trees)
      assert.equal(buffer, s.uints.buffer)
    }
    assert.ok(peak.hedges > 0 && peak.tears > 0 && peak.instances > 0)
    const end = s.stats()
    for (const key of ['tiles', 'trees', 'hedges', 'records', 'instances', 'bytes']) assert.equal(end[key], baseline[key], key)
    t.diagnostic(`peak ${JSON.stringify(peak)}, final ${JSON.stringify(end)}`)
  })
}

// A trunk or palm stem as bay/trees.rs shapes it: `r` thick, `high` tall, its tip `lean` off its foot along `yaw`.
const stem = (id, x, z, { r = 2.5, high = 60, lean = 0, yaw = 0, form = 0 } = {}) => [
  id, 1 | form << 8, x * 32, 100 * 32, z * 32, r * 32, high * 32, lean * 32, yaw * 65536, 7, 0, 160 << 16 | 100,
]
/** Every tile near the camera, holding what `trees` puts in it. */
function planted(tier, trees, x = 250, z = 250) {
  const store = new StreetTrees(tier)
  store.update(x, z)
  for (let ask; (ask = store.nextRequest());) {
    accept(store, ask, words(...trees.filter(t => Math.floor(t[2] / 32 / TREE_TILE) * TREE_TILE === ask.x && Math.floor(t[4] / 32 / TREE_TILE) * TREE_TILE === ask.z)))
  }
  store.pack()
  return store
}
/** The boxes written, nearest first: where a turned box has its foot and tip, and its half width. */
function trunkBoxes(store, x, z, max) {
  const out = new Float32Array(200 * TRUNK_BOX_FLOATS).fill(NaN), n = store.writeTrunkShadowBoxes(x, z, out, max)
  assert.ok(out.subarray(n * TRUNK_BOX_FLOATS).every(Number.isNaN), 'nothing past the last box')
  return Array.from({ length: n }, (_, k) => {
    const [cx, cy, cz, hx, hy, hz, qx, qy, qz, qw] = out.subarray(k * TRUNK_BOX_FLOATS)
    assert.ok(Math.abs(Math.hypot(qx, qy, qz, qw) - 1) < 1e-5 && hx > 0 && hy > 0 && hx === hz, 'a box of some size, turned by a unit')
    // Its upright axis, turned.
    const up = [2 * (qx * qy - qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz + qx * qw)]
    return { foot: [cx, cy, cz].map((c, i) => c - up[i] * hy), tip: [cx, cy, cz].map((c, i) => c + up[i] * hy), half: hx }
  }).sort((a, b) => Math.hypot(a.foot[0] - x, a.foot[2] - z) - Math.hypot(b.foot[0] - x, b.foot[2] - z))
}
const close = (a, b) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 0.01, `${a} is not ${b}`))

test('a trunk casts a box as tall and thick as its stem, and a leaning palm one from its foot to its tip', () => {
  const store = planted('desktop', [
    stem(1, 260, 250), record(1, 260, 250),
    stem(2, 300, 250, { r: 1.5, high: 120, lean: 4, yaw: 0.25, form: 5 }), record(2, 300, 254, 3, 5),
    record(3, 320, 250), // rooted in a road: leaves and no stem
    hedge(4, 330, 250),
  ])
  const [tree, palm, ...rest] = trunkBoxes(store, 250, 250)
  assert.equal(rest.length, 0)
  close([...tree.foot, ...tree.tip, tree.half], [260, 100, 250, 260, 160, 250, 2.5])
  close([...palm.foot, ...palm.tip, palm.half], [300, 100, 250, 300, 220, 254, 1.5])
})

test('trunks cast within 110 m, the nearest 128 on desktop and none on phone, and not once felled', () => {
  const row = Array.from({ length: 400 }, (_, i) => stem(i + 1, 250 + 4 * i, 250))
  const store = planted('desktop', shuffled(row, 5))
  assert.deepEqual([TRUNK_SHADOWS.desktop, TRUNK_SHADOWS.phone, TRUNK_SHADOWS.reach], [128, 0, 1100])
  const xs = max => trunkBoxes(store, 250, 250, max).map(b => Math.round(b.foot[0]))
  const nearest = n => Array.from({ length: n }, (_, i) => 250 + 4 * i)
  assert.deepEqual(xs(), nearest(128))
  assert.deepEqual(xs(500), nearest(128), 'whatever is asked for')
  assert.deepEqual(xs(10), nearest(10))
  assert.deepEqual(xs(0), [])
  assert.equal(store.writeTrunkShadowBoxes(250, 250, new Float32Array(3 * TRUNK_BOX_FLOATS + 9)), 3, 'no more than there is room for')
  store.hideTree(2)
  assert.deepEqual(xs(3), [250, 258, 262])
  store.restoreTree(2)
  assert.deepEqual(xs(3), [250, 254, 258])
  const edge = planted('desktop', [stem(1, 1350, 250), stem(2, 1351, 250), stem(3, 250, -850), stem(4, 250, -851)])
  assert.deepEqual(trunkBoxes(edge, 250, 250).map(b => Math.round(b.foot[0] + b.foot[2])).sort((a, b) => a - b), [-600, 1600])
  assert.deepEqual(trunkBoxes(planted('phone', row), 250, 250, 128), [])
  assert.deepEqual(trunkBoxes(new StreetTrees('desktop'), 250, 250), [], 'before a tile has come')

  let room = 5
  const taken = []
  assert.equal(store.castTrunkShadows({ addBoxCasterRaw: (...box) => room-- > 0 && !!taken.push(box) }, 250, 250), 5, 'stops when the map is full')
  assert.ok(taken.length === 5 && taken.every(box => box.length === 10 && box.every(Number.isFinite)))
})

test('only the cores that make the picture leave trunks out, and only when the page draws them', async t => {
  const drawn = [], memory = new WebAssembly.Memory({ initial: 1 })
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array()))
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ instance: { exports: { memory, bay_style() {}, tree_trunks_drawn: on => drawn.push(on) } } }))
  const previous = [globalThis.self, globalThis.location]
  t.after(() => { [globalThis.self, globalThis.location] = previous })
  globalThis.self = { addEventListener() {}, postMessage() {} }
  for (const [search, told] of [['', []], ['?treeMesh=0', []], ['?treeMesh=1', [1]]]) {
    globalThis.location = { search, href: `http://test/${search}` }
    await import(`../page/worker.ts?trunks${search.slice(1)}`)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(drawn, told, search)
  }
  // The core that makes edited sectors of the picture again is told as the makers are.
  drawn.length = 0
  const paged = { memory, paged_open: () => 1, paged_levels() {}, fine_cells() {}, bay_furniture_drawn() {}, tree_trunks_drawn: on => drawn.push(on) }
  const open = { levels: 1, words: 1024, furniture: false, podium: false, fine: false }
  new PagedRuntime(paged, open, async () => true)
  assert.deepEqual(drawn, [])
  new PagedRuntime(paged, { ...open, treeMesh: true }, async () => true)
  assert.deepEqual(drawn, [1])
  // Nobody else may: the mover's core and the main thread's answer what is solid.
  const calls = []
  for (const root of ['../page/', '../../games/', '../../kits/', '../rules/']) {
    for (const file of readdirSync(new URL(root, import.meta.url), { recursive: true })) {
      if (!/\.(ts|mjs)$/.test(file) || /(^|\/)(node_modules|test|dist[^/]*)\/|\.d\.ts$/.test(file)) continue
      if (/tree_trunks_drawn\??\.?\(/.test(readFileSync(new URL(file, new URL(root, import.meta.url)), 'utf8'))) calls.push(file)
    }
  }
  assert.deepEqual(calls.sort(), ['paged-runtime.ts', 'worker.ts'])
  const world = readFileSync(new URL('../page/world.ts', import.meta.url), 'utf8')
  assert.match(world, /const treeMeshQuery = BAY_ON && TREE_MESH_ON \? '&treeMesh=1' : ''\n[^\n]*worker\.ts[^\n]*\$\{treeMeshQuery\}/, 'each maker hired is told')
  assert.match(world, /treeMesh: BAY_ON && TREE_MESH_ON,/, 'and the paged core')
})

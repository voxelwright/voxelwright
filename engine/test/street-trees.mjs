import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { ball, boxes, fineRows, rows } from '../page/edits.ts'
import { FallenTrees, FELL_TREE, MAX_DOWN } from '../page/fallen-trees.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { collapseMeshByMask, lobeMesh, palmMesh, stemMesh, TREE_SUB_KIND, VERTEX_WORDS } from '../page/street-tree-mesh.ts'
import { DOWN_SLOT, packStemWellData, POSE_FLOATS, POSED, StreetTrees, treeWire, TREE_BUDGETS, TREE_FADE, TREE_STRIDE, TREE_TILE, TRUNK_BOX_FLOATS, TRUNK_SHADOWS, INSTANCE_WORDS } from '../page/street-trees.ts'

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
    memory,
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
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ instance: { exports: { memory, tree_trunks_drawn: on => drawn.push(on) } } }))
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
  const paged = { memory, paged_open: () => 1, paged_levels() {}, fine_cells() {}, house_quarters() {}, bay_furniture_drawn() {}, tree_trunks_drawn: on => drawn.push(on) }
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

// ── Trees that come down (Slice A7) ──
/** A street of three trees, the middle one a leaning palm, whose falls go through `fallen`. */
function felling(fallen = new FallenTrees(), tier = 'desktop') {
  const store = new StreetTrees(tier, fallen)
  const data = words(
    stem(1, 260, 250), record(1, 260, 250), record(1, 280, 250, 2, 0, 1),
    stem(2, 300, 250, { r: 1.5, high: 120, lean: 4, yaw: 0.25, form: 5 }), record(2, 300, 254, 3, 5),
    stem(3, 340, 250), record(3, 340, 250),
  )
  const load = () => { for (let ask; (ask = store.nextRequest());) accept(store, ask, ask.x === 0 && ask.z === 0 ? data : words()) }
  store.update(250, 250)
  return { store, fallen, load }
}
/** The piece of a body born where its tree stood, unturned: its middle is at low + com. */
const pieceAt = (low = [240, 110, 230], com = [20, 30, 20.5]) => ({ born: { low, com }, pos: low.map((v, a) => v + com[a]), rot: [0, 0, 0, 1] })
const fall = (id, body, foot = [260, 100, 250], cut = 10, stump = 0) => ({ id: body, what: id | 0, at: foot, toward: [cut, stump], how: FELL_TREE | 1 })
/** What is drawn of the trees that lie: each instance's part, mask, and its place in the world by the row it names. */
function lyingInstances(store, eye = [250, 120, 250]) {
  const rows = new Float32Array(MAX_DOWN * POSE_FLOATS), n = store.writePoses(rows, 0, eye, null), out = []
  for (let slot = 0; slot < store.count; slot++) {
    const j = slot * INSTANCE_WORDS, meta = store.uints[j + 9]
    if (!(meta & POSED)) continue
    const row = store.uints[j + 8]
    assert.ok(row < n, 'it names a row there is')
    const [px, py, pz, , qx, qy, qz, qw] = rows.subarray(row * POSE_FLOATS), [x, y, z] = store.floats.subarray(j)
    const t = [2 * (qy * z - qz * y), 2 * (qz * x - qx * z), 2 * (qx * y - qy * x)]
    out.push({
      part: meta & 255, mask: store.uints[j + 7], extents: [...store.floats.slice(j + 4, j + 7)],
      at: [eye[0] + px + x + qw * t[0] + qy * t[2] - qz * t[1], eye[1] + py + y + qw * t[1] + qz * t[0] - qx * t[2], eye[2] + pz + z + qw * t[2] + qx * t[1] - qy * t[0]],
    })
  }
  return out
}
const standing = store => Array.from({ length: store.count }, (_, k) => k * INSTANCE_WORDS).filter(j => !(store.uints[j + 9] & POSED)).map(j => store.uints[j + 8])

test('a felled tree leaves the street and lies on its body at once, with its lobes, its stem and what was torn from it', () => {
  const { store, fallen, load } = felling()
  load()
  const torn = samples(lobeMesh('broadleaf', 0), 7).map(([x, y, z]) => [x + 10, y, z])
  for (const at of torn) store.editLeaf(...at)
  store.markUploaded(store.pack())
  assert.deepEqual([lyingInstances(store), trunkBoxes(store, 250, 250).length], [[], 3])
  const mask = store.uints[store.readyTiles.get('0_0').slots[1] * 12 + 7]
  assert.equal(mask, (intact & ~(1 << 7)) >>> 0)

  const piece = pieceAt()
  assert.equal(fallen.felled(fall(1, 9), piece), true)
  assert.deepEqual([piece.meshDrawn, piece.cellsCast], [true, true], 'before the next frame: never both, never neither')
  assert.deepEqual(trunkBoxes(store, 250, 250).map(b => Math.round(b.foot[0])), [300, 340], 'its trunk casts no more where it stood')
  store.markUploaded(store.pack())
  assert.deepEqual([...new Set(standing(store))].sort(), [2, 3])
  assert.deepEqual([...store.readyTiles.get('0_0').slots].slice(0, 3), [DOWN_SLOT, DOWN_SLOT, DOWN_SLOT])
  // Unmoved, every part of it is where it was; the stem from where it was parted, as thick as it was there.
  const parts = lyingInstances(store).sort((a, b) => a.part - b.part || a.at[0] - b.at[0])
  assert.deepEqual(parts.map(p => p.part), [1, 2, 2])
  close(parts[0].at, [260, 110, 250])
  close(parts[0].extents, [2.5 * (1 - 0.45 / 6), 50, 0])
  close(parts[1].at, [260, 100 + 17 / 32, 250])
  close(parts[2].at, [280, 100 + 17 / 32, 250])
  assert.deepEqual(parts.slice(1).map(p => p.mask), [mask, intact])
  store.editLeaf(...torn[0], false)
  store.pack()
  assert.equal(lyingInstances(store).find(p => p.part === 2 && p.at[0] < 270).mask, mask, 'what becomes of the street is nothing to it')

  // Over on its side, a quarter turn about +z: up is now -x. Nothing is packed for it.
  const revision = store.pack()
  piece.pos = [500, 105, 260]
  piece.rot = [0, 0, Math.SQRT1_2, Math.SQRT1_2]
  store.update(250, 250)
  assert.equal(store.pack(), revision, 'a body that moves uploads nothing')
  // Its foot was 40 under and nothing beside the middle: it lies 40 to the +x of it.
  close(lyingInstances(store).find(p => p.part === 1).at, [500 + 30, 105, 260 - 0.5])
  // The row says where it was in the frame before, from the eye there was then.
  const rows = new Float32Array(POSE_FLOATS), eye = [250, 120, 250]
  store.writePoses(rows, 0, eye, eye)
  piece.pos = [501, 105, 260]
  store.writePoses(rows, 0, [252, 120, 250], eye)
  assert.deepEqual([...rows.slice(0, 3), ...rows.slice(8, 11)], [249, -15, 10, 250, -15, 10])
})

test('a parted palm lies with its lean, and what still stands of a stem is drawn standing', () => {
  const { store, fallen, load } = felling()
  load()
  const piece = pieceAt([280, 160, 230])
  fallen.felled(fall(2, 5, [300, 100, 250], 60, 59), piece)
  store.pack()
  const lies = lyingInstances(store).find(p => p.part === 1)
  // Half way up a stem that leans by 4 along +z it is a quarter of that over, and the rest goes on to where its crown is.
  close(lies.at, [300, 160, 251])
  close(lies.extents, [1.5 * (1 - 0.16 / 2), 60, 3])
  const j = store.uints.findIndex((v, i) => i % 12 === 8 && v === 2 && !(store.uints[i + 1] & POSED)) - 8
  assert.deepEqual([...store.floats.slice(j, j + 7)].map(v => +v.toFixed(3)), [50, 100, 0, 0.25, 1.5, 60, 0])
  // The stump is dug out: the world is asked a while after the cells changed.
  const world = (stands) => (x, y, z) => (stands(y) && Math.abs(x - 300) < 2 && Math.abs(z - 250) < 2 ? 10 : 0)
  fallen.step(2, world(y => y > 100 && y <= 159), () => true)
  store.pack()
  assert.equal(standing(store).filter(id => id === 2).length, 1)
  fallen.changed()
  fallen.step(2, world(() => false), () => true)
  store.pack()
  assert.equal(standing(store).filter(id => id === 2).length, 0)
  assert.equal(piece.meshDrawn, true)
})

test('a tree is down as long as its cells are, with its body or without, and stands when they are back', () => {
  const { store, fallen, load } = felling()
  load()
  const piece = pieceAt()
  fallen.felled(fall(1, 9), piece)
  store.pack()
  const packed = store.count
  // Its body leaves for want of room: no mesh, no stand-in of cells, and the street does not get it back.
  fallen.gone(9)
  store.pack()
  assert.deepEqual([store.count, store.stats().lying, store.stats().down, piece.meshDrawn], [packed - 3, 0, 1, true])
  store.update(250 + 20_000, 250)
  store.update(250, 250)
  load()
  store.pack()
  assert.deepEqual([...new Set(standing(store))].sort(), [2, 3], 'nor when its tile is fetched again')
  const wood = () => 10
  fallen.changed()
  fallen.step(2, () => 13, () => true)
  fallen.changed()
  fallen.step(2, wood, () => false)
  assert.equal(fallen.trees.size, 1, 'leaves are not its stem, and ground nobody holds says nothing')
  fallen.step(2, wood, () => true)
  store.pack()
  assert.deepEqual([...new Set(standing(store))].sort(), [1, 2, 3])
  assert.equal(trunkBoxes(store, 250, 250).length, 3)

  // Cut on the ground its body is born again: cells, unless it is told as a tree again, and then the same one.
  fallen.felled(fall(1, 9), piece)
  const cut = pieceAt([242, 111, 230], [18, 29, 20.5])
  fallen.reborn(9)
  assert.deepEqual([piece.meshDrawn, store.stats().lying], [false, 0])
  fallen.felled(fall(1, 9), cut)
  store.pack()
  assert.equal(cut.meshDrawn, true)
  close(lyingInstances(store).find(p => p.part === 1).at, [260, 110, 250])
  // The world put back: the solver has no bodies, and then another street altogether.
  fallen.bodiless()
  assert.deepEqual([cut.meshDrawn, store.stats().lying, store.stats().down], [false, 0, 1])
  fallen.clear()
  store.pack()
  assert.deepEqual([...new Set(standing(store))].sort(), [1, 2, 3])
})

test('a fall is kept for meshes that come late, and is cells until they do or where they dissolve', () => {
  const { store, fallen, load } = felling()
  const piece = pieceAt()
  fallen.felled(fall(1, 9), piece)
  store.pack()
  assert.ok(!piece.meshDrawn && store.count === 0, 'no tile yet')
  load()
  store.pack()
  assert.equal(piece.meshDrawn, true)
  assert.deepEqual([lyingInstances(store).length, [...new Set(standing(store))].sort()], [3, [2, 3]])
  // The device is made again: its piece is another, and so are the meshes.
  fallen.heard = null
  fallen.asCells()
  assert.equal(piece.meshDrawn, false)
  const next = pieceAt()
  fallen.rebind(9, next)
  const again = felling(fallen)
  again.load()
  assert.deepEqual([next.meshDrawn, again.store.stats().lying], [true, 1])
  // Past where a mesh is drawn whole there would be nothing under it.
  next.pos = [250 + TREE_BUDGETS.desktop.reach - TREE_FADE + 1, 100, 250]
  again.store.update(251 - 2, 250)
  assert.equal(next.meshDrawn, false)
  // One body of two trees is two meshes or its cells.
  const both = pieceAt()
  fallen.felled(fall(2, 11, [300, 100, 250]), both)
  assert.equal(both.meshDrawn, true)
  fallen.felled(fall(77, 11, [320, 100, 250]), both)
  assert.equal(both.meshDrawn, false, 'one of them is in no tile here')
  // What fell and has no body is only gone, and what is no tree is somebody else's.
  assert.equal(fallen.felled(fall(3, 0, [340, 100, 250]), undefined), true)
  again.store.pack()
  assert.deepEqual(standing(again.store), [])
  assert.equal(fallen.felled({ ...fall(3, 4), how: 1 }, piece), false)
})

test('a thousand falls leave no more behind than sixteen', () => {
  const { store, fallen, load } = felling()
  load()
  const { bytes } = store.stats()
  for (let k = 0; k < 1000; k++) {
    const id = 1 + k % 3
    fallen.felled(fall(id, 100 + k), pieceAt())
    store.pack()
    if (k % 2) fallen.gone(100 + k)
    assert.ok(store.stats().lying <= 3 && store.count <= 7)
  }
  for (let k = 0; k < 3000; k++) fallen.felled(fall(1000 + k, 5000 + k), pieceAt())
  assert.equal(fallen.trees.size, 1024)
  assert.deepEqual([store.stats().bytes, store.stats().lying], [bytes, 0], 'the oldest are forgotten, their meshes with them')
  // No more bodies are drawn as trees than there are rows for: the rest are cells.
  const many = new FallenTrees(), wood = new StreetTrees('desktop', many)
  wood.update(250, 250)
  accept(wood, wood.nextRequest(), words(...Array.from({ length: 20 }, (_, k) => stem(k + 1, 100 + 10 * k, 250))))
  const pieces = Array.from({ length: 20 }, () => pieceAt())
  pieces.forEach((piece, k) => many.felled(fall(k + 1, k + 1, [100 + 10 * k, 100, 250]), piece))
  wood.pack()
  assert.deepEqual([pieces.filter(p => p.meshDrawn).length, lyingInstances(wood).length], [MAX_DOWN, MAX_DOWN])
})

// ── Slice A9: default-on flag, live editLeaf clump damage wiring, and nearCrowns ──
test('TREE_MESH_ON defaults on and ?treeMesh=0 opts out for A/B comparison', async t => {
  const prev = globalThis.location
  t.after(() => { globalThis.location = prev })
  for (const [search, expected] of [['', true], ['?treeMesh=1', true], ['?treeMesh=0', false]]) {
    globalThis.location = { search, href: `http://test/${search}` }
    const mod = await import(`../page/bay.ts?a9flag=${encodeURIComponent(search)}`)
    assert.equal(mod.TREE_MESH_ON, expected, `TREE_MESH_ON for "${search}"`)
  }
})

test('applyEdit and followEdits route blasts, row/box/fine cuts, and restores through editLeaf for standing, felled, and late-loaded trees', t => {
  const fallen = new FallenTrees()
  const store = new StreetTrees('desktop', fallen)
  store.update(250, 250)
  const tileData = words(
    stem(1, 260, 250),
    record(1, 260, 250, 2, 0, 1), // broadleaf lobe centred at (260, 100.5, 250), rx=40, ry=32, rz=40
    stem(2, 320, 250, { form: 5 }),
    record(2, 320, 250, 3, 5, 1), // fan palm
    hedge(3, 255, 250),
  )
  assert.ok(accept(store, store.nextRequest(), tileData))
  store.pack()
  const maskOf = (id, part = 2) => {
    for (let i = 0; i < store.count; i++) {
      const j = i * INSTANCE_WORDS
      if (store.uints[j + 8] === id && (store.uints[j + 9] & 255) === part) return store.uints[j + 7] >>> 0
    }
    return null
  }
  assert.equal(maskOf(1, 2), intact)

  const spy = t.mock.method(store, 'editLeaf')

  // Distant edit misses every resident lobe and never calls editLeaf.
  store.applyEdit(ball(490, 100, 490, 6, 0))
  assert.equal(spy.mock.callCount(), 0)

  // Blast intersecting tree 1's crown reaches editLeaf and clears clumps.
  store.applyEdit(ball(260, 110, 250, 16, 0))
  assert.ok(spy.mock.callCount() > 0, 'blast routes affected leaf cells through editLeaf')
  assert.ok(spy.mock.calls.every(c => c.arguments[3] === true), 'blast passes erase=true')
  store.pack()
  const tornMask = maskOf(1, 2)
  assert.notEqual(tornMask, intact, 'blast clears clumps on standing crown')

  // Felling tree 1 right after the blast preserves its torn clump mask on the lying mesh.
  const piece = pieceAt([240, 100, 230], [20, 30, 20])
  fallen.felled(fall(1, 9, [260, 100, 250]), piece)
  store.pack()
  const lyingLobe = lyingInstances(store).find(p => p.part === 2)
  assert.ok(lyingLobe && lyingLobe.mask === tornMask, 'lying mesh inherits live torn clump mask')
  fallen.clear()
  store.pack()

  // Leaf restore ball passes erase=false and restores torn clumps.
  const callsBeforeRestore = spy.mock.callCount()
  store.applyEdit(ball(260, 110, 250, 45, 13))
  assert.ok(spy.mock.callCount() > callsBeforeRestore)
  assert.ok(spy.mock.calls.slice(callsBeforeRestore).every(c => c.arguments[3] === false))
  store.pack()
  assert.equal(maskOf(1, 2), intact, 'leaf restore recovers full clump mask')

  // Box cut, row cut, and fineRows cut all reach editLeaf and tear clumps.
  store.applyEdit(boxes(Int32Array.of(220, 300, 70, 135, 210, 290, 0), [220, 70, 210, 300, 135, 290]))
  store.pack()
  assert.notEqual(maskOf(1, 2), intact, 'box cut clears clumps')
  store.applyEdit(boxes(Int32Array.of(220, 300, 70, 135, 210, 290, 13), [220, 70, 210, 300, 135, 290]))
  store.pack()
  assert.equal(maskOf(1, 2), intact, 'box restore recovers clumps')

  const rowCut = []
  for (let y = 80; y < 125; y++) for (let z = 225; z < 275; z++) rowCut.push(230, 290, y, z, 0)
  store.applyEdit(rows(rowCut, [230, 80, 225, 290, 125, 275]))
  store.pack()
  assert.notEqual(maskOf(1, 2), intact, 'row cut clears clumps')

  // Fine-grain (4x) cut reaches editLeaf on palm crown (tree 2).
  const fineCut = []
  for (let y = 90 * 4; y < 115 * 4; y += 4) for (let z = 230 * 4; z < 270 * 4; z += 4) fineCut.push(300 * 4, 340 * 4, y, z, 0)
  store.applyEdit(fineRows(Int32Array.from(fineCut), [300, 90, 230, 340, 115, 270], 4))
  store.pack()
  assert.notEqual(maskOf(2, 3), intact, 'fineRows cut clears palm clumps')

  // followEdits replays historical edits onto late-loaded tiles, incrementally applies new edits, and clears on world swap.
  const late = new StreetTrees('desktop')
  late.update(250, 250)
  const lateSpy = t.mock.method(late, 'editLeaf')
  const history = [ball(260, 110, 250, 16, 0)]
  const log = {
    get editCount() { return history.length },
    done: () => history,
    editsSince: seq => history.slice(seq),
  }
  late.followEdits(log)
  const lateAsk = late.nextRequest()
  assert.ok(accept(late, lateAsk, tileData))
  late.followEdits(log)
  late.pack()
  const lateMask = (id, part = 2) => {
    for (let i = 0; i < late.count; i++) {
      const j = i * INSTANCE_WORDS
      if (late.uints[j + 8] === id && (late.uints[j + 9] & 255) === part) return late.uints[j + 7] >>> 0
    }
    return null
  }
  assert.notEqual(lateMask(1, 2), intact, 'late-loaded tile replays historical blast')

  // Incremental edit appended to log reaches editLeaf on next followEdits.
  const beforeInc = lateSpy.mock.callCount()
  history.push(ball(320, 100, 250, 18, 0))
  late.followEdits(log)
  late.pack()
  assert.ok(lateSpy.mock.callCount() > beforeInc)
  assert.notEqual(lateMask(2, 3), intact, 'incremental edit tears palm crown')

  // World reset / swap clears tears back to intact.
  const freshHistory = []
  late.followEdits({ editCount: 0, done: () => freshHistory, editsSince: () => [] })
  late.pack()
  assert.equal(lateMask(1, 2), intact)
  assert.equal(lateMask(2, 3), intact)
})

test('nearCrowns returns nearby standing crowns sorted by distance, skipping stems and hedges', () => {
  const store = planted('desktop', [
    stem(1, 260, 250), record(1, 260, 250, 2, 0, 1),
    stem(2, 295, 250, { form: 5 }), record(2, 295, 250, 3, 5, 1),
    hedge(3, 252, 250),
    record(4, 950, 250, 2, 0, 1), // 700 cells away > 600 cell cutoff
  ])
  const near = store.nearCrowns(250, 250, 600)
  assert.deepEqual(near.map(c => [c.id, c.part]), [[1, 'lobe'], [2, 'palm']])
  assert.ok(near[0].dist < near[1].dist)
})

test('groundProbe encodes sloped sidewalk grade, surface lift, concrete vs park ground, and retries unloaded packs', () => {
  // Verify bit-level signed round-trip matching WGSL arithmetic shift decoding.
  const packed = packStemWellData(-0.15, 0.08, -1.0, true, true)
  assert.equal((packed & 0x80000000) >>> 0, 0, 'bit 31 stays 0 to distinguish from 0xffffffff')
  const sx = ((packed << 22) >> 22) / 1024
  const sz = ((packed << 12) >> 22) / 1024
  const ly = ((packed << 3) >> 23) / 32
  assert.ok(Math.abs(sx - (-0.15)) < 0.002)
  assert.ok(Math.abs(sz - 0.08) < 0.002)
  assert.ok(Math.abs(ly - (-1.0)) < 0.04)
  assert.equal((packed & (1 << 29)) !== 0, true)
  assert.equal((packed & (1 << 30)) !== 0, true)

  // Live probe on a 15% Clay St downhill slope with concrete at tree 1 and park grass at tree 2;
  // initially unloaded (< -4) to verify stationary update() invalidates once the pack becomes resident.
  let loaded = false
  const probe = {
    groundAt: (x, z) => (loaded ? Math.round(100 - 0.15 * (x - 260) + 0.06 * (z - 250)) : -1000),
    surfaceAt: (x, z) => (loaded ? 100 - 0.15 * (x - 260) + 0.06 * (z - 250) + (x < 280 ? 2.0 : 1.0) : -1000),
    worldKind: (x) => (x < 280 ? 7 : 3), // 7 = CONCRETE sidewalk, 3 = GRASS park
  }
  const store = new StreetTrees('desktop', new FallenTrees(), probe)
  store.update(250, 250)
  const ask = store.nextRequest()
  accept(store, ask, words(stem(1, 260, 250), stem(2, 290, 250)))
  const rev0 = store.pack()
  const stemWord = (id) => {
    for (let i = 0; i < store.count; i++) {
      const j = i * INSTANCE_WORDS
      if (store.uints[j + 8] === id && (store.uints[j + 9] & 255) === 1) return store.uints[j + 7] >>> 0
    }
    return null
  }
  // Unloaded pack records valid=0 (bit 30 clear) without breaking bit 31 sentinel.
  assert.equal((stemWord(1) & (1 << 30)) !== 0, false)

  // Once the Bay pack streams in, stationary update(250, 250) invalidates and re-packs exact slopes + concrete flags.
  loaded = true
  store.update(250, 250)
  const rev1 = store.pack()
  assert.ok(rev1 > rev0, 'stationary update invalidates pending slope probe once pack loads')
  const w1 = stemWord(1), w2 = stemWord(2)
  assert.ok(Math.abs(((w1 << 22) >> 22) / 1024 - (-0.15)) < 0.025, 'Clay St X slope encoded cleanly')
  assert.ok(Math.abs(((w1 << 12) >> 22) / 1024 - 0.06) < 0.025, 'Clay St Z slope encoded cleanly')
  assert.equal((w1 & (1 << 29)) !== 0, true, 'concrete sidewalk stem gets tree well')
  assert.equal((w2 & (1 << 29)) !== 0, false, 'grass park stem keeps natural roots without concrete well')

  // Stepped 1-cell sloped voxel sidewalk + kerb-edge center (where center sits 1 cell lower than adjacent pavement):
  // probeStemWell must take the max positive perimeter residual so dark soil & downhill wells never sink below the pavement!
  const steppedProbe = {
    groundAt: (x, z) => Math.floor(100.4 - 0.15 * (x - 260)),
    surfaceAt: (x, z) => {
      const g = Math.floor(100.4 - 0.15 * (x - 260))
      const kerb = x === 260 && z === 250 ? 0 : 1 // center hits road kerb=0, perimeter sits on sidewalk kerb=1
      return g + 1 + kerb
    },
    worldKind: () => 7,
  }
  const steppedStore = new StreetTrees('desktop', new FallenTrees(), steppedProbe)
  steppedStore.update(250, 250)
  accept(steppedStore, steppedStore.nextRequest(), words(stem(1, 260, 250)))
  steppedStore.pack()
  let steppedWord = 0
  for (let i = 0; i < steppedStore.count; i++) {
    const j = i * INSTANCE_WORDS
    if (steppedStore.uints[j + 8] === 1 && (steppedStore.uints[j + 9] & 255) === 1) steppedWord = steppedStore.uints[j + 7] >>> 0
  }
  const steppedLift = ((steppedWord << 3) >> 23) / 32
  assert.ok(steppedLift >= 0.35, `stepped/kerb-edge Clay St well must lift above perimeter pavement steps (got ${steppedLift.toFixed(3)})`)
})

test('a planted stem keeps its lean when its well is turned to the curb or has no clear pavement', () => {
  // A planted flag used to force the full planter into the traffic lane,
  // even when the probe could see that none of it was on a sidewalk.
  const slope = packStemWellData(-0.10, 0.01, -0.24, true, true)
  const bare = packStemWellData(0, 0, 0, false, true)
  const layout = (2 << 6) | 14
  const tree = (id, x) => {
    const rec = stem(id, x, 250.5, { yaw: 0.375, lean: 1.25 })
    rec[1] |= 1 << 26
    return rec
  }
  const store = new StreetTrees('desktop', new FallenTrees(), {
    groundAt: () => 100, surfaceAt: () => 102, worldKind: () => 6,
    wellAt: (x, z, base) => {
      assert.deepEqual([z, base], [250, 100])
      return x === 260 ? (BigInt(layout) << 32n) | BigInt(slope) : BigInt(bare)
    },
  })
  store.update(250, 250)
  accept(store, store.nextRequest(), words(tree(1, 260.5), tree(2, 280.5)))
  store.pack()
  assert.equal(store.count, 2)
  for (let i = 0; i < 2; i++) {
    const j = i * INSTANCE_WORDS
    assert.equal(store.floats[j + 3], 0.375)
    assert.equal(store.floats[j + 6], 1.25)
    assert.equal(store.uints[j + 7], i ? bare : slope)
    assert.equal((store.uints[j + 9] >>> 16) & 255, i ? 0 : layout)
    assert.ok(store.uints[j + 9] & (1 << 26))
  }
})

test('sloped stepped Clay St 18-22% sidewalk wells clear every discrete voxel step beneath rim and soil pan while skirt anchors below lowest step', () => {
  // Read actual soil pan, concrete rim, and retaining skirt local Y bounds directly from the L0 stem mesh.
  const mesh = stemMesh('plane', 0)
  let soilMinY = Infinity, rimTopY = -Infinity, skirtMinY = Infinity
  for (let i = 0; i < mesh.length; i += VERTEX_WORDS) {
    const y = mesh[i + 1], sk = mesh[i + 10]
    if (sk === TREE_SUB_KIND.wellSoil) soilMinY = Math.min(soilMinY, y)
    if (sk === TREE_SUB_KIND.wellConcrete) {
      rimTopY = Math.max(rimTopY, y)
      skirtMinY = Math.min(skirtMinY, y)
    }
  }
  assert.ok(Number.isFinite(soilMinY) && Number.isFinite(rimTopY) && Number.isFinite(skirtMinY))

  // Mirror street-tree-view.ts WGSL well sizing so CPU regression checks exact rendered vertices.
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
  const wellHalfOf = (rBase, height, form) => {
    const minR = form < 5 ? clamp(height * 0.021, 1.40, 2.75) : clamp(height * 0.020, 1.35, 2.55)
    const effR = Math.max(Math.max(rBase, 0.05), minR)
    return clamp(Math.max(effR * 2.5, effR + 3.0), 6.2, 8.2)
  }

  const cases = [
    // Steep Clay St east-west grades: uphill-aligned & downhill-offset foot phases, axis-aligned & rotated large wells,
    // both discrete 10 cm stepped surfaceAt and SF graded road_top4 surfaceAt where uncarved voxels sit at g + 2.
    { name: 'clay-18-uphill-discrete', sx: -0.18, sz: 0.02, h0: 100.0, r: 2.0, high: 55, yaw: 0.0, form: 1, graded: false, kerbZ: Infinity },
    { name: 'clay-20-downhill-offset-discrete', sx: -0.20, sz: -0.04, h0: 100.46, r: 2.6, high: 115, yaw: 0.125, form: 1, graded: false, kerbZ: Infinity },
    { name: 'clay-22-downhill-offset-45deg-large', sx: -0.22, sz: 0.05, h0: 100.48, r: 3.1, high: 135, yaw: 0.37, form: 0, graded: false, kerbZ: Infinity },
    { name: 'clay-20-downhill-graded-with-uncarved-voxels', sx: -0.20, sz: -0.03, h0: 100.45, r: 2.5, high: 105, yaw: 0.14, form: 1, graded: true, kerbZ: Infinity },
    { name: 'clay-25-steep-with-road-kerb', sx: -0.25, sz: -0.05, h0: 100.42, r: 2.4, high: 95, yaw: 0.08, form: 1, graded: false, kerbZ: 254 },
  ]

  for (const tc of cases) {
    const tx = 260, tz = 250
    const stemX = tx + 0.5, stemZ = tz + 0.5 // real SF bay/trees.rs fractional cell center
    const hAt = (x, z) => tc.h0 + tc.sx * (x - tx) + tc.sz * (z - tz)
    const groundAt = (x, z) => Math.floor(hAt(x, z) + 0.5)
    const kerbAt = (_x, z) => (z >= tc.kerbZ ? 0 : 1)
    const surfaceAt = (x, z) => {
      const k = kerbAt(x, z)
      return tc.graded
        ? Math.round((hAt(x, z) + 1 + k) * 4) / 4
        : groundAt(x, z) + 1 + k
    }
    const baseY = groundAt(tx, tz)
    const stemRec = [
      1, 1 | (tc.form << 8),
      Math.round(stemX * 32), Math.round(baseY * 32), Math.round(stemZ * 32),
      Math.round(tc.r * 32), Math.round(tc.high * 32), 0,
      Math.round(tc.yaw * 65536), 42, 0, ((baseY + Math.round(tc.high)) << 16) | (baseY & 0xffff),
    ]
    const store = new StreetTrees('desktop', new FallenTrees(), {
      groundAt,
      surfaceAt,
      worldKind: () => 7,
    })
    store.update(250, 250)
    accept(store, store.nextRequest(), words(stemRec))
    store.pack()
    let packed = 0
    for (let i = 0; i < store.count; i++) {
      const j = i * INSTANCE_WORDS
      if (store.uints[j + 8] === 1 && (store.uints[j + 9] & 255) === 1) packed = store.uints[j + 7] >>> 0
    }
    assert.equal((packed & 0x80000000) >>> 0, 0, `${tc.name}: packed well word has bit 31 clear`)
    assert.equal((packed & (1 << 30)) !== 0, true, `${tc.name}: probedValid set`)
    assert.equal((packed & (1 << 29)) !== 0, true, `${tc.name}: probedConcrete set`)

    const qSx = ((packed << 22) >> 22) / 1024
    const qSz = ((packed << 12) >> 22) / 1024
    const wellLift = ((packed << 3) >> 23) / 32
    const wellHalf = wellHalfOf(tc.r, tc.high, tc.form)
    const ang = ((stemRec[8] & 65535) / 65536) * 2 * Math.PI
    const cosA = Math.cos(ang), sinA = Math.sin(ang)

    // Evaluate EVERY integer voxel overlapping the rotated concrete tree well (including downhill voxel corners).
    const reach = Math.ceil(wellHalf * Math.SQRT2) + 1
    let checkedSoil = 0, checkedRim = 0
    for (let iz = tz - reach; iz <= tz + reach; iz++) {
      for (let ix = tx - reach; ix <= tx + reach; ix++) {
        const voxelTop = kerbAt(ix, iz) === 1 ? Math.max(surfaceAt(ix, iz), groundAt(ix, iz) + 2) : surfaceAt(ix, iz)
        const samplePts = [
          [ix, iz], [ix + 1, iz], [ix, iz + 1], [ix + 1, iz + 1], [ix + 0.5, iz + 0.5],
        ]
        for (const [px, pz] of samplePts) {
          const dx = px - stemX, dz = pz - stemZ
          const lx = (dx * cosA + dz * sinA) / wellHalf
          const lz = (-dx * sinA + dz * cosA) / wellHalf
          const maxL = Math.max(Math.abs(lx), Math.abs(lz))
          if (maxL > 1.0001) continue
          const slopeLift = dx * qSx + dz * qSz + wellLift
          if (maxL <= 0.77) {
            checkedSoil++
            const soilY = baseY + soilMinY + slopeLift
            assert.ok(
              soilY >= voxelTop + 0.08,
              `${tc.name}: soil pan clipped by stepped voxel (${ix},${iz}) at (${px.toFixed(2)},${pz.toFixed(2)}): soilY=${soilY.toFixed(3)} < voxelTop=${voxelTop.toFixed(3)} + 0.08`,
            )
          } else {
            checkedRim++
            const rimY = baseY + rimTopY + slopeLift
            assert.ok(
              rimY >= voxelTop + 0.25,
              `${tc.name}: concrete rim clipped by stepped voxel (${ix},${iz}) at (${px.toFixed(2)},${pz.toFixed(2)}): rimY=${rimY.toFixed(3)} < voxelTop=${voxelTop.toFixed(3)} + 0.25`,
            )
          }
        }
      }
    }
    assert.ok(checkedSoil > 20 && checkedRim > 20, `${tc.name}: verified both soil pan and rim cells`)

    // Verify all 4 outer concrete rim corners clear the sidewalk beneath them AND their retaining skirts reach below the lowest step.
    for (const [lx, lz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const dx = (lx * cosA - lz * sinA) * wellHalf
      const dz = (lx * sinA + lz * cosA) * wellHalf
      const wx = stemX + dx, wz = stemZ + dz
      const ix = Math.floor(wx), iz = Math.floor(wz)
      const slopeLift = dx * qSx + dz * qSz + wellLift
      const rimY = baseY + rimTopY + slopeLift
      const skirtY = baseY + skirtMinY + slopeLift
      const highestStep = kerbAt(ix, iz) === 1 ? Math.max(surfaceAt(ix, iz), groundAt(ix, iz) + 2) : surfaceAt(ix, iz)
      const lowestNeighbor = Math.min(
        surfaceAt(ix, iz),
        groundAt(ix, iz) + 1, // adjacent road / dropped kerb floor
        groundAt(ix + 1, iz) + 1,
        groundAt(ix, iz + 1) + 1,
      )
      assert.ok(
        rimY >= highestStep + 0.25,
        `${tc.name}: corner (${lx},${lz}) rim clipped: rimY=${rimY.toFixed(3)} < ${highestStep.toFixed(3)} + 0.25`,
      )
      assert.ok(
        skirtY <= lowestNeighbor - 1.5,
        `${tc.name}: corner (${lx},${lz}) retaining skirt floats: skirtY=${skirtY.toFixed(3)} > lowestNeighbor-1.5=${(lowestNeighbor - 1.5).toFixed(3)}`,
      )
      assert.ok(
        rimY <= highestStep + 2.4,
        `${tc.name}: corner (${lx},${lz}) over-lifted unrealistically high: rimY=${rimY.toFixed(3)} vs step=${highestStep.toFixed(3)}`,
      )
    }
  }
})

test('applyEdit deduplicates repeated Edit objects per tile and matches per-cell editLeaf (#2855)', () => {
  const s = fixture(words(hedge(1, 240, 240, 0), record(2, 260, 250)))
  const sRef = fixture(words(hedge(1, 240, 240, 0), record(2, 260, 250)))
  const blast = ball(240, 102, 240, 25, 0)
  let editLeafCalls = 0
  const orig = s.editLeaf.bind(s)
  s.editLeaf = (...args) => { editLeafCalls++; return orig(...args) }

  const log = { done: () => 1, editCount: 0, editsSince: () => [] }
  s.followEdits(log)
  s.applyEdit(blast)
  const firstCalls = editLeafCalls
  assert.ok(firstCalls > 0, 'blast edit must reach overlapping lobe clumps')
  s.followEdits({ done: () => 1, editCount: 1, editsSince: () => [blast] })
  assert.equal(editLeafCalls, firstCalls, 'followEdits must skip an Edit object already applied via applyEdit')

  // Compare resulting tear mask against brute-force cell-by-cell editLeaf over the blast sphere.
  const rad = Math.max(1, Math.floor((25 * 20) / 16))
  for (let dy = -rad; dy <= rad; dy++) {
    for (let dz = -rad; dz <= rad; dz++) {
      for (let dx = -rad; dx <= rad; dx++) {
        if (dx * dx + dy * dy + dz * dz <= rad * rad) sRef.editLeaf(240 + dx, 102 + dy, 240 + dz, true)
      }
    }
  }
  s.pack(); sRef.pack()
  assert.equal(
    s.uints[ids(s).indexOf(1) * INSTANCE_WORDS + 7],
    sRef.uints[ids(sRef).indexOf(1) * INSTANCE_WORDS + 7],
    'clump-driven applyEdit blast tear mask must match brute-force editLeaf',
  )

  // Blast outside the tile's union tree AABB exits before touching editLeaf (#2855).
  const callsBeforeFar = editLeafCalls
  s.applyEdit(ball(240, 260, 240, 12, 0))
  assert.equal(editLeafCalls, callsBeforeFar, 'out-of-union-AABB edit must exit early without invoking editLeaf')
})

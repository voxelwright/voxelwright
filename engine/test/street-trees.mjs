import assert from 'node:assert/strict'
import test from 'node:test'
import { collapseMeshByMask, lobeMesh, palmMesh, VERTEX_WORDS } from '../page/street-tree-mesh.ts'
import { StreetTrees, treeWire, TREE_STRIDE, TREE_TILE, INSTANCE_WORDS } from '../page/street-trees.ts'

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
      assert.equal(trees.uints.byteLength, maxInstances * 48)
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

// CPU memory proof for #2580. Supply a district and city ARC1 to measure
// surveyed data. Without arguments, build 1,005 synthetic wings.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { receiveMessageOnPort } from 'node:worker_threads'
import { createWorkers } from '../page/bay/workers.ts'
import { encodeHouses, give, readHouses } from '../sf/houses.mjs'
import { houseCacheBudget, houseStats } from '../page/whole-houses.ts'
import { placeRulesBin } from '../sf/place-rules.mjs'

const [district, traits] = process.argv.slice(2)
assert.equal(Boolean(district), Boolean(traits), 'supply both <district.json> and <city.arc1>')
const rows = district ? readHouses(district) : Array.from({ length: 67 }, (_, i) => {
  const x = (i % 10) * 220, z = Math.floor(i / 10) * 250
  return {
    id: 'wing-' + i, replaces: [x, z, x + 180, z + 210], corner: [x, z], toward: [x + 180, z], depth: 210,
    style: 'Edwardian', trade: 'grocery', seed: 1909 + i, floors: 3, streets: ['front', 'left'], foot: 500,
    ground: Object.fromEntries(['front', 'left', 'right', 'back'].map(side => [side, Array(9).fill(0)])),
    bays: [{ side: 'front', shape: 'square', at: 90, w: 36, out: 12 }],
  }
})
assert(Array.isArray(rows) && rows.length > 0)
const houses = encodeHouses(Array.from({ length: 15 }, (_, i) => rows.map(r => {
  const dx = i * 3200
  return {
    ...r, id: r.id + '-' + i,
    replaces: r.replaces.map((v, j) => j % 2 ? v : v + dx),
    corner: [r.corner[0] + dx, r.corner[1]],
    toward: [r.toward[0] + dx, r.toward[1]],
  }
})).flat())
const arc = traits ? readFileSync(traits) : Buffer.alloc(0)
if (traits) assert.equal(arc.toString('ascii', 0, 4), 'ARC1')
const wire = Buffer.concat([placeRulesBin(), arc, houses])
const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const count = houses.readUInt32LE(4)
if (!district) assert.equal(count, 1005)
// Exercise the actual page registration and termination paths. The browser
// hands each worker a MessagePort, including budget changes queued before boot.
let mainBudget
const ports = []
const pool = createWorkers({ DEVICE: 'desktop', HOLD: { keep: [] } }, {}, {}, {
  mainPackReleaseGuard: { beginHandoff() {}, endHandoff() {} }, movers: new Set(),
}, { tileCache: {} }, [{ bay_house_cache_budget(bytes) { mainBudget = bytes } }], { module })
const workers = Array.from({ length: 15 }, () => pool.share({
  postMessage({ tiles }) { if (tiles) ports.push(tiles) }, terminate() {},
}))
try {
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ports.length, 15)
  assert.equal(mainBudget, 12 << 20)
  for (const port of ports) {
    let message, budget
    while ((message = receiveMessageOnPort(port))) budget = message.message.houseBudget
    assert.equal(budget, mainBudget)
  }
  workers.pop().terminate()
  assert.equal(mainBudget, Math.floor((192 << 20) / 15))
  assert.equal(receiveMessageOnPort(ports[0]).message.houseBudget, mainBudget)
} finally {
  for (const worker of workers) worker.terminate()
  for (const port of ports) port.close()
}
assert.equal(mainBudget, 192 << 20)

for (const [device, workers] of [['phone', 4], ['phone', 5], ['desktop', 15]]) {
  const n = workers + 1, budget = houseCacheBudget(device, n)
  assert.equal(budget, Math.floor(((device === 'phone' ? 144 : 192) << 20) / n))
  const cores = []
  let linear = 0, resident = 0, evictions = 0, recent = 0
  for (let i = 0; i < n; i++) {
    const c = new WebAssembly.Instance(module, {}).exports
    cores.push(c)
    c.bay_begin()
    c.bay_house_cache_budget(budget)
    give(c, wire, c.world_rules_load, 'rules')
    const ids = Array.from({ length: count }, (_, j) => c.whole_house((j + i * rows.length) % count, 0))
    assert(ids.every(Number.isFinite))
    assert.equal(houseStats(c).builds, 0, 'metadata does not construct houses')
    for (const id of ids) c.hero_lamp(id, 0, 0)
    const stats = houseStats(c)
    assert.equal(stats.builds, count)
    assert(stats.residentBytes <= budget && stats.residentHouses > 0)
    assert.equal(stats.residentHouses + stats.evictions, count)
    if (count === 1005) assert(stats.evictions > 0)
    for (const id of ids.slice(-Math.min(32, stats.residentHouses))) c.hero_lamp(id, 0, 0)
    assert.equal(houseStats(c).builds, count, 'revisiting nearby houses is warm')
    resident += stats.residentBytes
    evictions += stats.evictions
    recent += houseStats(c).recentEvictionRebuilds
    linear += c.memory.buffer.byteLength
  }
  assert.equal(recent, 0)
  console.log({ device, workers, cores: cores.length, wings: count, budget, resident, evictions, recent, linear, withPackedArc: linear + n * arc.length })
}

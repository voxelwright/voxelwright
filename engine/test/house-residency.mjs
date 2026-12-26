// Optional CPU memory proof for #2580. Give a dense JSON district and city ARC1.
// Replay 15 translated copies to overflow the 24 MiB LRU on every instance.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { encodeHouses, give, readHouses } from '../sf/houses.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

const [district, traits] = process.argv.slice(2)
assert(district && traits, 'node engine/test/house-residency.mjs <district.json> <city.arc1>')
const rows = readHouses(district)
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
const arc = readFileSync(traits)
assert.equal(arc.toString('ascii', 0, 4), 'ARC1')
const wire = Buffer.concat([placeRulesBin(), arc, houses])
const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const cores = [], count = houses.readUInt32LE(4)
for (let i = 0; i < 10; i++) {
  const c = new WebAssembly.Instance(module, {}).exports
  cores.push(c)
  c.bay_begin()
  const base = c.core_mem_stat(15)
  give(c, wire, c.world_rules_load, 'rules')
  const cold = c.core_mem_stat(15)
  const ids = Array.from({ length: count }, (_, j) => c.whole_house(j, 0))
  assert(ids.every(Number.isFinite))
  assert.equal(c.core_mem_stat(15), cold, 'metadata does not construct houses')
  for (let j = 0; j < count; j++) c.hero_lamp(ids[(j + i * rows.length) % count], 0, 0)
  const warm = c.core_mem_stat(15)
  // Stat 15 includes registry tables and fitting IDs outside the geometry cap.
  assert(warm > cold && warm - cold < 25 * 1024 * 1024)
  console.log({ instance: i, count, cold: cold - base, warm: warm - base, linear: c.memory.buffer.byteLength })
}
// Page, mover, paged writer and two or six sector workers. A remote server
// is a separate process. Also budget one retained packed copy per instance.
for (const n of [5, 6, 9, 10]) {
  const linear = cores.slice(0, n).reduce((bytes, c) => bytes + c.memory.buffer.byteLength, 0)
  console.log({ cores: n, linear, withPackedArc: linear + n * arc.length })
}

// #1826. Exercise the pinned survey through both the direct reader and the page's tile cook.
// Run after building the release core and a private SF build, passing --dist <build>.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const { values: { dist } } = parseArgs({ options: { dist: { type: 'string' } } })
assert.ok(dist, 'supply --dist <current SF build>')
const pin = JSON.parse(readFileSync(new URL('./pilot/current.json', import.meta.url)))
const { release } = JSON.parse(readFileSync(join(dist, 'sf/current.json')))
assert.equal(release, pin.release, 'use a fresh build of the pinned release')
const core = await WebAssembly.compile(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const root = join(dist, 'sf/releases', release)
const graph = JSON.parse(readFileSync(join(root, 'graph/552.7_4179.5.json')))
const tiles = ['211_278', '213_277', '213_278', '214_279']
const ROAD = 0, PAVEMENT = 1, GRASS = 2, YARD = 6
const errors = []
let probes = 0
for (const cooked of [false, true]) {
  const api = (await WebAssembly.instantiate(core)).exports
  const give = bytes => {
    const ptr = api.bay_room(bytes.length)
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  }
  api.bay_begin()
  api.bay_style(1)
  api.bay_roofs(1)
  for (const [file, load] of [['kerbs', api.bay_kerbs], ['bridges', api.bay_bridges]]) {
    give(readFileSync(join(dist, 'bay', file + '.bin')))
    assert.ok(load() >= 0, file)
  }
  for (const [index, key] of tiles.entries()) {
    give(readFileSync(join(root, 'tiles/0', key + '.bay')))
    if (cooked) {
      const size = api.bay_cook(1)
      assert.ok(size > 0, key)
      give(new Uint8Array(api.memory.buffer, api.bay_cooked(), size).slice())
    }
    assert.equal(api.bay_load(), index + 1, key)
  }
  function probe(x, z) {
    const ptr = api.bay_street_probe(x, z)
    return new Int32Array(api.memory.buffer, ptr, 8)
  }
  function check(x, z, label, test) {
    probes++
    const [, drawn, ground, tag, high, trunk] = probe(x, z)
    if (drawn < 0 || !test(drawn & 7, tag, high - ground, trunk)) {
      errors.push({ cooked, label, x, z, drawn, ground, tag, high, trunk })
    }
  }
  // The two thin Channel sections and the isolated structures on either side
  // of Nelson Rising Lane have ground returns throughout their old outlines.
  for (const [x, z] of [
    [527638, 696426], [527732, 696352], [532623, 695517], [532706, 695479],
    [533584, 696698], [533745, 696662], [533976, 696707], [534146, 696800],
  ]) {
    const solid = api.world_kind(x, api.ground_at(x, z) + 25, z)
    check(x, z, 'cleared footprint', (_, tag, rise) => tag === 0 && rise === 0 && solid === 0)
  }
  // The low building behind the Channel pair and the larger one beyond it
  // have continuous roof returns at 4.2 and 8 m respectively.
  for (const [x, z, height] of [[527700, 696274, 42], [527866, 695994, 80]]) {
    check(x, z, 'measured roof', (_, tag, rise) => tag === 1 && Math.abs(rise - height) <= 5)
  }
  for (const [x, z] of [[527709, 696382], [533605, 694602], [532617, 695449], [536397, 698936], [536774, 699906]]) {
    check(x, z, 'open parcel or walk', (surface, tag) => (surface === YARD || surface === PAVEMENT) && tag === 0)
  }
  // Two mapped parking aisles and Nelson Rising Lane.
  for (const [x, z] of [[533700, 695035], [533001, 696190], [533001, 695917]]) {
    check(x, z, 'asphalt', (surface, tag) => surface === ROAD && tag === 0)
  }
  check(536582, 699667, 'tree beyond the loop', (surface, _, __, trunk) => surface === GRASS && trunk)
  // Follow 4th and 16th through the junction and around the service loop.
  // The mapped axis may be off-centre. Require a continuous 3 m of asphalt
  // across it every half metre, stopping where the drivable way ends.
  const road = (x, z) => (probe(x, z)[1] & 7) === ROAD
  for (const way of ['620728097', '396960685', '352690314']) {
    const edges = graph.roads.filter(r => r.id.startsWith(way + '/'))
    assert.ok(edges.length, 'missing street ' + way)
    for (const { line: [[x0, z0], [x1, z1]] } of edges) {
      const dx = x1 - x0, dz = z1 - z0
      const length = Math.hypot(dx, dz), steps = Math.ceil(length / 5)
      assert.ok(steps > 0, 'degenerate street edge ' + way)
      for (let j = 0; j <= steps; j++) {
        const x = Math.round(x0 + dx * j / steps), z = Math.round(z0 + dz * j / steps)
        let span = 0
        if (road(x, z)) {
          span = 1
          for (const sign of [-1, 1]) {
            for (let i = 1; span < 30; i++) {
              if (!road(x + Math.round(i * sign * dz / length), z - Math.round(i * sign * dx / length))) break
              span++
            }
          }
        }
        probes++
        if (span < 30) errors.push({ cooked, way, x, z, span })
      }
    }
  }
}
assert.deepEqual(errors, [], 'Mission Bay coverage')
console.log(`Mission Bay: ${probes} probes passed across raw and cooked tiles, release ${release.slice(0, 12)}`)

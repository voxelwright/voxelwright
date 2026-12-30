// #1826. Exercise the pinned survey through both the direct reader and the page's tile cook.
// Run after building the release core and a private SF build, passing --dist <build>.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ground } from '../ground.mjs'
import { withHouses } from '../page/building-inputs.ts'
import type { CoreFullExports } from '../page/core-abi.d.ts'
import { placeRulesBin, rulesFile, type ReleaseManifest, type ReleasePointer } from './place-rules.ts'
import type { StreetGraph } from './road-surface.ts'
import type { CoreFile } from './shapes.ts'

const { values: { dist } } = parseArgs({ options: { dist: { type: 'string' } } })
assert.ok(dist, 'supply --dist <current SF build>')
// (JSON.parse reads the bytes as text by itself, here and below.)
const pin: ReleasePointer = JSON.parse(readFileSync(new URL('./pilot/current.json', import.meta.url)) as Buffer & string)
const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')) as Buffer & string)
const { release, rulesSha256 } = pointer
assert.equal(release, pin.release, 'use a fresh build of the pinned release')
const core = await WebAssembly.compile(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const root = join(dist, 'sf/releases', release)
const graph: StreetGraph = JSON.parse(readFileSync(join(root, 'graph/552.7_4179.5.json')) as Buffer & string)
const tiles = ['211_278', '214_279', '212_277', '213_277', '212_278', '213_278']
const rules = readFileSync(join(dist, 'bay', rulesFile(pointer)))
assert.equal(createHash('sha256').update(rules).digest('hex'), rulesSha256)
assert.ok(readFileSync(join(dist, 'sf/index.html'), 'utf8').includes(rulesSha256!), 'shell pins the pack')
const legacy = readFileSync(join(dist, 'bay/rules.bin'))
assert.deepEqual(legacy, Buffer.from(placeRulesBin()), 'a previously cached shell can read the original rules')
const inventory: ReleaseManifest = JSON.parse(readFileSync(join(root, 'manifest.json')) as Buffer & string), listed = inventory.levels[0].tiles
// A server holds the release's generated buildings behind the place's rules (#2844).
const houses = inventory.houses && readFileSync(join(root, inventory.houses.path))
const held = (rules: Buffer) => (houses ? Buffer.from(withHouses(rules, houses).buffer) : rules)
// A staged release names no rules: the server makes them, and they are the build's.
const staged = mkdtempSync(join(tmpdir(), 'mission-bay-staged-'))
try {
  writeFileSync(join(staged, 'current.json'), JSON.stringify(pin))
  symlinkSync(resolve(dist, 'sf/releases'), join(staged, 'releases'))
  assert.ok(held(rules).equals((await ground(staged + '/')).rules), 'the SF build and the server fallback must agree on place rules')
} finally {
  rmSync(staged, { recursive: true, force: true })
}
// Upgrade on one host with a warm server cache, without changing the city pin.
const cache = mkdtempSync(join(tmpdir(), 'mission-bay-rules-'))
const originalFetch = globalThis.fetch
try {
  const url = 'https://city.example.invalid/sf/current.json'
  // The host serves the build, but for what is set here (`null`: it lacks that file).
  const assets = new Map<string, string | NonSharedBuffer | null>([['/sf/current.json', JSON.stringify(pin)], ['/bay/rules.bin', legacy]])
  globalThis.fetch = async input => {
    const at = new URL(input as string | URL /* ground.mjs asks by address, never with a Request */).pathname, file = join(dist, at)
    const bytes = assets.has(at) ? assets.get(at) : existsSync(file) ? readFileSync(file) : null
    return bytes ? new Response(bytes) : new Response(null, { status: 404 })
  }
  assert.ok(held(legacy).equals((await ground(url, { cache })).rules))
  assets.set('/sf/current.json', JSON.stringify(pointer))
  const path = '/bay/' + rulesFile(pointer)
  assets.set(path, legacy)
  await assert.rejects(ground(url, { cache }), /is not the one .* lists/)
  assets.set(path, rules)
  assert.ok(held(rules).equals((await ground(url, { cache })).rules))
  assets.set(path, null)
  assert.ok(held(rules).equals((await ground(url, { cache })).rules), 'kept from before')
} finally {
  globalThis.fetch = originalFetch
  rmSync(cache, { recursive: true, force: true })
}
// A changed or missing neighbour invalidates the whole cross-tile decision.
for (const key of ['212_277', '213_277']) {
  const changed = { ...listed, [key]: { sha256: '0'.repeat(64) } }
  assert.deepEqual(placeRulesBin(changed), placeRulesBin({ '213_278': listed['213_278'] }))
}
assert.deepEqual(placeRulesBin({ '213_278': {} }), placeRulesBin({}), 'missing survey for the small outlines')
const ROAD = 0, PAVEMENT = 1, GRASS = 2, YARD = 6
/** What the core says of a column (`bay_street_probe`), or of the asphalt across a way, where it is not as surveyed. */
interface Fault { cooked: boolean; x: number; z: number; label?: string; drawn?: number; ground?: number; tag?: number; high?: number; trunk?: number; way?: string; span?: number }
/** Whether a column is right: its surface, its tag, how far it rises over the ground, and a tree's trunk where it has one. */
type ColumnTest = (surface: number, tag: number, rise: number, trunk: number) => unknown
const errors: Fault[] = []
let probes = 0
for (const cooked of [false, true]) {
  const api = (await WebAssembly.instantiate(core)).exports as unknown as CoreFullExports /* what core.wasm exports when it is built with every feature, as `npm run core` does */
  const give = (bytes: Uint8Array) => {
    const ptr = api.bay_room(bytes.length)
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  }
  api.bay_begin()
  api.bay_roofs(1)
  for (const [file, load] of [['kerbs', api.bay_kerbs], ['bridges', api.bay_bridges]] satisfies CoreFile[]) {
    give(readFileSync(join(dist, 'bay', file + '.bin')))
    assert.ok(load() >= 0, file)
  }
  function tile(key: string) {
    const bytes = readFileSync(join(root, 'tiles/0', key + '.bay'))
    if (!cooked) return bytes
    give(bytes)
    const size = api.bay_cook(1)
    assert.ok(size > 0, key)
    return new Uint8Array(api.memory.buffer, api.bay_cooked(), size).slice()
  }
  // The page cooks in a worker without the place rules, then distributes
  // the same bytes to cores that already hold those rules.
  const packs = new Map(tiles.map(key => [key, tile(key)]))
  give(rules)
  assert.ok(api.world_rules_load() >= 0)
  let count = 0
  function load(key: string) {
    give(packs.get(key)!)
    assert.equal(api.bay_load(), ++count, key)
  }
  function probe(x: number, z: number) {
    const ptr = api.bay_street_probe(x, z)
    return new Int32Array(api.memory.buffer, ptr, 8)
  }
  function check(x: number, z: number, label: string, test: ColumnTest) {
    probes++
    const [, drawn, ground, tag, high, trunk] = probe(x, z)
    if (drawn < 0 || !test(drawn & 7, tag, high - ground, trunk)) {
      errors.push({ cooked, label, x, z, drawn, ground, tag, high, trunk })
    }
  }
  function open(x: number, z: number) {
    const solid = api.world_kind(x, api.ground_at(x, z) + 25, z)
    check(x, z, 'cleared footprint', (_, tag, rise) => tag === 0 && rise === 0 && solid === 0)
  }
  // Check the whole rotated outline at the half-metre survey centres.
  const ring = [[532330, 694288], [532754, 693860], [533029, 694127], [532605, 694556]]
  function sweep() {
    let count = 0
    for (let z = 693862; z < 694556; z += 5) {
      for (let x = 532332; x < 533029; x += 5) {
        if (ring.every(([ax, az], i) => {
          const [bx, bz] = ring[(i + 1) % ring.length]
          return (x + 0.5 - ax) * (bz - az) <= (z + 0.5 - az) * (bx - ax)
        })) {
          open(x, z)
          count++
        }
      }
    }
    assert.equal(count, 9249)
  }
  function side(west: boolean) {
    for (const x of west ? [532450, 532499] : [532500, 532700]) open(x, 694200)
    check(west ? 532490 : 532510, 692512, 'low roof across seam', (_, tag, rise) => tag === 1 && rise === 76)
    check(west ? 532499 : 532500, 696760, 'high roof across seam', (_, tag, rise) => tag === 1 && rise === (west ? 274 : 273))
  }
  // Hold each side alone and together. Reuse the same cooked bytes on reload.
  for (const [first, second] of [[212, 213], [213, 212]]) {
    for (const row of [277, 278]) load(first + '_' + row)
    side(first === 212)
    for (const row of [277, 278]) load(second + '_' + row)
    side(true)
    side(false)
    sweep()
    if (first === 212) {
      for (const col of [212, 213]) {
        for (const row of [277, 278]) assert.equal(api.bay_drop(col * 2500, row * 2500, 10), --count)
        if (col === 212) side(false)
      }
    }
  }
  load('211_278')
  load('214_279')
  // The two thin Channel sections and the isolated structures on either side
  // of Nelson Rising Lane have ground returns throughout their old outlines.
  for (const [x, z] of [
    [527638, 696426], [527732, 696352], [532623, 695517], [532706, 695479],
    [533584, 696698], [533745, 696662], [533976, 696707], [534146, 696800],
    [534019, 696666], [534033, 696665], [533933, 696798], [533952, 696814], [533967, 696822],
  ]) open(x, z)
  check(533977, 696862, 'tree beside the small outline', (_, tag, rise, trunk) => tag === 4 && trunk && rise === 99)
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
  const road = (x: number, z: number) => (probe(x, z)[1] & 7) === ROAD
  for (const way of ['620728097', '396960685', '352690314']) {
    const edges = graph.roads.filter((r) => r.id.startsWith(way + '/'))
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
assert.deepEqual(errors.slice(0, 10), [], `Mission Bay coverage, ${errors.length} failed probes`)
console.log(`Mission Bay: ${probes} probes passed across raw and cooked tiles, release ${release.slice(0, 12)}`)

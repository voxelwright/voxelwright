import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LANE, SLAB_MIN, countSlabs, groundSegments, laneOffsets, segmentKey } from '../check-deck-slabs.mjs'

// A five-lane ground motorway 300 m long along +x at z = 1000 (cells), listed by two squares' graphs, once each way round.
const road = (id, line) => ({ id, highway: 'motorway', bridge: 'no', tunnel: 'no', layer: 0, lanes: 5, name: 'test', line })
const graphs = [
  { roads: [road('77/100/2000', [[0, 1000], [3000, 1000]])] },
  { roads: [road('77/2000/100', [[3000, 1000], [0, 1000]])] },
]

test('lane offsets sit at each lane centre, so a five-lane carriageway is read out to ±7 m', () => {
  assert.deepEqual(laneOffsets(5), [-2 * LANE, -LANE, 0, LANE, 2 * LANE])
  assert.equal(2 * LANE, 70)
  assert.deepEqual(laneOffsets(1), [0])
  assert.deepEqual(laneOffsets(undefined), [0])
})

test('a segment is one key whichever way round, with node ids compared as numbers', () => {
  assert.equal(segmentKey('77/100/2000'), segmentKey('77/2000/100'))
  assert.equal(segmentKey('77/9/10'), '77/9/10')
  const { segs } = groundSegments(graphs)
  assert.equal(segs.size, 1)
})

test('a deck 40 cm over only the outer lane fails the tile', () => {
  const { segs, landings } = groundSegments(graphs)
  // Deck across the outer lane on one side only: 55..90 cells from the centreline (the old probe stopped at 35.75).
  const probe = (x, z) => ({ ground: 100, decks: z - 1000 >= 55 && z - 1000 <= 90 ? [104] : [] })
  const { samples, tiles } = countSlabs(segs, landings, probe)
  assert.equal(samples, 301 * 5, 'each 1 m station is read once per lane, the second listing adds nothing')
  const slabs = tiles.reduce((n, t) => n + t.slabs, 0)
  assert.equal(slabs, 301)
  assert.ok(slabs >= SLAB_MIN)
  assert.equal(tiles[0].worst.off, 2 * LANE)
})

test('a deck clear of every lane centre is no slab', () => {
  const { segs, landings } = groundSegments(graphs)
  const probe = (x, z) => ({ ground: 100, decks: z - 1000 > 90 ? [104] : [] })
  const { tiles } = countSlabs(segs, landings, probe)
  assert.equal(tiles.reduce((n, t) => n + t.slabs, 0), 0)
})

const bridge = (id, line) => ({ ...road(id, line), bridge: 'yes', layer: 1 })
const shortRoad = road('77/100/200', [[0, 1000], [100, 1000]])
const slab = () => ({ ground: 100, decks: [104] })

test('an unrelated bridge end beside a 10 m road cannot hide all 55 slab samples', () => {
  const other = bridge('88/300/400', [[50, 1010], [50, 1500]])
  const { segs, landings } = groundSegments([{ roads: [shortRoad, other] }])
  const { samples, tiles } = countSlabs(segs, landings, slab)
  assert.equal(samples, 55)
  assert.equal(tiles[0].slabs, 55)
})

test('a shared interior bridge node is not a landing', () => {
  const first = bridge('88/300/100', [[0, 500], [0, 1000]])
  const next = bridge('88/100/400', [[0, 1000], [0, 1500]])
  const { segs, landings } = groundSegments([{ roads: [shortRoad, first] }, { roads: [next] }])
  assert.equal(countSlabs(segs, landings, slab).samples, 55)
})

test('a real bridge end exempts the first 6 m of the connected way across short segments and duplicate graphs', () => {
  const end = bridge('88/300/100', [[-500, 1000], [0, 1000]])
  const reversed = bridge('88/100/300', [...end.line].reverse())
  const approach = [road('77/100/150', [[0, 1000], [30, 1000]]), road('77/150/200', [[30, 1000], [100, 1000]])]
  const { segs, landings } = groundSegments([{ roads: [end, ...approach] }, { roads: [reversed] }])
  assert.equal(countSlabs(segs, landings, slab).samples, 25)
})

// Exercise the CLI without a local city build. The core accepts fixture files and reports flat ground with no decks.
function runDetector(t, tiles, roads = [shortRoad]) {
  const dist = mkdtempSync(join(tmpdir(), 'deck-slabs-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  const release = join(dist, 'sf/releases/test')
  for (const dir of [join(dist, 'bay'), join(release, 'graph'), join(release, 'tiles/0')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(dist, 'sf/current.json'), JSON.stringify({ release: 'test' }))
  writeFileSync(join(release, 'graph/test.json'), JSON.stringify({ roads }))
  for (const file of ['core.wasm', 'bay/bridges.bin', 'bay/kerbs.bin']) writeFileSync(join(dist, file), Buffer.alloc(64))
  for (const tile of ['0_0', '1_0']) writeFileSync(join(release, 'tiles/0', tile + '.bay'), Buffer.alloc(64))
  const core = join(dist, 'stub.mjs')
  writeFileSync(core, `WebAssembly.instantiate = async () => ({ instance: { exports: {
    memory: { buffer: new ArrayBuffer(64) }, bay_room: () => 0, bay_begin() {},
    bay_kerbs: () => 1, bay_bridges: () => 1, bay_load: () => 1, surface4_at: () => 0, bay_bridge_y: () => -1e9,
  } } })`)
  const script = fileURLToPath(new URL('../check-deck-slabs.mjs', import.meta.url))
  return spawnSync(process.execPath, [
    '--import', core, script, '--dist', dist, '--core', join(dist, 'core.wasm'),
    ...[tiles].flat().filter((value) => value !== undefined).flatMap((value) => ['--tiles', value]),
  ], { encoding: 'utf8' })
}

test('the CLI passes a covered tile', (t) => {
  const result = runDetector(t, '0_0')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /55 lane samples/)
})

for (const [tiles, error] of [
  ['0/208_291', /invalid.*0\/208_291/i],
  ['', /invalid.*tiles/i],
  ['0_0,', /invalid.*tiles/i],
  ['0_0,2_0', /missing.*2_0/i],
  [['2_0', '0_0'], /missing.*2_0/i],
  ['1_0', /no lane samples.*1_0/i],
  ['0_0,1_0', /no lane samples.*1_0/i],
  [undefined, /no lane samples/i],
]) {
  test(`the CLI rejects ${tiles === undefined ? 'empty city coverage' : '--tiles ' + JSON.stringify(tiles)}`, (t) => {
    const result = runDetector(t, tiles, tiles === undefined ? [] : [shortRoad])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, error)
    assert.doesNotMatch(result.stdout, /pass:/)
  })
}

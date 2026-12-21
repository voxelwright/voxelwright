import assert from 'node:assert/strict'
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

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bridgesSurvey, clippedSpans } from '../bridges.mjs'

test('0/208_291 span 217 keeps its right edge at the five-lane nominal width beside span 218', () => {
  // The two centrelines are about 13 m apart. Even without ground graphs, the three
  // lanes of span 218 leave less than the 11.6 m minimum on this side of span 217.
  const { spans } = bridgesSurvey(undefined, null)
  const deck = spans[217]
  assert.equal(deck.wid, '1343758310')
  assert.equal(spans[218].wid, '28326948')
  assert.equal(deck.v.length, 8)
  for (const [i, vertex] of deck.v.entries()) {
    assert.equal(vertex[4], 116, `span 217 vertex ${i} right half-width ${vertex[4] / 10} m, expected 11.6 m`)
    assert.equal(vertex[3], 116)
  }
})

// Synthetic two-lane deck along +x, 10 m on either side. Its nominal half-width is 6 m.
const deckAt = (wid, z) => ({
  wid, hw: 'motorway', layer: 1, flags: 2 << 6,
  v: [[0, z, 400, 100, 100, 3], [500, z, 420, 100, 100, 4]],
})

test('only a different motorway way at the same layer clips the facing side', () => {
  const deck = deckAt('1', 0)
  const spans = [
    deck, deckAt('1', 30), { ...deckAt('2', 40), layer: 2 }, { ...deckAt('3', 50), hw: 'primary' },
    { ...deckAt('4', -135), flags: 3 << 6 },
  ]
  // 135 cells minus three half-lanes (52.5), rounded inward.
  assert.deepEqual(clippedSpans({ spans }).spans[0].v, [[0, 0, 400, 100, 82, 3], [500, 0, 420, 100, 82, 4]])
  assert.deepEqual(deck, deckAt('1', 0))
})

test('ground graphs count both directions once and exclude crossings, tunnels and raised roads', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-widths-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const road = { highway: 'motorway_link', lanes: 1, line: [[-100, 105], [600, 105]] }
  const near = { ...road, line: [[-100, -40], [600, -40]] }
  const roads = [
    { ...road, id: '2/a/b' }, { ...road, id: '2/b/a', line: road.line.toReversed() },
    { ...near, id: '3/a/b', tunnel: 'yes' }, { ...near, id: '4/a/b', bridge: 'yes' },
    { ...near, id: '5/a/b', layer: '1' }, { ...near, id: '6/a/b', highway: 'primary' },
    { ...near, id: '7/a/b', line: [[0, -200], [0, -40], [0, 200]] },
  ]
  for (const name of ['a.json', 'b.json']) writeFileSync(join(dir, name), JSON.stringify({ roads }))
  const deck = deckAt('1', 0)
  deck.v[1][3] = 55 // An already narrow edge must never grow.
  const clipped = clippedSpans({ spans: [deck] }, dir).spans[0]
  assert.deepEqual(clipped.v, [[0, 0, 400, 70, 100, 3], [500, 0, 420, 55, 100, 4]])
})

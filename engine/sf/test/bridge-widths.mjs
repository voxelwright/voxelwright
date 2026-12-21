import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bridgesSurvey, clippedSpans } from '../bridges.mjs'

const PINNED_GRAPHS = join(
  homedir(),
  '.village/engine/bay/450-city-paint/sf/releases/065c6c6321054da7c1d9056f124a6c3cb4474ea2e1be8c83754dfa5a1b80eccc/graph',
)

// Minimal 2×2 BAY1 tile with uniform bare-earth ground elevation (in 10 cm cells).
function writeGroundTile(tilesDir, tx, tz, groundCells) {
  mkdirSync(tilesDir, { recursive: true })
  const buf = Buffer.alloc(64 + 4 * 2)
  buf.writeInt32LE(0x31594142, 0) // 'BAY1'
  buf.writeInt32LE(2500, 16) // gstep
  buf.writeInt32LE(2, 20) // gw
  buf.writeInt32LE(tx * 2500, 24) // gx0
  buf.writeInt32LE(tz * 2500, 28) // gz0
  for (let i = 0; i < 4; i++) buf.writeInt16LE(groundCells, 64 + i * 2)
  writeFileSync(join(tilesDir, `${tx}_${tz}.bay`), buf)
}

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

test('stacked elevated decks keep their width over ground motorways on the pinned graphs', { skip: !existsSync(PINNED_GRAPHS) }, () => {
  const { spans } = bridgesSurvey(undefined, PINNED_GRAPHS)
  const byWid = (wid) => spans.find((s) => String(s.wid) === wid)

  // Way 1343738800 sits ~25 m above ground way 50690291 at vertex 0.
  const upper = byWid('1343738800')
  assert.equal(upper.v[0][4], 152, `way 1343738800 vertex 0 right half ${upper.v[0][4] / 10} m, expected 15.2 m`)
  for (const [i, v] of upper.v.entries()) {
    assert.equal(v[4], 152, `way 1343738800 vertex ${i} right half ${v[4] / 10} m, expected 15.2 m`)
  }

  // Way 202485364 sits ~8.5 m above parallel ground motorways at vertex 0.
  const deck202 = byWid('202485364')
  assert.equal(deck202.v[0][4], 138, `way 202485364 vertex 0 right half ${deck202.v[0][4] / 10} m, expected 13.8 m`)

  // Way 839972873 sits ~7 m above parallel ground motorway at vertex 23.
  const ramp839 = byWid('839972873')
  assert.equal(ramp839.v[23][4], 82, `way 839972873 vertex 23 right half ${ramp839.v[23][4] / 10} m, expected 8.2 m`)

  // Span 217 still clips to its five-lane nominal width with the ground graphs present.
  const span217 = spans[217]
  assert.equal(span217.wid, '1343758310')
  for (const [i, v] of span217.v.entries()) {
    assert.equal(v[4], 116, `span 217 vertex ${i} right half ${v[4] / 10} m, expected 11.6 m`)
  }
})

// Synthetic two-lane deck along +x, 10 m on either side. Its nominal half-width is 6 m.
const deckAt = (wid, z, y4 = 400) => ({
  wid, hw: 'motorway', layer: 1, flags: 2 << 6,
  v: [[0, z, y4, 100, 100, 3], [500, z, y4 + 20, 100, 100, 4]],
})

test('only a different motorway way at the same layer and comparable height clips the facing side', () => {
  const deck = deckAt('1', 0)
  const spans = [
    deck, deckAt('1', 30), { ...deckAt('2', 40), layer: 2 }, { ...deckAt('3', 50), hw: 'primary' },
    { ...deckAt('5', 60, 800), layer: 1 }, // Same layer, 10 m higher: must not clip.
    { ...deckAt('4', -135), flags: 3 << 6 },
  ]
  // 135 cells minus three half-lanes (52.5), rounded inward.
  assert.deepEqual(clippedSpans({ spans }).spans[0].v, [[0, 0, 400, 100, 82, 3], [500, 0, 420, 100, 82, 4]])
  assert.deepEqual(deck, deckAt('1', 0))
})

test('ground graphs count both directions once and exclude crossings, tunnels and raised roads', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-widths-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'graph')
  const tiles = join(root, 'tiles', '0')
  mkdirSync(dir, { recursive: true })
  // Ground at 10 m (100 cells), within 0.5 m of the deck (10.0-10.5 m).
  writeGroundTile(tiles, 0, 0, 100)
  writeGroundTile(tiles, 0, -1, 100)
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

test('ground road far below or without height evidence does not clip an upper deck unless sharing an approach', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-widths-stack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'graph')
  const tiles = join(root, 'tiles', '0')
  mkdirSync(dir, { recursive: true })
  const roads = [{ id: '50690291/a/b', highway: 'motorway', lanes: 2, line: [[-100, -105], [600, -105]] }]
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ roads }))

  // Without ground tiles and without a shared approach node, a ground road must not bypass the height check.
  const elevated = deckAt('1343738800', 0, 1000) // 25 m high
  assert.deepEqual(clippedSpans({ spans: [elevated] }, dir).spans[0].v, elevated.v)

  // With ground at 0 m (25 m below the 25 m deck), the ground road must still not clip the upper deck.
  writeGroundTile(tiles, 0, -1, 0)
  assert.deepEqual(clippedSpans({ spans: [elevated] }, dir).spans[0].v, elevated.v)

  // A deck at comparable height (~1 m above ground) beside the same ground road is clipped.
  const low = deckAt('10', 0, 40) // 1.0-1.5 m high
  assert.deepEqual(clippedSpans({ spans: [low] }, dir).spans[0].v, [[0, 0, 40, 100, 70, 3], [500, 0, 60, 100, 70, 4]])

  // A ground road that shares an approach node with the span clips even without DEM tiles.
  const approachDir = join(root, 'no-tiles', 'graph')
  mkdirSync(approachDir, { recursive: true })
  const approachRoad = { id: '99/a/b', highway: 'motorway_link', lanes: 1, line: [[0, 0], [500, -105]] }
  writeFileSync(join(approachDir, 'a.json'), JSON.stringify({ roads: [approachRoad] }))
  const ramp = deckAt('11', 0, 1000)
  const clippedRamp = clippedSpans({ spans: [ramp] }, approachDir).spans[0]
  assert.ok(clippedRamp.v[1][4] < 100, `expected ramp sharing approach node to clip, got ${clippedRamp.v[1][4]}`)
})

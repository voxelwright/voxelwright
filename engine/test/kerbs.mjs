// Surveyed kerb extraction & rail-mark shading invariants (#899):
//   1. Closed pedestrian islands > 400 m² with no road inside keep positive (CW) winding (interior = PAVEMENT).
//   2. Closed kerb loops that enclose roads (e.g. Ferry Plaza 5698 spanning NB & SB Embarcadero) split at
//      road crossings and polarity flips so every curb face keeps LEFT = PAVEMENT, RIGHT = ROAD.
//   3. MARKS WGSL supports `railsOnly` so streetcar/cable-car rails draw on concrete medians without leaking road paint.
//
//   node --test engine/test/kerbs.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { kerbsOf, kerbsBytes } from '../sf/kerbs.mjs'
import { blockWidth, widthsOf, widthAt } from '../sf/sidewalk-widths.mjs'
import { MARKS } from '../page/marks.ts'

const signedArea2 = (pts) => {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length
    a += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1]
  }
  return a
}

test('large closed kerb island with no road inside keeps CW PAVEMENT-inside orientation', () => {
  // 50 m x 50 m island (> 400 m²) written CCW in (x east, z south), with a road only outside on the west.
  const loop = [[1000, 1000], [1000, 1500], [1500, 1500], [1500, 1000], [1000, 1000]]
  const polys = kerbsOf([{
    roads: [{ id: '1/1/2', line: [[950, 800], [950, 1700]] }],
    pavements: [],
    kerbs: [{ id: 1, line: loop }],
  }])
  assert.equal(polys.length, 1)
  assert.equal(polys[0].closed, true)
  assert.ok(signedArea2(polys[0].pts) > 0, 'closed island with no road inside must have area2 > 0')
})

test('closed kerb loop enclosing a road splits into consistently oriented curb runs', () => {
  // Simplified Ferry-Plaza-like loop enclosing a plaza on the west and NB road on the east:
  //   west side x=1000 borders SB road at x=940 (ROAD west, PAVEMENT east)
  //   east side x=1600 borders NB road at x=1560 (ROAD west, PAVEMENT east)
  const loop = [[1000, 1000], [1600, 1000], [1600, 2000], [1000, 2000], [1000, 1000]]
  const polys = kerbsOf([{
    roads: [
      { id: 'sb/1/2', line: [[940, 800], [940, 2200]] },
      { id: 'nb/3/4', line: [[1560, 2200], [1560, 800]] },
    ],
    pavements: [],
    kerbs: [{ id: 5698, line: loop }],
  }])
  assert.ok(polys.length >= 2, `expected split open runs, got ${polys.length}`)
  for (const p of polys) {
    assert.equal(p.closed, false)
    const pts = p.pts.map(([x, z]) => [x / 4, z / 4])
    // Both vertical curb runs (x=1000 and x=1600) have ROAD on west (-x) and PAVEMENT on east (+x),
    // so LEFT normal (-dz, dx) must point +x -> dz < 0 (running south -> north).
    const xs = pts.map(([x]) => x)
    if (Math.max(...xs) - Math.min(...xs) < 10) {
      assert.ok(pts[pts.length - 1][1] < pts[0][1], `expected S->N orientation for run at x=${xs[0]}, got ${JSON.stringify(pts[0])} -> ${JSON.stringify(pts[pts.length - 1])}`)
    }
  }
})

test('MARKS WGSL supports railsOnly mode for concrete transitway rails', () => {
  assert.match(MARKS, /fn marked\((?:\s*\w+:\s*vec3f,){3}\s*\w+:\s*f32,\s*railsOnly:\s*bool\s*\)/)
  assert.match(MARKS, /railsOnly && kind != 6u && kind != 7u/)
})

test('actual sidewalk width is sided and ignores planning targets, gaps and corrupt feet', () => {
  const features = [12, 0, -3, 1112, 15, 10].map((feet, i) => ({
    properties: { cnn: String(i + 1), street: 'TEST', st_type: 'ST', sidewalk_f: String(feet),
      side: ['S', 'Both', 'N', 'E', 'Both', null][i], width_min: '8', width_reco: '18' },
  }))
  const blocks = widthsOf(features)
  assert.deepEqual(Object.keys(blocks), ['1', '5'])
  const lower = [[0, 200], [400, 200]], upper = [[400, -200], [0, -200]]
  const street = [0, 0, 100, 0, blocks[1]]
  assert.equal(widthAt(...lower, [street]), 37)
  assert.equal(widthAt(...upper, [street]), 0)
  assert.equal(widthAt(...upper, [[100, 0, 0, 0, blocks[5]]]), 46)
  assert.equal(widthAt(...lower, [[50, 0, 50, 300, blocks[5]]]), 0)
  assert.equal(widthAt(...lower, [[0, 90, 100, 90, blocks[5]]]), 0)
  assert.equal(widthAt(...lower, [street, [0, 25, 100, 25, undefined]]), 0)
  const divided = [[0, 0, 100, 0, blocks[5]], [100, 130, 0, 130, blocks[5]]]
  assert.equal(widthAt(...lower, divided), 0, 'median between carriageways')
  assert.equal(widthAt(...upper, divided), 46, 'outer sidewalk')
})

test('the city lists 15 feet for both park frontages and leaves legacy kerb vertices intact', () => {
  for (const [name, cnn] of [['Hyde Street', '7144000'], ['Lombard Street', '8450000']]) {
    assert.deepEqual(blockWidth({ name, cnn })?.slice(1), [15, 0])
    assert.equal(blockWidth({ name: 'Another Street', cnn }), undefined)
    const graph = { roads: [{ name, cnn, id: 1, line: [[0, 0], [1000, 0]] }],
      kerbs: [{ id: 5, line: [[0, 50], [1000, 50]] }] }
    const polys = kerbsOf([graph])
    const packed = kerbsBytes(polys)
    const old = kerbsBytes(polys.map(({ pts, closed }) => ({ pts, closed })))
    assert.deepEqual(packed.subarray(0, old.length), old)
    assert.deepEqual(packed.subarray(old.length), Buffer.from([83, 87, 48, 49, 46, 0]))
  }
})

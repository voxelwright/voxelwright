// The starting grid's lanes (#1411): `laneGrid` on synthetic roads, so no built city is needed (kits/test/racing-grid.mjs
// judges the real courses). A lane a median or kerb shut nearer the line stays shut behind it: a car there would launch
// into what shut it, however open the asphalt under that car is. A row where every lane is shut (paint, a junction)
// says nothing about any one lane.
//
//   node ../kits/test/lane-grid.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { laneGrid } from '../open-world/street/index.ts'

/** A straight road of two lanes running +x, 100 m long; lane 0 lies at z < 0, lane 1 at z > 0. */
const road = { key: 'straight', way: 1, a: 1, b: 2, lanes: 2, flags: 1, p: Float64Array.of(0, 0, 1000, 0), cum: Float64Array.of(0, 1000), len: 1000 }
const offset = (_r, lane) => (lane ? 16.5 : -16.5)
const grid = (n, clear) => laneGrid(road, 1000, n, offset, () => null, false, clear)

test('open lanes are taken by turns', () => {
  assert.deepEqual(grid(5, () => true).map((g) => g.lane), [0, 1, 0, 1, 0])
})

test('a lane shut ahead stays shut where the asphalt opens again behind it', () => {
  const slots = grid(8, (x, z) => z < 0 || x < 500)
  assert.equal(slots.length, 8)
  assert.ok(slots.some((g) => g.x < 500), 'the grid reaches back past the gap')
  assert.deepEqual(slots.filter((g) => g.lane !== 0), [], 'no car behind the median in the lane it shuts')
})

test('a row shut across every lane holds no lane against the cars behind it', () => {
  const slots = grid(8, (x) => x < 600 || x > 700)
  assert.ok(slots.some((g) => g.x < 600 && g.lane === 0) && slots.some((g) => g.x < 600 && g.lane === 1), 'both lanes behind the crossing')
})

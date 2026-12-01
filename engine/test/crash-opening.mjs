// A torn lamp pocket's walls (#332, page/crash-opening.ts), without a page: every wall it adds closes a cell it took
// out, and the side walls beside it close cells that were built. A wall facing a cell that was air already doubles a
// face the skin had (z-fighting on the struts inside a hollow car), and a wall facing nothing it took sits on the
// skin's own face (a panel flush with the edge of its grid).
//
//   node test/crash-opening.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crashOpening } from '../page/crash-opening.ts'
import { COUPE_KINDS } from '../page/car-sculpt.ts'

const PAINT = 1
const far = new Float64Array([900, 900, 900, 901, 901, 901])

/** Where each wall looks, from its own cell: the cell it closes. */
const faced = (where, bits) => {
  const axis = (bits >>> 8) & 3, positive = (bits >>> 10) & 1
  const q = [where & 1023, (where >>> 10) & 1023, (where >>> 20) & 1023]
  q[axis] += positive ? 1 : -1
  return q
}
const pack = (x, y, z) => x | (y << 10) | (z << 20)

function walls(cells, size, opening) {
  const solid = (q) => q.every((v, i) => v >= 0 && v < size[i]) && cells[q[0] + size[0] * (q[2] + size[2] * q[1])] !== 0
  let onNothingTaken = 0, onAir = 0
  for (let i = 0; i < opening.walls.length; i += 2) {
    const q = faced(opening.walls[i], opening.walls[i + 1])
    const material = opening.walls[i + 1] >>> 16
    if (!opening.removed.has(pack(...q))) onNothingTaken++
    else if (material !== COUPE_KINDS.liner && !solid(q)) onAir++
  }
  return { onNothingTaken, onAir, count: opening.walls.length / 2 }
}

test('a hollow nose: no side wall stands on a strut inside it, facing air that was always there', () => {
  // A skin at x = 18, hollow behind it, and a strut 4 cells under the lamp's middle running back from the skin.
  const size = [24, 24, 24], cells = new Uint16Array(24 * 24 * 24)
  const at = (x, y, z) => x + size[0] * (z + size[2] * y)
  for (let y = 0; y < 24; y++) for (let z = 0; z < 24; z++) cells[at(18, y, z)] = PAINT
  for (let x = 8; x < 18; x++) for (let z = 0; z < 24; z++) cells[at(x, 8, z)] = PAINT
  const opening = crashOpening(cells, size, 0.25, [18, 11, 12], 0, 1, false, far)
  const got = walls(cells, size, opening)
  assert.ok(got.count > 0, 'the pocket has walls')
  assert.equal(got.onAir, 0, `side walls facing cells that were already air: ${got.onAir}`)
  assert.equal(got.onNothingTaken, 0, `walls facing nothing taken out: ${got.onNothingTaken}`)
})

test('a panel flush with the edge of its grid: no liner is laid on its own face', () => {
  // The only skin is the first layer of the grid, so the pocket behind it has no depth.
  const size = [16, 24, 24], cells = new Uint16Array(16 * 24 * 24)
  for (let y = 0; y < 24; y++) for (let z = 0; z < 24; z++) cells[0 + size[0] * (z + size[2] * y)] = PAINT
  const opening = crashOpening(cells, size, 0.25, [0, 11, 12], 0, 1, false, far)
  const got = walls(cells, size, opening)
  assert.equal(opening.removed.size, 0, 'nothing is taken out')
  assert.equal(got.count, 0, `walls laid on a pocket of no depth: ${got.count}`)
})

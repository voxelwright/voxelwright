import assert from 'node:assert/strict'
import test from 'node:test'
import { crop, refusal, crownRefusal, measure } from './tower_tiers.mjs'

function tile(i, j) {
  // One halo row all around. Wrong owners would report zero.
  const n = 502, buf = Buffer.alloc(66 + 3 * n * n)
  const header = [0x31594142, i * 2500, j * 2500, 2500, 10, 1, 0, 0, 5, n, i * 2500 - 5, j * 2500 - 5]
  header.forEach((v, k) => buf.writeInt32LE(v, k * 4))
  const row = j < 0 ? 500 : 1, col = i < 0 ? 500 : 1
  buf.writeInt16LE(100 + i + 2 * j, 66 + 2 * (row * n + col))
  return buf
}

test('four owners around a seam, including negative indices', () => {
  const { data } = crop([-5, -5, 4, 4], tile)
  assert.deepEqual([0, 2, 4, 6].map(i => data.readInt16LE(i)), [97, 98, 99, 100])
})

test('missing, misregistered and unbounded crops fail closed', () => {
  assert.throws(() => crop([0, 0, 4, 4], () => tile(0, 0).subarray(0, 200)), /invalid near/)
  assert.throws(() => crop([0, 0, 4, 4], () => tile(1, 0)), /invalid near/)
  assert.throws(() => crop([0, 0, 4000, 4000], tile), /invalid crop/)
})

test('level roofs alone cannot win over a better measured shape', () => {
  const raw = { abs: 600, close: 330, far: 15, lost: 5, broken: 0.4 }
  const fit = { abs: 420, close: 370, far: 8, above40: 206, common40: 198, broken: 0, lost: 2, moved: 0 }
  const row = { samples: 400, above40: 200, raw, current: raw, stable: 3, overlap: 0.9, fit, check: [40, 40, 50, 37, 36] }
  assert.equal(refusal(row), null)
  for (const change of [{ moved: 1 }, { common40: 150 }, { abs: 601 }, { lost: 4 }, { far: 16 }, { close: 290 }]) {
    assert.ok(refusal({ ...row, fit: { ...fit, ...change } }))
  }
  assert.ok(refusal({ ...row, check: null }))
})

test('level pairs must still match the measured elevations and cannot wrap a row', () => {
  const source = { g: [500, 501, 502, 505], w: 2, h: 2 }
  const fit = g => measure(source, { ...source, g }, 0)
  assert.equal(fit([500, 500, 500, 500]).levelPairs, 3)
  assert.equal(fit([600, 600, 600, 600]).levelPairs, 0)
})

test('a simple crown must improve supported area over the default core too', () => {
  const raw = { abs: 1800, far: 5, levelPairs: 300 }
  const fit = { abs: 2200, close: 350, far: 5, lost: 2, supportedPairs: 600, levelPairs: 530 }
  const row = { samples: 400, raw, current: raw, stable: 3, overlap: 0.85, fit, check: [40, 90, 110, 36, 35] }
  assert.equal(crownRefusal(row), null)
  assert.ok(crownRefusal({ ...row, current: { ...raw, levelPairs: 520 } }))
  assert.ok(crownRefusal({ ...row, stable: 1 }))
  assert.ok(crownRefusal({ ...row, overlap: 0.5 }))
})

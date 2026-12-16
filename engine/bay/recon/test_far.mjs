import assert from 'node:assert/strict'
import test from 'node:test'
import { landmarkPaint } from '../../sf/landmarks.mjs'
import { readFaces } from '../../sf/far/codec.mjs'
import { spliceFaces } from './far.mjs'

test('removing a roof and a wall preserves each neighbour and shifts every detail cutoff', () => {
  function tile(layer, values) {
    const n = values.length
    const words = Uint32Array.from(values.flatMap(v => [0, 0, 0, 0, v]))
    const runs = values.map((_, i) => ({ start: i, count: 1, way: i + 1, lods: [0, 1] }))
    const sections = [{ layer, start: 0, count: n, runs }]
    return { head: { grouped: true, version: 1, sections }, words, n }
  }
  const city = tile('far', [3, 4, 5, 6, 7])
  city.head.sections[0].runs.splice(1, 3, { start: 1, count: 3, way: 2, lods: [1, 3] })
  const bytes = spliceFaces(city, new Set([0, 1]), tile('hero', [8, 9]))
  const { head, words } = readFaces(bytes)
  assert.deepEqual(Array.from(words).filter((_, i) => i % 5 === 4), [5, 6, 7, 8, 9])
  assert.deepEqual(head.sections.map(s => [s.start, s.count]), [[0, 3], [3, 2]])
  assert.deepEqual(head.sections.flatMap(s => s.runs.map(r => r.start)), [0, 2, 3, 4])
  assert.deepEqual(head.sections[0].runs[0].lods, [0, 2])
})

test('room lighting codes use the glass material in the skyline', () => {
  for (let ci = 242; ci <= 255; ci++) {
    assert.equal(landmarkPaint(11 | ci << 8), 0)
    assert.equal(landmarkPaint(9 | ci << 8), ci)
  }
  assert.equal(landmarkPaint(11 | 35 << 8), 35)
})

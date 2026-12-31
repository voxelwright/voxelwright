import assert from 'node:assert/strict'
import test from 'node:test'
import { breachBand, breachPath } from './breach-path.ts'

const brick = { material: 8, solid: true }
const air = { material: 0, solid: false }
const before = (x: number, y: number) => x < 3 && y >= 10 ? brick : air

test('a fast detour reaches two metres beyond the wall through a pre-existing doorway', () => {
  const run = [[0, 0, -4], [5, 0, -1], [5, 0, 3], [0, 0, 23]] as const
  const result = breachPath(run, '+z', [0, 1, 2], before)
  assert.equal(result.outcome, 'doorway')
  assert.deepEqual(result.layers.map(l => l.at), [[5, 0, 0.5], [5, 0, 1.5], [5, 0, 2.5]])
})

test('the return must cross the panel independently', () => {
  assert.equal(breachPath([[1, 0, -1], [1, 0, 4]], '+z', [0, 1], before).outcome, 'panel')
  assert.equal(breachPath([[1, 0, 4], [1, 0, -1]], '-z', [1, 0], before).outcome, 'panel')
  assert.equal(breachPath([[1, 0, 4], [4, 0, 2], [4, 0, -1]], '-z', [1, 0], before).outcome, 'doorway')
})

test('one solver interval spans three layers with rising feet and negative lateral cells', () => {
  const x = -1_000_000
  const run = [[x + 3.25, -1.25, -3.25], [x - 0.75, 2.75, 0.75]] as const
  const result = breachPath(run, '-x', [x + 2, x + 1, x], (_, y) => y >= 10 ? brick : air)
  assert.equal(result.outcome, 'panel')
  assert.deepEqual(result.layers.map(l => l.torso?.cell), [[x + 2, 11, -3], [x + 1, 12, -2], [x, 13, -1]])
  assert.deepEqual(result.layers[0].feet, { cell: [x + 2, 0, -3], ...air })
  assert.equal(result.layers[0].torso?.material, 8)
})

const along = (...xs: number[]) => xs.map(x => [x, 0, 0] as const)

test('a sill cannot turn an air torso into panel evidence', () => {
  const run = along(-1, 0.5, 2)
  assert.equal(breachPath(run, '+x', [0, 1], (_, y) => y < 10 ? brick : air).outcome, 'doorway')
  assert.equal(breachPath(run, '+x', [0, 1], x => x ? air : brick).outcome, 'partial')
  assert.equal(breachPath(run, '+x', [0, 1], () => ({ material: 5, solid: false })).outcome, 'partial')
  assert.equal(breachPath(run, '+x', [0, 1], () => brick).outcome, 'panel')
})

test('a stall before or inside the panel retains only reached layers', () => {
  assert.equal(breachPath(along(-1, 0, 0), '+x', [0, 1], () => brick).outcome, 'uncrossed')
  const result = breachPath(along(-1, 1, 1), '+x', [0, 1], () => brick)
  assert.equal(result.outcome, 'partial')
  assert.deepEqual(result.layers.map(l => l.at), [[0.5, 0, 0], null])
})

test('touching, dwelling, reversing or recrossing a plane cannot confirm a leg', () => {
  for (const xs of [[0, 0.5], [0.5, 1], [0, 0.5, 0], [0, 0.5, 0.5, 1], [1, 0], [0, 1, 0, 2]]) {
    assert.equal(breachPath(along(...xs), '+x', [0], () => brick).outcome, 'ambiguous')
  }
})

test('missing or corrupt evidence cannot be bridged or treated as air', () => {
  const sparse = along(0, 0.5, 1)
  delete sparse[1]
  for (const run of [sparse, along(), along(0), along(0, NaN, 1), along(0, Infinity, 1), [along(0)[0], null, along(1)[0]]]) {
    assert.equal(breachPath(run, '+x', [0], () => brick).outcome, 'missing')
  }
  const gap = breachPath(along(0, 1), '+x', [0], (_, y) => y === 1 ? undefined : brick)
  assert.equal(gap.outcome, 'missing')
  assert.equal(gap.layers[0].torso?.material, 8)
  assert.equal(gap.layers[0].feet?.material, null)
  for (const value of [null, undefined, { material: -1, solid: true }, { material: 0, solid: true }]) {
    assert.equal(breachPath(along(0, 2), '+x', [0, 1], (x, y) => x && y === 12 ? value : brick).outcome, 'missing')
  }
})

test('reject an invalid axis or layer list before sampling', () => {
  for (const layers of [[], [0.5], [0, 0], [1, 0], [NaN], [Number.MAX_SAFE_INTEGER]]) {
    assert.throws(() => breachPath(along(0, 2), '+x', layers, () => brick), RangeError)
  }
  // @ts-expect-error malformed replay input
  assert.throws(() => breachPath(along(0, 2), '+y', [0], () => brick), RangeError)
})

test('the two legs clear glass on opposite steps of a sloped facade', () => {
  const glass = { material: 11, solid: true }
  const layers = [43, 44, 45]
  const before = (x: number, y: number, z: number) => {
    if (y === 1 && x === 7) return brick // sill under the returning runner
    return z === (x === 4 ? 43 : 45) ? glass : air
  }
  const after = (x: number, y: number) => y === 1 && x === 7 ? brick : air
  const run = [[4, 0, 42], [4, 0, 47]] as const
  const back = [[7, 0, 47], [7, 0, 42]] as const
  assert.equal(breachPath(run, '+z', [44], before).outcome, 'doorway')
  const a = breachBand(run, '+z', layers, before, after)
  const b = breachBand(back, '-z', layers.toReversed(), before, after)
  assert.equal(a.outcome, 'cleared')
  assert.equal(b.outcome, 'cleared')
  assert.deepEqual(a.removed, [43])
  assert.deepEqual(b.removed, [45])
  assert.equal(b.later.layers[0].feet?.material, brick.material)
})

test('a surviving panel, a detour or an incomplete band cannot earn a clear crossing', () => {
  const run = along(-1, 4)
  const check = (after: typeof before) => breachBand(run, '+x', [0, 1, 2], before, after)
  assert.equal(check(before).outcome, 'occupied')
  assert.equal(check(x => x === 2 ? brick : air).outcome, 'occupied')
  assert.equal(breachBand(run, '+x', [0, 1], () => air, () => air).outcome, 'doorway')
  assert.equal(breachBand(run, '+x', [0, 1], before, () => null).outcome, 'missing')
  assert.equal(breachBand(along(-1, 1), '+x', [0, 1], before, () => air).outcome, 'partial')
  assert.throws(() => breachBand(run, '+x', [0, 2], before, () => air), RangeError)
})

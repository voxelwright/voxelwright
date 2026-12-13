import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseList, parseResult, runProblem, split } from './core-tests.mjs'

const names = Array.from({ length: 50 }, (_, i) => `m${i % 7}::tests::t${i}`)

test('every (test, pass) pair lands in exactly one shard, whatever order the names come in', () => {
  for (const count of [1, 3, 6, 11]) {
    const a = split(names, count)
    const b = split([...names].reverse(), count)
    assert.deepEqual(a, b)
    const runs = a.flat().map((u) => `${u.shifted} ${u.name}`)
    assert.equal(runs.length, names.length * 2)
    assert.equal(new Set(runs).size, names.length * 2)
  }
})

test('heavy tests are spread before light ones fill in', () => {
  const shards = split(['a', 'b', 'c', 'd', 'e'], 4, { a: 10, b: 10 })
  const heavy = shards.map((s) => s.filter((u) => u.name === 'a' || u.name === 'b').length)
  assert.deepEqual(heavy, [1, 1, 1, 1])
})

test('shifted-skip tests do not charge their unshifted weight against a shard', () => {
  // Without shiftedSkip, shard 1 gets shifted house (phantom 20) while shard 0 gets unshifted house (20);
  // then heavy1 (10) lands on shard 0 alongside unshifted house (real load 30 vs 10).
  // With shiftedSkip, shifted house has weight 0.1 so both heavy1 runs (10+10=20) fill shard 1 instead.
  const weights = { house: 20, heavy1: 10 }
  const shards = split(['house', 'heavy1'], 2, weights, new Set(['house']))
  const heavyInShard0 = shards[0].filter((u) => u.name === 'heavy1').length
  const heavyInShard1 = shards[1].filter((u) => u.name === 'heavy1').length
  assert.deepEqual([heavyInShard0, heavyInShard1], [0, 2])
})

test('a bad shard count is refused', () => {
  assert.throws(() => split(names, 0))
  assert.throws(() => split(names, 1.5))
})

test('the list keeps tests and drops benches and other lines', () => {
  assert.deepEqual(parseList('a::b: test\nc: bench\n\n2 tests, 0 benchmarks\nd::e: test\n'), ['a::b', 'd::e'])
})

test('a run counts as passed only when every named test passed or was ignored', () => {
  const ok = parseResult('test x ... ok\n\ntest result: ok. 9 passed; 0 failed; 1 ignored; 0 measured; 700 filtered out; finished in 1.00s\n')
  assert.equal(runProblem(ok, 10), null)
  assert.match(runProblem(ok, 11), /11 were asked for/)
  const failed = parseResult('test result: FAILED. 8 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 1.00s\n')
  assert.match(runProblem(failed, 10), /1 failed/)
  assert.match(runProblem(parseResult('no summary'), 10), /no single/)
  const twice = 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;\n'.repeat(2)
  assert.equal(parseResult(twice), null)
})

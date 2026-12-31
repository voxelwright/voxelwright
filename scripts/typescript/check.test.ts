import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CONFIGS, installed, ownErrors, ownershipProblems } from './check.ts'

test('every TypeScript file needs one config: none and two are both reported', () => {
  const owned = new Map([[CONFIGS[0]!, ['a.ts', 'both.ts']], [CONFIGS[1]!, ['b.ts', 'both.ts']]])
  assert.deepEqual(ownershipProblems(['a.ts', 'b.ts', 'c.mjs', 'd.d.ts', 'cf.config.ts'], owned, { 'cf.config.ts': 'no package' }), [])
  const [lost, twice, ...rest] = ownershipProblems(['lost.ts', 'both.ts'], owned, {})
  assert.match(lost ?? '', /^lost\.ts is in no config/)
  assert.match(twice ?? '', /^both\.ts is in .* and .*: exclude it from one$/)
  assert.deepEqual(rest, [])
})

test('only tests may be in the config that lets a parameter go untyped', () => {
  const [strict = ''] = CONFIGS, loose = 'tsconfig.tests.json'
  const problems = ownershipProblems(['a/b.ts', 'a/test/c.ts', 'a/d.test.ts'], new Map([[loose, ['a/b.ts', 'a/d.test.ts']], [strict, ['a/test/c.ts']]]), {})
  assert.equal(problems.length, 2)
  assert.match(problems[0] ?? '', /^a\/b\.ts is not a test/)
  assert.match(problems[1] ?? '', /^a\/test\/c\.ts is a test/)
})

test('a config answers for its own files, for errors with no file, and for no others', () => {
  const output = "own.ts(1,2): error TS1: a\n  because\nother.ts(3,4): error TS2: b\n  because\nerror TS5023: Unknown option\n"
  assert.deepEqual(ownErrors(output, 'tsconfig.json', ['own.ts']), { own: ['own.ts(1,2): error TS1: a', '  because', 'error TS5023: Unknown option'], elsewhere: 1 })
})

test('files whose own packages are not installed are left out and named, and only those', () => {
  const files = ['services/site/a.ts', 'services/site-map.ts', 'scripts/b.ts']
  assert.deepEqual(installed(files, ['services/site'], () => true), { files, missing: [] })
  const without = installed(files, ['services/site'], () => false)
  assert.deepEqual(without.files, ['services/site-map.ts', 'scripts/b.ts'])
  assert.equal(without.missing.length, 1)
  assert.match(without.missing[0] ?? '', /^1 files in services\/site were not checked/)
  assert.deepEqual(installed(['scripts/b.ts'], ['services/site'], () => false).missing, [])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture } from './fixture.ts'
import { git } from './repo.ts'

const RECORD = 'scripts/typescript/js-files.json'

function counted() {
  const repo = fixture({ 'a/one.mjs': '\n', 'a/two.js': '\n', 'b/rule.js': '\n', [RECORD]: '{ "stays": { "b/rule.js": "runs as text" }, "counts": {} }\n' })
  assert.equal(repo.tool('js-count.ts', '--write').status, 0)
  git(repo.root, 'add', '-A')
  return { repo, base: repo.commit() }
}

test('passes on the recorded files', () => {
  using repo = counted().repo
  const { status, out } = repo.tool('js-count.ts')
  assert.equal(status, 0, out)
  assert.match(out, /2 files in 1 folders; 1 stay/)
})

test('fails on an added .mjs and names it, and --write will not record it', () => {
  using repo = counted().repo
  repo.write({ 'a/new.mjs': '\n' })
  for (const args of [[], ['--write']]) {
    const { status, out } = repo.tool('js-count.ts', ...args)
    assert.equal(status, 1)
    assert.match(out, /a has 3 JavaScript files, 1 more than recorded: a\/new\.mjs/)
  }
})

test('a new folder has room for none, and an exempt file does not count', () => {
  using repo = counted().repo
  repo.write({ 'c/new.cjs': '\n' })
  assert.equal(repo.tool('js-count.ts').status, 1)
})

test('a lower count must be recorded, so that it leaves no room', () => {
  using repo = counted().repo
  git(repo.root, 'mv', 'a/one.mjs', 'a/one.ts')
  const { status, out } = repo.tool('js-count.ts')
  assert.equal(status, 1)
  assert.match(out, /a is down from 2 JavaScript files to 1/)
  assert.equal(repo.tool('js-count.ts', '--write').status, 0)
  assert.equal(repo.tool('js-count.ts').status, 0)
})

test('what the base already has beyond its record does not fail a branch that did not do it', () => {
  using repo = counted().repo
  // A pull request whose checks ran before the record existed merges two new files.
  repo.write({ 'a/late.mjs': '\n', 'c/other.mjs': '\n' })
  const main = repo.commit()
  repo.write({ 'd/mine.ts': 'export {}\n' })
  const untouched = repo.tool('js-count.ts', '--base', main)
  assert.equal(untouched.status, 0, untouched.out)
  assert.match(untouched.out, /a has 3 JavaScript files, 1 more than recorded, and so does the base/)
  // Recording afterwards does not make the late file allowed.
  assert.equal(repo.tool('js-count.ts', '--base', main, '--write').status, 0)
  assert.match(repo.read(RECORD), /"a": 2/)
  assert.doesNotMatch(repo.read(RECORD), /"c"/)
  // One more file on top is this branch's own.
  repo.write({ 'a/mine.mjs': '\n' })
  const mine = repo.tool('js-count.ts', '--base', main)
  assert.equal(mine.status, 1)
  assert.match(mine.out, /a has 4 JavaScript files.*a\/mine\.mjs/)
  assert.doesNotMatch(mine.out, /late\.mjs/)
})

test('a deletion the base did not record does not fail the next branch', () => {
  using repo = counted().repo
  git(repo.root, 'rm', '-q', 'a/one.mjs')
  const main = repo.commit()
  const { status, out } = repo.tool('js-count.ts', '--base', main)
  assert.equal(status, 0, out)
  assert.match(out, /a is down from 2 JavaScript files to 1, and the base has not recorded it/)
})

test('a count raised by hand fails against the base', () => {
  const { repo, base } = counted()
  using _ = repo
  repo.write({ 'a/new.mjs': '\n', [RECORD]: repo.read(RECORD).replace('"a": 2', '"a": 3') })
  assert.equal(repo.tool('js-count.ts').status, 0)
  const { status, out } = repo.tool('js-count.ts', '--base', base)
  assert.equal(status, 1)
  assert.match(out, /raises a from 2 to 3/)
})

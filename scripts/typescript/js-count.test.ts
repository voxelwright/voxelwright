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

test('a count raised by hand fails against the base', () => {
  const { repo, base } = counted()
  using _ = repo
  repo.write({ 'a/new.mjs': '\n', [RECORD]: repo.read(RECORD).replace('"a": 2', '"a": 3') })
  assert.equal(repo.tool('js-count.ts').status, 0)
  const { status, out } = repo.tool('js-count.ts', '--base', base)
  assert.equal(status, 1)
  assert.match(out, /raises a from 2 to 3/)
})

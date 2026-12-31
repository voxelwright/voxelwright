import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DRIVER, format, installMergeDriver, mergeJson } from './json-merge.ts'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const stamp = hash => ({ verified: 'a'.repeat(40), sources: { 'x.mjs': hash } })
const stamps = obj => format(Object.entries(obj), 'lines')
const pretty = obj => format(Object.entries(obj), 'pretty')

// Git with no global or system config, so the scratch repository sees only what the test sets.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true' }
const run = (cwd, ...args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' })
const git = (cwd, ...args) => {
  const r = run(cwd, ...args)
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

/** A scratch repository with the driver script and attributes copied in, the way a checkout has them. */
function makeRepo({ driver }) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-json-merge-'))
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.com')
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'guide'))
  // Git's setting names json-merge.mjs, which runs json-merge.ts.
  for (const name of ['json-merge.ts', 'json-merge.mjs']) copyFileSync(join(REPO_ROOT, 'scripts', name), join(dir, 'scripts', name))
  copyFileSync(join(REPO_ROOT, '.gitattributes'), join(dir, '.gitattributes'))
  if (driver) git(dir, 'config', 'merge.vwjson.driver', DRIVER)
  return dir
}

/** Commit `files` on a branch off `from`. */
function commit(dir, branch, from, files) {
  if (branch !== 'main') git(dir, 'checkout', '-q', '-b', branch, from)
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', branch)
}

const base = { 'a.md': stamp('1'), 'b.md': stamp('2'), 'c.md': stamp('3'), 'd.md': stamp('4') }
const read = (dir, path) => readFileSync(join(dir, path), 'utf8')

/** Two branches off main that each re-stamp neighbouring pages. */
function twoBranches(driver, left, right, file = 'guide/stamps.json', write = stamps, from = base) {
  const dir = makeRepo({ driver })
  commit(dir, 'main', null, { [file]: write(from) })
  commit(dir, 'left', 'main', { [file]: write(left) })
  commit(dir, 'right', 'main', { [file]: write(right) })
  return dir
}

const neighbours = [{ ...base, 'b.md': stamp('2b') }, { ...base, 'c.md': stamp('3c') }]

test('control: without the driver, two branches that stamp neighbouring pages conflict', () => {
  const dir = twoBranches(false, ...neighbours)
  try {
    git(dir, 'checkout', '-q', 'left')
    const merge = run(dir, 'merge', 'right')
    assert.notEqual(merge.status, 0)
    assert.match(read(dir, 'guide/stamps.json'), /^<<<<<<< /m)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('with the driver, a merge of two branches that stamp different pages is clean', () => {
  const dir = twoBranches(true, ...neighbours)
  try {
    git(dir, 'checkout', '-q', 'left')
    git(dir, 'merge', '-q', '--no-edit', 'right')
    assert.equal(read(dir, 'guide/stamps.json'), stamps({ ...base, 'b.md': stamp('2b'), 'c.md': stamp('3c') }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('with the driver, a rebase of one stamping branch onto another is clean', () => {
  const dir = twoBranches(true, ...neighbours)
  try {
    git(dir, 'checkout', '-q', 'right')
    git(dir, 'rebase', 'left')
    assert.equal(read(dir, 'guide/stamps.json'), stamps({ ...base, 'b.md': stamp('2b'), 'c.md': stamp('3c') }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('two branches that add different pages at the end keep both, in order', () => {
  const left = { ...base, 'e.md': stamp('5') }
  const right = { ...base, 'f.md': stamp('6') }
  for (const driver of [false, true]) {
    const dir = twoBranches(driver, left, right)
    try {
      git(dir, 'checkout', '-q', 'left')
      const merge = run(dir, 'merge', '--no-edit', 'right')
      assert.equal(merge.status === 0, driver, `driver ${driver}: ${merge.stdout}${merge.stderr}`)
      if (driver) assert.equal(read(dir, 'guide/stamps.json'), stamps({ ...base, 'e.md': stamp('5'), 'f.md': stamp('6') }))
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('both branches changing the same page is a real conflict, with markers around that page only', () => {
  const dir = twoBranches(true, { ...base, 'b.md': stamp('left') }, { ...base, 'b.md': stamp('right'), 'd.md': stamp('4d') })
  try {
    git(dir, 'checkout', '-q', 'left')
    const merge = run(dir, 'merge', 'right')
    assert.notEqual(merge.status, 0)
    assert.match(merge.stdout + merge.stderr, /CONFLICT.*guide\/stamps\.json/)
    assert.equal(git(dir, 'diff', '--name-only', '--diff-filter=U'), 'guide/stamps.json')
    const text = read(dir, 'guide/stamps.json')
    const marked = text.split('\n')
    assert.equal(marked.filter(l => l.startsWith('<<<<<<<')).length, 1)
    assert.equal(marked.filter(l => l === '=======').length, 1)
    assert.equal(marked.filter(l => l.startsWith('>>>>>>>')).length, 1)
    assert.ok(text.includes(JSON.stringify(stamp('left'))) && text.includes(JSON.stringify(stamp('right'))))
    // The page only one side changed took that side's stamp, outside the markers.
    assert.ok(marked.some(l => l === `  "d.md": ${JSON.stringify(stamp('4d'))}`))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('mention-ignores.json keeps its order and format when different pages change', () => {
  const ignores = { 'z.md': { 'one.js': 'r1' }, 'a.md': { 'two.js': 'r2' }, 'm.md': { 'three.js': 'r3' } }
  const left = { ...ignores, 'a.md': { 'two.js': 'r2 changed' } }
  const right = { ...ignores, 'm.md': { 'three.js': 'r3 changed' }, 'q.md': { 'four.js': 'r4' } }
  const dir = twoBranches(true, left, right, 'guide/mention-ignores.json', pretty, ignores)
  try {
    git(dir, 'checkout', '-q', 'left')
    git(dir, 'merge', '-q', '--no-edit', 'right')
    assert.equal(read(dir, 'guide/mention-ignores.json'), pretty({
      'z.md': { 'one.js': 'r1' }, 'a.md': { 'two.js': 'r2 changed' }, 'm.md': { 'three.js': 'r3 changed' }, 'q.md': { 'four.js': 'r4' },
    }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('three-way table: one side, both sides, additions, deletions', () => {
  const merge = (b, o, t) => mergeJson(stamps(b), stamps(o), stamps(t))
  const B = { a: 1, b: 2, c: 3, d: 4 }
  assert.deepEqual(merge(B, { ...B, a: 9 }, B).text, stamps({ ...B, a: 9 }))
  assert.deepEqual(merge(B, B, { ...B, a: 9 }).text, stamps({ ...B, a: 9 }))
  assert.equal(merge(B, { ...B, a: 9 }, { ...B, a: 9 }).conflicts.length, 0)
  const { a, ...withoutA } = B
  assert.equal(merge(B, withoutA, B).text, stamps(withoutA))
  assert.equal(merge(B, withoutA, withoutA).text, stamps(withoutA))
  assert.deepEqual(merge(B, withoutA, { ...B, a: 9 }).conflicts, ['a'])
  assert.deepEqual(merge(B, { ...B, a: 8 }, { ...B, a: 9 }).conflicts, ['a'])
  assert.deepEqual(merge({}, { n: 1 }, { n: 2 }).conflicts, ['n'])
  assert.equal(merge({}, { n: 1 }, { m: 2 }).text, stamps({ m: 2, n: 1 }))
  // A file added on both sides has no base: git hands the driver an empty one.
  assert.equal(mergeJson('', stamps({ n: 1 }), stamps({ m: 2 })).text, stamps({ m: 2, n: 1 }))
})

test('a value is never mixed from both sides', () => {
  const B = { p: { verified: 'v0', sources: { x: '1', y: '1' } } }
  const o = { p: { verified: 'v0', sources: { x: '2', y: '1' } } }
  const t = { p: { verified: 'v0', sources: { x: '1', y: '3' } } }
  assert.deepEqual(mergeJson(stamps(B), stamps(o), stamps(t)).conflicts, ['p'])
})

test('input that is not in a known format falls back to git\'s line merge, markers included', () => {
  assert.equal(mergeJson('{"a":1}', '{"a":2}', '{"a":3}'), null)
  const dir = makeRepo({ driver: true })
  try {
    const [b, o, t] = ['base', 'ours', 'theirs'].map(name => join(dir, name))
    writeFileSync(b, 'one\ntwo\n'); writeFileSync(o, 'one\nours\n'); writeFileSync(t, 'one\ntheirs\n')
    const r = spawnSync('node', [join(dir, 'scripts/json-merge.ts'), b, o, t], { encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(readFileSync(o, 'utf8'), /<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('both guide files are written in a format the driver reproduces byte for byte', () => {
  const read = path => readFileSync(join(REPO_ROOT, path), 'utf8')
  assert.equal(stamps(JSON.parse(read('guide/stamps.json'))), read('guide/stamps.json'))
  assert.equal(pretty(JSON.parse(read('guide/mention-ignores.json'))), read('guide/mention-ignores.json'))
})

test('.gitattributes sends both files to the driver the setup step defines', () => {
  const attributes = readFileSync(join(REPO_ROOT, '.gitattributes'), 'utf8').split('\n')
  for (const file of ['guide/stamps.json', 'guide/mention-ignores.json']) assert.ok(attributes.includes(`${file} merge=vwjson`), file)
  const dir = makeRepo({ driver: false })
  try {
    assert.equal(run(dir, 'config', '--get', 'merge.vwjson.driver').status, 1)
    assert.equal(installMergeDriver(dir), true)
    assert.equal(git(dir, 'config', '--get', 'merge.vwjson.driver'), DRIVER)
    assert.equal(installMergeDriver(dir), true)
    assert.equal(git(dir, 'check-attr', 'merge', 'guide/stamps.json'), 'guide/stamps.json: merge: vwjson')
    // A linked worktree reads the main repository's config, so one run covers every checkout.
    commit(dir, 'main', null, { 'guide/stamps.json': stamps(base) })
    const linked = join(dir, 'linked')
    git(dir, 'worktree', 'add', '-q', linked, '-b', 'wt')
    assert.equal(git(linked, 'config', '--get', 'merge.vwjson.driver'), DRIVER)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

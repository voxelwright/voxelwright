import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'

const ROOT = 'npm run check -- --ci --webgl'
const ENGINE = 'npm --prefix engine run check'
const SF = 'npm --prefix engine run sf'
const DEPLOY = 'npm --prefix deploy test'
const SITE = 'npm --prefix site run check'
const MASTER = '(master/) cargo test'

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'voxelwright-verify-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: root, encoding: 'utf8' }).trim()
  const write = (path, source = `${path}\n`, options) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source, options)
  }
  const commit = (message) => git('commit', '-qm', message)

  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'verify@example.test')
  git('config', 'user.name', 'Verify Test')
  mkdirSync(join(root, 'scripts'))
  copyFileSync(new URL('./verify.mjs', import.meta.url), join(root, 'scripts/verify.mjs'))
  copyFileSync(new URL('../package.json', import.meta.url), join(root, 'package.json'))
  write('.gitignore', '/tools/\n/ignored/\n')
  write('guide/note.md')
  write('site/old.txt')
  write('deploy/old.txt')
  write('master/old.txt')
  git('add', '.')
  commit('Base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('switch', '-qc', 'feature')

  const run = (args, env = process.env) => spawnSync(process.execPath, ['scripts/verify.mjs', ...args], {
    cwd: root, env, encoding: 'utf8',
  })
  const list = (...expected) => {
    const result = run(['--list'])
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trimEnd().split('\n'), expected)
  }

  const runWithStubs = (args, failure) => {
    const stub = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { basename } from 'node:path'
const call = [basename(process.argv[1]), ...process.argv.slice(2)].join(' ')
appendFileSync(process.env.VERIFY_LOG, JSON.stringify([call, process.cwd()]) + '\\n')
if (call === '${ENGINE}') {
  if (process.env.VERIFY_FAILURE === 'signal') process.kill(process.pid, 'SIGTERM')
  if (process.env.VERIFY_FAILURE === 'exit') process.exit(23)
}
`
    for (const program of ['npm', 'cargo']) write(`tools/${program}`, stub, { mode: 0o755 })
    const log = join(root, 'tools', 'calls')
    write('tools/calls', '')
    const result = run(args, {
      ...process.env,
      PATH: [join(root, 'tools'), dirname(process.execPath), process.env.PATH].join(delimiter),
      VERIFY_LOG: log,
      VERIFY_FAILURE: failure ?? '',
    })
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    return { ...result, calls }
  }

  return { root, git, write, commit, run, list, runWithStubs }
}

test('npm run verify -- --list selects the root gate on a clean tree and for documentation changes', t => {
  const { root, list, write } = fixture(t)
  const output = execFileSync('npm', ['--silent', 'run', 'verify', '--', '--list'], { cwd: root, encoding: 'utf8' })
  assert.equal(output.trimEnd(), ROOT)
  write('guide/note.md', 'Update the guide.\n')
  write('ignored/engine/test.mjs')
  write('site-tools/new.mjs')
  list(ROOT)
})

test('selects commits after the merge base, staged edits, unstaged deletions and untracked files', t => {
  const { root, git, write, commit, list } = fixture(t)
  git('switch', '-q', 'main')
  write('deploy/upstream.mjs')
  git('add', 'deploy/upstream.mjs')
  commit('Upstream deploy change')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('switch', '-q', 'feature')
  write('engine/core/new.rs')
  git('add', 'engine/core/new.rs')
  commit('Engine branch change')
  write('site/old.txt', 'Staged edit\n')
  git('add', 'site/old.txt')
  write('site/old.txt') // The staged change still matters after its worktree copy was reverted.
  rmSync(join(root, 'master/old.txt'))
  write('engine/sf/new realm.mjs')
  list(ROOT, ENGINE, SF, SITE, MASTER)
})

test('selects both paths of committed, staged and unstaged moves', t => {
  const { root, git, write, commit, list } = fixture(t)
  write('engine/sf/old.mjs')
  git('add', 'engine/sf/old.mjs')
  commit('Realm file on both branches')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('mv', 'engine/sf/old.mjs', 'guide/from-sf.md')
  commit('Move realm file')
  git('mv', 'site/old.txt', 'guide/from-site.md')
  write('guide/from-deploy.md', 'deploy/old.txt\n')
  rmSync(join(root, 'deploy/old.txt'))
  git('mv', 'guide/note.md', 'master/from-guide.md')
  list(ROOT, ENGINE, SF, DEPLOY, SITE, MASTER)
})

test('preserves whitespace and newlines inside Git pathnames', t => {
  const { write, list } = fixture(t)
  write('engine/notes\nsite/é.txt')
  list(ROOT, ENGINE)
})

test('reports a missing merge base with a failing exit status', t => {
  const { git, run } = fixture(t)
  git('update-ref', '-d', 'refs/remotes/origin/main')
  const result = run(['--list'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /merge base with origin\/main.*git fetch origin/)
})

test('lists without execution and executes the same commands in order by default', t => {
  const { root, write, runWithStubs } = fixture(t)
  write('engine/bay/new.py')
  write('deploy/new.mjs')
  write('site/new.mjs')
  write('master/new.rs')
  const listed = runWithStubs(['--list'])
  assert.equal(listed.status, 0, listed.stderr)
  assert.deepEqual(listed.calls, [])
  assert.deepEqual(listed.stdout.trimEnd().split('\n'), [ROOT, ENGINE, SF, DEPLOY, SITE, MASTER])

  const run = runWithStubs([])
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(run.calls, [
    [ROOT, root], [ENGINE, root], [SF, root], [DEPLOY, root], [SITE, root],
    ['cargo test', join(root, 'master')],
  ])
  assert.match(run.stdout, /Verification passed \(6 commands\)/)
})

test('stops after a failed check and preserves its exit code', t => {
  const { root, write, runWithStubs } = fixture(t)
  write('engine/sf/new.mjs')
  const result = runWithStubs([], 'exit')
  assert.equal(result.status, 23)
  assert.deepEqual(result.calls, [[ROOT, root], [ENGINE, root]])
  assert.match(result.stderr, /engine run check failed \(exit 23\)/)
  assert.doesNotMatch(result.stdout, /Verification passed/)
})

test('treats a signaled check as a failure', t => {
  const { root, write, runWithStubs } = fixture(t)
  write('engine/sf/new.mjs')
  const result = runWithStubs([], 'signal')
  assert.equal(result.status, 1)
  assert.deepEqual(result.calls, [[ROOT, root], [ENGINE, root]])
  assert.match(result.stderr, /engine run check exited on SIGTERM/)
})

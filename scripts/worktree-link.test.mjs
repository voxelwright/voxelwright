import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const cli = join(import.meta.dirname, 'worktree-link.mjs')
const json = (file, value) => writeFileSync(file, JSON.stringify(value))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'worktree-link-'))
  const store = join(root, 'store')
  const env = { ...process.env, VW_NODE_MODULES_STORE: store, npm_config_offline: 'true', npm_config_cache: join(root, 'cache') }
  t.after(() => {
    execFileSync('chmod', ['-R', 'u+w', root])
    rmSync(root, { recursive: true })
  })
  const npm = (cwd, ...args) => execFileSync('npm', args, { cwd, env })
  json(join(root, 'package.json'), { name: 'tiny', version: '1.0.0' })
  writeFileSync(join(root, 'index.js'), 'module.exports = 42')
  npm(root, 'pack', '--silent')
  const main = join(root, 'main')
  const git = (...args) => execFileSync('git', ['-C', main, ...args])
  mkdirSync(join(main, 'engine'), { recursive: true })
  git('init', '-q')
  json(join(main, 'engine/package.json'), { name: 'fixture', dependencies: { tiny: 'file:' + join(root, 'tiny-1.0.0.tgz') } })
  npm(join(main, 'engine'), 'install', '--package-lock-only')
  git('add', 'engine')
  mkdirSync(join(main, 'engine/dist-sf/sf'), { recursive: true })
  writeFileSync(join(main, 'engine/dist-sf/sf/index.html'), '')
  json(join(main, 'engine/dist-sf/sf/current.json'), {})
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
  const worktree = name => {
    const cwd = join(root, name)
    git('worktree', 'add', '-q', '--detach', cwd)
    return cwd
  }
  const run = (cwd, ...args) => spawnSync(process.execPath, [cli, '--json', ...args], { cwd, env, encoding: 'utf8' })
  return { main, store, env, run, worktree }
}

function snapshot(dir) {
  return ['', ...readdirSync(dir, { recursive: true }).sort()].map(name => {
    const path = join(dir, name)
    const stat = lstatSync(path)
    assert.equal(stat.mode & 0o222, 0, path)
    return [name, stat.mode, stat.isFile() && readFileSync(path)]
  })
}

test('concurrent worktrees publish one sealed install that survives a real npm ci', async t => {
  const { store, env, worktree } = fixture(t)
  const a = worktree('a')
  const b = worktree('b')
  // Hold the first npm process until the second also reached the install step.
  const barrier = join(store, '..', 'barrier.cjs')
  writeFileSync(barrier, `
    const fs = require('node:fs')
    fs.writeFileSync(__dirname + '/ready-' + process.pid, '')
    const deadline = Date.now() + 10000
    while (fs.readdirSync(__dirname).filter(n => n.startsWith('ready-')).length < 2) {
      if (Date.now() > deadline) throw Error('second install never started')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  `)
  for (const cwd of [a, b]) {
    const file = join(cwd, 'engine/package.json')
    json(file, { ...JSON.parse(readFileSync(file)), scripts: { postinstall: `node "${barrier}"` } })
  }
  await Promise.all([a, b].map(cwd => promisify(execFile)(process.execPath, [cli], { cwd, env })))
  assert.equal(readdirSync(join(store, '..')).filter(name => name.startsWith('ready-')).length, 2)
  const hash = createHash('sha256').update(readFileSync(join(a, 'engine/package-lock.json'))).digest('hex').slice(0, 16)
  const folder = join(store, 'engine', hash)
  assert.deepEqual(readdirSync(join(store, 'engine')), [hash])
  for (const cwd of [a, b]) assert.equal(readlinkSync(join(cwd, 'engine/node_modules')), join(folder, 'node_modules'))
  const before = snapshot(folder)
  assert.ok(existsSync(join(folder, 'node_modules/tiny/index.js')))
  const result = spawnSync('npm', ['ci', '--prefix', 'engine'], { cwd: a, env, encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /EACCES|EPERM/)
  assert.deepEqual(snapshot(folder), before)

  // npm 11 can unlink the worktree entry and install a private copy instead of writing through it.
  const install = spawnSync('npm', ['install', '--prefix', 'engine'], { cwd: b, env, encoding: 'utf8' })
  if (install.status === 0) assert.ok(lstatSync(join(b, 'engine/node_modules')).isDirectory())
  else assert.match(install.stderr, /EACCES|EPERM/)
  assert.deepEqual(snapshot(folder), before)
  assert.equal(readlinkSync(join(a, 'engine/node_modules')), join(folder, 'node_modules'))
})

test('migrates legacy links, detects stale, broken and incomplete installs, respects local folders', t => {
  const { main, worktree, run } = fixture(t)
  const cwd = worktree('branch')
  const target = join(cwd, 'engine/node_modules')
  const old = join(main, 'engine/node_modules')
  mkdirSync(old)
  symlinkSync(old, target)
  const check = (status, pattern, ...args) => {
    const result = run(cwd, ...args)
    assert.equal(result.status, status, result.stdout + result.stderr)
    assert.match(result.stdout, pattern)
  }
  check(0, /replaced old shared link/)
  const first = readlinkSync(target)
  const file = join(cwd, 'engine/package-lock.json')
  writeFileSync(file, readFileSync(file, 'utf8') + '\n')
  check(1, /expected lockfile store/, '--check')
  check(0, /linked/)
  assert.notEqual(readlinkSync(target), first)
  check(0, /already/, '--check')
  check(0, /unlinked/, '--unlink')
  symlinkSync(join(cwd, 'gone'), target)
  check(1, /broken link/, '--check')
  rmSync(target)
  symlinkSync(cwd, target)
  check(1, /--force/)
  check(0, /linked/, '--force')
  check(0, /unlinked/, '--unlink')
  mkdirSync(target)
  check(1, /empty/, '--check')
  writeFileSync(join(target, 'other'), '')
  check(1, /lacks package tiny/, '--check')
  check(1, /lacks package tiny/, '--force')
  symlinkSync(join(first, 'tiny'), join(target, 'tiny'))
  check(0, /using local/, '--check')
  assert.ok(lstatSync(target).isDirectory())
  assert.ok(existsSync(old))
})

test('home uses a separate store when present and --no-modules leaves both alone', t => {
  const { main, store, run } = fixture(t)
  const home = join(main, 'home')
  mkdirSync(home)
  for (const file of ['package.json', 'package-lock.json']) writeFileSync(join(home, file), readFileSync(join(main, 'engine', file)))
  assert.equal(run(main, '--no-modules').status, 0)
  assert.ok(!existsSync(store))
  assert.equal(run(main).status, 0)
  assert.deepEqual(readdirSync(store).sort(), ['engine', 'home'])
  assert.equal(run(main, '--check').status, 0)
})

test('a failed install leaves the previous link and no partial store', t => {
  const { store, worktree, run } = fixture(t)
  const cwd = worktree('failure')
  assert.equal(run(cwd).status, 0)
  const target = join(cwd, 'engine/node_modules')
  const first = readlinkSync(target)
  const file = join(cwd, 'engine/package-lock.json')
  const lock = JSON.parse(readFileSync(file))
  delete lock.packages['node_modules/tiny']
  rmSync(join(store, '..', 'tiny-1.0.0.tgz'))
  json(file, lock)
  const failed = run(cwd)
  assert.equal(failed.status, 1)
  assert.match(JSON.parse(failed.stdout).modules[0].message, /npm ci/)
  assert.equal(readlinkSync(target), first)
  assert.equal(readdirSync(join(store, 'engine')).length, 1)
})

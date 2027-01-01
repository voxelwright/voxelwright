import { coreCacheKeyFor } from '../engine/core/build.ts'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const cli = join(import.meta.dirname, 'worktree-link.ts')
const json = (file, value) => writeFileSync(file, JSON.stringify(value))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'worktree-link-'))
  const store = join(root, 'store')
  const env = { ...process.env, VW_NODE_MODULES_STORE: store, npm_config_offline: 'true', npm_config_cache: join(root, 'cache'), npm_config_loglevel: 'error' }
  delete env.NPM_CONFIG_LOGLEVEL // npm reads either spelling, and a parent shell's would win.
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

test('a silent npm caller still gets the npm ci diagnostic when the tarball is missing', t => {
  const { store, worktree, env, run } = fixture(t)
  rmSync(join(store, '..', 'tiny-1.0.0.tgz'))
  env.npm_config_loglevel = 'silent'
  const failed = run(worktree('silent'))
  assert.equal(failed.status, 1)
  const message = JSON.parse(failed.stdout).modules[0].message
  assert.match(message, /npm ci/)
  assert.match(message, /ENOENT/)
  assert.match(message, /tiny-1\.0\.0\.tgz/)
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

function coreFixture(t) {
  const { main, env, run } = fixture(t)
  rmSync(join(main, 'engine/dist-sf'), { recursive: true })
  const engineDir = join(main, 'engine'), page = join(engineDir, 'page'), core = join(engineDir, 'core')
  const cache = env.VW_CORE_CACHE = join(main, 'cache')
  const bin = join(main, 'bin')
  for (const dir of [page, core, cache, bin, join(engineDir, 'perf')]) mkdirSync(dir)
  // Independent of whether the host has Rust or Binaryen installed.
  for (const [name, version] of [['rustc', 'rustc 1.85.0 (abc)'], ['wasm-opt', 'wasm-opt version 123']]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 })
  }
  env.PATH = bin + ':' + env.PATH
  writeFileSync(join(core, 'lib.rs'), '')
  writeFileSync(join(page, 'core-meta.ts'), 'stamp')
  writeFileSync(join(engineDir, 'perf/wasm-symbols.mjs'), 'extractor')
  const git = (...args) => execFileSync('git', args, { cwd: main, encoding: 'utf8' }).trim()
  git('add', 'engine/core', 'engine/page', 'engine/perf')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'core')
  const tree = git('rev-parse', 'HEAD:engine/core')
  const key = (profile, options = {}) => coreCacheKeyFor({
    engineDir, env, profile, browser: false, symbols: false, optVersion: 'wasm-opt version 123', ...options,
  })
  const files = ['core.wasm', 'brotli.wasm', 'engine-sound.wasm']
  const seed = (profile, options, omit) => {
    const base = join(cache, key(profile, options))
    for (const file of files) if (file !== omit) writeFileSync(base + (file === 'core.wasm' ? '.wasm' : '.' + file), profile + file)
    return base
  }
  const link = (...args) => {
    const result = run(main, '--no-modules', ...args)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const output = JSON.parse(result.stdout)
    assert.ok(output.ok && output.distOk && output.modules.length === 0)
    if (output.core !== null) assert.equal(output.core.ok, true)
    return output.core
  }
  return { env, page, core, tree, files, key, seed, link }
}

test('core cache keys retain the build CLI format', t => {
  const { key, tree } = coreFixture(t)
  const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 12)
  const base = tree + '-rustc_1.85.0_abc_-remap1-'
  const flags = hash('-O3 --one-caller-inline-max-function-size=2000')
  assert.equal(key('release'), base + 'release-full-wasm-opt_version_123-' + flags + '-' + hash('stamp'))
  assert.equal(key('release', { optVersion: null }), base + 'release-full-noopt-' + hash('stamp'))
  assert.equal(key('fast-wasm', { browser: true, symbols: true }), base + 'fast-wasm-browser-' + hash('stamp') + '-symbols-' + hash('extractor'))
})

test('core hydration prefers release and makes independent copies of the matching set', t => {
  const { page, files, seed, link, tree } = coreFixture(t)
  seed('fast-wasm')
  const base = seed('release')
  writeFileSync(join(page, 'core.symbols.json'), 'stale')
  writeFileSync(join(page, 'brotli.wasm'), 'stale')
  const result = link()
  assert.equal(result.state, 'copied')
  assert.equal(result.profile, 'release')
  assert.equal(result.key, tree.slice(0, 12))
  assert.ok(!existsSync(join(page, 'core.symbols.json')))
  for (const file of files) {
    const path = join(page, file)
    assert.ok(lstatSync(path).isFile())
    assert.equal(readFileSync(path, 'utf8'), 'release' + file)
    writeFileSync(path, 'local')
    assert.equal(readFileSync(base + (file === 'core.wasm' ? '.wasm' : '.' + file), 'utf8'), 'release' + file)
  }
  for (const args of [[], ['--unlink'], ['--check']]) assert.equal(link(...args).state, 'own')
  for (const file of files) assert.equal(readFileSync(join(page, file), 'utf8'), 'local')
})

test('core misses are optional and only complete full builds qualify', t => {
  const { page, seed, link } = coreFixture(t)
  assert.equal(link().state, 'miss')
  seed('release', { browser: true })
  seed('fast-wasm', { symbols: true })
  seed('release', {}, 'brotli.wasm')
  seed('fast-wasm', {}, 'engine-sound.wasm')
  assert.equal(link().state, 'miss')
  seed('fast-wasm')
  assert.equal(link('--check').state, 'cached')
  assert.equal(link('--no-core'), null)
  assert.equal(link('--unlink').state, 'skip')
  assert.deepEqual(readdirSync(page), ['core-meta.ts'])
  assert.equal(link().profile, 'fast-wasm')
  assert.equal(readFileSync(join(page, 'core.wasm'), 'utf8'), 'fast-wasmcore.wasm')
})

test('compiler overrides, dirty sources and dangling core links prevent writes', t => {
  const { env, core, page, seed, link } = coreFixture(t)
  seed('release')
  env.RUSTFLAGS = '-C opt-level=1'
  assert.equal(link().state, 'miss')
  delete env.RUSTFLAGS
  writeFileSync(join(core, 'lib.rs'), 'changed')
  assert.equal(link().state, 'dirty')
  assert.deepEqual(readdirSync(page), ['core-meta.ts'])
  symlinkSync('missing', join(page, 'core.wasm'))
  assert.equal(link().state, 'own')
  assert.equal(readlinkSync(join(page, 'core.wasm')), 'missing')
})

test('helpers missing beside an existing core.wasm are copied alone', t => {
  const { page, files, seed, link, tree } = coreFixture(t)
  seed('release')
  for (const file of files) if (file !== 'brotli.wasm') writeFileSync(join(page, file), 'local' + file)
  writeFileSync(join(page, 'core.symbols.json'), 'local symbols')
  const contents = () => Object.fromEntries(readdirSync(page).sort().map(file => [file, readFileSync(join(page, file), 'utf8')]))
  const before = contents()
  const checked = link('--check')
  assert.equal(checked.state, 'own')
  assert.equal(checked.warning, undefined)
  assert.equal(checked.message, `left existing core.wasm untouched; missing brotli.wasm, cached (release ${tree.slice(0, 12)})`)
  assert.equal(link('--unlink').message, 'left existing core.wasm untouched')
  assert.deepEqual(contents(), before)
  const copied = link()
  assert.equal(copied.state, 'own')
  assert.equal(copied.message, `left existing core.wasm untouched; copied missing brotli.wasm (release ${tree.slice(0, 12)})`)
  assert.deepEqual(contents(), { ...before, 'brotli.wasm': 'releasebrotli.wasm' })
  assert.deepEqual(link(), { ok: true, state: 'own', message: 'left existing core.wasm untouched' })
  rmSync(join(page, 'brotli.wasm'))
  rmSync(join(page, 'engine-sound.wasm'))
  assert.match(link().message, /copied missing brotli\.wasm, engine-sound\.wasm/)
})

test('helpers missing beside core.wasm and in no cached build are named in a warning', t => {
  const { env, core, page, seed, link } = coreFixture(t)
  writeFileSync(join(page, 'core.wasm'), 'local')
  writeFileSync(join(page, 'engine-sound.wasm'), 'local')
  const warned = (...args) => {
    const result = link(...args)
    assert.equal(result.state, 'own')
    assert.equal(result.message, 'left existing core.wasm untouched')
    assert.match(result.warning, /missing brotli\.wasm beside core\.wasm.*npm --prefix engine run core/)
    assert.doesNotMatch(result.warning, /engine-sound/)
    assert.deepEqual(readdirSync(page).sort(), ['core-meta.ts', 'core.wasm', 'engine-sound.wasm'])
    assert.equal(readFileSync(join(page, 'core.wasm'), 'utf8'), 'local')
  }
  warned()
  warned('--check')
  seed('release')
  writeFileSync(join(core, 'lib.rs'), 'changed')
  warned()
  const text = spawnSync(process.execPath, [cli, '--no-modules'], { cwd: join(page, '..'), env, encoding: 'utf8' })
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /^ok {2}left existing core\.wasm untouched\nwarn {2}missing brotli\.wasm/m)
})

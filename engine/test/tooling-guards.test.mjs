// The six ways a tool here let a caller fool themselves, each refused or said (#2872). No GPU, browser or core.wasm.
// `runners` runs these (runners.test.mjs imports this file); by hand: node engine/test/tooling-guards.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { coreBuildOf, readStamp, stampCore } from '../page/core-meta.ts'
import { devCoreProblem, inspectDistCore, staleLinkedDist } from '../perf/dist-guard.mjs'
import { EVERY, covering } from './changed.mjs'
import { faultRecord } from './play-gate.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(ROOT, path), 'utf8')
const node = (args, options = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000, ...options })
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'vw-guards-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }

/** The smallest module there is, stamped. */
const EMPTY = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const LEGACY = { rustc: 'rustc 1.2.3', wasmOpt: null, optFlags: null }
const OPTIMISED = { rustc: 'rustc 1.2.3', wasmOpt: 'wasm-opt version 134', optFlags: '-O3' }
function dist(dir, stamp, core = 'assets/core-0a1b2c3d.wasm') {
  mkdirSync(join(dir, 'sf'), { recursive: true })
  writeFileSync(join(dir, 'sf', 'index.html'), '<!doctype html>')
  if (core) {
    mkdirSync(dirname(join(dir, core)), { recursive: true })
    writeFileSync(join(dir, core), stamp ? stampCore(EMPTY, stamp) : EMPTY)
  }
  return dir
}

test('a core names its Cargo profile, and one stamped before that still reads as it did', async () => {
  const stamp = { ...LEGACY, profile: 'fast-wasm' }
  assert.deepEqual(readStamp(stampCore(EMPTY, stamp)), stamp)
  assert.equal((await coreBuildOf(stampCore(EMPTY, stamp))).profile, 'fast-wasm')
  assert.deepEqual(readStamp(stampCore(EMPTY, OPTIMISED)), OPTIMISED)
  assert.ok(!('profile' in await coreBuildOf(stampCore(EMPTY, OPTIMISED))))
  assert.equal(readStamp(stampCore(EMPTY, { ...LEGACY, profile: 7 })), null)
  assert.match(read('engine/core/build.mjs'), /const stamp = \{[^}]*\bprofile \}/)
})

test('a built folder is told a release build or not, from the core it serves', (t) => {
  const dir = scratch(t)
  const told = (name, stamp, core) => { const { profile, release } = inspectDistCore(dist(join(dir, name), stamp, core)); return [profile, release] }
  assert.deepEqual(told('release', { ...LEGACY, profile: 'release' }), ['release', true])
  assert.deepEqual(told('fast', { ...LEGACY, profile: 'fast-wasm' }), ['fast-wasm', false])
  assert.deepEqual(told('dev', { ...LEGACY, profile: 'dev-wasm' }, 'page/core.wasm'), ['dev-wasm', false])
  assert.deepEqual(told('old-release', OPTIMISED), ['release', true])
  assert.deepEqual(told('old-fast', LEGACY), ['non-release', false])
  assert.deepEqual(told('unstamped', null), ['unstamped', false])
  assert.deepEqual(told('none', null, null), ['missing', false])
  assert.equal(devCoreProblem(join(dir, 'release')), null)
})

test('ab.mjs refuses a folder whose core is not a release build, before it queues anything', (t) => {
  const dir = scratch(t), good = dist(join(dir, 'good'), { ...LEGACY, profile: 'release' }), bad = dist(join(dir, 'bad'), { ...LEGACY, profile: 'fast-wasm' })
  // (--out is a file, so a series the guard lets through stops there and never queues a capture.)
  const out = join(dir, 'a-file')
  writeFileSync(out, '')
  const run = (base, cand, ...more) => node(['engine/perf/ab.mjs', 'run', '--base', base, '--cand', cand, '--preset', 'clay-calm', '--out', out, ...more], { env: { ...process.env, VW_HEAVY_JOB: '' } })
  for (const [base, cand, flag] of [[good, bad, '--cand'], [bad, good, '--base']]) {
    const r = run(base, cand)
    assert.equal(r.status, 64, r.stderr)
    assert.ok(r.stderr.includes(`${flag} ${bad} has a core.wasm of profile "fast-wasm"`), r.stderr)
    assert.match(r.stderr, /node engine\/core\/build\.mjs --release && node engine\/sf\/build\.mjs --fast --out <dir>/)
  }
  const allowed = run(good, bad, '--allow-dev-wasm')
  assert.match(allowed.stderr, /ab: warning: --cand .* "fast-wasm"/)
  assert.doesNotMatch(allowed.stderr, /measures it anyway\)/)
  assert.doesNotMatch(run(good, good).stderr, /core\.wasm of profile/)
  assert.equal(node(['engine/perf/ab.mjs', 'run', '--base', bad, '--cand', bad, '--preset', 'clay-calm', '--dry-run']).status, 0)
  assert.match(node(['engine/perf/ab.mjs', '--help']).stdout, /\[--allow-dev-wasm\]/)
})

test('the play gate keeps GPU errors and frames from outside the window in its JSON, as a void run', () => {
  const smooth = { ok: true, failures: [], facts: {} }
  assert.deepEqual(faultRecord(smooth, { gpuErrors: undefined, outsideWindow: '' }), { verdict: smooth, gpuErrors: [], outsideWindow: false })
  assert.deepEqual(faultRecord(smooth, { gpuErrors: ['bad bind group'], outsideWindow: '' }), { verdict: { ...smooth, ok: false, void: true, voidReason: 'gpu-error' }, gpuErrors: ['bad bind group'], outsideWindow: false })
  const outside = faultRecord(smooth, { gpuErrors: [], outsideWindow: 'the frames add up to more' })
  assert.deepEqual([outside.verdict.void, outside.verdict.voidReason, outside.verdict.ok, outside.outsideWindow], [true, 'outside-window', false, true])
  assert.equal(faultRecord({ ...smooth, void: 'pid 7 drew too' }, { gpuErrors: ['x'] }).verdict.void, 'pid 7 drew too')
  const gate = read('engine/test/play-gate.mjs')
  assert.match(gate, /const out = \{.*\.\.\.faultRecord\(verdict, \{ gpuErrors: got\.gpuErrors, outsideWindow \}\)/)
  assert.match(gate, /const out = \{.*\bcoreProfile:.*\bstaleDistWarning\b/)
})

test('a linked build older than the code beside it is said, and only then', (t) => {
  const dir = scratch(t), repo = join(dir, 'repo'), built = dist(join(dir, 'main-dist'), OPTIMISED), link = join(dir, 'dist-sf')
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr) }
  mkdirSync(join(repo, 'engine', 'page'), { recursive: true })
  mkdirSync(join(repo, 'engine', 'core'), { recursive: true })
  writeFileSync(join(repo, 'engine', 'page', 'a.ts'), '1')
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one')
  symlinkSync(built, link)
  const index = join(built, 'sf', 'index.html'), at = (ms) => utimesSync(index, new Date(ms), new Date(ms))
  at(Date.now() + 60_000)
  assert.equal(staleLinkedDist(link, repo), null)
  at(Date.now() - 3_600_000)
  assert.match(staleLinkedDist(link, repo), /is a link to .*commit [0-9a-f]+ changed the city's sources after it was built.*--dist <dir>/)
  assert.ok(staleLinkedDist(`${link}/`, repo), 'a trailing slash is the same link')
  assert.equal(staleLinkedDist(built, repo), null, 'a folder of its own is not a linked one')
  at(Date.now() + 60_000)
  writeFileSync(join(repo, 'engine', 'core', 'b.rs'), '2')
  assert.match(staleLinkedDist(link, repo), /1 uncommitted change to the city's sources \(engine\/core\/b\.rs\)/)
  rmSync(join(repo, 'engine', 'core', 'b.rs'))
  for (const [path, stale] of [['games/voxels-world/places/sf/physics-bridge.ts', true], ['kits/open-world/a.ts', true], ['engine/sf/a.mjs', true], ['engine/kit/a.ts', true], ['engine/runtime/a.ts', true], ['games/voxels-world/test/a.mjs', false], ['guide/a.md', false]]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), '3')
    assert.equal(Boolean(staleLinkedDist(link, repo)), stale, path)
    rmSync(join(repo, path))
  }
  for (const tool of ['play-gate', 'demolition-memory']) assert.match(read(`engine/test/${tool}.mjs`), /if \(staleDistWarning\) console\.error/, tool)
})

test('the SF build refuses to write through a link, and leaves what it points at alone', (t) => {
  const dir = scratch(t), built = dist(join(dir, 'main-dist'), OPTIMISED), link = join(dir, 'dist-sf')
  symlinkSync(built, link)
  const r = node(['engine/sf/build.mjs', '--fast', '--out', link])
  assert.equal(r.status, 1, r.stderr)
  assert.ok(r.stderr.includes(`refusing to build into linked symlink ${link}; pass --out <dir> (e.g. node engine/sf/build.mjs --fast --out /tmp/sf-qa)`), r.stderr)
  assert.deepEqual(readdirSync(built).sort(), ['assets', 'sf'])
})

test('one file of the core runs its own checks; what the core is built on runs everything', () => {
  const src = 'engine/core/src/'
  for (const [file, wanted] of [
    ['acoustics.rs', ['acoustics', 'sound']], ['ffi/acoustics.rs', ['acoustics']],
    ['nav/rvo.rs', ['nav-rvo', 'crowd-wiring', 'eqs-perception']], ['ffi/nav.rs', ['nav-rvo']],
    ['bodies/carve.rs', ['blast', 'blast-core', 'building-damage', 'perf-tape']], ['bodies/living/vehicle/tyres.rs', ['drive-lab', 'fleet-handling']],
    ['bodies/mod.rs', ['blast', 'even-car', 'wire-compat', 'frame-worker-fixes', 'paged-turns', 'paged-watchdog', 'world-fold']], ['bodies/living/flyer/rotorcraft.rs', ['flight', 'rotorcraft-worker']], ['ffi/living.rs', ['living']],
  ]) {
    const { names } = covering([src + file])
    assert.ok(!names.has(EVERY), file)
    for (const name of ['core', 'types', 'ffi-abi', ...wanted]) assert.ok(names.has(name), `${file} runs ${name}`)
  }
  for (const file of [...['lib', 'abi_check', 'ffi/mod', 'ffi/world', 'kinds', 'simd', 'perception', 'paged/mod', 'support/mod'].map((f) => `${src}${f}.rs`), 'engine/core/Cargo.toml', 'engine/core/build.mjs', 'engine/core/.cargo/config.toml']) assert.ok(covering([file]).names.has(EVERY), file)
  // Every name is a check that exists: a misspelt one would be run by nobody.
  const checks = new Set([...read('engine/test/all.mjs').matchAll(/^\s*\['([\w-]+)', '/gm)].map((m) => m[1]))
  for (const file of ['acoustics.rs', 'nav/mod.rs', 'bodies/mod.rs']) assert.deepEqual([...covering([src + file]).names].filter((name) => !checks.has(name)), [], file)
})

test('the root check ends by saying it ran no engine code, passed or failed, unless it did', (t) => {
  // The real script over checks of its own: the repository's would clear the .check logs of a run in progress.
  const dir = scratch(t)
  mkdirSync(join(dir, 'scripts'))
  copyFileSync(join(ROOT, 'scripts/check.mjs'), join(dir, 'scripts/check.mjs'))
  writeFileSync(join(dir, 'scripts/json-merge.mjs'), 'export const installMergeDriver = () => {}')
  writeFileSync(join(dir, 'scripts/worktree-link.mjs'), 'export const linkNodeModules = () => []')
  writeFileSync(join(dir, 'scripts/checks.mjs'), `export const CHECKS = [{ name: 'good', cwd: '.', run: ['node', '-e', ''] }, { name: 'bad', cwd: '.', run: ['node', '-e', 'process.exit(1)'] }, { name: 'engine-car', cwd: '.', profiles: ['car'], profileOnly: true, run: ['node', 'test/all.mjs'] }, { name: 'quick', cwd: '.', profiles: ['fast'], run: ['node', '-e', ''] }]
export const ENGINE_PROFILES = {}, PROFILES = { fast: {}, car: {} }, engineCheckNames = () => [], profileProblems = () => [], failureExcerpt = () => ''`)
  mkdirSync(join(dir, 'test'))
  writeFileSync(join(dir, 'test/all.mjs'), '')
  for (const slice of [['--profile=car'], ['--only', 'engine-car']]) {
    const r = node([join(dir, 'scripts/check.mjs'), ...slice], { cwd: dir })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /no engine code/, slice.join(' '))
  }
  for (const [args, status] of [[['--only', 'good'], 0], [['--only', 'bad'], 1], [['--profile=fast'], 0]]) {
    const r = node([join(dir, 'scripts/check.mjs'), ...args], { cwd: dir })
    assert.equal(r.status, status, r.stdout + r.stderr)
    assert.equal(r.stdout.trimEnd().split('\n').at(-1), 'note: root check covers docs, skills, hygiene and lints only (no engine code). For engine changes run: npm --prefix engine run check -- --changed')
  }
})

test('the core does not compile for wasm32 without SIMD', (t) => {
  const guard = /#\[cfg\(all\(target_arch = "wasm32", not\(target_feature = "simd128"\)\)\)\]\ncompile_error!\([\s\S]*?\);/.exec(read('engine/core/src/lib.rs'))?.[0]
  assert.ok(guard, 'engine/core/src/lib.rs has the guard')
  assert.match(read('engine/core/.cargo/config.toml'), /\+simd128/)
  const dir = scratch(t), file = join(dir, 'guard.rs')
  writeFileSync(file, `#![no_std]\n${guard}\n`)
  const rustc = (...more) => spawnSync('rustc', ['--target', 'wasm32-unknown-unknown', '--crate-type', 'lib', '--emit', 'metadata', '--out-dir', dir, ...more, file], { encoding: 'utf8' })
  const with128 = rustc('-C', 'target-feature=+simd128')
  if (with128.error || /can't find crate for `core`/.test(with128.stderr)) return t.skip('no rustc with the wasm32-unknown-unknown target here: only the source was read')
  assert.equal(with128.status, 0, with128.stderr)
  const without = rustc()
  assert.notEqual(without.status, 0)
  assert.match(without.stderr, /engine\/core wasm32 builds require \+simd128/)
})

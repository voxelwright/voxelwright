// The six ways a tool here let a caller fool themselves, each refused or said (#2872). No GPU, browser or core.wasm.
// `runners` runs these (runners.test.mjs imports this file); by hand: node engine/test/tooling-guards.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { Console } from 'node:console'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import { brotliCompressSync } from 'node:zlib'
import ts from 'typescript'
import { LANDMARK_STUB_STEP } from '../page/bay/landmark-demand.ts'
import { BUILDING_INPUTS } from '../page/building-inputs.ts'
import { coreBuildOf, readStamp, stampCore } from '../page/core-meta.ts'
import { walkPlayerModules } from '../player/build.ts'
import { plain } from '../player/serve.ts'
import { found, moduleOf, plugger } from '../plugins.ts'
import { openTo } from '../serve/open.ts'
import { SF_REQUIRED_MODULES, walkSfModules } from '../sf/build.ts'
import { createAssetPlugin } from '../sf/bundle.ts'
import { AUDIO_MCP_TOOLS } from '../sound/workbench/mcp.ts'
import { DEFAULT_SPAWN_TURN_WAIT_MS, GameSessionHub, STUDIO_MODULE_PREFIX, askedSpawnTimeoutMs, compositeShot, hasOwnLocalSfDist, inspectSfDist, isWorktreeOf, shouldUseSfOverlay, studioModuleHandler } from '../studio/game-hub.ts'
import { CORE_GAME_TOOLS, compactSessionSummary, compactSnapshotPayload, createMcpHandler, formatMcpText, guardStdioJsonRpc, resolveToolTimeoutMs } from '../studio/mcp.ts'
import { motionTools } from '../studio/motion.ts'
import { perfTools } from '../studio/perf.ts'
import { shaderTools } from '../studio/shader.ts'
import { paceExtension } from '../page/pace-probe.ts'
import { createRaceTuner, raceTunerExtension } from '../page/race-tuner.ts'
import { streamExtension } from '../page/stream-probe.ts'
import * as agentBridge from '../page/studio/agent-bridge.ts'
import { StudioExtensionRegistry } from '../page/studio/ext.ts'
import { registerBuiltInExtensions } from '../page/studio/extensions.ts'
import { devCoreProblem, inspectDistCore, staleLinkedDist } from '../perf/dist-guard.mjs'
import { SOURCE_PATH, binaryPathFor } from '../perf/vk-shader-isa/build.mjs'
import { canReuseReleaseCore } from './all.mjs'
import { EVERY, RULES, covering } from './changed.mjs'
import * as kit from './kit.mjs'
import { PRESETS, captureArgs } from '../perf/ab-lib.mjs'
import { LAPS, PLAY_GATE_FLAGS, PLAY_GATE_USAGE, buildFrameSeries, faultRecord, probeOwnerScreen, validatePlayGateArgs, writeFrameSeries } from './play-gate.mjs'
import { boundTo } from './lib/bound-city.ts'
import { openCity } from './lib/city.ts'
import { SCREEN } from './lib/screen165.ts'

// These tests, and those of runners.test.mjs which imports this file, say for themselves which slot of the heavy queue a
// child is in. Run in a CPU slot, its class would reach their stubbed browser launches and kit.mjs would refuse them.
delete process.env.VW_HEAVY_CLASS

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
  assert.match(read('engine/core/build.ts'), /const stamp = \{[^}]*\bprofile \}/)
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
    assert.match(r.stderr, /node engine\/core\/build\.ts --release && node engine\/sf\/build\.ts --fast --out <dir>/)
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
  const r = node(['engine/sf/build.ts', '--fast', '--out', link])
  assert.equal(r.status, 1, r.stderr)
  assert.ok(r.stderr.includes(`refusing to build into linked symlink ${link}; pass --out <dir> (e.g. node engine/sf/build.ts --fast --out /tmp/sf-qa)`), r.stderr)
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
  for (const file of [...['lib', 'abi_check', 'ffi/mod', 'ffi/world', 'kinds', 'simd', 'perception', 'paged/mod', 'support/mod'].map((f) => `${src}${f}.rs`), 'engine/core/Cargo.toml', 'engine/core/build.ts', 'engine/core/.cargo/config.toml']) assert.ok(covering([file]).names.has(EVERY), file)
  // Every name is a check that exists: a misspelt one would be run by nobody.
  const checks = new Set([...read('engine/test/all.mjs').matchAll(/^\s*\['([\w-]+)', '/gm)].map((m) => m[1]))
  for (const file of ['acoustics.rs', 'nav/mod.rs', 'bodies/mod.rs']) assert.deepEqual([...covering([src + file]).names].filter((name) => !checks.has(name)), [], file)
})

test('the root check ends by saying it ran no engine code, passed or failed, unless it did', (t) => {
  // The real script over checks of its own: the repository's would clear the .check logs of a run in progress.
  const dir = scratch(t)
  mkdirSync(join(dir, 'scripts'))
  copyFileSync(join(ROOT, 'scripts/check.ts'), join(dir, 'scripts/check.ts'))
  writeFileSync(join(dir, 'scripts/json-merge.ts'), 'export const installMergeDriver = () => {}')
  writeFileSync(join(dir, 'scripts/worktree-link.ts'), 'export const linkNodeModules = () => []')
  writeFileSync(join(dir, 'scripts/checks.ts'), `export const CHECKS = [{ name: 'good', cwd: '.', run: ['node', '-e', ''] }, { name: 'bad', cwd: '.', run: ['node', '-e', 'process.exit(1)'] }, { name: 'engine-car', cwd: '.', profiles: ['car'], profileOnly: true, run: ['node', 'test/all.mjs'] }, { name: 'quick', cwd: '.', profiles: ['fast'], run: ['node', '-e', ''] }]
export const ENGINE_PROFILES = {}, PROFILES = { fast: {}, car: {} }, engineCheckNames = () => [], profileProblems = () => [], failureExcerpt = () => ''`)
  mkdirSync(join(dir, 'test'))
  writeFileSync(join(dir, 'test/all.mjs'), '')
  for (const slice of [['--profile=car'], ['--only', 'engine-car']]) {
    const r = node([join(dir, 'scripts/check.ts'), ...slice], { cwd: dir })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /no engine code/, slice.join(' '))
  }
  for (const [args, status] of [[['--only', 'good'], 0], [['--only', 'bad'], 1], [['--profile=fast'], 0]]) {
    const r = node([join(dir, 'scripts/check.ts'), ...args], { cwd: dir })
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

// ── A module renamed to TypeScript is treated as it was (#2877). Each on a temporary renamed copy. ──

const put = (dir, path, body) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), body); return join(dir, path) }
const copy = (from, dir, to = from) => { mkdirSync(dirname(join(dir, to)), { recursive: true }); cpSync(join(ROOT, from), join(dir, to), { recursive: true, filter: (f) => !f.includes('node_modules') }) }

test('--changed follows a helper of the checks that was renamed to .ts (#2877)', (t) => {
  const dir = scratch(t)
  copy('engine/test/changed.mjs', dir)
  put(dir, 'engine/test/zz-lent.ts', 'export const a: number = 1\n')
  put(dir, 'engine/test/zz-borrows.ts', "import { a } from './zz-lent.ts'\n")
  put(dir, 'engine/test/zz-read.json', '{}')
  put(dir, 'engine/test/zz-reads.ts', "const file: string = 'zz-read.json'\n")
  mkdirSync(join(dir, 'kits/test'), { recursive: true }); mkdirSync(join(dir, 'games/voxels-world/test'), { recursive: true })
  const r = node(['--input-type=module', '-e', "const { covering } = await import('./engine/test/changed.mjs'); console.log(JSON.stringify(['zz-lent.ts', 'zz-read.json'].map((f) => [...covering(['engine/test/' + f]).names])))"], { cwd: dir })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), [['zz-lent', 'zz-borrows'], ['zz-reads']])
})

/** The environment without what a git hook sets for its checks: it would point git at the hook's repository, whatever `cwd` is. */
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX'].includes(name)))

/**
 * The files of a checkout, both lists only of what is on the disk: git still lists a file that was deleted and not staged.
 * `tracked` is what a check reads and accuses. `present` is what a name may mean: a new file before its `git add` counts
 * too, one that git ignores never does (#3004).
 */
function repoFiles(root = ROOT) {
  const list = (...args) => {
    const r = spawnSync('git', ['ls-files', '-z', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, env: gitEnv() })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.split('\0').filter((file) => file && !file.endsWith('/') && existsSync(join(root, file))) // `dir/` is a repository inside this one
  }
  const tracked = list('--cached')
  return { tracked, present: [...new Set([...tracked, ...list('--others', '--exclude-standard')])] }
}

/** What the rules of --changed, the workflows, the git hooks and the shell scripts of a checkout name that is not there. */
function goneNames(root, rules) {
  const { tracked, present } = repoFiles(root), text = (file) => readFileSync(join(root, file), 'utf8')
  const there = (name) => present.some((file) => file.endsWith(name)), gone = []
  /** Names of files on another machine that a script has to know by their old name: it removes them there. */
  const OLD = new Set(['services/deploy/play-server/install.sh: update.mjs'])
  /** Each name a pattern gives with its extension, by itself or in a group. */
  const named = (pattern) => [...pattern.replaceAll('\\', '').matchAll(/(?:\((?:\?:)?([\w|/-]+)\)|([\w-]+))\.(m?js|ts)\b/g)].flatMap(([, group, one, ext]) => (group ?? one).split('|').map((name) => `${name}.${ext}`))
  for (const [rule, what] of rules) {
    if (!present.some((file) => rule.test(file))) gone.push(`${what}: ${rule} matches no file`)
    gone.push(...named(rule.source).filter((name) => !there(name)).map((name) => `${what}: ${name}`))
  }
  for (const file of tracked.filter((name) => name.startsWith('.github/workflows/')))
    gone.push(...named(text(file)).filter((name) => !there(name)).map((name) => `${file}: ${name}`))
  for (const file of tracked.filter((name) => name.endsWith('.sh') || name.startsWith('.githooks/')))
    for (const [name] of text(file).matchAll(/[\w-]+\.(?:mjs|ts)\b/g)) if (!there(`/${name}`) && !OLD.has(`${file}: ${name}`)) gone.push(`${file}: ${name}`)
  // `$here/pack.mjs` is the file beside the script, whatever else has that name.
  for (const file of tracked.filter((name) => name.endsWith('.sh')))
    for (const [, name] of text(file).matchAll(/\$here\/([\w/-]+\.(?:mjs|ts))\b/g)) if (!present.includes(join(dirname(file), name))) gone.push(`${file}: $here/${name}`)
  return gone
}

/** What the programs that a checkout gives to node as text import that is not there. */
function goneImports(root) {
  const { tracked, present } = repoFiles(root), gone = []
  for (const file of tracked.filter((name) => /\.(mjs|ts|sh|yml|json)$/.test(name) && !/(^|\/)test\/|\.test\./.test(name)))
    for (const [, name] of readFileSync(join(root, file), 'utf8').matchAll(/\bimport\(\s*\\?["'`]\.{1,2}\/([\w./-]+\.mjs)\\?["'`]/g)) if (!present.some((there) => `/${there}`.endsWith(`/${name.replace(/^(\.\.?\/)+/, '')}`))) gone.push(`${file}: ${name}`)
  return gone
}

/** The paths built from pieces in a checkout that name a file by the name it had before it was renamed to .ts. */
function goneJoins(root) {
  const { tracked, present } = repoFiles(root), gone = []
  const ends = (files) => new Set(files.flatMap((file) => file.split('/').map((_, at, parts) => parts.slice(at).join('/'))))
  // Only a tracked .ts says that a file was renamed: a new one may have the name of a file that is made while it runs.
  const there = ends(present), renamed = ends(tracked)
  for (const file of tracked.filter((name) => /\.(m?js|ts)$/.test(name) && !name.startsWith('scripts/typescript/'))) {
    for (const [, dirs, stem, ext] of readFileSync(join(root, file), 'utf8').matchAll(/((?:['"`][\w./-]+['"`], *)+)['"`]([\w./-]+)\.(m?js)['"`]/g)) {
      const path = [...dirs.matchAll(/[\w./-]+/g)].map(([dir]) => dir.replace(/^(\.\.?(\/|$))+/, '')).filter(Boolean).concat(stem).join('/')
      if (!there.has(`${path}.${ext}`) && renamed.has(`${path}.ts`)) gone.push(`${file}: ${path}.${ext}`)
    }
  }
  return gone
}

test('a rule of --changed, a workflow, a git hook and a shell script name files that are there (#2877)', () => {
  // A renamed file leaves its rule matching nothing, and its checks are skipped without a word. A name in a group,
  // `(pack|dress)\.mjs`, is one that a search for the file's name does not find.
  assert.deepEqual(goneNames(ROOT, RULES), [])
})

test('a program given to node as text imports a file that is there (#2877)', () => {
  // `node -e "import('./site.config.mjs')"` resolves from the folder it runs in, so no import check and no converter sees it.
  assert.deepEqual(goneImports(ROOT), [])
})

test('a path built from pieces names a file that is there, not one renamed to .ts (#2877)', () => {
  // A folder and a name given to `join` are no import: neither the type check nor a search for the whole path sees them.
  assert.deepEqual(goneJoins(ROOT), [])
})

test('a new file counts as there before git add; a deleted one and an ignored one do not (#3004)', (t) => {
  const repo = scratch(t)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv() }); assert.equal(r.status, 0, r.stderr) }
  const rules = ['kept', 'fresh', 'deleted', 'ignored'].map((name) => [new RegExp(`^engine\\/test\\/${name}\\.ts$`), name])
  const gone = (name) => [`${name}: ${rules.find(([, what]) => what === name)[0]} matches no file`, `${name}: ${name}.ts`]
  put(repo, '.gitignore', 'ignored.ts\nnode_modules/\n')
  put(repo, 'engine/test/kept.ts', '')
  put(repo, 'engine/test/deleted.ts', '')
  put(repo, 'tools/run.sh', 'node engine/test/fresh.ts\nnode "$here/beside.ts"\nnode engine/test/deleted.ts\n')
  put(repo, '.github/workflows/check.yml', 'run: node engine/test/fresh.ts\n')
  put(repo, 'tools/program.sh', `node -e "import('./fresh-program.mjs')"\n`)
  put(repo, 'joins.ts', "join(ROOT, 'engine', 'made.mjs'); join(ROOT, 'engine', 'renamed.mjs')\n")
  put(repo, 'engine/renamed.ts', '')
  git('init', '-q'); git('add', '.')
  put(repo, 'engine/test/ignored.ts', '')
  put(repo, 'node_modules/fresh.ts', '')
  rmSync(join(repo, 'engine/test/deleted.ts')) // and not staged: git still lists it

  // Before the new files are written, each name of them is missing. The copy in node_modules/ is not one of them.
  const missing = ['.github/workflows/check.yml: fresh.ts', 'tools/run.sh: fresh.ts', 'tools/run.sh: beside.ts', 'tools/run.sh: $here/beside.ts', 'tools/program.sh: fresh-program.mjs']
  const always = [...gone('deleted'), ...gone('ignored'), 'tools/run.sh: deleted.ts']
  assert.deepEqual(goneNames(repo, rules).sort(), [...always, ...gone('fresh'), ...missing].sort())
  assert.deepEqual(goneImports(repo), ['tools/program.sh: fresh-program.mjs'])

  put(repo, 'engine/test/fresh.ts', '')
  put(repo, 'tools/beside.ts', '')
  put(repo, 'tools/fresh-program.mjs', '')
  assert.deepEqual(goneNames(repo, rules).sort(), always.sort(), 'written and not added, they are there')
  assert.deepEqual(goneImports(repo), [])

  // A scratch file is not read, and is no proof that a file was renamed.
  put(repo, 'scratch.sh', 'node no-such-file.ts\n')
  put(repo, 'scratch.ts', "import('./no-such-file.mjs'); join(ROOT, 'engine', 'renamed.mjs')\n")
  put(repo, 'engine/made.ts', '')
  assert.deepEqual(goneNames(repo, rules).sort(), always.sort())
  assert.deepEqual(goneImports(repo), [])
  assert.deepEqual(goneJoins(repo), ['joins.ts: engine/renamed.mjs'])
  git('add', 'engine/made.ts')
  assert.deepEqual(goneJoins(repo), ['joins.ts: engine/made.mjs', 'joins.ts: engine/renamed.mjs'])
})

test('a plugin may be world.ts, and one with both is refused by name (#2877)', async (t) => {
  const dir = scratch(t)
  put(dir, 'count/world.ts', 'export default () => ({ does: { count: (rule: string): void => {} } })\n')
  put(dir, 'count/guide.txt', 'world.count({})   counts')
  put(dir, 'two/world.ts', 'export default () => ({})\n')
  put(dir, 'two/world.mjs', 'export default () => ({})\n')
  const [count, two] = found(dir)
  assert.ok(count.world && !count.error, count.error)
  assert.match(two.error, /both world\.mjs and world\.ts/)
  put(dir, 'count/check.ts', '')
  assert.equal(moduleOf(join(dir, 'count'), 'check'), 'check.ts')
  const does = new Map(), [loaded] = await plugger({ does, dir, doors: {}, post: () => {} }).load([{ name: 'count', v: count.world }])
  assert.deepEqual([loaded.error, [...does.keys()]], ['', ['count']])
})

test('the kit sends a module renamed to .ts as .js, and writes the plain file its package names (#2877)', async (t) => {
  const dir = scratch(t)
  for (const path of ['engine/kit/browser.mjs', 'engine/kit/package.json', 'engine/kit/src', 'engine/blocks', 'engine/probe', 'engine/page']) copy(path, dir)
  const kit = join(dir, 'engine/kit'), theme = join(kit, 'src/core/hardware-theme.js')
  renameSync(theme, theme.replace(/js$/, 'ts'))
  put(kit, 'src/typed.ts', 'export const typed: number = 1\n')
  put(kit, 'src/asks.js', "export { typed } from './typed.ts'\nimport './typed.ts'\n")
  const { copyModules, plainExports } = await import(pathToFileURL(join(kit, 'browser.mjs')).href)
  assert.deepEqual(plainExports(), ['src/core/hardware-theme.js'])
  assert.doesNotThrow(() => new Function(read(join('engine/kit/src/core/hardware-theme.js')).replace(/^export /gm, '')))
  assert.ok(existsSync(theme), 'the package export is there for npm pack')
  const out = join(dir, 'out')
  copyModules(out)
  for (const path of ['kit/src/engine.js', 'kit/src/typed.js', 'kit/src/core/hardware-theme.js']) assert.ok(existsSync(join(out, path)), path)
  assert.deepEqual(readdirSync(out, { recursive: true }).filter((f) => f.endsWith('.ts')), [], 'no TypeScript reaches a browser')
  assert.equal(readFileSync(join(out, 'kit/src/asks.js'), 'utf8'), "export { typed } from './typed.js'\nimport './typed.js'\n")
  assert.doesNotMatch(readFileSync(join(out, 'kit/src/engine.js'), 'utf8'), /\.ts['"]/)
})

test('a bundler keeps the looks and fonts the kit imports only for what they register (#2877)', async (t) => {
  // package.json `sideEffects` names them by extension: with the wrong one esbuild leaves them out and only warns.
  const { build } = await import('esbuild'), dir = scratch(t)
  for (const path of ['engine/kit/browser.mjs', 'engine/kit/package.json', 'engine/kit/src', 'engine/blocks', 'engine/probe', 'engine/page']) copy(path, dir)
  const kit = join(dir, 'engine/kit')
  const { copyModules } = await import(pathToFileURL(join(kit, 'browser.mjs')).href)
  copyModules(join(kit, 'browser'))
  for (const entry of ['src/index.ts', 'browser/kit/src/index.js']) {
    const { warnings, metafile } = await build({ entryPoints: [join(kit, entry)], absWorkingDir: kit, bundle: true, format: 'esm', write: false, metafile: true, logLevel: 'silent' })
    assert.deepEqual(warnings.map((w) => w.text), [], entry)
    const kept = Object.values(metafile.outputs).flatMap(({ inputs }) => Object.keys(inputs)).join('\n')
    for (const name of ['fonts/sign', 'fonts/sentence', 'fonts/block', 'looks/slim', 'looks/lit']) assert.match(kept, new RegExp(`${name}\\.[jt]s$`, 'm'), `${entry} keeps ${name}`)
  }
})

test('the static player strips a module of the kit renamed to .ts (#2877)', (t) => {
  const dir = scratch(t)
  // Build the real player against a tiny page. It compresses every output file even
  // when all we need to inspect is the unreferenced TypeScript module in kit/src.
  copy('engine/player/build.ts', dir)
  for (const file of ['player/index.html', 'player/host.html', 'blocks/renderer.ts', 'kit/voxelmorphism.css', 'page/core.wasm']) {
    put(dir, 'engine/' + file, '')
  }
  for (const folder of ['player/scenes', 'page/valet']) mkdirSync(join(dir, 'engine', folder), { recursive: true })
  put(dir, 'engine/kit/src/typed.ts', 'export const typed: number = 1\n')
  const r = node(['player/build.ts', '--out', 'out'], { cwd: join(dir, 'engine') })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(join(dir, 'engine/out/kit/src/typed.js')) && !existsSync(join(dir, 'engine/out/kit/src/typed.ts')))
  assert.doesNotMatch(readFileSync(join(dir, 'engine/out/kit/src/typed.js'), 'utf8'), /number/)
})

function assertNoMissingImports(label, missing) {
  assert.deepEqual(
    missing,
    [],
    `${label} scanned broken relative module reference(s):\n${missing.map((m) => `  ${m.from} -> ${m.specifier} (missing ${m.target})`).join('\n')}`,
  )
}

const strippedModuleCache = new Map()

test('player/build.ts walks the real module tree and catches broken relative references (#3004)', (t) => {
  const engineRoot = join(ROOT, 'engine')
  const player = walkPlayerModules(engineRoot, { cache: strippedModuleCache })
  assertNoMissingImports('player/build.ts', player.missing)
  assert.ok(player.modules.size > 50, `expected real player module graph, got ${player.modules.size}`)
  for (const expected of ['blocks/renderer.ts', 'kit/src/index.ts', 'page/build-skew.ts']) {
    assert.ok(player.modules.has(expected), `player graph should reach ${expected}`)
  }

  // Negative proof: a comment quoting `import('../nope.ts')` in real page/build-skew.ts is caught.
  const brokenSkew = `${read('engine/page/build-skew.ts')}\n// comment quoting \`import('../nope.ts')\`\n`
  const broken = walkPlayerModules(engineRoot, {
    cache: strippedModuleCache,
    read: (relPath) => (relPath === 'page/build-skew.ts' ? brokenSkew : undefined),
  })
  assert.ok(
    broken.missing.some((m) => m.from === 'page/build-skew.ts' && m.specifier === '../nope.ts' && m.target === 'nope.ts'),
    'player/build.ts should report broken comment import in page/build-skew.ts',
  )
  assert.throws(
    () => assertNoMissingImports('player/build.ts', broken.missing),
    /page\/build-skew\.ts -> \.\.\/nope\.ts \(missing nope\.ts\)/,
  )

  // Negative proof on disk (no read override): tiny temp tree with a broken comment in a player entry module.
  const dir = scratch(t)
  const fakeEngine = join(dir, 'engine')
  put(dir, 'engine/player/index.html', "<script type=\"module\">import './entry.ts'</script>")
  put(dir, 'engine/player/host.html', '')
  put(dir, 'engine/player/entry.ts', "// `import('../nope.ts')`\nexport const ok: number = 1\n")
  put(dir, 'engine/blocks/renderer.ts', 'export {}\n')
  mkdirSync(join(fakeEngine, 'kit/src'), { recursive: true })
  const disk = walkPlayerModules(fakeEngine)
  assert.deepEqual(disk.missing, [{ from: 'player/entry.ts', specifier: '../nope.ts', target: 'nope.ts' }])
  assert.throws(
    () => assertNoMissingImports('player/build.ts', disk.missing),
    /player\/entry\.ts -> \.\.\/nope\.ts \(missing nope\.ts\)/,
  )
})

test('sf/build.ts --no-bundle walks the real module tree, reaches required controls and catches broken relative references (#3004)', (t) => {
  const engineRoot = join(ROOT, 'engine')
  const sf = walkSfModules(engineRoot, { cache: strippedModuleCache })
  assertNoMissingImports('sf/build.ts --no-bundle', sf.missing)
  assert.deepEqual(sf.outsideEngine, [], 'sf/build.ts --no-bundle must not reach modules outside engine/, kits/, or games/')
  assert.deepEqual(sf.nodeImports, [], 'sf/build.ts --no-bundle must not reach node: imports')
  assert.ok(sf.pageModules.size > 100, `expected real SF page module graph, got ${sf.pageModules.size}`)
  for (const control of ['page/realm-ui.ts', 'page/weather.ts', 'page/typeface.ts', 'page/build-skew.ts']) {
    assert.ok(sf.pageModules.has(control), `sf --no-bundle graph should reach ${control}`)
  }
  for (const need of SF_REQUIRED_MODULES) {
    assert.ok(sf.emitted.has(need), `sf --no-bundle graph should emit ${need}`)
  }

  // Negative proof: a comment quoting `import('../nope.ts')` in real page/build-skew.ts is caught.
  const brokenSkew = `${read('engine/page/build-skew.ts')}\n// comment quoting \`import('../nope.ts')\`\n`
  const broken = walkSfModules(engineRoot, {
    cache: strippedModuleCache,
    read: (relPath) => (relPath === 'page/build-skew.ts' ? brokenSkew : undefined),
  })
  assert.ok(
    broken.missing.some((m) => m.from === 'page/build-skew.ts' && m.specifier === '../nope.ts' && m.target === 'nope.ts'),
    'sf/build.ts --no-bundle should report broken comment import in page/build-skew.ts',
  )
  assert.throws(
    () => assertNoMissingImports('sf/build.ts --no-bundle', broken.missing),
    /page\/build-skew\.ts -> \.\.\/nope\.ts \(missing nope\.ts\)/,
  )

  // Negative proof on disk (no read override): tiny temp tree with a broken comment in page/build-skew.ts.
  const dir = scratch(t)
  const fakeEngine = join(dir, 'engine')
  mkdirSync(join(fakeEngine, 'kit/src'), { recursive: true })
  put(dir, 'games/voxels-world/places/sf/client.ts', "import '../../../../engine/page/build-skew.ts'\n")
  put(dir, 'engine/page/build-skew.ts', "// comment quoting `import('../nope.ts')`\nexport const skew: number = 1\n")
  const disk = walkSfModules(fakeEngine)
  assert.deepEqual(disk.missing, [{ from: 'page/build-skew.ts', specifier: '../nope.ts', target: 'nope.ts' }])
  assert.throws(
    () => assertNoMissingImports('sf/build.ts --no-bundle', disk.missing),
    /page\/build-skew\.ts -> \.\.\/nope\.ts \(missing nope\.ts\)/,
  )
})

test('the page server serves a renamed module and nothing it did not before (#2877)', () => {
  for (const [path, ok] of [['rules/shots.ts', true], ['sf-walks.ts', true], ['blocks/renderer.ts', true], ['blocks/serve.ts', false], ['kits/a/build.ts', false], ['server.ts', false]]) {
    assert.equal(openTo(join(path)).ok, ok, path)
  }
})

test('the sound workbench sends /app.js from app.ts, stripped (#2877)', async (t) => {
  const dir = scratch(t)
  put(dir, 'pages/app.ts', 'export const typed: number = 1\n')
  const { createAudioWorkbenchServer } = await import('../sound/workbench/server.ts')
  const bench = await createAudioWorkbenchServer({ port: 0, pages: join(dir, 'pages'), outDir: join(dir, 'out'), catalogPath: join(dir, 'catalog.json'), stagingDir: join(dir, 'staging'), runtimePath: join(dir, 'runtime.json'), writeRuntimeState: false })
  t.after(() => bench.close())
  const res = await fetch(new URL('/app.js', bench.url))
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /javascript/)
  const sent = await res.text()
  assert.match(sent, /export const typed/)
  assert.doesNotMatch(sent, /number/)
})

test('the bundler refuses a Node import in a renamed module as in an .mjs one (#2877)', () => {
  const nodeImports = new Set(), resolvers = []
  createAssetPlugin({ root: ROOT, tokenForPath: {}, unmapped: new Set(), nodeImports }).setup({ onResolve: (_, fn) => resolvers.push(fn), onLoad: () => {} })
  resolvers[0]({ kind: 'import-statement', importer: join(ROOT, 'engine/page/a.ts'), path: 'node:fs' })
  assert.equal(nodeImports.size, 1)
})

/** Minimal valid Wasm module exporting `abi_layout_json_ptr() -> i32`, distinguishing a full core from a slim `--browser` core. */
const FULL_CORE = (() => {
  const exportName = Buffer.from('abi_layout_json_ptr')
  const exportBody = [1, exportName.length, ...exportName, 0x00, 0x00]
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f, // type 0: () -> i32
    0x03, 0x02, 0x01, 0x00, // func 0: type 0
    0x07, exportBody.length, ...exportBody, // export "abi_layout_json_ptr" -> func 0
    0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x00, 0x0b, // code: i32.const 0; end
  ])
})()

test('canReuseReleaseCore keeps a fresh full release core.wasm and refuses slim, stale, deleted-input, non-release, or missing builds (#2883)', (t) => {
  const dir = scratch(t)
  const engineDir = join(dir, 'engine')
  const write = (rel, body) => put(engineDir, rel, body)
  const setMtime = (rel, ms) => utimesSync(join(engineDir, rel), new Date(ms), new Date(ms))
  const setTreeMtime = (ms) => {
    for (const rel of [
      'core/src/lib.rs',
      'core/src/bodies/mod.rs',
      'core/src/bodies',
      'core/src',
      'core/Cargo.toml',
      'core/Cargo.lock',
      'core/.cargo/config.toml',
      'core/brotli/src/lib.rs',
      'core/brotli/src',
      'core/engine-sound/src/lib.rs',
      'core/engine-sound/src',
      'core/build.ts',
      'page/core-meta.ts',
    ]) {
      if (existsSync(join(engineDir, rel))) setMtime(rel, ms)
    }
  }

  // Seed core inputs with an older timestamp.
  const olderMs = Date.now() - 180_000
  const oldMs = Date.now() - 120_000
  const freshMs = Date.now() - 60_000
  const newerMs = Date.now() - 10_000
  for (const rel of [
    'core/src/lib.rs',
    'core/src/bodies/mod.rs',
    'core/Cargo.toml',
    'core/Cargo.lock',
    'core/.cargo/config.toml',
    'core/brotli/src/lib.rs',
    'core/engine-sound/src/lib.rs',
    'core/build.ts',
    'page/core-meta.ts',
  ]) {
    write(rel, '// input\n')
  }
  setTreeMtime(oldMs)
  // Files under target/ must be ignored even when newer than core.wasm.
  write('core/target/debug/stamp', 'ignored')
  setMtime('core/target/debug/stamp', newerMs)

  // Missing core/helper wasms -> false.
  assert.equal(canReuseReleaseCore(engineDir), false)
  write('page/core.wasm', stampCore(FULL_CORE, { ...LEGACY, profile: 'release' }))
  setMtime('page/core.wasm', freshMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'missing brotli.wasm and engine-sound.wasm')

  write('page/brotli.wasm', EMPTY)
  write('page/engine-sound.wasm', EMPTY)
  setMtime('page/brotli.wasm', freshMs)
  setMtime('page/engine-sound.wasm', freshMs)

  // Fresh full release core + helpers -> true.
  assert.equal(canReuseReleaseCore(engineDir), true)

  // Slim `--browser` release core lacking `abi_layout_json_ptr` -> false.
  write('page/core.wasm', stampCore(EMPTY, { ...LEGACY, profile: 'release' }))
  setMtime('page/core.wasm', freshMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'slim release core without abi_layout_json_ptr must not be reused')

  // Non-release profiles and unstamped core -> false (even with full exports).
  for (const stamp of [{ ...LEGACY, profile: 'fast-wasm' }, { ...LEGACY, profile: 'dev-wasm' }, null]) {
    write('page/core.wasm', stamp ? stampCore(FULL_CORE, stamp) : FULL_CORE)
    setMtime('page/core.wasm', freshMs)
    assert.equal(canReuseReleaseCore(engineDir), false, `profile=${stamp?.profile ?? 'unstamped'}`)
  }

  // Restore fresh full release core -> true.
  write('page/core.wasm', stampCore(FULL_CORE, { ...LEGACY, profile: 'release' }))
  setMtime('page/core.wasm', freshMs)
  assert.equal(canReuseReleaseCore(engineDir), true)

  // Stale helper wasm (brotli.wasm or engine-sound.wasm older than inputs while core.wasm is fresh) -> false.
  setMtime('page/brotli.wasm', olderMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'stale brotli.wasm must trigger rebuild')
  setMtime('page/brotli.wasm', freshMs)
  setMtime('page/engine-sound.wasm', olderMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'stale engine-sound.wasm must trigger rebuild')
  setMtime('page/engine-sound.wasm', freshMs)
  assert.equal(canReuseReleaseCore(engineDir), true)

  // Newer Rust source, brotli source, or core-meta.ts -> false.
  setMtime('core/src/bodies/mod.rs', newerMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'newer Rust source must trigger rebuild')
  setMtime('core/src/bodies/mod.rs', oldMs)
  assert.equal(canReuseReleaseCore(engineDir), true)
  setMtime('core/brotli/src/lib.rs', newerMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'newer brotli source must trigger rebuild')
  setMtime('core/brotli/src/lib.rs', oldMs)
  setMtime('page/core-meta.ts', newerMs)
  assert.equal(canReuseReleaseCore(engineDir), false, 'newer core-meta.ts must trigger rebuild')
  setMtime('page/core-meta.ts', oldMs)
  assert.equal(canReuseReleaseCore(engineDir), true)

  // Deleting or renaming a file in core/src/ updates the directory mtime and invalidates reuse.
  renameSync(join(engineDir, 'core/src/bodies/mod.rs'), join(engineDir, 'core/src/bodies/renamed.rs'))
  assert.equal(canReuseReleaseCore(engineDir), false, 'renaming a file under core/src/ must trigger rebuild')
  setMtime('core/src/bodies/renamed.rs', oldMs)
  setMtime('core/src/bodies', oldMs)
  assert.equal(canReuseReleaseCore(engineDir), true)
  rmSync(join(engineDir, 'core/src/bodies/renamed.rs'))
  assert.equal(canReuseReleaseCore(engineDir), false, 'deleting a file under core/src/ must trigger rebuild')

  // Verify all.mjs wires canReuseReleaseCore before invoking `npm run -s core`.
  const allSrc = read('engine/test/all.mjs')
  assert.match(allSrc, /if \(canReuseReleaseCore\(here\)\) \{\s*console\.log\('core: keeping up-to-date release page\/core\.wasm'\)/)
})

test('sf/build.ts --fast warns on stderr when bundling a non-release page/core.wasm and stays quiet for release (#2883)', (t) => {
  const dir = scratch(t)
  // Lightweight symlinked repo mirror with real engine/sf/build.ts + isolated engine/page/ holding synthetic stamped core.wasm.
  // Reach the controls required by --no-bundle without walking the whole city.
  const controls = ['realm-ui.ts', 'weather.ts', 'typeface.ts']
  put(dir, 'games/voxels-world/places/sf/client.ts', controls
    .map((name) => `import '../../../../engine/page/${name}'`).join('\n'))
  for (const top of ['services', 'kits']) symlinkSync(join(ROOT, top), join(dir, top))
  mkdirSync(join(dir, 'engine', 'page'), { recursive: true })
  mkdirSync(join(dir, 'engine', 'sf'), { recursive: true })
  for (const name of readdirSync(join(ROOT, 'engine'))) {
    if (name === 'page' || name === 'sf') continue
    symlinkSync(join(ROOT, 'engine', name), join(dir, 'engine', name))
  }
  for (const name of readdirSync(join(ROOT, 'engine', 'sf'))) {
    if (name === 'build.ts') copyFileSync(join(ROOT, 'engine', 'sf', name), join(dir, 'engine', 'sf', name))
    else symlinkSync(join(ROOT, 'engine', 'sf', name), join(dir, 'engine', 'sf', name))
  }
  const synthetic = new Set(['core.wasm', 'brotli.wasm', 'engine-sound.wasm', ...controls])
  for (const name of readdirSync(join(ROOT, 'engine', 'page'))) {
    if (synthetic.has(name)) continue
    symlinkSync(join(ROOT, 'engine', 'page', name), join(dir, 'engine', 'page', name))
  }
  for (const name of controls) put(dir, `engine/page/${name}`, 'export {}')
  writeFileSync(join(dir, 'engine', 'page', 'brotli.wasm'), EMPTY)
  writeFileSync(join(dir, 'engine', 'page', 'engine-sound.wasm'), EMPTY)

  const runFast = (stamp) => {
    writeFileSync(join(dir, 'engine', 'page', 'core.wasm'), stamp ? stampCore(EMPTY, stamp) : EMPTY)
    const out = join(dir, 'out-fast')
    return node([join(dir, 'engine', 'sf', 'build.ts'), '--fast', '--no-bundle', '--out', out, '--staged', join(dir, 'missing-staged')], { cwd: dir })
  }

  // Non-release core emits WARN sf/build on stderr and continues past the core check (only stops at missing --staged).
  const fastRun = runFast({ ...LEGACY, profile: 'fast-wasm' })
  assert.match(fastRun.stderr, /WARN sf\/build: bundling non-release page\/core\.wasm \(profile="fast-wasm"\)/)
  assert.match(fastRun.stderr, /node engine\/core\/build\.ts --release/)
  assert.match(fastRun.stderr, /missing-staged.*is missing/)

  // Release core emits no non-release warning.
  const relRun = runFast({ ...LEGACY, profile: 'release' })
  assert.doesNotMatch(relRun.stderr, /WARN sf\/build: bundling non-release/)
  assert.match(relRun.stderr, /missing-staged.*is missing/)
})

// A1 (#2855) had the right cadence but was 87 px short. Each reading is a separate blank page.
const a1 = { frames: 412, medianMs: 6.1, window: [3384, 1202] }
const ready = { ...a1, window: [3384, 1289] }
const slow = { ...ready, medianMs: SCREEN.periodMs * 1.031 }
const narrow = { ...ready, window: [3383, 1289] }
const nearLimit = { ...ready, medianMs: SCREEN.periodMs * 0.971 }
for (const [name, probes, expected, reasons] of [
  ['retries A1 then stops at the first valid probe', [a1, ready, slow], ready, [/height/, /ok/]],
  ['cannot combine cadence and size from different probes', [a1, slow, narrow], null, [/height/, /refresh/, /width/]],
  ['gives up after three short windows', [a1, a1, a1, ready], null, [/height/, /height/, /height/]],
  ['accepts the first valid window immediately', [ready, a1], ready, [/ok/]],
  ['accepts a third probe within 3% after both faults', [{ ...slow, window: narrow.window }, slow, nearLimit], nearLimit, [/width.*refresh/, /refresh/, /ok/]],
]) {
  test(`play-gate owner preflight ${name}`, async () => {
    let calls = 0
    const logs = []
    const result = await probeOwnerScreen(() => probes[calls++], line => logs.push(line))
    assert.equal(calls, reasons.length)
    assert.equal(result, expected)
    assert.equal(logs.length, calls)
    reasons.forEach((reason, i) => assert.match(logs[i], reason))
  })
}

const PLAY_GATE = join(ROOT, 'engine/test/play-gate.mjs')
/** The gate's own process, in an empty folder, with a browser that cannot start: killed, not exited, if it goes past its flags. */
const playGate = (dir, args) => node([PLAY_GATE, ...args], { cwd: dir, timeout: 2_000, env: { ...process.env, CHROME_EXECUTABLE_PATH: join(dir, 'no-chrome'), ENGINE_SF_DIST: join(dir, 'no-dist') } })

test('play-gate --help and -h print every flag and exit 0 before anything starts (#2883)', (t) => {
  const dir = scratch(t)
  for (const args of [['--help'], ['-h'], ['--shots', 'pictures', '--out', 'x', '--help']]) {
    const run = playGate(dir, args)
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.error ?? run.stderr}`)
    assert.equal(run.stdout.trim(), PLAY_GATE_USAGE.trim())
  }
  for (const name of Object.keys(PLAY_GATE_FLAGS)) assert.ok(PLAY_GATE_USAGE.includes(`\n  --${name}`), name)
  assert.deepEqual(readdirSync(dir), [])
})

test('play-gate refuses the #2855 command at once: each unknown flag named, no ./50 folder (#2883)', (t) => {
  const dir = scratch(t)
  const run = playGate(dir, ['--dist', 'd', '--out', 'o.json', '--route', 'clay', '--demolition', '--seconds', '30', '--size', '1920x1080', '--scale', '1', '--tier', 'high', '--gpu-clock', '0', '--warm-sec', '4', '--shots', '50', '--no-fail'])
  assert.equal(run.status, 2, String(run.error ?? run.stderr))
  assert.match(run.stderr, /^play-gate: unknown flag --out \(use --json <file>\)\.$/m)
  assert.match(run.stderr, /unknown flag --size \(use --profile desktop-ultrawide\|desktop\|phone\|owner\|phone-landscape\)/)
  assert.match(run.stderr, /unknown flag --tier \(use --prefs auto\|min\|med\|high\|ultra\)/)
  for (const flag of ['scale', 'gpu-clock', 'warm-sec', 'no-fail']) assert.match(run.stderr, new RegExp(`unknown flag --${flag}\\b`))
  assert.match(run.stderr, /--demolition requires a value \(tower\|shops\|drive\)/)
  assert.match(run.stderr, /--shots takes a folder for pictures, not a count/)
  assert.match(run.stderr, /Run with --help for valid flags\.\n$/)
  assert.equal(run.stderr.trim().split('\n').length, 9, "an unknown flag's value is not a second mistake")
  assert.deepEqual(readdirSync(dir), [])
  for (const args of [['--demolition', '--seconds', '30'], ['--dist']]) {
    const missing = playGate(dir, args)
    assert.equal(missing.status, 2, String(missing.error ?? missing.stderr))
    assert.match(missing.stderr, new RegExp(`^play-gate: ${args[0]} requires a value`))
  }
})

test('play-gate refuses a CPU slot of the heavy queue before a folder, a server, a turn or Chrome (#3004)', (t) => {
  const dir = scratch(t)
  const inCpuSlot = (args) => node([PLAY_GATE, ...args], { cwd: dir, timeout: 2_000, env: { ...process.env, HOME: dir, VW_HEAVY_CLASS: 'cpu', CHROME_EXECUTABLE_PATH: join(dir, 'no-chrome'), ENGINE_SF_DIST: join(dir, 'no-dist') } })
  for (const args of [[], ['--profile', 'owner'], ['--built', '--json', 'out.json']]) {
    const run = inCpuSlot(args)
    assert.equal(run.status, 2, String(run.error ?? run.stderr))
    assert.match(run.stderr, /^play-gate: refusing Chrome launch inside a heavy\.ts cpu slot \(VW_HEAVY_CLASS=cpu\): .*heavy\.ts gpu/)
    assert.equal(run.stderr.trim().split('\n').length, 1, run.stderr)
  }
  const help = inCpuSlot(['--help'])
  assert.equal(help.status, 0, String(help.error ?? help.stderr))
  assert.equal(help.stdout.trim(), PLAY_GATE_USAGE.trim())
  const typo = inCpuSlot(['--out', 'x'])
  assert.equal(typo.status, 2, String(typo.error ?? typo.stderr))
  assert.match(typo.stderr, /^play-gate: unknown flag --out/)
  assert.ok(!existsSync(join(dir, '.village', 'engine', 'turns')), 'no turn was asked for')
  assert.deepEqual(readdirSync(dir), [])
})

test('the Perf Lab suites leave their live proofs out of a CPU slot of the heavy queue, without --unit (#3004)', (t) => {
  // Traps for a suite that asks all the same: a native tool that only leaves a mark, no Chrome, and a home of its own.
  // Node stands in for the C++ compiler and naga, which are only looked for, so that nothing else keeps Vulkan unasked.
  const dir = scratch(t), asked = join(dir, 'vulkan-was-asked')
  writeFileSync(binaryPathFor(SOURCE_PATH, dir), `#!/bin/sh\necho asked >> '${asked}'\nexit 3\n`, { mode: 0o755 })
  const { NODE_TEST_CONTEXT: _, ...own } = process.env
  const env = { ...own, HOME: dir, VW_HEAVY_CLASS: 'cpu', VW_PERF_CACHE_DIR: dir, CXX: process.execPath, NAGA_BIN: process.execPath, CHROME_EXECUTABLE_PATH: join(dir, 'no-chrome'), PLAYWRIGHT_BROWSERS_PATH: join(dir, 'no-browsers') }
  // Only the live tests run, so this takes a second. node:test picks them by name; the suites with a runner of their own get the same filter.
  const live = '^live |^scanCeilings\\(\\{ isa: true|^SF GPU timestamps|^raw flattened CDP'
  const only = `import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context), runner = 'async function test(name, fn) {\\n'
      if (!/engine\\/perf\\/[\\w-]+\\.test\\.mjs$/.test(url) || !String(loaded.source).includes(runner)) return loaded
      return { ...loaded, source: String(loaded.source).replace(runner, () => runner + 'if (!new RegExp(' + ${JSON.stringify(JSON.stringify(live))} + ').test(name)) return\\n') }
    } })`
  for (const [suite, skipped] of [
    ['shader-isa', /skip {2}hardware tests unavailable: VW_HEAVY_CLASS=cpu .*\n[\s\S]*: 0 passed, 7 skipped, 0 failed/],
    ['ceilings', /skip {2}live Vulkan --isa scan: VW_HEAVY_CLASS=cpu .*\n[\s\S]*: 0 passed, 1 skipped, 0 failed/],
    ['mcp-perf', /live ISA inspects .*# VW_HEAVY_CLASS=cpu [\s\S]*pass 0\n[\s\S]*skipped 1\n/],
    ['frame-lab', /SF GPU timestamps .*# VW_HEAVY_CLASS=cpu [\s\S]*pass 0\n[\s\S]*skipped 1\n/],
    ['mem-ledger', /skip live browser and SF smoke: VW_HEAVY_CLASS=cpu .*\n[\s\S]*: 0 passed, 0 failed/],
  ]) {
    const run = node([`--import=data:text/javascript,${encodeURIComponent(only)}`, `--test-name-pattern=${live}`, `engine/perf/${suite}.test.mjs`], { env })
    assert.equal(run.status, 0, `${suite}: ${run.error ?? run.stdout + run.stderr}`)
    assert.match(run.stdout, skipped, suite)
  }
  assert.ok(!existsSync(asked), 'no suite asked Vulkan')
  assert.ok(!existsSync(join(dir, '.village')), 'no suite asked for a turn')
})

test('kit.mjs launches the switches it judged, though the options give others when read again (#3004)', (t) => {
  // Playwright's own launches are stubbed: nothing starts.
  const run = node(['--input-type=module', '-e', `
    import { launchChrome, launchChromeServer, loadPlaywright } from ${JSON.stringify(pathToFileURL(join(ROOT, 'engine/test/kit.mjs')).href)}
    const { chromium } = await loadPlaywright()
    const given = []
    chromium.launch = chromium.launchServer = async (options) => {
      given.push(options.args ?? null)
      return { once() {}, newPage: async () => ({ goto: async () => {}, evaluate: async () => 1, close: async () => {} }) }
    }
    for (const launch of [launchChrome, launchChromeServer]) {
      const args = ['--disable-gpu']
      let reads = 0
      const pending = launch({ get args() { return ++reads === 1 ? args : undefined } })
      args.pop()
      await pending
    }
    console.log(JSON.stringify(given))`], { env: { ...process.env, HOME: scratch(t), VW_HEAVY_CLASS: 'cpu', CHROME_EXECUTABLE_PATH: '/nonexistent/chrome' } })
  assert.equal(run.status, 0, String(run.error ?? run.stderr))
  assert.deepEqual(JSON.parse(run.stdout), [['--disable-gpu'], ['--disable-gpu']])
})

/**
 * Runs `body` in a node of its own, where `chrome`, `start`, `chromium` and CHROME are at hand, `started` lists the page
 * servers kit.mjs spawns and `refusal(call)` gives what a call is refused with. HOME is a folder of its own, so no real
 * turn is touched, and there is no Chrome to start: the one named does not exist.
 */
function kitChild(t, body, env = {}) {
  const home = scratch(t)
  const { ENGINE_TURN, ENGINE_TURN_LEASE_REF, ENGINE_KIT, ENGINE_SHARED, ENGINE_GPU, ...clean } = process.env
  const run = node(['--input-type=module', '-e', `
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const spawn = childProcess.spawn, started = []
    childProcess.spawn = (...given) => { const child = spawn(...given); if (given[1]?.includes?.('serve.ts')) started.push(child); return child }
    syncBuiltinESMExports()
    const { CHROME, chrome, loadPlaywright, start } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'engine/test/kit.mjs')).href)})
    const { chromium } = await loadPlaywright()
    const refusal = (call) => call().then(() => 'not refused', (error) => error.message)
    const SOFT = { ...CHROME, args: ['--use-webgpu-adapter=swiftshader'] }
    const said = {}
    ${body}
    console.log(JSON.stringify(said))`], { env: { ...clean, HOME: home, CHROME_EXECUTABLE_PATH: '/nonexistent/vw-no-chrome', ...env } })
  // (It ends by itself, or not at all: a page server left running holds it open until the time is up.)
  assert.equal(run.status, 0, String(run.error ?? run.stderr))
  return { said: JSON.parse(run.stdout.trim().split('\n').at(-1)), turns: existsSync(join(home, '.village/engine/turns')) }
}
const SHARED_KIT = JSON.stringify({ ws: 'ws://127.0.0.1:1', url: 'http://127.0.0.1:1' })

test('chrome and start refuse hardware launch options in a CPU slot before a server or a turn, and read them once (#3004)', (t) => {
  const { said, turns } = kitChild(t, `
    for (const [name, open] of Object.entries({ chrome, start })) {
      let launches = 0, args = 0
      said[name] = [
        await refusal(() => open({ launch: CHROME })),
        await refusal(() => open({ get launch() { return ++launches === 1 ? CHROME : SOFT } })),
        await refusal(() => open({ launch: { ...CHROME, get args() { return ++args === 1 ? CHROME.args : SOFT.args } } })),
      ]
      said[name + 'Reads'] = [launches, args]
    }
    said.servers = started.length`, { VW_HEAVY_CLASS: 'cpu' })
  for (const message of said.chrome) assert.match(message, /^refusing Chrome launch inside a heavy\.ts cpu slot/)
  for (const message of said.start) assert.match(message, /^refusing browser test inside a heavy\.ts cpu slot/)
  assert.deepEqual([said.chromeReads, said.startReads, said.servers, turns], [[1, 1], [1, 1], 0, false])
})

test('chrome and start launch a software Chrome as asked in a CPU slot, with no turn, and leave no server when it fails (#3004)', (t) => {
  for (const shared of [false, true]) {
    const { said, turns } = kitChild(t, `
      for (const [name, open] of Object.entries({ chrome, start })) {
        let launches = 0, args = 0
        said[name] = await refusal(() => open({ get launch() {
          return ++launches === 1 ? { ...SOFT, get args() { return ++args === 1 ? SOFT.args : CHROME.args } } : CHROME
        } }))
        said[name + 'Reads'] = [launches, args]
      }
      said.servers = started.length
      said.ends = await Promise.all(started.map((child) => child.exitCode ?? child.signalCode ?? new Promise((done) => child.once('exit', (code, signal) => done(code ?? signal)))))
      said.stopped = started.map((child) => child.killed)`,
    { VW_HEAVY_CLASS: 'cpu', ...(shared ? { ENGINE_KIT: SHARED_KIT } : {}) })
    for (const name of ['chrome', 'start']) {
      assert.doesNotMatch(said[name], /cpu slot/)
      assert.match(said[name], /\/nonexistent\/vw-no-chrome/, `${name} launches what it was given`)
      assert.deepEqual(said[`${name}Reads`], [1, 1])
    }
    assert.equal(said.servers, shared ? 0 : 1)
    assert.equal(said.ends.length, said.servers, 'the page server ended')
    assert.ok(said.stopped.every(Boolean), 'because start stopped it')
    assert.equal(turns, false, 'no turn was asked for')
  }
})

test('chrome and start give their launch options to a browser of their own, and a hardware one takes a turn (#3004)', (t) => {
  // Playwright's own launch and connect are stubbed: nothing starts.
  const body = (options) => `
    const given = []
    let closed = 0
    const browser = { once() {}, close: async () => { closed++ }, newPage: async () => ({ goto: async () => {}, evaluate: async () => 1, close: async () => {} }) }
    chromium.launch = async (options) => { given.push(options.args); return browser }
    chromium.connect = async () => { throw new Error('the shared browser was asked for') }
    await chrome({ launch: ${options}, maxMs: 60_000 })
    const kit = await start({ launch: ${options}, maxMs: 60_000 })
    said.given = given
    process.once('exit', () => { said.closed = closed; console.log(JSON.stringify(said)) })
    await kit.finish('stub')`
  const soft = kitChild(t, body('SOFT'), { VW_HEAVY_CLASS: 'cpu', ENGINE_KIT: SHARED_KIT })
  assert.deepEqual(soft, { said: { given: Array(2).fill(['--use-webgpu-adapter=swiftshader']), closed: 1 }, turns: false })
  const hard = kitChild(t, body("{ ...CHROME, args: ['--own-switch'] }"), { ENGINE_KIT: SHARED_KIT })
  assert.deepEqual(hard, { said: { given: Array(2).fill(['--own-switch']), closed: 1 }, turns: true })
})

test('SF checks and shader-isa launch Chrome through kit.mjs, never Playwright itself (#3004)', () => {
  const files = ['engine/test/shader-isa.mjs']
  for (const dir of ['engine/test', 'games/voxels-world/test']) files.push(...readdirSync(join(ROOT, dir)).filter((name) => /^sf-.*\.(mjs|ts)$/.test(name)).map((name) => `${dir}/${name}`))
  assert.ok(files.length > 40, `${files.length} files`)
  // What `launchChrome` adds is what they lacked: the adapter asked for once on Linux, a short TMPDIR, and the refusal of a CPU slot.
  assert.deepEqual(files.filter((file) => /\bchromium\s*\.\s*launch\w*\s*\(/.test(read(file))), [], 'use launchChrome from engine/test/kit.mjs')
  for (const file of files) if (/\blaunchChrome\(/.test(read(file))) {
    assert.match(read(file), /\blaunchChrome\b[^\n]*\bkit\.mjs'/, `${file} takes launchChrome from kit.mjs`)
    const parsed = node(['--check', file])
    assert.equal(parsed.status, 0, `${file}: ${parsed.stderr}`)
  }
  for (const name of ['sf-map', 'sf-entry', 'sf-explore']) {
    const text = read(`engine/test/${name}.mjs`)
    assert.ok(text.includes(`sfDistTarget('${name}')`), `${name} takes its build from sfDistTarget`)
    assert.doesNotMatch(text, /join\(here, arg\('dist'/)
  }
  // Mesa's lines from the warm-up are not the first group's.
  assert.match(read('engine/test/shader-isa.mjs'), /browser = await launch\(dir, log\)\n\s*writeFileSync\(log, ''\)/)
})

test('play-gate reads flags as kit.mjs does, and refuses what kit.mjs would pass over (#2883)', () => {
  const good = [
    [], ['--seconds', '30', '--json=out.json'], ['--hour', '-1'], ['--hour=-1'], ['--query', ''], ['--query='], ['--query=--a=1'],
    ['--trace'], ['--trace', 'folder', '--census'], ['--trace', '--json', 'a'], ['--ablate'], ['--ablate=frag:far,nodraw:far', '--burst', '--no-scales'],
    ['--chrome-arg=--enable-dawn-features=a,b', '--chrome-arg=--c'], ['--shots', './50'], ['--igpu', '--headed'],
  ]
  for (const args of good) assert.deepEqual(validatePlayGateArgs(args), { help: false }, args.join(' '))
  const bad = [
    [['tower'], /unexpected argument "tower"/], [['--stand', '30'], /unexpected argument "30"/], [['--trace', 'a', 'b'], /unexpected argument "b"/],
    [['--headed=false'], /--headed takes no value, not "false"/], [['-x'], /unknown flag -x/], [['--'], /unknown flag --\./], [['--constructor'], /unknown flag --constructor/],
    [['--json='], /--json requires a value/], [['--json', ''], /--json requires a value/], [['--json', '-x'], /--json requires a value.*\n.*unknown flag -x/],
    [['--seconds', 'soon'], /--seconds takes a number, not "soon"/], [['--seconds', '--seed', '1'], /--seconds requires a value/], [['--trace', '-x'], /unknown flag -x/],
    [['--shots', '50'], /not a count/], [['--chrome-arg', '--c'], /read only as --chrome-arg=--switch=value/], [['--chrome-arg='], /read only as/],
  ]
  for (const [args, message] of bad) assert.throws(() => validatePlayGateArgs(args), { message }, args.join(' '))
})

test('every play-gate preset of the A/B runner passes the flag check (#2883)', () => {
  const presets = Object.values(PRESETS).filter((preset) => preset.script === 'test/play-gate.mjs')
  assert.ok(presets.length >= 8, `${presets.length} presets`)
  for (const preset of presets) {
    assert.deepEqual(validatePlayGateArgs(preset.args), { help: false }, preset.name)
    for (const source of ['/a/dist', 'https://voxels.world/']) assert.deepEqual(validatePlayGateArgs(captureArgs(preset, source, 'a.json').slice(1)), { help: false }, preset.name)
  }
})

test('the flags play-gate accepts are the ones its code reads, each of its kind (#2883)', () => {
  const calls = (path) => [...read(path).matchAll(/(?<![.\w])(arg|has)\((?:'([^']+)')?/g)].map(([, how, name]) => ({ how, name }))
  const gate = calls('engine/test/play-gate.mjs')
  assert.ok(gate.length > 50, `${gate.length} calls`)
  assert.deepEqual(gate.filter((call) => !call.name), [], 'a flag read by a name this test cannot see')
  // kit.mjs reads `only` for the check runners alone, and `dist` and `no-build` for the checks that build SF (`sfDistTarget`).
  const kit = calls('engine/test/kit.mjs').filter((call) => call.name && !['only', 'dist', 'no-build'].includes(call.name))
  const valued = new Set([...gate, ...kit].filter((call) => call.how === 'arg').map((call) => call.name))
  const used = new Set([...gate, ...kit].map((call) => call.name))
  for (const [, name] of read('engine/test/play-gate.mjs').matchAll(/a\.startsWith\('--([\w-]+)='\)/g)) { valued.add(name); used.add(name) }
  assert.ok(used.has('chrome-arg'))
  assert.deepEqual(Object.keys(PLAY_GATE_FLAGS).sort(), [...used].sort())
  for (const name of used) {
    const { value, optional, eq } = PLAY_GATE_FLAGS[name]
    assert.equal(Boolean(value || optional || eq), valued.has(name), `--${name} ${valued.has(name) ? 'is read with a value' : 'is a switch'}`)
    if (value || optional || eq) assert.deepEqual(validatePlayGateArgs([`--${name}=${name === 'shots' ? 'a' : 1}`]), { help: false }, name)
    if (!value && !eq) assert.deepEqual(validatePlayGateArgs([`--${name}`]), { help: false }, name)
  }
})

test('play-gate takes --frames-out with a file, and names it to a caller who guessed --laps-out (#3004)', (t) => {
  for (const args of [['--frames-out', 'path/to/frames.json'], ['--frames-out=path/to/frames.json']]) assert.deepEqual(validatePlayGateArgs(args), { help: false }, args.join(' '))
  const dir = scratch(t)
  for (const args of [['--frames-out'], ['--frames-out='], ['--frames-out', '--json', 'a.json']]) {
    const run = playGate(dir, args)
    assert.equal(run.status, 2, String(run.error ?? run.stderr))
    assert.match(run.stderr, /^play-gate: --frames-out requires a value \(file\)/, args.join(' '))
  }
  const guessed = playGate(dir, ['--laps-out', 'x.json'])
  assert.equal(guessed.status, 2, String(guessed.error ?? guessed.stderr))
  assert.match(guessed.stderr, /^play-gate: unknown flag --laps-out \(use --frames-out <file>\)\./)
  const help = playGate(dir, ['--help'])
  assert.equal(help.status, 0, String(help.error ?? help.stderr))
  assert.match(help.stdout, /^ {2}--frames-out <file>$/m)
  assert.deepEqual(readdirSync(dir), [])
})

/** Two frames as the page hands them over, with a field the series leaves out. */
const twoFrames = () => ({
  openedPageMs: 1234.5678901, openedWallMs: 1767139200123.4567, windowMs: 33.333333333333336,
  gaps: [16.666666666666668, 6.0606060606], gapAt: [1251.2345678, 1257.2951738], ticks: [1251.30000001, 1257.40000002],
  frameGpu: [4.123456789, 0], queued: [2, -1], laps: Array.from({ length: LAPS.length * 2 }, (_, i) => i + 1 / 3), samples: [{ at: 1 }],
  timelines: {
    fromMs: 1234.5678901, toMs: 1267.9012234333333, laps: { steer: 1.0000000001, draw: 12.3456789 },
    steerParts: {}, drawParts: { scene: 11.00000002 }, overlayParts: { hud: 5.1234567 },
  },
})

test('the --frames-out series is what the page gathered, unrounded, and whole when parts are missing (#3004)', () => {
  const got = twoFrames(), { samples: _, ...kept } = got, series = buildFrameSeries(got)
  assert.deepEqual(Object.keys(series), ['names', 'openedPageMs', 'openedWallMs', 'windowMs', 'gaps', 'gapAt', 'ticks', 'frameGpu', 'queued', 'laps', 'timelines'])
  assert.deepEqual(series, { names: [...LAPS], ...kept })
  assert.deepEqual(JSON.parse(JSON.stringify(series)), series)
  assert.equal(series.laps.length, series.ticks.length * series.names.length)
  assert.equal(series.laps[series.names.length + series.names.indexOf('draw')], LAPS.length + LAPS.indexOf('draw') + 1 / 3)

  assert.ok(Object.isFrozen(LAPS))
  const names = ['a', 'b'], named = buildFrameSeries(got, names)
  named.names.push('c')
  assert.deepEqual(names, ['a', 'b'])

  const empty = { names: [...LAPS], openedPageMs: null, openedWallMs: null, windowMs: null, gaps: [], gapAt: [], ticks: [], frameGpu: [], queued: [], laps: [], timelines: null }
  for (const none of [undefined, null, {}]) assert.deepEqual(buildFrameSeries(none), empty)
  assert.deepEqual(buildFrameSeries({ openedPageMs: 0, gaps: [1.25], laps: null, ticks: 'x' }), { ...empty, openedPageMs: 0, gaps: [1.25] })
})

test('the --frames-out timelines are a clean copy, or null without both times (#3004)', () => {
  const got = twoFrames(), { timelines } = buildFrameSeries(got)
  assert.deepEqual(timelines, got.timelines)
  got.timelines.laps.draw = 0
  got.timelines.drawParts.taa = 1
  assert.deepEqual(timelines, twoFrames().timelines, 'what the caller changes later is not in the copy')
  timelines.overlayParts.hud = 0
  assert.equal(got.timelines.overlayParts.hud, 5.1234567)

  const build = (over) => buildFrameSeries({ timelines: { ...twoFrames().timelines, ...over } }).timelines
  for (const none of [undefined, null, 'x', 7, [], {}]) assert.equal(buildFrameSeries({ timelines: none }).timelines, null)
  for (const bad of [NaN, Infinity, -Infinity, null, '5', undefined]) {
    assert.equal(build({ fromMs: bad }), null, `fromMs ${bad}`)
    assert.equal(build({ toMs: bad }), null, `toMs ${bad}`)
  }
  const odd = JSON.parse('{"ok":1.5,"__proto__":{"polluted":1},"constructor":2,"text":"3","none":null,"deep":{"a":1}}')
  const cleaned = build({ laps: { ...odd, nan: NaN, inf: Infinity }, steerParts: odd, drawParts: [1, 2], overlayParts: undefined })
  assert.deepEqual([cleaned.laps, cleaned.steerParts, cleaned.drawParts, cleaned.overlayParts], [{ ok: 1.5 }, { ok: 1.5 }, {}, {}])
  assert.equal(Object.getPrototypeOf(cleaned.steerParts), Object.prototype)
  assert.equal({}.polluted, undefined)
  assert.deepEqual(build({ laps: Object.create({ inherited: 1 }) }).laps, {})
})

test('--frames-out writes its file with the folders it needs, and nothing without a path (#3004)', (t) => {
  const dir = scratch(t), file = join(dir, 'a', 'b', 'frames.json'), got = twoFrames()
  for (const none of ['', undefined]) assert.equal(writeFrameSeries(none, got), null)
  assert.deepEqual(readdirSync(dir), [])
  assert.equal(writeFrameSeries(join(dir, 'a', '.', 'b', 'frames.json'), got), file)
  const text = readFileSync(file, 'utf8')
  assert.ok(text.endsWith('}\n'))
  assert.deepEqual(JSON.parse(text), buildFrameSeries(got))
})

test('--frames-out is written once the window has closed and is no reason to void a run (#3004)', () => {
  const gate = read('engine/test/play-gate.mjs'), readAt = gate.indexOf("const framesOut = arg('frames-out', '')"), main = gate.slice(readAt)
  assert.ok(readAt > 0, "read as arg('frames-out', '')")
  // Named twice, where it is read and where it is written: so no page call, `provesNothing` or `voided` takes it.
  assert.equal([...gate.matchAll(/\bframesOut\b/g)].length, 2)
  assert.ok(!/\bhas\(\s*['"]frames-out['"]/.test(gate), 'a value flag, never asked for as a switch')
  // The timelines are read once, after the window has closed, and never by the callback that runs on every frame.
  assert.equal([...gate.matchAll(/readTimelines/g)].length, 1)
  const tickAt = gate.indexOf('const tick = (seen) => {'), tickEnd = gate.indexOf('\n    requestAnimationFrame(tick)\n', tickAt)
  assert.ok(tickAt > 0 && tickEnd > tickAt, 'the per-frame callback is there')
  assert.ok(!gate.slice(tickAt, tickEnd).includes('readTimelines'))
  assert.match(main, /G\.on = false\n {4}const endedAt = performance\.now\(\)\n/)
  const order = ['G.on = true', 'G.on = false', 'readTimelines?.(G.openedAt, endedAt)', 'windowMs: endedAt - G.openedAt', 'await trace.stop()', 'const verdict = voided(', "const json = arg('json', '')", 'writeFrameSeries(framesOut, got, LAPS)', 'if (verdict.void) {'].map((text) => [text, main.indexOf(text)])
  for (const [text, at] of order) assert.ok(at > 0, `${text} is not there`)
  assert.deepEqual(order.map(([, at]) => at), order.map(([, at]) => at).sort((a, b) => a - b), order.map(([text]) => text).join(' < '))
  assert.match(main, /^ {2}const framesKept = writeFrameSeries\(framesOut, got, LAPS\)$/m, 'whether or not --json is given')
})

/** The paths a rule's pattern spells out letter by letter: its branches with a wildcard or a class in them are left out. */
function spelled(source) {
  let at = 0
  const branches = () => {
    const all = [...branch()]
    while (source[at] === '|') { at++; all.push(...branch()) }
    return all
  }
  const branch = () => {
    let said = ['']
    while (at < source.length && source[at] !== '|' && source[at] !== ')') {
      let part
      if (source[at] === '(') { at += source.startsWith('(?:', at) ? 3 : 1; part = branches(); at++ }
      else if (source[at] === '[') { at = source.indexOf(']', at) + 1; part = [null] }
      else if (source[at] === '\\') { part = [/\w/.test(source[at + 1]) ? null : source[at + 1]]; at += 2 }
      else if (source[at] === '^' || source[at] === '$') { part = ['']; at++ }
      else part = [source[at] === '.' ? null : source[at]], at++
      if (source[at] === '?') { part = [...part, '']; at++ }
      else if (/[*+{]/.test(source[at] ?? '')) { at = source[at] === '{' ? source.indexOf('}', at) + 1 : at + 1; part = [null] }
      said = said.flatMap((a) => part.map((b) => (a === null || b === null ? null : a + b)))
    }
    return said
  }
  return branches().filter((path) => path !== null)
}

test('every engine/test/changed.mjs rule names a renamed file by the name it has (#2877)', () => {
  assert.deepEqual(spelled('^engine\\/(?:a|b-(c|d))(-e)?\\.ts$|^kits\\/[a-z]+\\.ts$|^x\\/.*$|^y\\/z'), ['engine/a-e.ts', 'engine/a.ts', 'engine/b-c-e.ts', 'engine/b-c.ts', 'engine/b-d-e.ts', 'engine/b-d.ts', 'y/z'])
  const old = RULES.flatMap(([pattern]) => spelled(pattern.source)).filter((path) => {
    const typed = path.replace(/\.m?js$/, '.ts')
    return typed !== path && !existsSync(join(ROOT, path)) && existsSync(join(ROOT, typed))
  })
  assert.deepEqual(old, [], 'each is TypeScript now: a change to it runs none of the checks its rule names')
})

/** What a host answers, as sent: `fetch` unpacks Brotli and always asks for it. */
const sentBy = (url, path, headers = {}) => new Promise((done, reject) => {
  request(url, { path, headers, agent: false }, (res) => {
    const parts = []
    res.on('data', (part) => parts.push(part)).on('error', reject).on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }))
  }).on('error', reject).end()
})
const TILE = 'releases/r1/tiles/0/1_2.bay', FAR = 'bay/bridges.far'
const YEAR = 'public, max-age=31536000, immutable', TEN_MINUTES = 'max-age=600'
/** A host of an assembled release: two files there only as `.br`, one there both ways, and one whose copy is broken. */
async function packedHost(t, options) {
  const top = scratch(t), dir = join(top, 'dist-world')
  const raw = { [TILE]: Buffer.from('tile '.repeat(400)), [FAR]: Buffer.from('bridge '.repeat(300)), 'assets/both.js': Buffer.from('export {}\n'.repeat(200)) }
  const br = Object.fromEntries(Object.entries(raw).map(([path, body]) => [path, brotliCompressSync(body)]))
  for (const [path, body] of Object.entries(br)) put(dir, `${path}.br`, body)
  put(dir, 'assets/both.js', raw['assets/both.js'])
  put(dir, 'bay/broken.far.br', 'not brotli')
  put(dir, 'bay/odd.zzz.br', br[FAR])
  mkdirSync(join(dir, 'bay/folder.far.br'))
  // The same names outside the folder and in it: a path that climbs and is folded back would find one of them.
  for (const at of [top, dir]) { put(at, 'secret.json', '{}'); put(at, 'packed.json.br', brotliCompressSync(Buffer.from('{}'))) }
  mkdirSync(join(dir, 'sub'))
  const site = await plain(dir, '127.0.0.1', 0, options)
  t.after(() => site.stop())
  return { site, raw, br, get: (path, accept, more = {}) => sentBy(site.url, `/${path}`, { ...(accept === undefined ? {} : { 'Accept-Encoding': accept }), ...more }) }
}

test('the static host sends a file kept only as .br to a browser that takes Brotli (#3004)', async (t) => {
  const { site, br, get } = await packedHost(t)
  for (const [path, keep] of [[TILE, YEAR], [FAR, TEN_MINUTES]]) {
    for (const accept of ['br', 'gzip, deflate, br;q=0.5']) {
      const got = await get(path, accept)
      assert.equal(got.status, 200, path)
      assert.equal(got.headers['content-encoding'], 'br')
      assert.equal(got.headers['content-type'], 'application/octet-stream')
      assert.equal(got.headers['content-length'], String(br[path].length))
      assert.equal(got.headers['cache-control'], keep)
      assert.equal(got.headers.vary, 'Accept-Encoding')
      assert.match(got.headers.etag, /-br"$/)
      assert.ok(got.headers['last-modified'])
      assert.ok(got.body.equals(br[path]), 'the copy byte for byte')
      const { at, ...said } = site.asked.at(-1)
      assert.deepEqual(said, { path: `/${path}`, status: 200, wire: br[path].length, encoding: 'br', accept }, 'no `bytes`: it was not unpacked')
      const again = await get(path, accept, { 'If-None-Match': got.headers.etag })
      assert.deepEqual([again.status, again.body.length, site.asked.at(-1).status], [304, 0, 304])
    }
  }
})

test('the static host unpacks a file kept only as .br for a client that does not take Brotli (#3004)', async (t) => {
  const { site, raw, get } = await packedHost(t)
  for (const path of [TILE, FAR]) {
    const packed = (await get(path, 'br')).headers.etag
    for (const accept of ['identity', 'br;q=0', 'gzip, br; q=0.0', undefined]) {
      const got = await get(path, accept)
      assert.equal(got.status, 200, `${path} to ${accept}`)
      assert.equal(got.headers['content-encoding'], undefined)
      assert.equal(got.headers['content-type'], 'application/octet-stream')
      assert.equal(got.headers['content-length'], String(raw[path].length))
      assert.equal(got.headers.vary, 'Accept-Encoding')
      assert.equal(got.headers.etag, packed.replace('-br"', '"'), 'another ETag than the packed answer')
      assert.ok(got.body.equals(raw[path]))
      const { at, ...said } = site.asked.at(-1)
      assert.deepEqual(said, { path: `/${path}`, status: 200, bytes: raw[path].length, wire: raw[path].length, encoding: 'identity', accept: accept ?? '' })
      assert.equal((await get(path, accept, { 'If-None-Match': got.headers.etag })).status, 304)
      assert.equal((await get(path, accept, { 'If-None-Match': packed })).status, 200)
    }
  }
})

test('the static host serving plainly unpacks a file kept only as .br for everyone (#3004)', async (t) => {
  const { raw, get } = await packedHost(t, { plainly: true })
  for (const path of [TILE, FAR]) {
    const got = await get(path, 'br')
    assert.equal(got.status, 200)
    assert.equal(got.headers['content-encoding'], undefined)
    assert.equal(got.headers['cache-control'], TEN_MINUTES)
    assert.equal(got.headers.vary, undefined)
    assert.ok(got.body.equals(raw[path]))
  }
})

test('the static host still refuses a .br path, an unknown type and a folder (#3004)', async (t) => {
  const { site, get } = await packedHost(t)
  for (const path of [`${TILE}.br`, 'assets/both.js.br', 'bay/odd.zzz', 'bay/folder.far', 'bay/none.far', `${TILE}/`, 'bay/%00.far']) {
    for (const accept of ['br', 'identity']) {
      assert.equal((await get(path, accept)).status, 404, `${path} to ${accept}`)
      assert.equal(site.asked.at(-1).status, 404)
    }
  }
})

test('the static host refuses a path that climbs, though the file it folds to is there (#3004)', async (t) => {
  const { site, get } = await packedHost(t)
  for (const name of ['secret.json', 'packed.json']) {
    for (const accept of ['br', 'identity']) {
      assert.equal((await get(name, accept)).status, 200, `${name} itself to ${accept}`)
      for (const climb of ['../', '%2e%2e/', '%2E%2e%2f', '..%5c', 'sub/../', 'sub/../../', 'sub/%2e%2e/%2e%2e/', 'sub/..%2f..%2f']) {
        assert.equal((await get(climb + name, accept)).status, 404, `${climb}${name} to ${accept}`)
        assert.equal(site.asked.at(-1).status, 404)
      }
    }
  }
  assert.equal((await get('secret.json?from=../x', 'identity')).status, 200, 'a query may say anything')
})

test('a path that cannot be read is a 404, and the static host stays up (#3004)', async (t) => {
  const { site, get } = await packedHost(t)
  for (const path of ['%E0%A4%A', '%.json', 'sub/%zz/secret.json', '/']) {
    assert.equal((await get(path, 'br')).status, 404, path)
    assert.deepEqual([site.asked.at(-1).path, site.asked.at(-1).status], [`/${path}`, 404])
  }
  assert.equal((await get('secret.json', 'br')).status, 200)
})

test('a .br copy that does not unpack is a 500 where the static host unpacks it, and it stays up (#3004)', async (t) => {
  const { site, raw, get } = await packedHost(t)
  const told = t.mock.method(console, 'error', () => {})
  assert.equal((await get('bay/broken.far', 'identity')).status, 500)
  assert.equal(site.asked.at(-1).status, 500)
  assert.match(told.mock.calls[0].arguments[0], /bay\/broken\.far/)
  assert.equal((await get('bay/broken.far', 'br;q=0')).status, 500)
  // To a browser that takes Brotli the copy goes as stored, on purpose: it is never unpacked here, so never found broken.
  const stored = await get('bay/broken.far', 'br')
  assert.deepEqual([stored.status, stored.headers['content-encoding'], stored.body.toString()], [200, 'br', 'not brotli'])
  const next = await get(FAR, 'identity')
  assert.equal(next.status, 200)
  assert.ok(next.body.equals(raw[FAR]))
  const plainly = await packedHost(t, { plainly: true })
  assert.equal((await plainly.get('bay/broken.far', 'br')).status, 500)
})

test('the static host sends a file there both ways as it did: packed where taken, else the file (#3004)', async (t) => {
  const { site, raw, br, get } = await packedHost(t)
  const path = 'assets/both.js'
  const packed = await get(path, 'gzip, br')
  assert.deepEqual([packed.status, packed.headers['content-encoding'], packed.headers['cache-control']], [200, 'br', YEAR])
  assert.ok(packed.body.equals(br[path]))
  assert.deepEqual([site.asked.at(-1).bytes, site.asked.at(-1).wire, site.asked.at(-1).encoding], [raw[path].length, br[path].length, 'br'])
  for (const accept of ['identity', 'br;q=0']) {
    const got = await get(path, accept)
    assert.deepEqual([got.status, got.headers['content-encoding']], [200, undefined])
    assert.ok(got.body.equals(raw[path]))
    assert.deepEqual([site.asked.at(-1).bytes, site.asked.at(-1).wire, site.asked.at(-1).encoding], [raw[path].length, raw[path].length, 'identity'])
    assert.equal(packed.headers.etag, got.headers.etag.replace(/"$/, '-br"'), 'the packed ETag is from the file')
  }
})

test('a body is made solid at its own size whichever way up it lies, and a solid of no size is refused (#3004)', () => {
  // (Its tests are its own, run as a file: `engine/` imports nothing of `kits/`.)
  const { NODE_TEST_CONTEXT: _, ...env } = process.env
  const ran = node(['--test-reporter=tap', 'kits/test/motion/solid.mjs'], { env })
  assert.equal(ran.status, 0, `${ran.error ?? ''}${ran.stdout}${ran.stderr}`)
  assert.match(ran.stdout, /^# pass 6$/m)
})

// ── The city in node is the page's city (lib/city.ts, #3004) ──
// It once had no kerbs, bridges, tunnels or road marks and raw tiles, and runs in it left the page's after a second. Here it
// opens made-up cities with cores that only write down what they are given: no core.wasm.

const CITY_BOX = [0, 0, 99, 99]
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const words = (...list) => Buffer.from(Uint32Array.from(list).buffer)
/** A bundle of landmark packs as the build writes it, smallest first here: the page loads the largest first. */
const LANDMARKS = ['small', 'the middle one', 'the largest of the three']
const landmarkBundle = Buffer.concat([words(0x42444e4c, 1, LANDMARKS.length, 0), ...LANDMARKS.flatMap((pack) => [words(pack.length), Buffer.from(pack)])])
const TOWER = { name: 'Tower', sort: 7, at: [37.789776, -122.396929], toward: [37.789092, -122.3961895], foot: 4.1 }
const tileOf = (name) => `BAY1 tile ${name} `.padEnd(64, '.')
const CITY_RULES = 'the rules', CITY_HOUSES = 'HSE1 the houses'

/**
 * Writes a built city into `dir`. `files` adds to its files or, with null, leaves one out; `packed` has every file as `.br` only;
 * `bound` puts what it is bound to on its release's shelf too, and names it in the manifest.
 */
function builtCity(dir, { files = {}, pointer = {}, manifest = {}, packed = false, bound = false } = {}) {
  const release = 'sf/releases/r1', rulesSha256 = sha256(CITY_RULES)
  const beside = {
    ...Object.fromEntries(BUILDING_INPUTS.map((name) => [name, `the ${name}`])),
    'heroes.json': JSON.stringify([TOWER, { ...TOWER, sort: 8, only: 'night' }]), 'landmarks.bin': landmarkBundle,
  }
  const all = {
    'sf/current.json': JSON.stringify({ manifest: 'releases/r1/manifest.json', rulesSha256, ...(bound ? { buildings: 1 } : {}), ...pointer }),
    [`${release}/manifest.json`]: JSON.stringify({
      levels: [{ level: 1, size: 400, tiles: {} }, { level: 0, size: 50, tiles: Object.fromEntries(['1_1', '0_1', '0_0', '2_0', '-1_0', '1_0'].map((name) => [name, { path: `tiles/${name}.bay` }])) }],
      houses: { path: 'houses/city.hse', bytes: CITY_HOUSES.length, sha256: sha256(CITY_HOUSES) },
      ...(bound ? { buildings: { version: 1, rulesSha256, coreSha256: sha256('page core'), ...boundTo(beside) } } : {}), ...manifest,
    }),
    [`${release}/houses/city.hse`]: CITY_HOUSES,
    ...Object.fromEntries(['1_1', '0_1', '0_0', '2_0', '-1_0', '1_0'].map((name) => [`${release}/tiles/${name}.bay`, tileOf(name)])),
    ...Object.fromEntries(Object.entries({ ...beside, [`rules-${rulesSha256}.bin`]: CITY_RULES }).flatMap(([name, bytes]) => [
      [`bay/${name}`, bound ? `another city's ${name}` : bytes], ...(bound ? [[`${release}/bay/${name}`, bytes]] : []),
    ])),
    ...files,
  }
  for (const [path, bytes] of Object.entries(all)) {
    if (bytes === null) continue
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, packed ? `${path}.br` : path), packed ? brotliCompressSync(Buffer.from(bytes)) : bytes)
  }
  return dir
}

/**
 * A core that writes down every call, with the bytes that were in its room. Its memory grows each time it is asked for room, so
 * a view made before that is a dead one. `refuses` names loaders that answer -1, `without` those it does not have.
 */
function notingCore({ memory = new WebAssembly.Memory({ initial: 1 }), refuses = [], without = [] } = {}) {
  const calls = []
  let room = null, cooked = 0
  const spare = (bytes) => { const at = memory.buffer.byteLength; memory.grow(Math.ceil(bytes / 65536)); return at }
  const ask = (bytes) => { room = [spare(bytes), bytes]; return room[0] | 0 }
  const taken = () => { assert.ok(room, 'nothing was put in the room'); const text = Buffer.from(memory.buffer, ...room).toString('latin1'); room = null; return text }
  const answer = (name) => (refuses.includes(name) ? -1 : 0)
  const takes = (name) => (...args) => { calls.push([name, ...args, taken()]); return answer(name) }
  const core = {
    memory, calls,
    bay_room: (bytes) => { if (bytes) return ask(bytes); calls.push(['bay_room', 0]); room = null; return 0 },
    bay_marks_room: (bytes) => ask(bytes),
    bay_cook: (strip) => {
      const out = Buffer.from(`cooked ${strip}: ${taken()}`)
      calls.push(['bay_cook', strip])
      cooked = spare(out.length)
      new Uint8Array(memory.buffer).set(out, cooked)
      return refuses.includes('bay_cook') ? -1 : out.length
    },
    bay_cooked: () => cooked | 0,
    world_solid: () => 0,
  }
  for (const name of ['bay_begin', 'bay_hero', 'bay_trim_lean', 'world_budget']) core[name] = (...args) => { calls.push([name, ...args]) }
  for (const name of ['world_rules_load', 'world_tunnel_load', 'bay_kerbs', 'bay_bridges', 'world_landmark_load', 'world_landmark_load_min_step', 'bay_marks', 'bay_load']) core[name] = takes(name)
  for (const name of without) delete core[name]
  return core
}
/** Opens `dist` with such cores. `cores` is every one it made, in order: a world's, then what cooks for it. */
async function noted(dist, made = {}) {
  const cores = []
  const city = await openCity(dist, { instantiate: async () => { const core = notingCore(made); cores.push(core); return core } })
  return { city, cores }
}
const named = (core) => core.calls.map(([name]) => name)
const loaded = (core) => core.calls.filter(([name]) => name === 'bay_load').map(([, text]) => text)

/** The page's own order (page/bay/prepare.ts `prepareRegistered`), up to the tiles. */
const prepared = (city, landmarks = LANDMARKS.toReversed().map((pack) => ['world_landmark_load', pack])) => {
  const { sort, x, z, foot, turn } = city.placed(TOWER)
  return [
    ['bay_begin'], ['world_rules_load', CITY_RULES + CITY_HOUSES], ['world_tunnel_load', 'the tunnels.bin'], ['bay_kerbs', 'the kerbs.bin'], ['bay_bridges', 'the bridges.bin'],
    ...landmarks, ['bay_hero', sort, x, z, foot, turn], ['bay_marks', 'the marks-squares.bin'], ['bay_marks', 'the marks.bin'], ['bay_room', 0], ['bay_trim_lean'],
  ]
}
const TOUCHED = ['0_0', '0_1', '1_0', '1_1']
const cookedTiles = (strip = 1) => TOUCHED.map((name) => ['bay_load', `cooked ${strip}: ${tileOf(name)}`])
const COOKER = [['world_budget', 2, 4, 0, 0], ['world_rules_load', CITY_RULES + CITY_HOUSES], ['bay_bridges', 'the bridges.bin'], ['bay_kerbs', 'the kerbs.bin']]

test('the city in node gives its core what the page gives, in its order, and cooks its tiles as the page does (#3004)', async (t) => {
  const { city, cores } = await noted(builtCity(scratch(t)))
  assert.deepEqual(city.heroes, [TOWER], 'no landmark of the night alone')
  await city.world(city.heroes, CITY_BOX)
  assert.equal(cores.length, 2)
  assert.deepEqual(cores[0].calls, [...prepared(city), ...cookedTiles()])
  assert.deepEqual(cores[1].calls, [...COOKER, ...TOUCHED.map(() => ['bay_cook', 1])])
})

test('the city in node loads landmarks as coarse as it is told, and refuses a step that is none (#3004)', async (t) => {
  const { city, cores } = await noted(builtCity(scratch(t)))
  await city.world(city.heroes, CITY_BOX, { landmarkMinStep: LANDMARK_STUB_STEP })
  assert.deepEqual(cores[0].calls, [...prepared(city, LANDMARKS.toReversed().map((pack) => ['world_landmark_load_min_step', LANDMARK_STUB_STEP, pack])), ...cookedTiles()])
  for (const landmarkMinStep of [0, -1, 1.5, NaN, Infinity]) await assert.rejects(city.world([], CITY_BOX, { landmarkMinStep }), /landmarkMinStep is a whole number from 1/)
  const single = await noted(builtCity(scratch(t), { files: { 'bay/landmarks.bin': 'one pack, no bundle' } }))
  await single.city.world([], CITY_BOX)
  assert.deepEqual(single.cores[0].calls.filter(([name]) => name.startsWith('world_landmark')), [['world_landmark_load', 'one pack, no bundle']])
})

test('the city in node reads and writes a core above 2 GB, where an address comes back negative (#3004)', async (t) => {
  // (The pages between are never touched, so they cost nothing.)
  const memory = new WebAssembly.Memory({ initial: 32769 })
  const { city, cores } = await noted(builtCity(scratch(t)), { memory })
  assert.ok(cores.length === 0 && (memory.buffer.byteLength | 0) < 0)
  await city.world(city.heroes, CITY_BOX)
  assert.deepEqual(cores[0].calls, [...prepared(city), ...cookedTiles()])
})

test('the city in node keeps one cooker for each pair of surveys, and none for another city (#3004)', async (t) => {
  const dir = builtCity(scratch(t)), { city, cores } = await noted(dir)
  const cookersAfter = async (options) => { await city.world([], CITY_BOX, options); return cores.filter((core) => named(core).includes('world_budget')) }
  assert.equal((await cookersAfter({ cook: false })).length, 0)
  assert.deepEqual(loaded(cores[0]), TOUCHED.map(tileOf), 'raw, as they lie on disk')
  assert.equal((await cookersAfter()).length, 1)
  assert.equal((await cookersAfter({ marks: false, tunnels: false })).length, 1)
  assert.equal((await cookersAfter({ stripWires: false })).length, 1)
  assert.deepEqual(loaded(cores.at(-1)), cookedTiles(0).map(([, text]) => text))
  assert.equal((await cookersAfter({ kerbs: false })).length, 2)
  assert.equal((await cookersAfter({ bridges: false })).length, 3)
  const cookers = await cookersAfter({ kerbs: false, bridges: false, tunnels: false })
  assert.deepEqual(cookers.map((core) => named(core).filter((name) => name !== 'bay_cook')), [
    ['world_budget', 'world_rules_load', 'bay_bridges', 'bay_kerbs'], ['world_budget', 'world_rules_load', 'bay_bridges'],
    ['world_budget', 'world_rules_load', 'bay_kerbs'], ['world_budget', 'world_rules_load'],
  ])
  const last = named(cores.at(-2))
  assert.ok(!['bay_kerbs', 'bay_bridges', 'world_tunnel_load'].some((name) => last.includes(name)), 'nor has the world what it was told to leave out')
  assert.equal((await cookersAfter()).length, 4)
  // Two worlds at once share the one that is being made.
  const other = await noted(dir)
  await Promise.all([other.city.world([], CITY_BOX), other.city.world([], CITY_BOX)])
  assert.equal(other.cores.filter((core) => named(core).includes('world_budget')).length, 1, 'its own, not the first city\'s')
})

test('the city in node stops at a core that refuses or lacks what the page would give it (#3004)', async (t) => {
  const dir = builtCity(scratch(t))
  const fails = async (made, says, options) => assert.rejects((await noted(dir, made)).city.world([], CITY_BOX, options), says)
  const loaders = { world_rules_load: /the rules/, world_tunnel_load: /tunnels\.bin/, bay_kerbs: /kerbs\.bin/, bay_bridges: /bridges\.bin/, bay_marks: /marks-squares\.bin/ }
  for (const [name, says] of Object.entries(loaders)) {
    await fails({ refuses: [name] }, says)
    await fails({ without: [name] }, says)
  }
  await fails({ refuses: ['world_landmark_load'] }, /landmarks/)
  await fails({ refuses: ['bay_load'] }, /^Error: 0_0: this core does not read it/)
  await fails({ refuses: ['bay_cook'] }, /^Error: 0_0: this core does not cook it/)
  // A core of before the whole graph takes the squares alone, as coverage.
  await fails({ without: ['bay_marks_room'] }, /^Error: marks\.bin/)
  const { city, cores } = await noted(dir, { without: ['bay_marks_room'] })
  await city.world([], CITY_BOX, { marks: false })
  assert.deepEqual(cores[0].calls.filter(([name]) => name === 'bay_marks'), [['bay_marks', 'the marks-squares.bin']])
})

test('the city in node opens a folder whose files are all packed, and says where there is none (#3004)', async (t) => {
  const plainly = await noted(builtCity(scratch(t))), packed = await noted(builtCity(scratch(t), { packed: true }))
  for (const { city } of [plainly, packed]) await city.world(city.heroes, CITY_BOX)
  assert.deepEqual(packed.city.heroes, plainly.city.heroes)
  assert.deepEqual(packed.cores.map((core) => core.calls), plainly.cores.map((core) => core.calls))
  const said = t.mock.method(console, 'error', () => {})
  t.mock.method(process, 'exit', (code) => { throw new Error(`exit ${code}`) })
  await assert.rejects(openCity(scratch(t)), /^Error: exit 1$/)
  assert.match(said.mock.calls[0].arguments[0], /^No built realm at /)
})

test('the city in node takes a bound release from its own shelf, whole or not at all (#3004)', async (t) => {
  for (const packed of [false, true]) {
    const { city, cores } = await noted(builtCity(scratch(t), { bound: true, packed }))
    await city.world(city.heroes, CITY_BOX)
    assert.deepEqual(cores[0].calls, [...prepared(city), ...cookedTiles()])
    assert.deepEqual(cores[1].calls.slice(0, 4), COOKER)
  }
  const shelf = 'sf/releases/r1/bay', opened = async (files) => { const { city } = await noted(builtCity(scratch(t), { bound: true, files })); return city.world([], CITY_BOX) }
  for (const name of [...BUILDING_INPUTS, `rules-${sha256(CITY_RULES)}.bin`]) {
    const says = new RegExp(name.replaceAll('.', '\\.'))
    await assert.rejects(opened({ [`${shelf}/${name}`]: null, [`bay/${name}`]: null }), says, `${name} is nowhere`)
    await assert.rejects(opened({ [`${shelf}/${name}`]: null }), says, `${name} is another city's`)
  }
  // Where the shelf has none, or another, the one in `bay/` will do if it is the one named.
  await opened({ [`${shelf}/kerbs.bin`]: null, 'bay/kerbs.bin': 'the kerbs.bin' })
  await opened({ [`${shelf}/kerbs.bin`]: 'stale kerbs', 'bay/kerbs.bin': 'the kerbs.bin' })
  await assert.rejects(opened({ [`${shelf}/kerbs.bin`]: 'stale kerbs' }), /kerbs\.bin is not the one/)
  await assert.rejects(opened({ [`${shelf}/kerbs.bin`]: 'stale kerbs', 'bay/kerbs.bin': null }), /kerbs\.bin is not the one/)
  const { city } = await noted(builtCity(scratch(t), { bound: true }), { refuses: ['bay_bridges'] })
  await assert.rejects(city.world([], CITY_BOX), /bridges\.bin/)
})

test('the city in node refuses a release that is bound to some of its files and not to all (#3004)', async (t) => {
  const opening = (change, made = { bound: true }) => {
    const dir = builtCity(scratch(t), made), path = join(dir, 'sf/releases/r1/manifest.json'), manifest = JSON.parse(readFileSync(path, 'utf8'))
    change(manifest)
    writeFileSync(path, JSON.stringify(manifest))
    return noted(dir)
  }
  await opening(() => {})
  for (const name of BUILDING_INPUTS) await assert.rejects(opening(({ buildings }) => { delete buildings.inputs[name] }), /does not name its server core and every file/)
  for (const name of ['serverCoreSha256', 'placesSha256']) await assert.rejects(opening(({ buildings }) => { delete buildings[name] }), /does not name its server core and every file/)
  await assert.rejects(opening(({ buildings }) => { delete buildings.coreSha256 }), /before its core was pinned/)
  await assert.rejects(opening(() => {}, { pointer: { buildings: 1 } }), /building rules do not match the release/, 'the pointer alone says so')
  await assert.rejects(opening(() => {}, { bound: true, pointer: { buildings: undefined } }), /building rules do not match the release/, 'the manifest alone says so')
  await assert.rejects(opening(() => {}, { bound: true, pointer: { rulesSha256: sha256('others') } }), /building rules do not match the release/)
})

test('the city in node tries again after a cooker that did not open (#3004)', async (t) => {
  const cores = []
  const city = await openCity(builtCity(scratch(t)), { instantiate: async () => { const core = notingCore({ refuses: cores.length === 1 ? ['bay_bridges'] : [] }); cores.push(core); return core } })
  await assert.rejects(city.world([], CITY_BOX), /bridges\.bin, to cook with/)
  await city.world([], CITY_BOX)
  assert.equal(cores.length, 4)
  assert.deepEqual(loaded(cores[2]), cookedTiles().map(([, text]) => text))
  assert.deepEqual(cores[3].calls.slice(0, 4), COOKER)
  await city.world([], CITY_BOX)
  assert.equal(cores.length, 5, 'and keeps the one that did')
})

test('the city in node goes without a pack only where nothing says that it has one (#3004)', async (t) => {
  const optional = { 'tunnels.bin': 'tunnels', 'kerbs.bin': 'kerbs', 'bridges.bin': 'bridges', 'marks.bin': 'marks', 'marks-squares.bin': null }
  const none = Object.fromEntries(Object.keys(optional).map((name) => [`bay/${name}`, null]))
  const old = await noted(builtCity(scratch(t), { files: none }))
  await old.city.world([], CITY_BOX)
  assert.deepEqual(named(old.cores[0]), ['bay_begin', 'world_rules_load', ...LANDMARKS.map(() => 'world_landmark_load'), 'bay_room', 'bay_trim_lean', ...TOUCHED.map(() => 'bay_load')])
  assert.deepEqual(named(old.cores[1]).slice(0, 3), ['world_budget', 'world_rules_load', 'bay_cook'])
  for (const [name, option] of Object.entries(optional)) {
    const says = new RegExp(`bay/${name.replace('.', '\\.')} is missing`), listed = { offline: { objects: [{ path: `bay/${name}` }] } }
    const { city } = await noted(builtCity(scratch(t), { files: none, pointer: listed }))
    await assert.rejects(city.world([], CITY_BOX), says)
    if (!option) continue
    await city.world([], CITY_BOX, { [option]: false })
    await assert.rejects(old.city.world([], CITY_BOX, { [option]: true }), says)
  }
  const bare = await noted(builtCity(scratch(t), { files: { 'bay/landmarks.bin': null } }))
  await assert.rejects(bare.city.world([], CITY_BOX), /bay\/landmarks\.bin is missing/)
  const holed = await noted(builtCity(scratch(t), { files: { 'sf/releases/r1/tiles/0_1.bay': null } }))
  await assert.rejects(holed.city.world([], CITY_BOX), /0_1\.bay is missing/)
  const { city, cores } = await noted(builtCity(scratch(t)))
  await city.world([], CITY_BOX, { marks: false })
  assert.deepEqual(cores[0].calls.filter(([name]) => name === 'bay_marks'), [['bay_marks', 'the marks-squares.bin']])
})

test('the city in node finds the rules its release names, or those it does not name, and its houses (#3004)', async (t) => {
  const own = `bay/rules-${sha256(CITY_RULES)}.bin`, unnamed = { rulesSha256: undefined }
  const rulesOf = async (made) => { const { city, cores } = await noted(builtCity(scratch(t), made)); await city.world([], CITY_BOX); return cores.map((core) => core.calls.find(([name]) => name === 'world_rules_load')?.[1]) }
  assert.deepEqual(await rulesOf({ pointer: unnamed, files: { [own]: null, 'bay/rules.bin': 'plain rules' } }), Array(2).fill('plain rules' + CITY_HOUSES))
  assert.deepEqual(await rulesOf({ pointer: { trial: 1 } }), [CITY_RULES, CITY_RULES], 'a trial has its houses in its rules')
  assert.deepEqual(await rulesOf({ pointer: unnamed, files: { [own]: null }, manifest: { houses: undefined } }), [undefined, undefined])
  await assert.rejects(rulesOf({ files: { [own]: null, 'bay/rules.bin': 'others' } }), /rules-[0-9a-f]{64}\.bin is missing/)
  await assert.rejects(rulesOf({ pointer: unnamed, files: { [own]: null } }), /bay\/rules\.bin is missing/)
  const houses = 'sf/releases/r1/houses/city.hse'
  await assert.rejects(rulesOf({ files: { [houses]: null } }), /city\.hse is missing/)
  await assert.rejects(rulesOf({ files: { [houses]: 'HSE1 els houses' } }), /city\.hse is not the houses/, 'as long, and others')
  await assert.rejects(rulesOf({ files: { [houses]: `${CITY_HOUSES} and more` } }), /city\.hse is not the houses/)
  const size = { path: 'houses/city.hse', bytes: CITY_HOUSES.length + 1, sha256: sha256(CITY_HOUSES) }
  await assert.rejects(rulesOf({ manifest: { houses: size } }), /city\.hse is not the houses/, 'the right ones, of another length than said')
  // Rules that end in those very houses are whole; with others behind them they get the release's own, as on the page.
  const whole = CITY_RULES + CITY_HOUSES, others = `${CITY_RULES}HSE1 els houses`
  assert.equal(CITY_HOUSES.length, 'HSE1 els houses'.length)
  assert.deepEqual(await rulesOf({ files: { [own]: whole, [houses]: null } }), [whole, whole])
  assert.deepEqual(await rulesOf({ files: { [own]: others } }), Array(2).fill(others + CITY_HOUSES))
})

test('the city in node refuses a box or a tile size that is none, and a box of any size ends (#3004)', async (t) => {
  const { city, cores } = await noted(builtCity(scratch(t)))
  for (const wrong of [NaN, Infinity, undefined]) await assert.rejects(city.world([], [0, 0, wrong, 99]), /a box of the city is four numbers/)
  for (const levels of [[{ level: 0, size: 0, tiles: {} }], [{ level: 0, tiles: {} }], [{ level: 1, size: 50, tiles: {} }]]) {
    await assert.rejects((await noted(builtCity(scratch(t), { manifest: { levels } }))).city.world([], CITY_BOX), /has no tile size/)
  }
  assert.equal(cores.length, 0)
  await city.world([], [-1e300, -1e300, 1e300, 1e300], { cook: false })
  assert.deepEqual(loaded(cores[0]), ['-1_0', '0_0', '0_1', '1_0', '1_1', '2_0'].map(tileOf))
  // A tile that is cooked already goes in as it is, as on the page.
  const ready = 'BAYC tile'.padEnd(64, '.'), cooked = await noted(builtCity(scratch(t), { files: { 'sf/releases/r1/tiles/0_0.bay': ready } }))
  await cooked.city.world([], [0, 0, 1, 1])
  assert.deepEqual([cooked.cores.length, loaded(cooked.cores[0])], [1, [ready]])
})

test('whatever the page comes to give its cores, the city in node gives too (#3004)', async (t) => {
  const source = read('engine/test/lib/city.ts'), cook = read('engine/page/bay-cook.ts')
  for (const name of BUILDING_INPUTS) assert.ok(source.includes(`'${name}'`), `lib/city.ts does not load ${name}, which page/building-inputs.ts says every core takes`)
  assert.match(source, /\bstreamLandmarksInto\(/)
  assert.match(source, /\binstallMarks\(/)
  const surveys = [.../^export type CookSurveyName = (.+)$/m.exec(cook)[1].matchAll(/'(\w+)'/g)].map(([, name]) => name)
  assert.ok(surveys.length >= 3, 'page/bay-cook.ts says what a cooker is given')
  const budget = /world_budget\?\.\(([\d, ]+)\)/.exec(cook)[1].split(',').map(Number)

  // And it does, not only says: every file reaches the world's core, and every survey the cooker.
  const { city, cores } = await noted(builtCity(scratch(t)))
  await city.world(city.heroes, CITY_BOX)
  const given = cores[0].calls.map((call) => String(call.at(-1)))
  for (const name of BUILDING_INPUTS) {
    if (name === 'heroes.json') assert.ok(named(cores[0]).includes('bay_hero'))
    else if (name === 'landmarks.bin') assert.ok(LANDMARKS.every((pack) => given.includes(pack)))
    else assert.ok(given.includes(`the ${name}`), `no core was given ${name}`)
  }
  assert.deepEqual(named(cores[1]).filter((name) => name !== 'world_budget' && name !== 'bay_cook').sort(), surveys.toSorted())
  assert.deepEqual(cores[1].calls[0], ['world_budget', ...budget])
})

test('a script that loads city tiles without openCity says why, and none loads again what openCity gave (#3229)', () => {
  const source = (stem) => read(['.ts', '.mjs'].map((ext) => stem + ext).find((path) => existsSync(join(ROOT, path))) ?? `${stem}.ts`)
  // Those #3229 went through. Made-up tiles in other tests are no city, and are not asked.
  for (const stem of [
    ...['blast-mover', 'city-demolition', 'demolition-core', 'shop-front', 'shop-front-blast', 'shopfront-ends'].map((name) => `engine/test/${name}`),
    ...['bridge-road', 'intro-route', 'intro-set-pieces'].map((name) => `games/voxels-world/test/${name}`), 'scripts/audit-course',
  ]) {
    const text = source(stem)
    if (/\bbay_load\b/.test(text)) assert.match(text, /^ *\/\/ Not openCity \(#3229\): .{20,}\n *\w+\.bay_begin\(\)/m, `${stem} loads city tiles itself: use openCity (engine/test/lib/city.ts), or say over its bay_begin() why not`)
  }
  const boards = source('games/voxels-world/places/sf/ad-boards/place')
  assert.match(boards, /\bcity\.world\(/)
  assert.doesNotMatch(boards, /\bbay_(kerbs|bridges|load)\b/, 'openCity has loaded the kerbs and the bridges already')
})

test('npm run typecheck in engine/ is the checker CI runs, not tsc on one config (#3004)', () => {
  // `tsc --noEmit` judges the Node scripts a page module imports with the page's globals: 36 errors on a clean main.
  const { typecheck } = JSON.parse(read('engine/package.json')).scripts
  const [program, script, ...more] = typecheck.split(' ')
  assert.deepEqual([program, more], ['node', []], `"typecheck" is "${typecheck}": it runs scripts/typescript/check.ts and nothing else, on every config`)
  assert.equal(resolve(ROOT, 'engine', script), join(ROOT, 'scripts', 'typescript', 'check.ts'))
  assert.ok(existsSync(resolve(ROOT, 'engine', script)))
})

const STUDIO_ENTRY = `${STUDIO_MODULE_PREFIX}page/studio/index.ts`
/** Runs `use(get)` against a real host that answers as a static SF page's does for Studio, with the modules of `engineDir`. */
async function studioHost(use, engineDir) {
  const studio = studioModuleHandler(engineDir)
  const server = createServer((req, res) => { if (!studio(req, res)) res.writeHead(421).end('not asked of Studio') })
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
  try {
    return await use((path) => sentBy(`http://127.0.0.1:${server.address().port}`, path))
  } finally {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  }
}
/**
 * What a browser fetches before it runs `entry`, by path, each as the host answered it. The imports are read from what
 * was served, so they are the browser's: `import type` is gone from it, `{ type A, b }` still fetches its file, and so
 * does `{ type A }`, of which Node's type stripping leaves `import { }`. An `import()` is not followed.
 */
async function staticStudioGraph(get, entry = STUDIO_ENTRY) {
  const graph = new Map(), queue = [[entry, 'the page']]
  for (const [path, from] of queue) {
    if (graph.has(path)) continue
    const answer = await get(path), code = answer.body.toString('utf8')
    graph.set(path, { from, status: answer.status, type: answer.headers['content-type'], code })
    if (answer.status !== 200) continue
    for (const statement of ts.createSourceFile(path, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS).statements) {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) || !statement.moduleSpecifier) continue
      const name = statement.moduleSpecifier.text
      assert.match(name, /^\.{0,2}\//, `${path} imports "${name}", which a page without an import map cannot resolve`)
      queue.push([new URL(name, `http://x${path}`).pathname, path])
    }
  }
  return graph
}
/** The syntax errors of a module as plain JavaScript, types among them. */
const jsErrors = (code) => ts.transpileModule(code, { fileName: 'served.js', reportDiagnostics: true, compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } })
  .diagnostics.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'))

test('a static SF page is served every module Studio imports, as JavaScript (#3004)', async () => {
  const graph = await studioHost((get) => staticStudioGraph(get))
  // One 404 among them and import() of the entry fails: "Failed to fetch dynamically imported module", naming the entry.
  const refused = [...graph].filter(([, { status }]) => status !== 200).map(([path, { from, status }]) => `${status} ${path}, imported by ${from}`)
  assert.deepEqual(refused, [], 'studioModuleHandler (engine/studio/game-hub.ts) does not serve these: import them with import() where the page has them')
  for (const [path, { type, code }] of graph) {
    assert.ok(path.startsWith(STUDIO_MODULE_PREFIX), `${path} is outside ${STUDIO_MODULE_PREFIX}`)
    assert.match(type, /^text\/javascript\b/, path)
    assert.deepEqual(jsErrors(code), [], path)
  }
  for (const file of ['page/studio/ui.ts', 'page/studio/agent-bridge.ts', 'page/workbench-knobs.ts']) assert.ok(graph.has(STUDIO_MODULE_PREFIX + file), `the walk did not reach ${file}`)
})

test('the walk of Studio\'s modules follows what a browser fetches, and nothing else (#3004)', async (t) => {
  const dir = scratch(t)
  put(dir, 'page/studio/index.ts', `import './effect.ts'
import type { T } from './only-types.ts'
import { type A, b } from './mixed.ts'
import { type C } from './kept.ts'
export type { D } from './only-types.ts'
export { e } from './export.ts'
export * from './star.ts'
import { gone } from '../outside.ts'
// import './comment.ts'
export const later = () => import('./later.ts'), text = "import './string.ts'"
`)
  for (const name of ['effect', 'mixed', 'kept', 'export', 'star', 'later', 'only-types', 'comment', 'string']) put(dir, `page/studio/${name}.ts`, 'export const b: number = 1, e = 2\n')
  put(dir, 'page/outside.ts', 'export const gone = 1\n')
  const graph = await studioHost((get) => staticStudioGraph(get), dir)
  const short = (path) => path.slice(STUDIO_MODULE_PREFIX.length)
  assert.deepEqual([...graph.keys()].map(short).sort(), ['page/outside.ts', ...['effect', 'export', 'index', 'kept', 'mixed', 'star'].map((name) => `page/studio/${name}.ts`)])
  assert.deepEqual([...graph].filter(([, { status }]) => status !== 200).map(([path, { status }]) => [short(path), status]), [['page/outside.ts', 404]])
  assert.deepEqual(jsErrors(graph.get(STUDIO_ENTRY).code), [])
  assert.notDeepEqual(jsErrors('const a: number = 1'), [])
  assert.notDeepEqual(jsErrors('export const = 1'), [])
})

test('the Studio host of a static SF page still refuses what is not a Studio module (#3004)', async (t) => {
  await studioHost(async (get) => {
    for (const [path, file] of [
      ['page/shader-hotswap.ts', 'page/shader-hotswap.ts'],
      ['page/march.ts', 'page/march.ts'],
      ['page/studio/../../package.json', 'package.json'],
      ['page/studio/..%2f..%2fpackage.json', 'package.json'],
      ['page/studio/..%2fshader-hotswap.ts', 'page/shader-hotswap.ts'],
      ['page/studio/..%2f..%2f..%2fscripts%2fdocs.ts', '../scripts/docs.ts'],
      ['kit/src/core/audio/README.md', 'kit/src/core/audio/README.md'],
    ]) {
      assert.ok(existsSync(join(ROOT, 'engine', file)), `${file} is not there, so a 404 for it would say nothing`)
      const { status, body } = await get(STUDIO_MODULE_PREFIX + path)
      assert.deepEqual([status, body.toString()], [404, 'not a Studio module'], path)
    }
    assert.equal((await get(`${STUDIO_MODULE_PREFIX}page/studio/none.ts`)).status, 404)
  })
  const dir = scratch(t)
  for (const name of ['data.json', 'page.html', 'module.ts']) put(dir, `page/studio/${name}`, '{}')
  await studioHost(async (get) => {
    assert.deepEqual(await Promise.all(['data.json', 'page.html', 'module.ts'].map(async (name) => (await get(`${STUDIO_MODULE_PREFIX}page/studio/${name}`)).status)), [404, 404, 200])
  }, dir)
})

let studioBoots = 0
/** Studio's own index.ts, booted from `at` with every module it imports stood in for: what it asked for and did. */
async function bootedStudio(at, { search = '', hostname = '127.0.0.1', eventSource = true, hotswap } = {}) {
  const asked = [], did = [], origin = `http://studio-${++studioBoots}.test`
  const part = '({ dispose() {}, onControlChange() {}, control: null, sessionId: "s1" })'
  const stand = {
    'agent-bridge.ts': `export const createAgentBridge = () => ${part}`,
    'bug-capture.ts': `export const createBugCapture = () => ${part}`,
    'ext.ts': 'export class StudioExtensionRegistry {}',
    'extensions.ts': 'export const registerBuiltInExtensions = () => {}',
    'transport.ts': `export const createBridgeTransport = () => ${part}, createDirectT3Transport = createBridgeTransport`,
    'ui.ts': `export const createStudioUI = () => ${part}`,
    'shader-hotswap.ts': hotswap ?? `const did = globalThis.studioBootDid
export const createLiveMarchHotSwapTarget = (march) => ({ march }), createShaderHotswapClient = ({ march }) => march
export const connectDevShaderEvents = ({ client }) => { did.push('connect ' + client.march); return { close: () => did.push('close') } }`,
  }
  const hooks = registerHooks({
    resolve: (name, context, next) => (name.startsWith(origin) || context.parentURL?.startsWith(origin) ? { url: new URL(name, context.parentURL).href, shortCircuit: true } : next(name, context)),
    load(url, context, next) {
      if (!url.startsWith(origin)) return next(url, context)
      const { pathname } = new URL(url), name = pathname.split('/').at(-1)
      asked.push(pathname)
      if (name === 'index.ts') return { format: 'module-typescript', source: read('engine/page/studio/index.ts'), shortCircuit: true }
      if (!(name in stand)) throw new Error(`no stand-in for ${pathname}`)
      return { format: 'module', source: stand[name], shortCircuit: true }
    },
  })
  const page = {
    location: { search, hash: '', hostname, pathname: '/' }, EventSource: eventSource ? class {} : undefined, studioBootDid: did,
    sessionStorage: { getItem: () => null, setItem() {} }, fetch: async () => ({ ok: false }),
  }
  const before = Object.keys(page).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  try {
    const engine = { march: 'the march', hud: { notice() {} } }
    const studio = await (await import(`${origin}${at}`)).bootStudio({ engine, canvas: {} })
    assert.equal(engine.studio, studio, 'Studio did not boot')
    const open = [...did]
    studio.dispose()
    return { hotswapAsked: asked.filter((path) => path.endsWith('/shader-hotswap.ts')), open, closed: did.slice(open.length) }
  } finally {
    hooks.deregister()
    for (const [key, was] of before) { if (was) Object.defineProperty(globalThis, key, was); else delete globalThis[key] }
  }
}

test('Studio loads the shader hot-swap on the dev server\'s own page, and nowhere else (#3004)', async () => {
  const dev = '/page/studio/index.ts', none = { hotswapAsked: [], open: [], closed: [] }
  assert.deepEqual(await bootedStudio(dev), { hotswapAsked: ['/page/shader-hotswap.ts'], open: ['connect the march'], closed: ['close'] })
  assert.deepEqual(await bootedStudio(STUDIO_ENTRY), none, 'a static SF page has neither the module nor its events')
  assert.deepEqual(await bootedStudio(STUDIO_ENTRY, { search: '?headless=1' }), none)
  assert.deepEqual(await bootedStudio(dev, { search: '?headless=1' }), none)
  assert.deepEqual(await bootedStudio(dev, { hostname: 'example.test' }), none)
  assert.deepEqual(await bootedStudio(dev, { eventSource: false }), none)
})

test('Studio boots though the shader hot-swap does not load or connect (#3004)', async () => {
  const without = { hotswapAsked: ['/page/shader-hotswap.ts'], open: [], closed: [] }
  assert.deepEqual(await bootedStudio('/page/studio/index.ts', { hotswap: 'throw new Error("not served")' }), without)
  assert.deepEqual(await bootedStudio('/page/studio/index.ts', {
    hotswap: 'export const createLiveMarchHotSwapTarget = () => ({}), createShaderHotswapClient = () => ({}), connectDevShaderEvents = () => { throw new Error("no events") }',
  }), without)
})

const GPU_WAIT = '  waiting for a turn on the GPU: held by pid 1'
/** A stream that keeps what it is sent. */
const sink = () => {
  const chunks = []
  const stream = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done() } })
  return { stream, take: () => Buffer.concat(chunks.splice(0)).toString() }
}

test('the stdio MCP server keeps stdout for JSON-RPC, and what else is printed goes to stderr once (#3004)', async () => {
  const out = sink(), err = sink()
  const fake = new Console(out.stream, err.stream)
  const writeRpc = guardStdioJsonRpc(out.stream, err.stream, fake)
  const printed = (print, expected) => {
    print()
    const text = err.take()
    if (expected instanceof RegExp) assert.match(text, expected)
    else assert.equal(text, expected)
    assert.equal(out.take(), '', `${print} reached stdout`)
  }
  printed(() => fake.log(GPU_WAIT), GPU_WAIT + '\n')
  printed(() => fake.info('info %d', 1), 'info 1\n')
  printed(() => fake.debug('debug'), 'debug\n')
  printed(() => fake.dir({ a: 1 }), '{ a: 1 }\n')
  printed(() => fake.dirxml('xml'), 'xml\n')
  printed(() => fake.table([{ a: 1 }]), /^┌[^]*┘\n$/)
  printed(() => fake.trace('here'), /^Trace: here\n/)
  printed(() => fake.count('c'), 'c: 1\n')
  printed(() => { fake.countReset('c'); fake.count('c') }, 'c: 1\n')
  printed(() => { fake.time('t'); fake.timeLog('t') }, /^t: [^\n]+\n$/)
  printed(() => fake.timeEnd('t'), /^t: [^\n]+\n$/)
  printed(() => { fake.group('g'); fake.log('in'); fake.groupEnd(); fake.groupCollapsed('h'); fake.groupEnd(); fake.log('out') }, 'g\n  in\nh\nout\n')
  printed(() => fake.error('error'), 'error\n')
  // A console made later, or one that holds the stream itself, goes the same way.
  printed(() => new Console(out.stream, err.stream).log('another console'), 'another console\n')

  // studio/perf.ts swaps console.log for a while and puts it back.
  const log = fake.log
  fake.log = (...values) => log('swapped', ...values)
  printed(() => fake.log('a'), 'swapped a\n')
  fake.log = log
  printed(() => fake.log('b'), 'b\n')

  // stdout.write still is Writable.write: each form of it, its callback and its answer.
  await new Promise((done) => { assert.equal(out.stream.write('stray\n', done), true) })
  await new Promise((done) => { assert.equal(out.stream.write('7374726179', 'hex', done), true) })
  assert.equal(out.stream.write(Buffer.from('\n')), true)
  assert.equal(err.take(), 'stray\nstray\n')
  const full = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) { setImmediate(done) } }), other = sink()
  guardStdioJsonRpc(other.stream, full, new Console(other.stream, full))
  assert.equal(other.stream.write('more than it holds'), false, 'a full stderr is not said')
  assert.equal(out.take(), '')

  writeRpc({ jsonrpc: '2.0', id: 1, result: { ok: true } })
  writeRpc({ jsonrpc: '2.0', id: 2, result: { text: 'two\nlines' } })
  assert.equal(out.take(), '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n{"jsonrpc":"2.0","id":2,"result":{"text":"two\\nlines"}}\n')
  assert.equal(err.take(), '')
})

test('the guard of stdout does not go round in circles where stderr is the same stream (#3004)', () => {
  const both = sink(), fake = new Console(both.stream, both.stream)
  const writeRpc = guardStdioJsonRpc(both.stream, both.stream, fake)
  fake.log('said')
  both.stream.write('stray\n')
  writeRpc({ id: 1 })
  assert.equal(both.take(), 'said\nstray\n{"id":1}\n')
})

for (const [file, handler] of [['engine/studio/mcp.ts', 'createMcpHandler'], ['engine/sound/workbench/mcp.ts', 'createAudioMcpHandler']]) test(`importing ${file} leaves stdout and the console as they were (#3004)`, (t) => {
  const home = scratch(t)
  const { status, stdout, stderr } = node(['--input-type=module', '-e', `
    const { write } = process.stdout, methods = { ...console }
    const { ${handler} } = await import('./${file}')
    if (typeof ${handler} !== 'function') throw Error('no handler')
    if (process.stdout.listenerCount('error') || process.stderr.listenerCount('error')) throw Error('the streams are listened to')
    if (process.stdout.write !== write || Object.hasOwn(process.stdout, 'write')) throw Error('stdout.write changed')
    for (const [name, method] of Object.entries(methods)) if (console[name] !== method) throw Error('console.' + name + ' changed')
    console.log('still stdout')`], { env: { ...process.env, HOME: home } })
  assert.equal(status, 0, stderr)
  assert.equal(stdout, 'still stdout\n')
})

/** The two stdio servers, each with how it is told which server to ask and what header it sends the secret in. */
const STDIO_SERVERS = {
  game: { file: 'engine/studio/mcp.ts', to: '--bridge', header: 'x-studio-secret' },
  audio: { file: 'engine/sound/workbench/mcp.ts', to: '--url', header: 'x-workbench-secret' },
}
const SECRET = 'not-a-real-secret'

/** A stdio server as an agent starts it, in front of a server that is not one: `reply` gives the result of a message. */
async function startStdio(t, { file, to, header }, reply, nodeArgs = []) {
  const asked = []
  const bridge = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const msg = JSON.parse(body)
    asked.push([req.url, req.headers[header], msg.method, msg])
    const result = msg.id === undefined ? await reply.notified?.(msg) ?? null : await reply(msg, req)
    if (result === null) { res.writeHead(204).end(); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  })
  await new Promise((done) => bridge.listen(0, '127.0.0.1', done))
  t.after(() => { bridge.closeAllConnections(); bridge.close() })
  const url = `http://127.0.0.1:${bridge.address().port}`
  const child = spawn(process.execPath, [...nodeArgs, file, to, url, '--secret', SECRET], {
    cwd: ROOT, env: { ...process.env, HOME: scratch(t) }, timeout: 30_000, killSignal: 'SIGKILL',
  })
  t.after(() => child.kill('SIGKILL'))
  const said = { stderr: '' }
  child.stderr.setEncoding('utf8').on('data', (text) => { said.stderr += text })
  const exited = new Promise((done, fail) => child.on('error', fail).on('exit', (code, signal) => done({ code, signal })))
  const closed = new Promise((done) => child.on('close', done))
  return { child, asked, said, exited, closed }
}

/** What a stdio server answers to `messages` with stdin closed right after them: its replies, its stderr and how it ended. */
async function stdioServer(t, messages, nodeArgs = [], server = STDIO_SERVERS.game) {
  const { child, asked, said, exited, closed } = await startStdio(t, server, (msg) => ({
    initialize: { protocolVersion: '2025-03-26' }, 'tools/list': { tools: [{ name: 'game_status' }] },
  }[msg.method] ?? { content: [{ type: 'text', text: `called ${msg.params.name}` }] }), nodeArgs)
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
  child.stdin.end(messages.map((message) => (typeof message === 'string' ? message : JSON.stringify(message)) + '\n').join(''))
  const end = await exited
  await closed
  const { stderr } = said
  assert.deepEqual(end, { code: 0, signal: null }, `closing stdin did not end the server: ${stderr}`)
  const replies = stdout.split('\n').filter(Boolean).map((line) => {
    let reply
    try { reply = JSON.parse(line) } catch { assert.fail(`not JSON-RPC on stdout: ${line}`) }
    assert.equal(reply.jsonrpc, '2.0', line)
    return reply
  })
  assert.ok(asked.every(([path, sent]) => path === '/mcp' && sent === SECRET))
  return { replies: new Map(replies.map((reply) => [reply.id, reply])), count: replies.length, asked: asked.map(([, , method]) => method).sort(), stderr }
}

const AGENT_SAYS = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'game_status', arguments: {} } },
  // A tool of the server's own, refused for its arguments before it starts anything.
  { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'game_perf_isa', arguments: { nonsense: 1 } } },
  '{ not json',
]
function answered({ replies, count, asked }) {
  assert.equal(count, 5)
  assert.equal(replies.get(1).result.protocolVersion, '2025-03-26')
  const tools = replies.get(2).result.tools.map((tool) => tool.name)
  assert.ok(tools.includes('game_status') && tools.includes('game_perf_isa'), tools.join())
  assert.equal(replies.get(3).result.content[0].text, 'called game_status')
  assert.ok(replies.get(4).result?.isError || replies.get(4).error, 'the bad call was not refused')
  assert.equal(replies.get(null).error.code, -32700)
  assert.deepEqual(asked, ['initialize', 'notifications/initialized', 'tools/call', 'tools/list'])
}

test('the stdio MCP server answers in JSON-RPC and ends when stdin closes (#3004)', async (t) => {
  const run = await stdioServer(t, AGENT_SAYS)
  answered(run)
  assert.equal(run.stderr, '')
})

/** The server asks its bridge with fetch, so this prints in the middle of each request, as kit.mjs does in a spawn. */
function noisyFetch(t) {
  const noise = join(scratch(t), 'noise.mjs')
  writeFileSync(noise, `const { fetch } = globalThis
globalThis.fetch = (...args) => {
  console.log(${JSON.stringify(GPU_WAIT)})
  process.stdout.write('stray-stdout\\n')
  return fetch(...args)
}`)
  return ['--import', pathToFileURL(noise).href]
}
function printedByFetch({ stderr }, times) {
  const lines = stderr.split('\n').filter(Boolean)
  assert.equal(lines.filter((line) => line === GPU_WAIT).length, times)
  assert.equal(lines.filter((line) => line === 'stray-stdout').length, times)
  assert.equal(lines.length, 2 * times, stderr)
}

test('a helper that prints while the stdio MCP server handles a call does not break the connection (#3004)', async (t) => {
  const run = await stdioServer(t, AGENT_SAYS, noisyFetch(t))
  answered(run)
  printedByFetch(run, 4)
})

test('the audio stdio MCP server keeps stdout for JSON-RPC too, and answers what it was asked before stdin closed (#3004)', async (t) => {
  const messages = AGENT_SAYS.filter((message) => message.id === undefined || message.id < 4).filter((message) => typeof message !== 'string')
  for (const noisy of [false, true]) {
    const run = await stdioServer(t, messages, noisy ? noisyFetch(t) : [], STDIO_SERVERS.audio)
    assert.deepEqual([...run.replies.keys()].sort(), [1, 2, 3])
    assert.equal(run.count, 3)
    assert.equal(run.replies.get(3).result.content[0].text, 'called game_status')
    assert.deepEqual(run.asked, ['initialize', 'notifications/initialized', 'tools/call', 'tools/list'])
    printedByFetch(run, noisy ? 4 : 0)
  }
})

const pause = (ms) => new Promise((done) => setTimeout(done, ms))
const CALL = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'large', arguments: {} } }) + '\n'
/** Far more than a pipe holds, so the rest waits in the server until someone reads. */
const LARGE = 'x'.repeat(4 << 20)

for (const [name, server] of Object.entries(STDIO_SERVERS)) {
  test(`the ${name} stdio MCP server delivers the whole of a large reply to a slow reader after stdin closed (#3004)`, async (t) => {
    let replied
    const asked = new Promise((done) => { replied = done })
    const { child, said, exited, closed } = await startStdio(t, server, () => { replied(); return { text: LARGE } })
    child.stdin.write(CALL)
    await asked
    child.stdin.end()
    // Nobody reads for a while. A server that does not wait for its reader is gone by then.
    await Promise.race([exited, pause(1500)])
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
    assert.deepEqual(await exited, { code: 0, signal: null }, said.stderr)
    await closed
    assert.equal(stdout.length, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: LARGE } }).length + 1, 'the reply was cut off')
    assert.ok(stdout.endsWith('}\n'))
    assert.ok(JSON.parse(stdout).result.text === LARGE)
    assert.equal(said.stderr, '')
  })

  test(`the ${name} stdio MCP server waits for a request in flight when stdin closes (#3004)`, async (t) => {
    let ask, answer
    const asked = new Promise((done) => { ask = done }), answers = new Promise((done) => { answer = done })
    const { child, said, exited, closed } = await startStdio(t, server, () => { ask(); return answers })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
    child.stdin.write(CALL)
    await asked
    child.stdin.end()
    assert.equal(await Promise.race([exited, pause(500)]), undefined, 'it ended with a request in flight')
    answer({ late: true })
    assert.deepEqual(await exited, { code: 0, signal: null }, said.stderr)
    await closed
    assert.deepEqual(JSON.parse(stdout), { jsonrpc: '2.0', id: 1, result: { late: true } })
    assert.equal(said.stderr, '')
  })

  for (const stdin of ['open', 'closed']) test(`the ${name} stdio MCP server ends quietly when nobody can read its reply, stdin ${stdin} (#3004)`, async (t) => {
    let ask, answer
    const asked = new Promise((done) => { ask = done }), answers = new Promise((done) => { answer = done })
    const { child, said, exited, closed } = await startStdio(t, server, () => { ask(); return answers })
    child.stdin.write(CALL)
    await asked
    if (stdin === 'closed') child.stdin.end()
    child.stdout.destroy()
    answer({ text: 'nobody reads this' })
    assert.deepEqual(await exited, { code: 0, signal: null }, said.stderr)
    await closed
    assert.equal(said.stderr, '')
  })

  test(`the ${name} stdio MCP server ends quietly when its reader leaves in the middle of a large reply (#3004)`, async (t) => {
    let replied
    const asked = new Promise((done) => { replied = done })
    const { child, said, exited, closed } = await startStdio(t, server, () => { replied(); return { text: LARGE } })
    child.stdin.write(CALL)
    await asked
    child.stdin.end()
    assert.equal(await Promise.race([exited, pause(1500)]), undefined, 'it did not wait for its reader')
    child.stdout.destroy()
    assert.deepEqual(await exited, { code: 0, signal: null }, said.stderr)
    await closed
    // It says so when it gives up on a reader that is still there, so nothing here means that it did not wait that out.
    assert.equal(said.stderr, '')
  })
}

test('a signal ends the game stdio MCP server while it still waits for a slow reader (#3004)', async (t) => {
  let replied
  const asked = new Promise((done) => { replied = done })
  const { child, said, exited } = await startStdio(t, STDIO_SERVERS.game, () => { replied(); return { text: LARGE } })
  child.stdin.write(CALL)
  await asked
  child.stdin.end()
  assert.equal(await Promise.race([exited, pause(500)]), undefined, 'it did not wait for its reader')
  child.kill('SIGTERM')
  assert.deepEqual(await exited, { code: 143, signal: null })
  assert.equal(said.stderr, '', 'it waited the reader out first')
})

test('flushing the stdio channel waits for every reply, and not for ever (#3004)', async () => {
  const slow = [], err = sink()
  const out = new Writable({ write(chunk, _encoding, done) { slow.push([chunk.toString(), done]) } })
  const writeRpc = guardStdioJsonRpc(out, err.stream, new Console(out, err.stream))
  assert.equal(await writeRpc.flush(), true, 'nothing was written')
  writeRpc({ id: 1 })
  writeRpc({ id: 2 })
  assert.equal(await writeRpc.flush(20), false, 'a reader that does not read was waited for')
  assert.equal(err.take(), 'JSON-RPC replies lost: nobody read them in 20 ms\n')
  let flushed = false
  const flush = writeRpc.flush(20_000).then((all) => { flushed = true; return all })
  slow[0][1]()
  await pause(5)
  assert.equal(flushed, false, 'the second reply was not waited for')
  slow[1][1]()
  assert.equal(await flush, true)
  assert.deepEqual(slow.map(([text]) => text), ['{"id":1}\n', '{"id":2}\n'])

  writeRpc({ id: 3 })
  const cut = writeRpc.flush(20_000)
  slow[2][1](Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  assert.equal(await cut, false, 'a reply that nobody got counts as delivered')
  await writeRpc.closed
  writeRpc({ id: 4 })
  assert.equal(await writeRpc.flush(20_000), false)
  assert.equal(slow.length, 3)
  assert.equal(err.take(), '')
})

test('a stdout that throws from write, or is closed, ends the stdio channel at once (#3004)', async () => {
  const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  // The second answers its callback and then throws as well: that is one reply, not two.
  for (const write of [() => { throw epipe() }, (_line, done) => { done(epipe()); throw epipe() }, (_line, done) => { done(); throw epipe() }]) {
    const out = sink(), err = sink()
    out.stream.write = write
    const writeRpc = guardStdioJsonRpc(out.stream, err.stream, new Console(out.stream, err.stream))
    writeRpc({ id: 1 })
    await writeRpc.closed
    assert.equal(await writeRpc.flush(50), false)
    assert.equal(err.take(), '', 'it waited for a reader that cannot be there')
  }

  const out = new Writable({ write() {} }), err = sink()
  const writeRpc = guardStdioJsonRpc(out, err.stream, new Console(out, err.stream))
  writeRpc({ id: 1 })
  const flush = writeRpc.flush(50)
  out.destroy()
  assert.equal(await flush, false)
  assert.equal(err.take(), 'JSON-RPC on stdout failed: it was closed\n')
  await writeRpc.closed
})

test('a line whose handler fails does not take the stdio server down before it has ended properly (#3004)', (t) => {
  const { status, stdout, stderr } = node(['--input-type=module', '-e', `
    const { guardStdioJsonRpc, serveStdioLines } = await import('./engine/studio/mcp.ts')
    const writeRpc = guardStdioJsonRpc()
    const handle = (line) => {
      if (line === 'throws') throw Error('thrown')
      return line === 'rejects' ? Promise.reject(Error('rejected')) : new Promise((done) => setTimeout(done, 100)).then(() => writeRpc({ line }))
    }
    serveStdioLines(writeRpc, handle, () => { writeRpc({ ended: true }); process.exit(0) })`],
  { input: 'rejects\nthrows\nanswers\n', env: { ...process.env, HOME: scratch(t) } })
  assert.equal(status, 0, stderr)
  assert.equal(stdout, '{"line":"answers"}\n{"ended":true}\n')
  assert.deepEqual(stderr.split('\n').filter(Boolean).sort(), ['a line of stdin was not handled: rejected', 'a line of stdin was not handled: thrown'])
})

/** A worktree whose engine/dist-sf is a link to another checkout's build, as scripts/worktree-link.ts leaves it. */
function linkedWorktree(dir) {
  const engineDir = join(dir, 'worktree', 'engine'), built = dist(join(dir, 'main', 'engine', 'dist-sf'))
  mkdirSync(engineDir, { recursive: true })
  symlinkSync(built, join(engineDir, 'dist-sf'))
  return { engineDir, built }
}
const DAY_MS = 86_400_000
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10)
/** Names the build and dates the files that date it. */
function dated(built, ms, pointer = JSON.stringify({ release: '0123456789abcdef0123' })) {
  const files = [join(built, 'sf', 'index.html')]
  if (pointer !== null) { files.push(join(built, 'sf', 'current.json')); writeFileSync(files[1], pointer) }
  for (const file of files) utimesSync(file, new Date(ms), new Date(ms))
}
/** Commits one file in `repo`, dated `ms`. */
function commitAt(repo, path, ms) {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), String(ms))
  const date = new Date(ms).toISOString()
  for (const args of [['init', '-q'], ['add', path], ['commit', '-qm', path]]) {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })
    assert.equal(r.status, 0, r.stderr)
  }
}

test("a linked dist-sf is another checkout's build, so an SF session lays this one's code over it (#3004)", (t) => {
  const dir = scratch(t), { engineDir: linked } = linkedWorktree(dir)
  const own = join(dir, 'own'), none = join(dir, 'none'), unfinished = join(dir, 'unfinished'), dangling = join(dir, 'dangling')
  dist(join(own, 'dist-sf'))
  for (const path of [none, join(unfinished, 'dist-sf'), dangling]) mkdirSync(path, { recursive: true })
  symlinkSync(join(dir, 'nowhere'), join(dangling, 'dist-sf'))
  assert.ok(existsSync(join(linked, 'dist-sf', 'sf', 'index.html')), 'the build is there through the link, which is what hid it')

  for (const [engineDir, isOwn] of [[own, true], [linked, false], [none, false], [unfinished, false], [dangling, false]]) {
    assert.equal(hasOwnLocalSfDist(engineDir), isOwn, engineDir)
    const use = (options) => shouldUseSfOverlay({ engineDir, inWorktree: true, ...options })
    assert.equal(use(), !isOwn, engineDir)
    assert.equal(use({ distDir: null }), !isOwn, engineDir)
    assert.equal(use({ inWorktree: false }), false, 'the main checkout serves what it has')
    assert.equal(use({ distDir: '/a/build' }), false, 'a build asked for by name is served as it is')
    for (const rest of [{}, { inWorktree: false }, { distDir: '/a/build' }]) {
      assert.equal(use({ ...rest, overlay: true }), true)
      assert.equal(use({ ...rest, overlay: false }), false)
    }
  }
})

test('the main checkout is no worktree of itself, also when it is named (#3004)', () => {
  const here = resolve(ROOT)
  for (const [main, worktreePath, expected] of [
    ['/main', '/main', false], ['/main/', '/main/../main', false], ['/main', '/worktree', true],
    [here, undefined, false], [here, here, false], ['/main', undefined, true], ['/main', null, true],
    [null, undefined, false], [null, '/worktree', true],
  ]) assert.equal(isWorktreeOf(main, worktreePath), expected, `${main} ${worktreePath}`)
})

test('a checkout named through a link is the checkout it leads to (#3004)', (t) => {
  const dir = scratch(t), [main, other, toMain, toOther] = ['main', 'other', 'to-main', 'to-other'].map((name) => join(dir, name))
  for (const [path, link] of [[main, toMain], [other, toOther]]) { mkdirSync(path); symlinkSync(path, link) }
  for (const [a, b, expected] of [[main, toMain, false], [toMain, main, false], [main, toOther, true], [toMain, other, true], [main, join(dir, 'nowhere'), true]]) assert.equal(isWorktreeOf(a, b), expected, `${a} ${b}`)
})

test('an SF build says its release, its date, and that it is older than the code (#3004)', async (t) => {
  const dir = scratch(t), repo = join(dir, 'repo'), built = dist(join(dir, 'build')), now = Date.now()
  mkdirSync(repo)
  commitAt(repo, 'engine/sf/build.ts', now - 10 * DAY_MS)
  commitAt(repo, 'guide/a.md', now - DAY_MS)
  const release = '0123456789ab'

  // Newer than the last commit to what it is built from; the later one to the guide does not count.
  dated(built, now - 5 * DAY_MS)
  assert.deepEqual(await inspectSfDist(built, repo), { distRelease: release, distBuiltAt: isoDay(now - 5 * DAY_MS), distWarning: null })

  dated(built, now - 30 * DAY_MS)
  const stale = await inspectSfDist(built, repo)
  assert.deepEqual([stale.distRelease, stale.distBuiltAt], [release, isoDay(now - 30 * DAY_MS)])
  for (const part of [built, release, isoDay(now - 30 * DAY_MS), isoDay(now - 10 * DAY_MS), 'node engine/sf/build.ts --fast --out /tmp/sf-qa', 'distDir']) assert.ok(stale.distWarning.includes(part), `${part} is not in: ${stale.distWarning}`)
  for (const input of ['engine/page/a.ts', 'engine/core/a.rs', 'engine/kit/a.ts']) {
    const other = join(dir, input.replaceAll('/', '-'))
    mkdirSync(other)
    commitAt(other, input, now)
    assert.ok((await inspectSfDist(built, other)).distWarning, input)
  }

  // Nothing to compare with is no warning, and no error.
  for (const where of [undefined, null, dir, join(dir, 'nowhere')]) assert.equal((await inspectSfDist(built, where)).distWarning, null)

  // A build that does not say its release still has its date.
  for (const pointer of ['{"release":', 'null', '{}', '{"release":""}', '{"release":" \\n"}', '{"release":7}']) {
    dated(built, now - 30 * DAY_MS, pointer)
    const unnamed = await inspectSfDist(built, repo)
    assert.deepEqual([unnamed.distRelease, unnamed.distBuiltAt], [null, isoDay(now - 30 * DAY_MS)], pointer)
    assert.match(unnamed.distWarning, /release unknown/)
  }
  dated(built, now, '{"release":" 0123456789abcdef\\n"}')
  assert.equal((await inspectSfDist(built)).distRelease, release)
  const untouched = join(dir, 'untouched')
  mkdirSync(untouched)
  commitAt(untouched, 'guide/a.md', now)
  dated(built, -DAY_MS) // (Before 1970, so that "no commit", read as 0, would be later.)
  assert.equal((await inspectSfDist(built, untouched)).distWarning, null)
  rmSync(join(built, 'sf', 'current.json'))
  dated(built, now - 20 * DAY_MS, null)
  assert.deepEqual(await inspectSfDist(built), { distRelease: null, distBuiltAt: isoDay(now - 20 * DAY_MS), distWarning: null })
  assert.deepEqual(await inspectSfDist(join(dir, 'nowhere'), repo), { distRelease: null, distBuiltAt: null, distWarning: null })
})

/** A hub whose browser, page and GPU turn are stand-ins. The page connects as Studio does, and `evaluate` answers its expressions. */
function standInHub(t, { evaluate = async () => null, page: more, answer, acquire = async () => () => {}, launch = async (browser) => browser, options } = {}) {
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    goto: async (url) => { const session = new URLSearchParams(new URL(url).hash.slice(1)).get('session'); if (session) connect(session) },
    waitForFunction: async () => {},
    evaluate: async (what, arg) => (arg?.hash ? connect(new URLSearchParams(arg.hash).get('session')) : evaluate(what)),
    ...more,
  })
  const connect = (sessionId) => {
    const ws = Object.assign(new EventEmitter(), { open: true, sendJson({ type, id }) { if (type === 'command') void answer?.().then((result) => ws.emit('message', JSON.stringify({ type: 'response', id, ok: true, result }))) }, close() { ws.open = false; ws.emit('close') } })
    hub.attachSocket(ws, { sessionId, kind: 'headless' })
    ws.emit('message', JSON.stringify({ type: 'register', sessionId, tools: [] }))
  }
  const context = { newPage: async () => page, newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) }
  const browser = Object.assign(new EventEmitter(), { isConnected: () => true, close: async () => {}, newContext: async () => context })
  const hub = new GameSessionHub({ bridgeUrl: 'http://127.0.0.1:1', secret: 'sec', loadRuntime: async () => ({ CHROME: {}, acquireGpuTurn: acquire, launchChrome: () => launch(browser) }), ...options })
  t.after(() => hub.closeAll())
  return Object.assign(createMcpHandler(hub), { hub, browser, context })
}

test('game_session_spawn and game_session_list name the SF build served, and lay the code over a linked one (#3004)', async (t) => {
  const { engineDir, built } = linkedWorktree(scratch(t)), worktreePath = dirname(engineDir), now = Date.now()
  dated(built, now - 30 * DAY_MS)
  commitAt(worktreePath, 'engine/sf/build.ts', now - DAY_MS)
  const mcp = standInHub(t)
  const spawned = (await mcp.callTool('game_session_spawn', { realm: 'sf', worktreePath, overlay: false, waitSettled: false })).structuredContent
  const { sessions: [listed] } = (await mcp.callTool('game_session_list', {})).structuredContent
  for (const session of [spawned, listed]) {
    assert.deepEqual([session.overlay, session.distRelease, session.distBuiltAt], [false, '0123456789ab', isoDay(now - 30 * DAY_MS)])
    assert.match(session.distWarning, /^Stale SF build: /)
  }
  const other = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent
  assert.deepEqual([other.distDir, other.distRelease, other.distBuiltAt, other.distWarning], [null, null, null, null])

  // With `overlay` left out it is the overlay that starts, and that asks for this worktree's own core first.
  const { isError, content } = await mcp.callTool('game_session_spawn', { realm: 'sf', worktreePath, waitSettled: false })
  assert.equal(isError, true)
  assert.ok(content[0].text.includes(`Missing ${join(engineDir, 'page', 'core.wasm')}`), content[0].text)
})

test('a slow snapshot, frame or eval is waited for, as long as the caller says (#3004)', async (t) => {
  for (const name of ['game_snapshot', 'game_frame', 'game_eval']) {
    const { properties, additionalProperties } = CORE_GAME_TOOLS.find((tool) => tool.name === name).inputSchema
    const { type, minimum, maximum } = properties.timeoutMs
    assert.deepEqual([type, minimum, maximum, additionalProperties], ['integer', 1000, 300_000, false], name)
  }
  const fallbacks = [['game_snapshot', {}, 60_000], ['game_frame', {}, 60_000], ['game_eval', {}, 25_000], ['game_status', {}, 25_000], ['game_wait_for', {}, 25_000], ['game_act', { action: 'jump' }, 25_000], ['game_act', { action: 'explore' }, 95_000]]
  for (const [name, params, expected] of fallbacks) {
    for (const timeoutMs of [undefined, null, NaN, Infinity, 0, -5, 'soon']) assert.equal(resolveToolTimeoutMs(name, { ...params, timeoutMs }), expected, `${name} ${timeoutMs}`)
    assert.equal(resolveToolTimeoutMs(name, params), expected, name)
  }
  for (const name of ['game_snapshot', 'game_frame', 'game_eval']) {
    for (const [asked, given] of [[5000, 5000], [120_000, 120_000], [1, 1000], [9e9, 300_000]]) assert.equal(resolveToolTimeoutMs(name, { timeoutMs: asked }), given, `${name} ${asked}`)
  }
  // The page ends these itself, and its answer needs time to arrive.
  for (const [name, params] of [['game_wait_for', {}], ['game_act', { action: 'explore' }]]) {
    for (const [asked, given] of [[500, 25_000], [20_000, 25_000], [60_000, 65_000], [9e9, 305_000]]) assert.equal(resolveToolTimeoutMs(name, { ...params, timeoutMs: asked }), given, `${name} ${asked}`)
  }

  // The hub is given that time, and the page still gets its own.
  const calls = []
  const mcp = createMcpHandler({ findExtensionTool: () => null, invoke: async (call) => { calls.push(call); return {} } })
  await mcp.callTool('game_snapshot', {})
  await mcp.callTool('game_frame', { timeoutMs: 90_000 })
  await mcp.callTool('game_wait_for', { settled: true, timeoutMs: 40_000 })
  assert.deepEqual(calls.map(({ op, timeoutMs, params }) => [op, timeoutMs, params.timeoutMs]), [['snapshot', 60_000, undefined], ['frame', 90_000, 90_000], ['waitFor', 45_000, 40_000]])

  // A headless eval goes to Playwright, which has no limit of its own.
  const headless = standInHub(t, { evaluate: (what) => (String(what).includes('forever') ? new Promise(() => {}) : Promise.resolve(7)) })
  const { sessionId } = (await headless.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent
  assert.equal((await headless.callTool('game_eval', { sessionId, expression: 'seven', timeoutMs: 1000 })).structuredContent.value, 7)
  const late = await headless.callTool('game_eval', { sessionId, expression: 'forever', timeoutMs: 1000 })
  assert.deepEqual([late.isError, late.content[0].text], [true, 'Game command "eval" timed out after 1000 ms'])
})

test('a headless eval is limited only by a time that is one, through the tool and the hub alike (#3004)', async (t) => {
  const mcp = standInHub(t, { evaluate: (what) => (String(what).includes('forever') ? new Promise(() => {}) : Promise.resolve(7)) })
  const { sessionId } = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent
  const armed = t.mock.method(globalThis, 'setTimeout'), cleared = t.mock.method(globalThis, 'clearTimeout')
  const limits = () => armed.mock.calls.map(({ arguments: [, ms] }) => ms)
  const byTool = (expression, timeoutMs) => mcp.callTool('game_eval', { sessionId, expression, timeoutMs })
  const byHub = (expression, timeoutMs) => mcp.hub.invoke({ sessionId, op: 'eval', access: 'act', params: { expression, timeoutMs } })

  for (const timeoutMs of [undefined, null, '', 0, -5, NaN, Infinity, 'soon']) {
    assert.equal((await byTool('7', timeoutMs)).structuredContent.value, 7)
    assert.equal((await byHub('7', timeoutMs)).value, 7)
    assert.deepEqual(limits(), [], `timeoutMs ${timeoutMs} set a limit`)
  }
  await byTool('7', 120_000)
  assert.deepEqual(limits(), [120_000])
  assert.ok(cleared.mock.calls.some(({ arguments: [timer] }) => timer === armed.mock.calls[0].result), 'the timer of an eval that answered is cleared')
  // Less than the tool's least is that least, whoever asks.
  armed.mock.resetCalls()
  assert.equal((await byTool('forever', 50)).content[0].text, 'Game command "eval" timed out after 1000 ms')
  await assert.rejects(byHub('forever', 50), /"eval" timed out after 1000 ms/)
  assert.deepEqual(limits(), [1000, 1000])
})

const after = (ms, value) => new Promise((done) => setTimeout(done, ms, value))
/** The picture laid over the canvas, as Playwright hands it over. `done` says what was asked of it. */
function laidPicture(answer = async () => true) {
  const done = []
  return { done, evaluate: (what) => { done.push(String(what).includes('remove') ? 'remove' : 'look'); return answer(done.at(-1)) }, dispose: async () => { done.push('dispose') } }
}

test('a composite shot has one limit for all its steps, and Playwright is told what is left of it (#3004)', async () => {
  const shots = []
  const pageOf = (handle, screenshot = async () => Buffer.from('png')) => ({
    evaluateHandle: () => handle(), viewportSize: () => ({ width: 4, height: 3 }), screenshot: (options) => { shots.push(options); return screenshot(options) },
  })
  const picture = laidPicture()
  const shot = await compositeShot(pageOf(() => after(60, picture)), { timeoutMs: 120_000 })
  assert.deepEqual([shot.width, shot.height, shot.canvasLaid, String(shot.png)], [4, 3, true, 'png'])
  const { scale, timeout } = shots.pop()
  assert.equal(scale, 'css')
  assert.ok(timeout > 110_000 && timeout <= 119_945, `${timeout} ms is not what 60 ms leave of 120 s`)
  assert.deepEqual(picture.done, ['look', 'remove', 'dispose'])
  for (const timeoutMs of [undefined, 0, NaN]) {
    await compositeShot(pageOf(async () => laidPicture()), { scale: 'device', timeoutMs })
    assert.deepEqual(shots.pop(), { scale: 'device' })
  }

  // The page stalls before the picture: the caller is told in time, and the picture that comes later goes.
  const unhandled = [], hear = (error) => unhandled.push(error)
  process.on('unhandledRejection', hear)
  try {
    const late = laidPicture(async () => { throw Error('page closed') })
    late.dispose = async () => { late.done.push('dispose'); throw Error('page closed') }
    let arrive
    await assert.rejects(compositeShot(pageOf(() => new Promise((done) => { arrive = done })), { timeoutMs: 40 }), /^Error: Composite screenshot timed out after 40 ms$/)
    assert.deepEqual([shots, late.done], [[], []])
    arrive(late)
    await after(5)
    assert.deepEqual(late.done, ['remove', 'dispose'])
    let fail
    await assert.rejects(compositeShot(pageOf(() => new Promise((_, no) => { fail = no })), { timeoutMs: 40 }), /timed out after 40 ms/)
    fail(Error('page closed'))

    // It stalls after the picture: neither the last look nor the tidying up holds the caller.
    const stalled = laidPicture(() => new Promise(() => {}))
    await assert.rejects(compositeShot(pageOf(async () => stalled), { timeoutMs: 40 }), /timed out after 40 ms/)
    assert.deepEqual(stalled.done, ['look', 'remove'])
    const failing = laidPicture(() => new Promise(() => {}))
    await assert.rejects(compositeShot(pageOf(async () => failing, async () => { throw Error('no frame') }), { timeoutMs: 40 }), /no frame/)
    await after(5)
    assert.deepEqual(unhandled, [])
  } finally { process.off('unhandledRejection', hear) }
})

test("a headless snapshot with a picture keeps to its timeoutMs, the page's answer and the picture together (#3004)", async (t) => {
  const shots = []
  let handle = async () => laidPicture()
  const mcp = standInHub(t, { answer: () => after(60, { status: 'ok' }), page: { evaluateHandle: () => handle(), viewportSize: () => ({ width: 4, height: 3 }), screenshot: async (options) => { shots.push(options); return Buffer.from('png') } } })
  const { sessionId } = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent
  for (const [timeoutMs, whole] of [[undefined, 60_000], [120_000, 120_000]]) {
    const { isError, structuredContent } = await mcp.callTool('game_snapshot', { sessionId, includeImage: true, timeoutMs })
    assert.deepEqual([isError, structuredContent.imageKind, structuredContent.status], [undefined, 'composite', 'ok'])
    const { timeout } = shots.pop()
    assert.ok(timeout > whole - 10_000 && timeout <= whole - 55, `${timeout} ms is not what 60 ms leave of ${whole}`)
  }
  handle = () => new Promise(() => {})
  const started = performance.now()
  const late = await mcp.callTool('game_snapshot', { sessionId, includeImage: true, timeoutMs: 1000 })
  assert.deepEqual([late.isError, late.content[0].text], [true, 'Game command "snapshot" timed out after 1000 ms'])
  assert.ok(performance.now() - started < 5000)
})

test('a snapshot whose time runs out between the answer and the picture says so, and starts no picture (#3004)', async (t) => {
  let clock = 0, answerAt = 0, failAt = 0, pictures = 0
  const mcp = standInHub(t, {
    answer: async () => { clock = answerAt; return { status: 'ok' } },
    page: { evaluateHandle: async () => { pictures++; clock = failAt; throw Error('no canvas') }, viewportSize: () => null },
  })
  const { sessionId } = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent
  t.mock.method(performance, 'now', () => clock)
  const unhandled = [], hear = (error) => unhandled.push(error.message)
  process.on('unhandledRejection', hear)
  t.after(() => process.off('unhandledRejection', hear))
  const TIMED_OUT = 'Game command "snapshot" timed out after 1000 ms'
  // [the page answers at, the picture fails at, what the caller is told, pictures started]
  for (const [answered, failed, text, started] of [[1000, 0, TIMED_OUT, 0], [1000.4, 0, TIMED_OUT, 0], [10, 999.5, TIMED_OUT, 1], [10, 1000, TIMED_OUT, 1], [10, 500, 'no canvas', 1]]) {
    [clock, answerAt, failAt, pictures] = [0, answered, failed, 0]
    const { isError, content } = await mcp.callTool('game_snapshot', { sessionId, save: true, timeoutMs: 1000 })
    assert.deepEqual([isError, content[0].text, pictures], [true, text, started], `answered at ${answered}, failed at ${failed}`)
  }
  await after(5)
  assert.deepEqual(unhandled, [], 'a picture that fails as the time runs out has somebody to tell')
})

const pretty = (value) => JSON.stringify(value, null, 2)
/** As many tools as Studio's extensions advertise, with schemas of about their size. */
const extensionTools = () => Array.from({ length: 21 }, (_, i) => ({
  name: `game_ext_bench_tool_${i}`, extensionId: 'bench', access: 'observe', description: `Tool ${i}. ${'What it does to the asset on the bench. '.repeat(6)}`,
  schema: { type: 'object', properties: Object.fromEntries(['asset', 'part', 'value'].map((key) => [key, { type: 'string', description: `The ${key} to work on, by the name the bench gives it.` }])), required: ['asset'] },
}))

test('game_session_spawn and game_session_list name extension tools, and only tools/list has their schemas (#3004)', async (t) => {
  const mcp = standInHub(t), tools = extensionTools(), names = tools.map(({ name }) => name)
  const spawnHeadless = mcp.hub.spawnHeadless.bind(mcp.hub)
  // The stand-in page registers no tools of its own.
  mcp.hub.spawnHeadless = async (options) => {
    const session = await spawnHeadless(options)
    mcp.hub.getSession(session.sessionId).extensionTools = tools
    return { ...session, extensionTools: tools }
  }
  const spawned = await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })
  const listed = await mcp.callTool('game_session_list', {})
  const [raw] = mcp.hub.listSessions()
  assert.ok(pretty(raw).length > 20_000, `${pretty(raw).length} B is no longer the size that was cut off`)
  for (const [{ content, structuredContent }, session] of [[spawned, spawned.structuredContent], [listed, listed.structuredContent.sessions[0]]]) {
    assert.deepEqual(session.extensionTools, names)
    assert.equal(session.sessionId, raw.sessionId)
    assert.ok(content[0].text.length < 6000, `${content[0].text.length} B`)
    assert.deepEqual(JSON.parse(content[0].text), JSON.parse(pretty(structuredContent)))
  }
  assert.deepEqual(raw.extensionTools, extensionTools(), 'the hub, and so /api/sessions, keeps the schemas')
  assert.deepEqual(mcp.hub.listExtensionTools().map(({ schema }) => schema), tools.map(({ schema }) => schema))
  const offered = (await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.filter(({ name }) => names.includes(name))
  assert.equal(offered.length, 21)
  for (const { inputSchema } of offered) assert.deepEqual(Object.keys(inputSchema.properties), ['sessionId', 'asset', 'part', 'value'])

  const odd = { sessionId: 's', extensionTools: [null, 7, '', {}, { name: '' }, { name: 3 }, 'plain', { name: 'a' }, { name: 'a' }, 'plain'] }
  assert.deepEqual(compactSessionSummary(odd), { sessionId: 's', extensionTools: ['plain', 'a'] })
  assert.equal(odd.extensionTools.length, 10)
  for (const session of [{ extensionTools: [] }, { extensionTools: null }, { sessionId: 's' }]) assert.deepEqual(compactSessionSummary(session), session)
})

const SHOT = '/captures/snapshot.png'
/** A snapshot of a busy street, as the page and the hub answer with it. */
const busySnapshot = () => ({
  status: { realm: 'sf', fps: 60 },
  nearbyVehicles: Array.from({ length: 24 }, (_, i) => ({ ref: `vehicle:${i}`, id: i, kind: 'car', name: `Car ${i}`, model: 'valor_duelist', at: [i, 0, i], kmh: 20, road: 'Clay St', distanceM: i })),
  hudControls: Array.from({ length: 20 }, (_, i) => ({ ref: `hud:${i}`, label: `Button ${i}`, rect: [i, 0, 40, 40] })),
  anomalies: Array.from({ length: 10 }, (_, i) => ({
    id: `a${i}`, t: i, at: '2027-01-01T00:00:00Z', kind: 'frame-stall', behindLoader: false, severity: 'warn', summary: `Frame took ${i} ms`,
    where: { tile: [1, 2], street: 'Clay St', latLon: [37.79, -122.4] },
    detail: { phases: Array.from({ length: 30 }, (_, k) => ({ name: `phase ${k}`, ms: k })) },
  })),
  diagnostics: { pageErrors: 0 },
  imageKind: 'composite', imageSize: [1280, 720], imageBase64: 'data:image/png;base64,AAAA', imageMimeType: 'image/png',
})
function snapshotServer() {
  const raw = busySnapshot(), calls = []
  const mcp = createMcpHandler({ findExtensionTool: () => null, invoke: async (call) => { calls.push(call); return raw }, saveCapture: async () => SHOT })
  return { raw, calls, snapshot: (args) => mcp.callTool('game_snapshot', args) }
}

test('game_snapshot says where its picture is first, and leaves out what made agents lose it (#3004)', async () => {
  const { raw, calls, snapshot } = snapshotServer()
  const { content, structuredContent: payload } = await snapshot({ sessionId: 's', save: true, includeImage: false, radiusM: 50, verbose: false })
  const { imageBase64, imageMimeType, ...whole } = busySnapshot()
  assert.ok(pretty(whole).length > 35_000, `${pretty(whole).length} B is no longer the size that was cut off`)
  assert.equal(content.length, 1)
  assert.ok(content[0].text.length < 8_000, `${content[0].text.length} B`)
  assert.deepEqual(Object.keys(payload).slice(0, 3), ['screenshotPath', 'imageKind', 'imageSize'])
  assert.equal(content[0].text.split('\n')[1], `  "screenshotPath": "${SHOT}",`)
  assert.deepEqual(payload.anomalies[3], { id: 'a8', kind: 'frame-stall', severity: 'warn', t: 8, at: '2027-01-01T00:00:00Z', behindLoader: false, summary: 'Frame took 8 ms' })
  assert.deepEqual([payload.anomalies.length, payload.anomaliesTotal, payload.anomaliesCompacted], [5, 10, true])
  assert.match(payload.anomaliesNote, /game_flight_recorder.*verbose: true/)
  assert.deepEqual([payload.nearbyVehicles, payload.nearbyVehiclesTotal], [whole.nearbyVehicles.slice(0, 6), 24])
  for (const key of ['status', 'hudControls', 'diagnostics']) assert.deepEqual(payload[key], whole[key])
  assert.deepEqual(raw, busySnapshot(), 'what the hub gave is left alone')
  assert.deepEqual(calls[0].params, { save: true, includeImage: false, radiusM: 50 })
})

test('game_snapshot with verbose gives anomalies and vehicles whole, and keeps the flag from the page (#3004)', async () => {
  const { raw, calls, snapshot } = snapshotServer()
  const { content, structuredContent: payload } = await snapshot({ save: true, includeImage: true, verbose: true })
  const { imageBase64, imageMimeType, ...whole } = busySnapshot()
  assert.deepEqual(payload, { screenshotPath: SHOT, ...whole })
  assert.equal(Object.keys(payload)[0], 'screenshotPath')
  assert.deepEqual(content[1], { type: 'image', data: 'AAAA', mimeType: 'image/png' })
  assert.deepEqual(raw, busySnapshot())
  assert.deepEqual(calls[0].params, { save: true, includeImage: true })
  const { type } = CORE_GAME_TOOLS.find(({ name }) => name === 'game_snapshot').inputSchema.properties.verbose
  assert.equal(type, 'boolean')
})

test('a compact snapshot takes what is missing, empty or malformed as it is (#3004)', () => {
  const vehicles = busySnapshot().nearbyVehicles
  for (const same of [{}, { anomalies: [], nearbyVehicles: [] }, { anomalies: null, nearbyVehicles: 'none' }, { nearbyVehicles: vehicles.slice(0, 6) }, { diagnostics: null }, { diagnostics: 'none' }, { diagnostics: { pageErrors: 0, recent: [] } }, { diagnostics: { pageErrors: 0, recent: { consoleErrors: [], pageErrors: null, httpErrors: [null, 'text', { url: 7 }] } } }, { anomalies: [null, 'text', 7, ['a']] }, { anomalies: [{ id: 'a', summary: 'short' }] }]) {
    assert.deepEqual(compactSnapshotPayload(same), same)
  }
  const mixed = compactSnapshotPayload({ anomalies: [null, { id: 'a', severity: undefined, where: {} }, 'text'] })
  assert.deepEqual([mixed.anomalies, mixed.anomaliesCompacted], [[null, { id: 'a' }, 'text'], true])
  const seven = compactSnapshotPayload({ nearbyVehicles: vehicles.slice(0, 7) })
  assert.deepEqual([seven.nearbyVehicles.length, seven.nearbyVehiclesTotal], [6, 7])
})

test('a compact answer says so whatever it leaves out, and only `true` is verbose (#3004)', () => {
  for (const extra of [{ context: { speed: 3 } }, { screenshotFile: '/a.png' }, { where: null }]) {
    const { anomalies, anomaliesCompacted } = compactSnapshotPayload({ anomalies: [{ id: 'a', ...extra }] })
    assert.deepEqual([anomalies, anomaliesCompacted], [[{ id: 'a' }], true], Object.keys(extra).join())
  }
  assert.equal('anomaliesCompacted' in compactSnapshotPayload({ anomalies: [{ id: 'a', context: undefined }] }), false)
  const whole = { anomalies: [{ id: 'a', detail: 1 }] }
  for (const verbose of ['false', 'true', 1, {}, null, false, undefined]) assert.equal(compactSnapshotPayload(whole, { verbose }).anomaliesCompacted, true, String(verbose))
  assert.deepEqual(compactSnapshotPayload(whole, { verbose: true }), whole)

  const inherited = Object.create({ name: 'inherited' })
  const odd = [inherited, { name: '  ' }, { name: '\n\t' }, ' ', { name: 'a' }, 'plain']
  assert.deepEqual(compactSessionSummary({ extensionTools: odd }), { extensionTools: ['a', 'plain'] })
})

const NIGHT_ORIGIN = 'http://127.0.0.1:43959'
/** The night street of 2027-01-02 whose compact answer, 15,704 B, agents' programs still moved to a file: sizes and shapes as captured, before compaction. */
function nightSnapshot() {
  const where = 'Columbus Ave · 1517 Stockton St', cell = [520181, 274, 662495]
  const release = `${NIGHT_ORIGIN}/sf/releases/${'081c45d36d9ba182'.repeat(4)}`
  const view = { hour: 22.5, rain: 0, fog: 0, scale: 1, flags: 3, mode: 'flying' }
  const tools = ['Pistol', 'Hand cannon', 'Mac-10', 'Rifle', 'Sniper', 'Lightsaber', 'Rocket', 'Laser', 'Charge', 'Big charge', 'Fireball', 'Cleave', 'Torch', 'Golden RPG', 'Drill']
  const hud = ['Open Phone (Up Arrow)', 'Open', 'DoorSmash', 'Valet', 'Fixer', 'Radio', 'Map', 'Stow phone (Esc)', 'Home', 'Weather, time of day and graphics', 'Tool: Pistol. Tap Tab to holster or hold Tab to choose anothe', 'Rifle, Assault rifle', 'Sniper, Sniper rifle', 'Cannon, Hand cannon', 'Pistol, Pistol', 'Fists, Holster', 'Laser, Heat beam', 'Mac-10, Submachine gun', 'Rocket, Launcher']
  const notFound = 'Failed to load resource: the server responded with a status of 404 (Not Found)'
  return {
    status: {
      sessionId: 'headless_440f8e98', headless: true, control: { owner: null, agentId: 'mcp', generation: 0, closed: false, humanInControl: false, lastHumanActivityAt: null },
      url: `${NIGHT_ORIGIN}/sf/index.html?headless=1&fly=0&hour=22.5&weather=clear`, ...view, pose: { x: 52021.46, y: 29.65, z: 66260.03, yawDeg: -17.38, pitchDeg: -11.57 },
      tool: 'Pistol', tools, settling: false, settled: false, paused: true, coreReverted: false, perf: { frameMs: 16.67, gpuMs: 4.75, totalGpuMs: 6.49, cpuMs: 6.01, fps: 60 },
      gpuFaults: 0, anomalies: 17, criticalAnomalies: 0, where, explore: 'in', phoneOpen: false, hudMode: 'wheel', viewport: [1280, 720], pageErrors: 0, recentPageErrors: [],
    },
    bookmark: { at: [52021.46, 29.65, 66260.03], look: [-17.38, -11.57], ...view, weather: 'clear', realm: null, reproUrl: `${NIGHT_ORIGIN}/sf/index.html?fly=0&at=52021.46%2C29.65%2C66260.03&look=-17.38%2C-11.57&hour=22.5&weather=clear`, where, capturedAt: '2027-01-02T09:05:55.328Z' },
    crosshairPick: { distanceM: 11.2, cell, material: 6, colour: 9, geo: { cell, tile: '0/208_264', square: '552.0_4183.7', latLon: [37.79965, -122.409127], street: where }, nearVehicle: { id: 575, kind: 'traffic', name: 'Caliber Hawk', distanceM: 2.9 }, farBuildingId: null, farFace: null },
    nearbyVehicles: Array.from({ length: 19 }, (_, i) => ({ ref: `vehicle:${600 + i}`, id: 600 + i, kind: 'traffic', name: 'Caliber Hawk Patrol', model: 'car', at: [52019.8, 27.6, 66254.9 + i], kmh: 19.6, road: '254756518/6378899308/5610843322', distanceM: 5.4 + i })),
    hudControls: hud.map((label, i) => ({ ref: `hud:${i}`, label, rect: [1061, 346 + i, 102, 58] })),
    anomalies: Array.from({ length: 12 }, (_, i) => ({
      id: `a-${6 + i}-2x3t`, behindLoader: false, t: 136217 + i * 1000, at: `2027-01-02T09:03:${25 + i}.899Z`, kind: 'frame_stall', severity: 'medium',
      summary: `Frame stall ${750 + i} ms (gpu 6.8 ms, bodies 0; upload sculpted caliber_hawk_patrol hi-tier 204 ms)`,
      where: { cell, tile: '0/208_264', street: where }, detail: { gapMs: 750 + i, phases: Array.from({ length: 20 }, (__, k) => ({ name: `phase ${k}`, ms: k })) },
    })),
    gpuFaults: [],
    worldStats: {
      ready: 19294, wanted: 290, stale: 0, flying: 290, poolUsed: 24705024, poolWords: 201326592, made: 44238, makeMs: 184486.90000259876, full: 0, refused: 4, wholeLevels: 7, crashed: 0, lastFailure: null, lacking: 0,
      boxes: Array.from({ length: 9 }, (_, i) => ({ made: 13112 - i, ms: 52902.299996852875, words: 29232143 - i })),
      tidiesAway: 0, tidiesKept: 0, tidiesDropped: 0, lateSectorInFrustum: 0, breadcrumbHits: 0, turnBurstCancelled: 94,
    },
    diagnostics: {
      consoleErrors: 9, pageErrors: 0, httpErrors: 20,
      recent: {
        consoleErrors: ['/bay/kerbs.bin.br', '/bay/bridges.bin.br', '/page/valet/one.json', '/page/valet/two.json?v=1', '/page/valet/three.json'].map((path, i) => ({ at: `2027-01-02T09:01:0${i}.574Z`, text: notFound, url: NIGHT_ORIGIN + path })),
        pageErrors: [],
        httpErrors: Array.from({ length: 5 }, (_, i) => ({ at: `2027-01-02T09:01:2${i}.568Z`, status: 404, method: 'GET', url: `${release}/packs/bay0-99_${128 + i}.pack.br` })),
      },
    },
    imageKind: 'canvas',
  }
}
const NIGHT_SHOT = '/home/somebody/.village/engine/studio/captures/snapshot-2027-01-02T09-05-55-507Z-b49571.png'
const bytes = (text) => Buffer.byteLength(text)

test('a busy night street in SF answers in under 8 KB, and agents read it in place (#3004)', async () => {
  const raw = { ...nightSnapshot(), imageBase64: 'data:image/png;base64,AAAA', imageMimeType: 'image/png' }
  const mcp = createMcpHandler({ findExtensionTool: () => null, invoke: async () => raw, saveCapture: async () => NIGHT_SHOT })
  const { content, structuredContent } = await mcp.callTool('game_snapshot', { canvasOnly: true, save: true })
  const whole = { screenshotPath: NIGHT_SHOT, ...nightSnapshot() }
  assert.ok(bytes(content[0].text) < 8_000, `${bytes(content[0].text)} B`)
  assert.ok(bytes(pretty(whole)) > 15_000, 'the fixture is as large as what was moved to a file')
  assert.equal(content.length, 1)
  assert.equal(content[0].text, formatMcpText(compactSnapshotPayload(whole)))
  assert.deepEqual(JSON.parse(content[0].text), structuredContent)
  assert.deepEqual(Object.keys(structuredContent).slice(0, 2), ['screenshotPath', 'imageKind'])
  for (const key of ['status', 'hudControls', 'worldStats', 'bookmark', 'crosshairPick', 'gpuFaults']) assert.deepEqual(structuredContent[key], whole[key], key)
})

test('a compact snapshot keeps the newest anomalies and errors, and its input as it was (#3004)', () => {
  const input = nightSnapshot()
  input.diagnostics.recent.pageErrors = [{ at: 'x', message: 'boom' }]
  const before = structuredClone(input)
  const out = compactSnapshotPayload(input)
  assert.deepEqual(input, before)
  assert.deepEqual(out.anomalies.map(({ id }) => id), before.anomalies.slice(-5).map(({ id }) => id))
  assert.ok(out.anomalies.every((anomaly) => !('detail' in anomaly) && !('where' in anomaly)))
  assert.deepEqual([out.anomaliesTotal, out.anomaliesCompacted, out.nearbyVehicles.length, out.nearbyVehiclesTotal], [12, true, 6, 19])
  const { recent, ...counts } = out.diagnostics
  assert.deepEqual(counts, { consoleErrors: 9, pageErrors: 0, httpErrors: 20, diagnosticsCompacted: true })
  assert.deepEqual(recent.consoleErrors.map(({ url }) => url), ['/page/valet/one.json', '/page/valet/two.json?v=1', '/page/valet/three.json'])
  assert.deepEqual(recent.httpErrors, before.diagnostics.recent.httpErrors.slice(-3).map((entry) => ({ ...entry, url: entry.url.slice(NIGHT_ORIGIN.length) })))
  assert.deepEqual(recent.pageErrors, before.diagnostics.recent.pageErrors)

  // Short anomalies over the cap are marked too, and at the cap nothing is.
  const short = Array.from({ length: 6 }, (_, i) => ({ id: `a${i}` }))
  const capped = compactSnapshotPayload({ anomalies: short })
  assert.deepEqual([capped.anomalies, capped.anomaliesTotal, capped.anomaliesCompacted, typeof capped.anomaliesNote], [short.slice(1), 6, true, 'string'])
  assert.deepEqual(compactSnapshotPayload({ anomalies: short.slice(1) }), { anomalies: short.slice(1) })
})

test('a compact snapshot cuts only local URLs to their path (#3004)', () => {
  const shorten = (url) => compactSnapshotPayload({ diagnostics: { httpErrors: 1, recent: { httpErrors: [{ url }] } } }).diagnostics
  for (const origin of ['http://127.0.0.1:43959', 'https://localhost', 'http://[::1]:80']) {
    assert.deepEqual(shorten(`${origin}/a/b.json?c=1#d`), { httpErrors: 1, recent: { httpErrors: [{ url: '/a/b.json?c=1#d' }] }, diagnosticsCompacted: true })
  }
  for (const url of ['https://voxels.world/a.json', 'http://localhost.example/a', 'http://127.0.0.1:43959', 'http://x/?u=http://127.0.0.1:1/a']) {
    assert.deepEqual(shorten(url), { httpErrors: 1, recent: { httpErrors: [{ url }] } })
  }
})

test('a verbose snapshot is whole, with its picture first (#3004)', () => {
  const whole = { ...nightSnapshot(), screenshotPath: NIGHT_SHOT, imageSize: [1280, 720] }
  const out = compactSnapshotPayload(whole, { verbose: true })
  assert.deepEqual(out, whole)
  assert.deepEqual(Object.keys(out).slice(0, 3), ['screenshotPath', 'imageKind', 'imageSize'])
  assert.deepEqual([out.anomalies.length, out.nearbyVehicles.length, out.diagnostics.recent.httpErrors.length], [12, 19, 5])
})

test('an answer is indented up to 6,000 characters and on one line above (#3004)', () => {
  const sized = (length) => ({ text: 'x'.repeat(length - pretty({ text: '' }).length) })
  const small = sized(6_000), large = sized(6_001)
  assert.equal(pretty(small).length, 6_000)
  assert.equal(formatMcpText(small), pretty(small))
  assert.equal(formatMcpText(large), JSON.stringify(large))
  for (const value of [small, large]) assert.deepEqual(JSON.parse(formatMcpText(value)), value)
})

test('a composite shot whose time is up after the picture asks the page nothing more (#3004)', async (t) => {
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const armed = t.mock.method(globalThis, 'setTimeout')
  const shoot = (endsAt) => {
    clock = 0
    const picture = laidPicture()
    const page = { evaluateHandle: async () => picture, viewportSize: () => null, screenshot: async () => { clock = endsAt; return Buffer.from('png') } }
    return [picture, compositeShot(page, { timeoutMs: 1000 })]
  }
  for (const endsAt of [1000, 1500]) {
    const [picture, shot] = shoot(endsAt)
    await assert.rejects(shot, /timed out after 1000 ms/)
    assert.deepEqual(picture.done, ['remove', 'dispose'], `ended at ${endsAt}`)
  }
  // With a little left it is asked, and for no more than that.
  armed.mock.resetCalls()
  const [picture, shot] = shoot(999.5)
  assert.equal((await shot).canvasLaid, true)
  assert.deepEqual(picture.done, ['look', 'remove', 'dispose'])
  assert.ok(armed.mock.calls.every(({ arguments: [, ms] }) => ms >= 1))
})

const CITY = 'http://127.0.0.1:1/city'
const HELD = 'waited 90 s for a turn on the GPU, and gave up: held by pid 41 (node street.mjs) since 10:00:00; pid 42 (node sf.mjs) since 10:01:00'
const spawnCall = (id, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'game_session_spawn', arguments: { url: CITY, waitSettled: false, ...args } } })
const cancelOf = (requestId, more) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, ...more } })
/** Servers this process listens with. */
const listening = () => process.getActiveResourcesInfo().filter((kind) => kind === 'TCPServerWrap').length
/** A promise with its ends, and `asked`, which is there once somebody waits for it. */
function gate() {
  const { promise, resolve: open, reject: fail } = Promise.withResolvers()
  const { promise: asked, resolve: ask } = Promise.withResolvers()
  return { open, fail, asked, wait: (...args) => { ask(args); return promise } }
}
/** A GPU turn that counts how often it was given back. */
const countedTurn = () => { const turn = () => { turn.back++ }; turn.back = 0; return turn }
/** An SF session of a build that is only a page, so that the hub serves it itself. */
function servedSf(t) {
  const { engineDir, built } = linkedWorktree(scratch(t))
  dated(built, Date.now())
  return { realm: 'sf', worktreePath: dirname(engineDir), overlay: false }
}

test('a spawn waits for a GPU turn for a time it tells the kit, and then says who holds them, with nothing started (#3004)', async (t) => {
  const asked = [], servers = listening()
  let launched = 0
  const mcp = standInHub(t, { acquire: async (options) => { asked.push(options); assert.equal(listening(), servers, 'a server was started before there was a turn'); throw Error(HELD) }, launch: async (browser) => { launched++; return browser } })
  const sf = servedSf(t)
  for (const options of [{ url: CITY }, sf]) {
    await assert.rejects(mcp.hub.spawnHeadless(options), (error) => error.message.includes(HELD) && /node engine\/heavy\.ts status.*turnWaitMs/.test(error.message) && error.cause.message === HELD)
  }
  assert.deepEqual(asked.map(({ mine, waitMs, signal }) => [mine, waitMs, signal instanceof AbortSignal, signal.aborted]), [[false, 45_000, true, false], [false, 90_000, true, false]])
  assert.deepEqual([launched, listening(), mcp.hub.listSessions()], [0, servers, []])
  const { isError, content } = await mcp.callTool('game_session_spawn', { url: CITY })
  assert.equal(isError, true)
  assert.ok(content[0].text.includes('pid 42 (node sf.mjs)'), content[0].text)
})

test('a kit that knows no limit is left by the hub, and the turn it gives too late goes straight back (#3004)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const line = gate(), turn = countedTurn()
  let launched = 0
  const { hub } = standInHub(t, { acquire: line.wait, launch: async (browser) => { launched++; return browser } })
  const spawned = hub.spawnHeadless({ url: CITY, turnWaitMs: 5000 })
  let over = false
  const refused = assert.rejects(spawned, /waited 5\.0 s for a GPU turn and gave up.*heavy\.ts status/).then(() => { over = true })
  await line.asked
  t.mock.timers.tick(5000)
  await new Promise(setImmediate)
  assert.equal(over, false, 'the kit, which can name the holders, has the first word')
  t.mock.timers.tick(2000)
  await refused
  assert.equal(turn.back, 0)
  line.open(turn)
  await new Promise(setImmediate)
  assert.deepEqual([turn.back, launched, hub.listSessions()], [1, 0, []])
})

test('the time for a spawn is one that is a time, and the wait for a turn leaves the page at least half of it (#3004)', async (t) => {
  for (const none of [undefined, null, '', 0, -5, NaN, Infinity, 'soon']) assert.equal(askedSpawnTimeoutMs(none), null, String(none))
  for (const none of [true, false, [5000], {}, '  ']) assert.equal(askedSpawnTimeoutMs(none), null, JSON.stringify(none))
  for (const [asked, given] of [[1, 1000], ['5000', 5000], [5000.7, 5000], [600_000, 600_000], [9e9, 600_000]]) assert.equal(askedSpawnTimeoutMs(asked), given)
  assert.equal(DEFAULT_SPAWN_TURN_WAIT_MS, 90_000)
  const { properties } = CORE_GAME_TOOLS.find(({ name }) => name === 'game_session_spawn').inputSchema
  for (const key of ['timeoutMs', 'turnWaitMs']) assert.deepEqual([properties[key].type, properties[key].minimum, properties[key].maximum], ['integer', 1000, 600_000], key)

  const sf = servedSf(t)
  /** What the kit and the page are given, when the turn comes after `waited` ms. */
  const limits = async (args, waited = 0, options = {}) => {
    let clock = 0, waitMs, pageMs
    const { hub } = standInHub(t, {
      options: { now: () => clock, ...options },
      acquire: async (asked) => { waitMs = asked.waitMs; clock += waited; return () => {} },
      page: { goto: async (url, { timeout }) => { pageMs = timeout; throw Error('far enough') } },
    })
    await assert.rejects(hub.spawnHeadless({ waitSettled: false, ...args }), /far enough/)
    return [waitMs, pageMs]
  }
  for (const timeoutMs of [undefined, 0, -5, NaN, null, '']) {
    assert.deepEqual(await limits({ url: CITY, timeoutMs }), [45_000, 45_000], String(timeoutMs))
    assert.deepEqual(await limits({ ...sf, timeoutMs }), [90_000, 180_000], String(timeoutMs))
  }
  for (const turnWaitMs of [0, -5, NaN, null, '']) assert.deepEqual(await limits({ ...sf, turnWaitMs }), [90_000, 180_000], String(turnWaitMs))
  assert.deepEqual(await limits({ ...sf }, 90_000), [90_000, 90_000])
  assert.deepEqual(await limits({ url: CITY, timeoutMs: 60_000 }, 20_000), [60_000, 40_000])
  assert.deepEqual(await limits({ url: CITY, timeoutMs: 60_000 }, 59_000), [60_000, 30_000], 'the page keeps half')
  assert.deepEqual(await limits({ url: CITY, timeoutMs: 120_000 }, 0, { spawnTurnWaitMs: 7000 }), [7000, 120_000])
  // A wait the caller chose is apart from the page's time.
  for (const [turnWaitMs, waitMs] of [[1, 1000], [300_000, 300_000], [9e9, 600_000]]) assert.deepEqual(await limits({ url: CITY, timeoutMs: 30_000, turnWaitMs }, waitMs), [waitMs, 30_000])
})

test('a page that never gets anywhere ends the spawn at its limit, whichever step it hangs in (#3004)', async (t) => {
  const never = () => new Promise(() => {})
  for (const step of ['goto', 'newPage', 'register']) {
    const turn = countedTurn()
    const { hub, browser, context } = standInHub(t, { acquire: async () => turn, page: step === 'goto' ? { goto: never } : step === 'register' ? { goto: async () => {} } : {} })
    if (step === 'newPage') context.newPage = never
    const closed = t.mock.method(browser, 'close')
    await assert.rejects(hub.spawnHeadless({ url: CITY, timeoutMs: 1000, waitSettled: false }), /did not connect to Studio Bridge within (1000|9\d\d) ms/, step)
    assert.deepEqual([closed.mock.callCount(), turn.back, hub.listSessions()], [1, 1, []], step)
  }
})

test('a spawn cancelled over MCP while it waits for a turn ends at once, and is not answered (#3004)', async (t) => {
  const turn = countedTurn(), servers = listening(), sf = servedSf(t)
  let line, launched = 0
  const mcp = standInHub(t, { acquire: (options) => line.wait(options), launch: async (browser) => { launched++; return browser } })
  // An older kit does not hear the signal and grants a turn all the same. This one does, and throws its reason.
  for (const hears of [false, true]) {
    line = gate()
    const reply = mcp.handleJsonRpc(spawnCall(7, { ...sf, url: undefined }))
    const [{ signal }] = await line.asked
    if (hears) signal.addEventListener('abort', () => line.fail(signal.reason))
    assert.equal(await mcp.handleJsonRpc(cancelOf(7, { reason: 'timed out after 180s' })), null)
    assert.equal(signal.reason.message, 'Cancelled: timed out after 180s')
    assert.equal(await reply, null)
    line.open(turn)
    await new Promise(setImmediate)
    assert.deepEqual([turn.back, launched, listening(), mcp.hub.listSessions()], [1, 0, servers, []])
  }
})

test('a spawn cancelled while Chrome starts closes that Chrome, its site and its turn (#3004)', async (t) => {
  const servers = listening()
  const turn = countedTurn(), chrome = gate(), order = []
  const mcp = standInHub(t, { acquire: async () => () => { turn(); order.push('turn') }, launch: chrome.wait })
  mcp.browser.close = async () => { order.push('browser') }
  const opened = t.mock.method(mcp.browser, 'newContext')
  const reply = mcp.handleJsonRpc(spawnCall('spawn', { ...servedSf(t), url: undefined }))
  await chrome.asked
  assert.equal(listening(), servers + 1)
  await mcp.handleJsonRpc(cancelOf('spawn'))
  await new Promise(setImmediate)
  assert.deepEqual([mcp.hub.listSessions(), order], [[], []], 'a Chrome that is starting still has its turn')
  chrome.open(mcp.browser)
  assert.equal(await reply, null)
  await new Promise(setImmediate)
  assert.deepEqual([order, turn.back, opened.mock.callCount(), listening()], [['browser', 'turn'], 1, 0, servers])
})

test('a spawn cancelled while the page loads or settles is closed too (#3004)', async (t) => {
  const timers = process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
  for (const step of ['goto', 'settle']) {
    const turn = countedTurn(), load = gate()
    const mcp = standInHub(t, { acquire: async () => turn, answer: load.wait, ...(step === 'goto' ? { page: { goto: load.wait } } : {}) })
    const closed = t.mock.method(mcp.browser, 'close')
    const reply = mcp.handleJsonRpc(spawnCall(1, { waitSettled: true }))
    await load.asked
    await mcp.handleJsonRpc(cancelOf(1))
    assert.equal(await reply, null, step)
    assert.deepEqual([closed.mock.callCount(), turn.back, mcp.hub.listSessions()], [1, 1, []], step)
    // The command that waited for the page is over too: its timer would keep the process up for 25 s.
    assert.ok(process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length <= timers, step)
  }
})

test('a spawn cancelled as it finishes is either answered or closed, whichever moment the cancel finds (#3004)', async (t) => {
  const outcomes = new Set()
  for (let ticks = 0; ticks < 60; ticks++) {
    const turn = countedTurn()
    const mcp = standInHub(t, { acquire: async () => turn, answer: async () => {
      void (async () => { for (let i = 0; i < ticks; i++) await null; await mcp.handleJsonRpc(cancelOf(1)) })()
      return {}
    } })
    const reply = await mcp.handleJsonRpc(spawnCall(1, { waitSettled: true }))
    outcomes.add(reply === null)
    assert.deepEqual([mcp.hub.listSessions().length, turn.back], reply ? [1, 0] : [0, 1], `cancelled after ${ticks} ticks`)
  }
  assert.deepEqual([...outcomes], [true, false], 'the cancels came both before and after the answer')

  // Called without JSON-RPC, by a hub that does not look at the signal itself.
  const cancel = new AbortController(), closed = []
  const { callTool } = createMcpHandler({ spawnHeadless: async () => { cancel.abort(Error('too late')); return { sessionId: 's' } }, closeSession: async (id) => { closed.push(id) } })
  const { isError, content } = await callTool('game_session_spawn', {}, { signal: cancel.signal })
  assert.deepEqual([isError, content[0].text, closed], [true, 'too late', ['s']])
})

test('a spawn cancelled while it looks for a page server does not wait for one that hangs (#3004)', async (t) => {
  const asked = gate(), turn = countedTurn()
  const silent = createServer(() => { asked.wait() })
  await new Promise((done) => silent.listen(0, '127.0.0.1', done))
  t.after(() => { silent.closeAllConnections(); silent.close() })
  const { hub } = standInHub(t, { acquire: async () => turn, options: { defaultGameUrl: `http://127.0.0.1:${silent.address().port}` } })
  const cancel = new AbortController(), refused = assert.rejects(hub.spawnHeadless({ signal: cancel.signal }), /^Error: enough$/)
  await asked.asked
  const began = performance.now()
  cancel.abort(Error('enough'))
  await refused
  assert.ok(performance.now() - began < 1000)
  assert.equal(turn.back, 1)
})

test('a signal that has fired starts nothing, and one that has not is let go of (#3004)', async (t) => {
  let asked = 0
  const { hub } = standInHub(t, { acquire: async () => { asked++; return () => {} } })
  await assert.rejects(hub.spawnHeadless({ url: CITY, signal: AbortSignal.abort(Error('too late')) }), /^Error: too late$/)
  assert.equal(asked, 0)
  const { signal } = new AbortController()
  const added = t.mock.method(signal, 'addEventListener'), removed = t.mock.method(signal, 'removeEventListener')
  await hub.spawnHeadless({ url: CITY, waitSettled: false, signal })
  const heard = (mock) => mock.mock.calls.map(({ arguments: [type, fn] }) => [type, fn])
  assert.equal(added.mock.callCount(), 1)
  assert.deepEqual(heard(removed), heard(added))
})

test('a cancel stops the one request it names: by kind of id, and by agent on a shared bridge (#3004)', async () => {
  const waiting = []
  const mcp = createMcpHandler({ spawnHeadless: ({ signal }) => new Promise((done, fail) => { waiting.push({ signal, done }); signal.addEventListener('abort', () => fail(signal.reason)) }) })
  const from = (client, message) => ({ ...message, params: { ...message.params, _meta: { 'voxelwright/client': client } } })
  const replies = [spawnCall(1), spawnCall('1'), from('a', spawnCall(1)), from('b', spawnCall(1))].map((message) => mcp.handleJsonRpc(message))
  const stopped = () => waiting.map(({ signal }) => signal.aborted)
  for (const requestId of [undefined, null, 2]) assert.equal(await mcp.handleJsonRpc(cancelOf(requestId)), null)
  assert.deepEqual(stopped(), [false, false, false, false])
  await mcp.handleJsonRpc(cancelOf('1'))
  assert.deepEqual(stopped(), [false, true, false, false])
  assert.equal(waiting[1].signal.reason.message, 'Request cancelled by client')
  await mcp.handleJsonRpc(from('b', cancelOf(1)))
  assert.deepEqual(stopped(), [false, true, false, true])
  for (const { done } of waiting) done({ sessionId: 's' })
  const answers = await Promise.all(replies)
  assert.deepEqual(answers.map((reply) => reply && [reply.id, reply.result.structuredContent.sessionId]), [[1, 's'], null, [1, 's'], null])
  // Once answered, its id is free again.
  await mcp.handleJsonRpc(cancelOf(1))
  assert.equal(stopped()[0], false)
})

test('the stdio MCP server says whose request a cancel is for, and cancels a call it can wait for no longer (#3004)', async (t) => {
  const spawning = gate()
  const { child, asked } = await startStdio(t, STDIO_SERVERS.game, ({ id }, req) => {
    if (id === 6) req.socket.destroy()
    return spawning.wait()
  })
  const messages = () => asked.map(([, , , message]) => message)
  const cancels = async (count) => {
    for (;;) {
      const sent = messages().filter(({ method }) => method === 'notifications/cancelled')
      if (sent.length === count) return sent.at(-1)
      await pause(10)
    }
  }
  child.stdin.write(JSON.stringify(spawnCall(5)) + '\n')
  await spawning.asked
  child.stdin.write(JSON.stringify(cancelOf(5, { reason: 'timed out' })) + '\n')
  const cancel = await cancels(1), client = cancel.params._meta['voxelwright/client']
  assert.match(client, /^[0-9a-f-]{36}$/)
  assert.deepEqual([cancel.params.requestId, cancel.params.reason, messages()[0].params._meta['voxelwright/client']], [5, 'timed out', client])
  assert.equal(messages()[0].params.arguments.url, CITY)
  child.stdin.write(JSON.stringify(spawnCall(6)) + '\n')
  const { params } = await cancels(2)
  assert.deepEqual([params.requestId, params._meta['voxelwright/client']], [6, client])
})

/** Reads the replies of a stdio server as they come. */
function repliesOf(child) {
  const replies = []
  let rest = ''
  child.stdout.setEncoding('utf8').on('data', (text) => {
    const lines = (rest + text).split('\n')
    rest = lines.pop()
    replies.push(...lines.map((line) => JSON.parse(line)))
  })
  return replies
}
const sentLines = (...messages) => messages.map((message) => JSON.stringify(message) + '\n').join('')

test('a cancel that overtakes its spawn on the way to the bridge still stops it (#3004)', async (t) => {
  // Holds the spawn's own request back until the cancel has been answered, and says when it does.
  const slow = join(scratch(t), 'slow.mjs')
  writeFileSync(slow, `const { fetch } = globalThis, cancelled = Promise.withResolvers()
globalThis.fetch = async (url, options) => {
  const { method, params } = JSON.parse(options.body)
  if (method === 'notifications/cancelled') { const res = await fetch(url, options); cancelled.resolve(); return res }
  if (params?.name === 'game_session_spawn') { process.stderr.write('held'); await cancelled.promise }
  return fetch(url, options)
}`)
  for (const when of ['together', 'once it is being sent']) {
    let started = 0
    const mcp = createMcpHandler({ spawnHeadless: async () => { started++; return { sessionId: 's' } }, closeSession: async () => {} })
    const bridge = Object.assign(async (msg) => (await mcp.handleJsonRpc(msg))?.result ?? null, { notified: mcp.handleJsonRpc })
    const { child, asked, exited } = await startStdio(t, STDIO_SERVERS.game, bridge, ['--import', pathToFileURL(slow).href])
    const replies = repliesOf(child)
    if (when === 'together') child.stdin.end(sentLines(spawnCall(1), cancelOf(1), { jsonrpc: '2.0', id: 2, method: 'ping' }))
    else {
      child.stdin.write(sentLines(spawnCall(1)))
      await new Promise((done) => child.stderr.once('data', done))
      child.stdin.end(sentLines(cancelOf(1), { jsonrpc: '2.0', id: 2, method: 'ping' }))
    }
    assert.deepEqual(await exited, { code: 0, signal: null }, when)
    assert.deepEqual([started, replies], [0, [{ jsonrpc: '2.0', id: 2, result: {} }]], when)
    assert.deepEqual(asked.map(([, , method]) => method).sort(), when === 'together' ? ['ping'] : ['notifications/cancelled', 'ping', 'tools/call'], when)
  }
})

test('a session that a bridge spawned though its call was cancelled is closed by the stdio server (#3004)', async (t) => {
  const spawning = gate()
  const bridge = Object.assign(({ params }) => (params.name === 'game_session_spawn' ? spawning.wait() : {}), { notified: () => { spawning.open({ structuredContent: { sessionId: 'late' } }) } })
  const { child, asked, exited } = await startStdio(t, STDIO_SERVERS.game, bridge)
  const replies = repliesOf(child)
  child.stdin.write(sentLines(spawnCall(1)))
  await spawning.asked
  child.stdin.end(sentLines(cancelOf(1)))
  assert.deepEqual(await exited, { code: 0, signal: null })
  assert.deepEqual(replies, [])
  const { name, arguments: args } = asked.at(-1)[3].params
  assert.deepEqual([asked.length, name, args], [3, 'game_session_close', { sessionId: 'late' }])
})

test('a cancel that comes before its request is kept only for an agent that is named, and not without end (#3004)', async () => {
  let started = 0
  const mcp = createMcpHandler({ spawnHeadless: async () => { started++; return { sessionId: 's' } } })
  const named = (message) => ({ ...message, params: { ...message.params, _meta: { 'voxelwright/client': 'a' } } })
  const cancelThenSpawn = async (id, by) => { await mcp.handleJsonRpc(by(cancelOf(id))); return mcp.handleJsonRpc(by(spawnCall(id))) }
  assert.equal(await cancelThenSpawn(1, named), null)
  assert.equal(started, 0)
  assert.equal((await mcp.handleJsonRpc(named(spawnCall(1)))).id, 1, 'it is used once')
  assert.equal((await cancelThenSpawn(1, (message) => message)).id, 1)
  for (let id = 100; id < 165; id++) await mcp.handleJsonRpc(named(cancelOf(id)))
  assert.equal((await mcp.handleJsonRpc(named(spawnCall(100)))).id, 100, 'the oldest is forgotten')
  assert.equal(await mcp.handleJsonRpc(named(spawnCall(101))), null)
})

/** The paths of the arrays in a JSON Schema that do not say what they hold. */
function bareArrays(schema, path) {
  if (!schema || typeof schema !== 'object') return []
  const { type, items, properties = {}, additionalProperties } = schema
  const bare = [type].flat().includes('array') && (!items || typeof items !== 'object' || Array.isArray(items)) ? [path] : []
  const under = [...Object.entries(properties).map(([name, child]) => [child, `${path}.${name}`]), [additionalProperties, `${path}.*`]]
  for (const list of ['anyOf', 'oneOf', 'allOf']) for (const [i, child] of (schema[list] ?? []).entries()) under.push([child, `${path}.${list}[${i}]`])
  for (const [i, child] of [items].flat().entries()) under.push([child, `${path}[${i}]`])
  return [...bare, ...under.flatMap(([child, at]) => bareArrays(child, at))]
}

/** The files that give Studio extensions tools. `studioTools` has to register what each of them makes. */
const TOOL_SOURCES = ['pace-probe', 'race-tuner', 'stream-probe', 'studio/characters-ext', 'studio/extensions', 'studio/workbench-ext'].map((name) => `engine/page/${name}.ts`)

/** Every tool of a Studio extension, as a page with all of them advertises it: `game_ext_<extension>_<tool>`. */
function studioTools() {
  const registry = new StudioExtensionRegistry()
  registerBuiltInExtensions(registry)
  for (const extension of [paceExtension(), streamExtension(), raceTunerExtension(createRaceTuner())]) registry.register(extension)
  return registry.advertisedGameTools().map(({ name, schema }) => ({ name, inputSchema: schema }))
}

test('the guard of MCP arguments reads the tools of every Studio extension there is (#3004)', () => {
  const sources = repoFiles().tracked.filter((file) => /^(engine|kits|games)\/.*\.(ts|m?js)$/.test(file) && !/(^|\/)test\//.test(file) && /\bgameTools\s*[:=]\s*\[/.test(read(file)))
  assert.deepEqual(sources.sort(), TOOL_SOURCES, 'a file that gives an extension tools belongs in TOOL_SOURCES, and its extension in studioTools()')
  const names = studioTools().map(({ name }) => name)
  assert.equal(new Set(names).size, names.length)
  const written = TOOL_SOURCES.flatMap((file) => [...read(file).matchAll(/\bname: '([\w-]+)',\s*(?:access|description):/g)].map(([, name]) => name.replaceAll('-', '_')))
  assert.ok(written.length >= 20, `only ${written.length} names were found in the files`)
  for (const name of written) assert.ok(names.some((full) => full.endsWith(`_${name}`)), `no extension of studioTools() has ${name}`)
  for (const extension of ['voxel_inspector', 'render_lab', 'city_tiles', 'workbench', 'characters', 'pace', 'stream', 'race_tuner']) assert.ok(names.some((name) => name.startsWith(`game_ext_${extension}_`)), extension)
})

test('game_snapshot and game_frame say how to take a full-size picture without its base64 in the answer (#3004)', () => {
  for (const name of ['game_snapshot', 'game_frame']) {
    const { description, inputSchema: { properties: { includeImage, save } } } = CORE_GAME_TOOLS.find((tool) => tool.name === name)
    assert.match(description, /save=true.*includeImage.*false.*screenshotPath with Read/, name)
    assert.match(includeImage.description, /false.*save=true.*Read screenshotPath/, name)
    assert.match(save.description, /includeImage.?false.*screenshotPath with Read/, name)
    assert.ok(includeImage.description.includes(`default ${name === 'game_frame'}`), `${name}: the default`)
  }
})

test('every array in an MCP tool\'s arguments says what it holds, or Gemini refuses the whole tool list (#3004)', () => {
  const array = { type: 'array' }
  assert.deepEqual(bareArrays({ properties: { a: array, b: { type: ['array', 'null'], items: null }, c: { anyOf: [{ type: 'string' }, { type: 'array', items: array }] }, d: { oneOf: [array], allOf: [{ properties: { e: array } }] } }, additionalProperties: array }, 't'),
    ['t.a', 't.b', 't.c.anyOf[1][0]', 't.d.oneOf[0]', 't.d.allOf[0].e', 't.*'])
  const offered = {
    game: CORE_GAME_TOOLS, motion: motionTools, perf: perfTools, shader: shaderTools, audio: AUDIO_MCP_TOOLS,
    studio: studioTools(),
  }
  for (const [server, tools] of Object.entries(offered)) {
    assert.ok(tools.length, server)
    for (const { name, inputSchema } of tools) {
      assert.equal(inputSchema?.type, 'object', `${server} ${name}`)
      assert.deepEqual(bareArrays(inputSchema, name), [], `${server}: these arrays need items`)
    }
  }
})

/** A module of functions without arguments, each of which returns its number, and a memory that holds `text` from 0. */
function numbersModule(functions, text) {
  const leb = (n) => (n < 128 ? [n] : [(n & 127) | 128, ...leb(n >> 7)])
  const counted = (items) => [...leb(items.length), ...items.flat()]
  const bytes = (value) => counted([...Buffer.from(value)])
  const section = (id, items) => { const body = counted(items); return [id, ...leb(body.length), ...body] }
  const names = Object.keys(functions)
  // i32.const is signed: a zero byte after the seven low bits keeps a number under 64 * 128 positive.
  const constant = (n) => [0x41, (n & 127) | 128, n >> 7]
  return new Uint8Array([...EMPTY,
    ...section(1, [[0x60, 0, 1, 0x7f]]), ...section(3, names.map(() => [0])), ...section(5, [[0, 1]]),
    ...section(7, [[...bytes('memory'), 2, 0], ...names.map((name, i) => [...bytes(name), 0, i])]),
    ...section(10, names.map((name) => counted([0, ...constant(functions[name]), 0x0b]))),
    ...section(11, [[0, ...constant(0), 0x0b, ...bytes(text)]])])
}

test('ffi-abi names the slim browser wasm it found by itself, and how to renew it, when that one fails (#3004)', (t) => {
  // A checkout of links, with a core.wasm and a target/ of its own. The stand-in core fails other checks too.
  const root = scratch(t), engine = join(root, 'engine')
  const links = (from, to, own) => {
    mkdirSync(to)
    for (const name of readdirSync(join(ROOT, from))) if (!own.includes(name)) symlinkSync(join(ROOT, from, name), join(to, name))
  }
  links('engine', engine, ['page', 'core', 'test'])
  links('engine/page', join(engine, 'page'), ['core.wasm'])
  links('engine/core', join(engine, 'core'), ['target'])
  mkdirSync(join(engine, 'test'))
  copyFileSync(join(ROOT, 'engine/test/ffi-abi.mjs'), join(engine, 'test/ffi-abi.mjs'))
  const table = '{"structs":{}}', core = join(engine, 'page/core.wasm')
  writeFileSync(core, numbersModule({ abi_blast_rule: 0, abi_layout_json_ptr: 0, abi_layout_json_len: table.length }, table))
  const slim = join(engine, 'core/target/browser/wasm32-unknown-unknown/fast-wasm/village_core.wasm')
  mkdirSync(dirname(slim), { recursive: true })
  writeFileSync(slim, EMPTY)
  const coreTime = statSync(core).mtimeMs / 1000
  const run = (age, ...args) => {
    utimesSync(slim, coreTime - age, coreTime - age)
    const { status, stderr } = node([join(engine, 'test/ffi-abi.mjs'), ...args])
    assert.equal(status, 1, stderr)
    assert.match(stderr, /FAIL CoreBrowserExports\.bodies_advance present in slim browser wasm/)
    assert.ok(stderr.includes(`The slim browser wasm checked was ${slim}\n`), stderr)
    return stderr
  }
  const older = /older than page\/core\.wasm/, rebuild = /node engine\/core\/build\.ts --release --browser --no-cache --out /
  const stale = run(3600)
  assert.match(stale, older)
  assert.match(stale, rebuild)
  const fresh = run(-3600)
  assert.doesNotMatch(fresh, older)
  assert.match(fresh, rebuild)
  const named = run(3600, '--browser-wasm', slim)
  assert.doesNotMatch(named, older)
  assert.doesNotMatch(named, rebuild)
})

/** An engine folder whose dist-sf is a link, as in a linked worktree, and an empty folder for temporary builds. */
function linkedEngine(t) {
  const root = scratch(t), base = join(root, 'engine'), tmpBase = join(root, 'tmp'), main = join(root, 'main-dist-sf')
  for (const dir of [base, tmpBase, main]) mkdirSync(dir)
  writeFileSync(join(main, 'kept'), 'the main checkout\'s build')
  symlinkSync(main, join(base, 'dist-sf'))
  return { root, base, tmpBase, main }
}

test('sfDistTarget builds SF beside a linked dist-sf, and leaves every other choice as it was (#3004)', (t) => {
  const log = t.mock.method(console, 'log', () => {})
  const { base, tmpBase, main, root } = linkedEngine(t)
  const target = (options) => { const { dist, temporary } = kit.sfDistTarget('street', { base, tmpBase, explicit: null, noBuild: false, ...options }); return [dist, temporary] }
  const real = join(root, 'real'), missing = join(root, 'missing')
  mkdirSync(join(real, 'dist-sf'), { recursive: true })
  mkdirSync(missing)
  assert.deepEqual(target({ base: real }), [join(real, 'dist-sf'), false])
  assert.deepEqual(target({ base: missing }), [join(missing, 'dist-sf'), false])
  assert.deepEqual(target({ noBuild: true }), [join(base, 'dist-sf'), false])
  assert.deepEqual(target({ explicit: 'custom-dist' }), [join(base, 'custom-dist'), false])
  // (A link the caller names is sf/build.ts's to refuse.)
  assert.deepEqual(target({ explicit: 'dist-sf' }), [join(base, 'dist-sf'), false])
  assert.deepEqual(readdirSync(tmpBase), [])
  assert.equal(log.mock.callCount(), 0)

  const exits = process.listenerCount('exit')
  const made = kit.sfDistTarget('../Odd Tag', { base, tmpBase, explicit: null, noBuild: false })
  assert.equal(made.temporary, true)
  assert.equal(dirname(made.dist), tmpBase)
  assert.match(made.dist, /\/vw-oddtag-dist-\w+$/)
  assert.ok(statSync(made.dist).isDirectory())
  assert.equal(log.mock.callCount(), 1)
  assert.ok(log.mock.calls[0].arguments[0].includes(made.dist))
  writeFileSync(join(made.dist, 'built'), '')
  made.cleanup()
  made.cleanup()
  assert.deepEqual(readdirSync(tmpBase), [])
  assert.equal(process.listenerCount('exit'), exits)
  const nameless = kit.sfDistTarget('//', { base, tmpBase, explicit: null, noBuild: false })
  assert.match(nameless.dist, /\/vw-sf-dist-\w+$/)
  nameless.cleanup()
  assert.deepEqual(readdirSync(main), ['kept'])
})

test('a temporary SF build goes with its process, whichever way that exits (#3004)', (t) => {
  const { base, tmpBase } = linkedEngine(t)
  for (const [end, status] of [['', 0], ['process.exit(3)', 3], ['throw Error("broke")', 1]]) {
    const run = node(['--input-type=module', '-e', `
      import { existsSync } from 'node:fs'
      import { sfDistTarget } from ${JSON.stringify(pathToFileURL(join(ROOT, 'engine/test/kit.mjs')).href)}
      const { dist } = sfDistTarget('child', ${JSON.stringify({ base, tmpBase, explicit: null, noBuild: false })})
      console.log('there', existsSync(dist))
      ${end}`])
    assert.equal(run.status, status, run.stderr)
    assert.match(run.stdout, /there true/)
    assert.deepEqual(readdirSync(tmpBase), [], end || 'ran out')
  }
})

test('street, sf-hud, sf-map, sf-entry and sf-explore build SF beside a linked dist-sf, and remove it after a failure or a signal (#3004)', async (t) => {
  // A checkout of links with its own copies of the checks and of kit.mjs. Its sf/build.ts stands in: it says where it
  // was told to build, then fails or waits, so no check gets as far as a browser.
  const { root, base, tmpBase, main } = linkedEngine(t)
  const checks = ['street', 'sf-hud', 'sf-map', 'sf-entry', 'sf-explore']
  const own = { engine: ['sf', 'test', 'dist-sf'], 'engine/sf': ['build.ts'], 'engine/test': ['kit.mjs', ...checks.map((name) => `${name}.mjs`)] }
  for (const [from, names] of Object.entries(own)) {
    mkdirSync(join(root, from), { recursive: true })
    for (const name of readdirSync(join(ROOT, from))) if (!names.includes(name)) symlinkSync(join(ROOT, from, name), join(root, from, name))
  }
  symlinkSync(join(ROOT, 'services'), join(root, 'services'))
  for (const name of own['engine/test']) copyFileSync(join(ROOT, 'engine/test', name), join(base, 'test', name))
  const told = join(root, 'told')
  writeFileSync(join(base, 'sf/build.ts'), `import { writeFileSync } from 'node:fs'
    const out = process.argv[process.argv.indexOf('--out') + 1]
    writeFileSync(out + '/half-built', '')
    writeFileSync(${JSON.stringify(told)}, out)
    if (process.env.STAND_IN_WAITS) setTimeout(() => {}, 60_000)
    else { console.error('the stand-in build fails'); process.exitCode = 1 }`)
  const env = { ...process.env, HOME: join(root, 'home'), TMPDIR: tmpBase }
  const gone = (name) => {
    const out = readFileSync(told, 'utf8')
    assert.equal(dirname(out), tmpBase, `${name} builds in a folder of its own`)
    assert.ok(!existsSync(out), `${name} removes it`)
    assert.deepEqual(readdirSync(main), ['kept'], `${name} leaves the main checkout's build alone`)
    rmSync(told)
  }
  for (const name of checks) {
    const script = join(base, 'test', `${name}.mjs`)
    const failed = node([script], { env })
    assert.equal(failed.status, 1, failed.stderr)
    assert.match(failed.stderr, /the stand-in build fails/)
    gone(name)
    // As all.mjs and a terminal do it: the whole group is told.
    const child = spawn(process.execPath, [script], { env: { ...env, STAND_IN_WAITS: '1' }, detached: true, stdio: 'ignore' })
    t.after(() => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone, as it should be */ } })
    const ended = new Promise((done) => child.once('exit', (code, signal) => done(code ?? signal)))
    for (const until = Date.now() + 30_000; !(existsSync(told) && readFileSync(told, 'utf8'));) {
      assert.ok(Date.now() < until && child.exitCode === null, `${name} started its build`)
      await new Promise((done) => setTimeout(done, 20))
    }
    process.kill(-child.pid, 'SIGTERM')
    assert.equal(await ended, 1)
    gone(name)
  }
  // The cars need no build: none is made, nor a folder for one. (Without the library's cars here it may fail after that.)
  const cars = node([join(base, 'test/street.mjs'), '--parts', 'cars'], { env })
  assert.match(cars.stdout, /^cars: /m, cars.stderr)
  assert.doesNotMatch(cars.stdout, /isolated SF dist/)
  assert.ok(!existsSync(told))
  // Its pictures are of the same build: street-shots.ts takes the folder whole, wherever it is.
  assert.match(read('engine/test/street.mjs'), /'sf\/street-shots\.ts'[^\n]*'--dist', dist,/)
  // The signals they get once the browser is up, and their ordinary end, are past the stand-in.
  for (const name of checks.slice(2)) {
    const text = read(`engine/test/${name}.mjs`)
    assert.match(text, /process\.on\(signal, [^\n]*cleanupDist\(\); process\.exit\(1\)/)
    assert.match(text, /\n\} finally \{\n(?: {2}[^\n]*\n)* {2}cleanupDist\(\)\n\}\n/)
  }
  const hud = read('engine/test/sf-hud.mjs')
  assert.match(hud, /process\.on\(signal, [^\n]*cleanupDist\(\); process\.exit\(1\)/)
  assert.match(hud, /\n\} finally \{\n(?: {2}[^\n]*\n)* {2}cleanupDist\(\)\n\}\n/)
})

/**
 * A page for kit.mjs to photograph or film, without a browser. What it is given runs from its source in a context of its
 * own, as in Chrome, over a document of stand-in canvases that hold one colour each.
 */
function standInPage({ world = [0, 0, 0], mirror = null, offscreen = true, offscreenPen = true } = {}) {
  const canvas = (rgb, more) => {
    const at = { width: 64, height: 36, rgb, style: {}, dataset: {}, after(node) { laid.push(node) }, remove() { laid.splice(laid.indexOf(at), 1) },
      offsetLeft: 0, offsetTop: 0, offsetWidth: 64, offsetHeight: 36, matches: () => !!at.dataset.hwOverlay, captureStream: () => { filmed.push(at); return {} },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 64, bottom: 36, width: 64, height: 36 }), getContext: () => pen(at), nextElementSibling: null, ...more }
    return at
  }
  const pen = (at) => ({ drawImage(from) { copied.push(from); at.rgb = from.rgb }, getImageData: (x, y, w, h) => ({ data: Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => (i % 4 === 3 ? 255 : at.rgb[i % 4])) }) })
  const laid = [], copied = [], filmed = [], probes = []
  const main = canvas(world), copy = mirror && canvas(mirror, { dataset: { hwOverlay: 'mirror' } })
  main.nextElementSibling = copy
  const find = { 'body > canvas': main, canvas: main, 'body > canvas[data-hw-overlay="mirror"]': copy }
  const context = createContext({
    document: { querySelector: (selector) => { assert.ok(selector in find, selector); return find[selector] }, querySelectorAll: () => [main, copy].filter(Boolean), createElement: () => canvas([0, 0, 0]) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', borderRadius: '0', zIndex: 'auto' }),
    requestAnimationFrame: (done) => setImmediate(() => done(0)), queueMicrotask, setTimeout, clearTimeout, performance, Blob, btoa,
    innerWidth: 64, innerHeight: 36, HTMLImageElement: class {}, HTMLCanvasElement: class {},
    MediaRecorder: class { start() {} stop() { this.ondataavailable({ data: new Blob(['film']) }); this.onstop() } },
    ...(offscreen ? { OffscreenCanvas: class { rgb = [0, 0, 0]; constructor() { probes.push(this) } getContext() { return offscreenPen ? pen(this) : null } } } : {}),
  })
  const evaluate = async (fn, ...args) => runInContext(`(${fn})`, context)(...args)
  const page = {
    evaluate, waitForTimeout: async () => {}, screenshot: async () => Buffer.from(`png ${laid.length}`),
    evaluateHandle: async (fn, ...args) => { const value = await evaluate(fn, ...args); return { evaluate: (fn) => evaluate(fn, value), dispose: async () => {} } },
  }
  return { page, main, copy, laid, copied, filmed, probes }
}

test('shotBuffer says once a page that its world came out black, and refuses it only where a world is required (#3004)', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  const warnings = () => { const said = warn.mock.calls.map((call) => call.arguments.join(' ')); warn.mock.resetCalls(); return said }
  const black = standInPage()
  await assert.rejects(kit.shotBuffer(black.page, { requireCanvas: true }), /the world came out black.*mirrorPage/)
  assert.deepEqual(warnings(), [])

  assert.equal(String(await kit.shotBuffer(black.page)), 'png 1')
  const [said, ...more] = warnings()
  assert.match(said, /the world came out black.*mirrorPage \(engine\/test\/lib\/mirror\.ts\).*requireCanvas: true/)
  assert.deepEqual(more, [])
  // Its copies are taken away again and the world shown, as before.
  assert.deepEqual(black.laid, [])
  assert.equal(black.main.style.visibility, '')
  const probed = black.probes.length
  assert.ok(probed > 0)
  assert.equal(String(await kit.shotBuffer(black.page)), 'png 1')
  assert.deepEqual(warnings(), [], 'said once a page')
  assert.equal(black.probes.length, probed, 'a page already told is not read back again')
  await assert.rejects(kit.shotBuffer(black.page, { requireCanvas: true }), /the world came out black/, 'nor let off where a world is required')
  await kit.shotBuffer(standInPage().page)
  assert.equal(warnings().length, 1, 'another page is told too')

  const lit = standInPage({ world: [0, 0, 9] })
  assert.equal(String(await kit.shotBuffer(lit.page)), 'png 1')
  const mirrored = standInPage({ mirror: [90, 90, 90] })
  assert.equal(String(await kit.shotBuffer(mirrored.page)), 'png 0')
  assert.deepEqual(mirrored.copied, [], 'a mirrored world is not copied again')
  // A document without OffscreenCanvas, or one that gives no 2D context, cannot be judged, and is no reason to fail.
  const penless = standInPage({ offscreenPen: false })
  assert.equal(String(await kit.shotBuffer(penless.page)), 'png 1')
  assert.equal(penless.probes.length, 1)
  assert.equal(String(await kit.shotBuffer(standInPage({ offscreen: false }).page)), 'png 1')
  assert.deepEqual(warnings(), [])
})

test('film records the mirror of the world where there is one (#3004)', async () => {
  for (const mirror of [[90, 90, 90], null]) {
    const { page, main, copy, filmed } = standInPage({ mirror })
    const { webm } = await kit.film(page, 0)
    assert.equal(String(webm), 'film')
    assert.equal(filmed.length, 1)
    assert.ok(filmed[0] === (copy ?? main), mirror ? 'the mirror is filmed' : 'the world is filmed')
  }
})

/** A canvas as `pickRecordingCanvas` reads it. */
const filmable = (more) => ({ width: 64, height: 36, dataset: {}, nextElementSibling: null, captureStream: () => ({}), ...more })
const mirrorCopy = (more) => filmable({ dataset: { hwOverlay: 'mirror' }, ...more })
const MIRROR_SELECTOR = 'body > canvas[data-hw-overlay="mirror"]'

test('a recording takes the mirror of the world where one is laid down and sized, else the world (#3004)', () => {
  const pick = agentBridge.pickRecordingCanvas
  const rootOf = (copy) => ({ querySelector: (selector) => { assert.equal(selector, MIRROR_SELECTOR); return copy } })
  const beside = mirrorCopy(), elsewhere = mirrorCopy()
  const is = (canvas, root, target, source) => { const got = pick(canvas, root); assert.ok(got.target === target); assert.equal(got.source, source) }

  const world = filmable({ nextElementSibling: beside })
  is(world, rootOf(elsewhere), beside, 'mirror')
  is(world, null, beside, 'mirror')
  for (const next of [null, filmable(), { dataset: {} }, {}]) {
    const canvas = filmable({ nextElementSibling: next })
    is(canvas, rootOf(elsewhere), elsewhere, 'mirror')
    for (const root of [rootOf(null), null, undefined, {}]) is(canvas, root, canvas, 'canvas')
  }
  for (const unready of [{ width: 0, height: 0 }, { width: 0 }, { height: 0 }, { captureStream: undefined }]) {
    const canvas = filmable({ nextElementSibling: mirrorCopy(unready) })
    is(canvas, rootOf(mirrorCopy(unready)), canvas, 'canvas')
    is(canvas, rootOf(elsewhere), elsewhere, 'mirror')
  }
})

/** The page's own bridge in this process: `send(op)` is a command of the hub, and `filmed` the canvases captured. */
async function pageBridge(t, { canvas, flush }) {
  let socket
  const replies = new Map(), globals = {
    location: { search: '', pathname: '/city', origin: 'http://x', href: 'http://x/city' }, innerWidth: 64, innerHeight: 36, document: { title: '', querySelector: () => null },
    addEventListener() {}, removeEventListener() {}, __vwMirrorFlush: flush,
    MediaRecorder: class { static isTypeSupported = () => true; start() {} stop() { this.onstop?.() } },
    WebSocket: class extends EventTarget { static OPEN = 1; readyState = 1; constructor() { super(); socket = this } close() {} send(raw) { const m = JSON.parse(raw); replies.get(m.id)?.(m) } },
  }
  const before = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  let bridge
  t.after(() => {
    bridge?.dispose()
    for (const [key, was] of before) { if (was) Object.defineProperty(globalThis, key, was); else delete globalThis[key] }
  })
  bridge = agentBridge.createAgentBridge({ engine: {}, canvas, bridgeUrl: 'http://x', secret: 's', headless: true, registry: new StudioExtensionRegistry(), getCtx: () => ({}), onControlChange() {}, onAgentActivity() {} })
  let id = 0
  const send = (op, params = {}) => new Promise((done) => {
    replies.set(++id, done)
    socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ type: 'command', id, op, params }) }))
  })
  return { bridge, send }
}

test('the page lays its mirror down before it records it, and the rolling clip films the mirror too (#3004)', async (t) => {
  const filmed = [], copy = mirrorCopy({ width: 0, height: 0, captureStream: () => { filmed.push('mirror'); return {} } })
  const canvas = filmable({ nextElementSibling: copy, captureStream: () => { filmed.push('canvas'); return {} } })
  const waits = []
  const flush = async (ms) => { waits.push(ms); await nextTurn(); Object.assign(copy, { width: 64, height: 36 }); return true }
  const { bridge, send } = await pageBridge(t, { canvas, flush })
  // Two at once: the second comes in while the first waits for its frame, and is refused without a wait of its own.
  const starts = await Promise.all([send('recordStart', { fps: 30 }), send('recordStart')])
  assert.deepEqual(starts.map(({ ok }) => ok), [true, false])
  const { ok, recording, fps, source } = starts[0].result
  assert.deepEqual([ok, recording, fps, source], [true, true, 30, 'mirror'])
  assert.match(starts[1].error, /already active/)
  assert.deepEqual([filmed, waits], [['mirror'], [2000]])
  assert.equal(bridge.startRollingVideo(), true)
  assert.deepEqual(filmed, ['mirror', 'mirror'])

  // Neither a stop nor a start that failed keeps the next one out.
  assert.equal((await send('recordStop')).ok, true)
  const film = copy.captureStream
  copy.captureStream = () => { throw Error('no stream') }
  assert.match((await send('recordStart')).error, /no stream/)
  copy.captureStream = film
  const again = await send('recordStart')
  assert.deepEqual([again.ok, again.result?.source], [true, 'mirror'])
})

test('a page whose mirror gives no frame, or that has none, records its own canvas and says so (#3004)', async (t) => {
  for (const flush of [async () => { throw Error('device lost') }, async () => false, undefined]) {
    await t.test(String(flush), async (t) => {
      const { send } = await pageBridge(t, { canvas: filmable(), flush })
      const { ok, result } = await send('recordStart')
      assert.deepEqual([ok, result.source], [true, 'canvas'])
    })
  }
})

const nextTurn = () => new Promise((done) => setImmediate(done))
/** A hub whose page answers every command as a recording that started, with the order in which mirror and page came. */
function recordingHub(t, { source, mirrorPage = true } = {}) {
  const order = []
  const loadRuntime = async () => ({
    CHROME: {}, launchChrome: async () => mcp.browser, acquireGpuTurn: async () => { order.push('turn'); return () => {} },
    ...(mirrorPage ? { mirrorPage: async (context) => { assert.ok(context === mcp.context); await nextTurn(); order.push('mirror') } } : {}),
  })
  const mcp = standInHub(t, { answer: async () => ({ ok: true, recording: true, ...(source ? { source } : {}) }), options: { loadRuntime } })
  const { newPage } = mcp.context
  mcp.context.newPage = async () => {
    const page = await newPage(), { goto } = page
    return Object.assign(page, { goto: async (url) => { order.push('goto'); return goto(url) } })
  }
  return Object.assign(mcp, { order })
}

test('a session spawned with mirror: true is mirrored before its page loads, and records without a warning (#3004)', async (t) => {
  const mcp = recordingHub(t, { source: 'mirror' })
  const spawned = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false, mirror: true })).structuredContent
  assert.deepEqual(mcp.order, ['turn', 'mirror', 'goto'])
  const { sessions: [listed] } = (await mcp.callTool('game_session_list', {})).structuredContent
  assert.deepEqual([spawned.mirrored, listed.mirrored], [true, true])
  const started = (await mcp.callTool('game_record_start', { sessionId: spawned.sessionId })).structuredContent
  assert.deepEqual([started.ok, started.source, 'warning' in started], [true, 'mirror', false])

  // Its mirror gave no frame in time: that is said, and not as if it had been spawned without one.
  const dark = recordingHub(t, { source: 'canvas' })
  const { sessionId } = (await dark.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false, mirror: true })).structuredContent
  const fell = (await dark.callTool('game_record_start', { sessionId })).structuredContent
  assert.deepEqual([fell.ok, fell.source], [true, 'canvas'])
  assert.match(fell.warning, /no frame within 2 s.*solid black.*unpaused/)
  assert.doesNotMatch(fell.warning, /without mirror/)

  // One that cannot be mirrored is refused before it takes a turn.
  const bare = recordingHub(t, { mirrorPage: false })
  const refused = await bare.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false, mirror: true })
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /no mirrorPage/)
  assert.deepEqual(bare.order, [])
})

test('a session is not mirrored unless asked, and its recording starts with a warning that says how (#3004)', async (t) => {
  for (const mirror of [undefined, false]) {
    const mcp = recordingHub(t, { source: 'canvas' })
    const spawned = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false, mirror })).structuredContent
    assert.deepEqual(mcp.order, ['turn', 'goto'])
    const { sessions: [listed] } = (await mcp.callTool('game_session_list', {})).structuredContent
    assert.deepEqual([spawned.mirrored, listed.mirrored], [false, false])
    const started = (await mcp.callTool('game_record_start', { sessionId: spawned.sessionId })).structuredContent
    assert.equal(started.ok, true)
    assert.match(started.warning, /solid-black WebM.*mirror: true/)
    assert.equal(mcp.hub.getSession(spawned.sessionId).recording, true)
    assert.equal('warning' in (await mcp.callTool('game_record_stop', { sessionId: spawned.sessionId })).structuredContent, false)
  }
  // A page mirrored by other means says so itself.
  const mcp = recordingHub(t, { source: 'mirror' })
  const { sessionId } = (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent
  assert.equal('warning' in (await mcp.callTool('game_record_start', { sessionId })).structuredContent, false)
})

test('a live tab records without the headless warning, and is not listed as mirrored or not (#3004)', async (t) => {
  const hub = new GameSessionHub({ bridgeUrl: 'http://127.0.0.1:1', secret: 'sec' })
  t.after(() => hub.closeAll())
  const ws = Object.assign(new EventEmitter(), { open: true, close() {}, sendJson({ type, id }) { if (type === 'command') queueMicrotask(() => ws.emit('message', JSON.stringify({ type: 'response', id, ok: true, result: { ok: true, recording: true, source: 'canvas' } }))) } })
  hub.attachSocket(ws, { sessionId: 'tab', kind: 'live', agentId: 'mcp' })
  const mcp = createMcpHandler(hub)
  const started = (await mcp.callTool('game_record_start', { sessionId: 'tab' })).structuredContent
  assert.deepEqual([started.ok, 'warning' in started], [true, false])
  assert.equal('mirrored' in hub.listSessions()[0], false)
})

test('a composite shot brings a mirrored page\'s copy up to date and lays nothing over it (#3004)', async () => {
  const shoot = async ({ copy = null, flush, timeoutMs } = {}) => {
    const did = [], laid = []
    const world = { toDataURL: () => { did.push('toDataURL'); return 'data:,' }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 36 }), after: (node) => laid.push(node) }
    const context = createContext({
      document: { querySelector: (selector) => (selector === MIRROR_SELECTOR ? copy : selector === 'canvas' && copy ? assert.fail('the copy may be the first canvas') : world) },
      requestAnimationFrame: (done) => setImmediate(done),
      Image: class { style = {}; async decode() {} remove() { did.push('remove'); laid.splice(laid.indexOf(this), 1) } },
      ...(flush ? { __vwMirrorFlush: (ms) => { did.push(`flush ${ms}`); return flush() } } : {}),
    })
    const run = (fn, ...args) => runInContext(`(${fn})`, context)(...args)
    const page = {
      evaluateHandle: async (fn, arg) => { const value = await run(fn, arg); return { evaluate: async (fn) => run(fn, value), dispose: async () => { did.push('dispose') } } },
      viewportSize: () => null, screenshot: async () => { did.push(`shot over ${laid.length}`); return Buffer.from('png') },
    }
    const { canvasLaid } = await compositeShot(page, { timeoutMs })
    assert.deepEqual(laid, [])
    return [canvasLaid, did]
  }
  const copy = mirrorCopy(), plainShot = ['toDataURL', 'shot over 1', 'remove', 'dispose']
  assert.deepEqual(await shoot({ copy, flush: async () => true }), [true, ['flush 5000', 'shot over 0', 'dispose']])
  // A copy that no new frame came to is still the best picture there is.
  assert.deepEqual(await shoot({ copy, flush: async () => false }), [true, ['flush 5000', 'shot over 0', 'dispose']])
  const [laid, [flushed]] = await shoot({ copy, flush: async () => { throw Error('device lost') }, timeoutMs: 4000 })
  assert.equal(laid, true)
  assert.ok(Number(flushed.split(' ')[1]) <= 2000, `${flushed} leaves no time for the picture`)
  // Without a copy that holds something, the canvas is laid over itself and taken away, as ever.
  assert.deepEqual(await shoot(), [true, plainShot])
  for (const none of [null, mirrorCopy({ width: 0, height: 0 })]) assert.deepEqual(await shoot({ copy: none, flush: async () => false }), [true, ['flush 5000', ...plainShot]])
})

test('the recording tools say that a headless session has to be mirrored, and an SF page never boots Studio on the copy (#3004)', () => {
  const tool = (name) => CORE_GAME_TOOLS.find((tool) => tool.name === name)
  const { type, description } = tool('game_session_spawn').inputSchema.properties.mirror
  assert.equal(type, 'boolean')
  assert.match(description, /default false.*perf/)
  assert.match(tool('game_record_start').description, /mirror: true.*solid black/)
  assert.match(read('engine/studio/game-hub.ts'), /bootStudio\(\{[^\n]*canvas: document\.querySelector\('body > canvas:not\(\[data-hw-overlay="mirror"\]\)'\)/)
})

// Both builds ran when asked for help or given a flag they do not have, and the SF one empties its output first (#3004).
// With no PATH but an empty folder, a build that starts anyway finds no rustc, cargo or git.
const buildAsked = (t) => {
  const dir = scratch(t), bin = join(dir, 'bin'), home = join(dir, 'home'), kept = join(dir, 'kept')
  for (const made of [bin, home, kept]) mkdirSync(made)
  writeFileSync(join(kept, 'sentinel'), 'kept')
  const { CI: _ci, SF_BUILDINGS: _buildings, VW_CORE_SYMBOLS: _symbols, VW_REQUIRE_WASM_OPT: _opt, ...env } = process.env
  const run = (script, args) => node([join(ROOT, script), ...args], { cwd: dir, env: { ...env, PATH: bin, HOME: home, VW_CORE_CACHE: join(dir, 'cache') } })
  const untouched = (said) => {
    assert.deepEqual(readdirSync(dir).sort(), ['bin', 'home', 'kept'], said)
    assert.deepEqual([readdirSync(home), readdirSync(kept), readFileSync(join(kept, 'sentinel'), 'utf8')], [[], ['sentinel'], 'kept'], said)
  }
  return { dir, kept, run, untouched }
}

test('core/build.ts prints its help and refuses a wrong command line before it builds anything (#3004)', (t) => {
  const { dir, run, untouched } = buildAsked(t), out = join(dir, 'core.wasm')
  for (const args of [['--help'], ['-h'], ['--release', '--help', '--out', out], ['--bogus', '-h'], ['--out', '--help']]) {
    const r = run('engine/core/build.ts', args), said = `${args.join(' ')}: ${r.stderr}`
    assert.deepEqual([r.status, r.stderr], [0, ''], said)
    for (const flag of ['--dev', '--fast', '--release', '--browser', '--symbols', '--out <path>', '--no-cache', '--help, -h', 'CI', 'VW_CORE_SYMBOLS', 'VW_CORE_CACHE', 'VW_REQUIRE_WASM_OPT']) assert.ok(r.stdout.includes(flag), `${flag} is not in the usage`)
    untouched(said)
  }
  for (const [args, why] of [
    [['--bogus', '--out', out], /unknown option "--bogus".*--help/], [['-x'], /unknown option "-x"/], [[`--out=${out}`], /unknown option "--out=/],
    [['stray'], /unexpected argument "stray".*--help/], [['--out', out, 'stray'], /unexpected argument "stray"/],
    [['--out'], /--out requires a file path.*--help/], [['--out', ''], /--out requires a file path/], [['--out', '--fast'], /--out requires a file path, not "--fast"/],
    [['--out', out, '--out', out], /--out is given twice/], [['--dev', '--release', '--out', out], /at most one of --dev, --fast, --release \(got --dev, --release\)/],
  ]) {
    const r = run('engine/core/build.ts', args), said = `${args.join(' ')}: ${r.stderr}`
    assert.deepEqual([r.status, r.stdout], [2, ''], said)
    assert.match(r.stderr, why)
    untouched(said)
  }
})

test('sf/build.ts prints its help and refuses a wrong command line before it clears its output (#3004)', (t) => {
  const { dir, kept, run, untouched } = buildAsked(t), sf = 'engine/sf/build.ts'
  // (Without --out it is engine/dist-sf that is asked about, in a linked worktree a symlink.)
  for (const args of [['--help'], ['-h'], ['--out', kept, '--help'], ['--bogus', '--out', kept, '-h'], ['--out', '--help']]) {
    const r = run(sf, args), said = `${args.join(' ')}: ${r.stderr}`
    assert.deepEqual([r.status, r.stderr], [0, ''], said)
    for (const flag of ['--out <dir>', '--fast', '--fresh-out', '--reuse <dir>', '--help, -h']) assert.ok(r.stdout.includes(flag), `${flag} is not in the usage`)
    untouched(said)
  }
  for (const [args, why] of [
    [['--bogus', '--out', kept], /unknown option "--bogus".*--help/], [['-x', '--out', kept], /unknown option "-x"/],
    [['stray', '--out', kept], /unexpected argument "stray".*--help/], [['--out', kept, '--fast', 'stray'], /unexpected argument "stray"/],
    [['--out'], /--out needs a value.*--help/], [['--out', ''], /--out needs a value/], [['--out', '--fast'], /--out needs a value, not "--fast"/],
    [['--quality', '--out', kept], /--quality needs a value, not "--out"/], [['--out', kept, '--placed-things'], /--placed-things needs a value/],
    [['--out', kept, '--wheel'], /--wheel needs a value/], [['--out', kept, '--out', join(dir, 'other')], /--out is given twice/],
  ]) {
    const r = run(sf, args), said = `${args.join(' ')}: ${r.stderr}`
    assert.deepEqual([r.status, r.stdout], [2, ''], said)
    assert.match(r.stderr, why)
    untouched(said)
  }
  // The old command keeps its own answer, with the file it took and without.
  for (const args of [['--buildings', '--out', kept], ['--buildings', 'selection.json', '--out', kept]]) {
    const r = run(sf, args)
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /--buildings and SF_BUILDINGS are gone/)
    untouched(args.join(' '))
  }
})

test('sf/build.ts knows every flag it and its bundler read, and its help names each (#3004)', (t) => {
  const { kept, run } = buildAsked(t), code = read('engine/sf/build.ts'), sources = code + read('engine/sf/bundle.ts')
  const asked = new Set([...sources.matchAll(/\barg\('([a-z-]+)'/g)].map(([, name]) => `--${name}`))
  for (const [, flag] of sources.matchAll(/(?:argv\.(?:includes|indexOf)\(|\ba === )'(--[a-z-]+)'/g)) asked.add(flag)
  asked.delete('--buildings')
  assert.ok(asked.size >= 27, `only ${asked.size} flags were found in the source`)
  const usage = run('engine/sf/build.ts', ['--help']).stdout
  const all = [...asked]
  for (const flag of all) assert.match(usage, new RegExp(`^  ${flag}\\b`, 'm'), `${flag} is not in the usage`)
  // Each takes its place in a good command line: what stops this one is the old --buildings, which comes after the flags are read.
  const values = all.filter((flag) => new RegExp(`^  ${flag} <`, 'm').test(usage) && !['--out', '--place', '--sculpted-dir', '--wheels-dir'].includes(flag))
  const plainFlags = all.filter((flag) => !new RegExp(`^  ${flag} <`, 'm').test(usage))
  const r = run('engine/sf/build.ts', ['--out', kept, '--place', 'copy', ...plainFlags, ...values.flatMap((flag) => [flag, 'x']), '--extra-car', 'y', '--wheel', 'y', '--buildings'])
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, /are gone/)
})

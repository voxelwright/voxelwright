// Unit and CLI regression tests for engine check runners (#374, #319).
// Run with: node --test engine/test/runners.test.mjs
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, suite, test } from 'node:test'
import { setImmediate as nextTask } from 'node:timers/promises'
import { EVERY, OUTSIDE_RUNNERS, TEST_DIRS, covering, isTestScript, outsideRunner, pick, registeredScripts, scanRunner, scanSfSuite, withoutComments } from './changed.mjs'
import * as kit from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.ts'
import { DEFAULT_RESUME_WAIT_MS, DEFAULT_TURN_IDLE_MS, GameSessionHub } from '../studio/game-hub.ts'
import { createMcpHandler } from '../studio/mcp.ts'
// Its tests run with these: what the runners, the builds and the measuring tools refuse (#2872).
import './tooling-guards.test.mjs'
const { coreRerunPassed, coreTimingFailures, here } = kit

// Reuse compiled modules across the real CLI invocations in this file.
const compileCache = mkdtempSync(join(tmpdir(), 'runners-cache-'))
after(() => rmSync(compileCache, { recursive: true, force: true }))

const runNode = (script, args, extraEnv = {}) => new Promise((resolve, reject) => {
  execFile(process.execPath, [script, ...args], {
    cwd: here,
    env: { ...process.env, NODE_COMPILE_CACHE: compileCache, ...extraEnv },
    timeout: 30_000,
  }, (error, stdout, stderr) => {
    if (error && !Number.isInteger(error.code)) reject(error)
    else resolve({ status: error?.code ?? 0, stdout, stderr })
  })
})

test('the paged sector browser route serves importable JavaScript', async () => {
  let handler
  await servePagedSectors({ route(pattern, handle) {
    assert.equal(pattern, '**/paged-sectors.js')
    handler = handle
  } })
  const response = await handler({ fulfill: (options) => options })
  assert.equal(response.contentType, 'text/javascript')
  assert.equal(response.headers['Cross-Origin-Resource-Policy'], 'same-origin')
  const url = `data:text/javascript;base64,${Buffer.from(response.body).toString('base64')}`
  const { pagedSectors } = await import(url)
  assert.equal(typeof pagedSectors, 'function')
})

// Each CLI has its own process and scratch space. Keep the timer and global mocks below serial.
suite('runner CLIs', { concurrency: 4 }, () => {
  test('all.mjs rejects unknown --only names and empty --only with exit 2', async () => {
    for (const args of [
      ['--only', 'blsat'],
      ['--only', 'types,blsat'],
      ['--only=blsat'],
      ['--only'],
      ['--only='],
      ['--only', '--list'],
    ]) {
      const r = await runNode('test/all.mjs', args)
      assert.equal(r.status, 2, `expected exit 2 for ${args.join(' ')}, got ${r.status}\n${r.stdout}\n${r.stderr}`)
      assert.match(r.stderr, /unknown check|--only requires/i)
    }
  })

  test('all.mjs supports --only=value with --list without launching Chrome', async () => {
    const r = await runNode('test/all.mjs', ['--only=types,runners', '--list'])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), 'all 2: types, runners')
  })

  test('all.mjs rejects unknown flags (such as --chnaged) with exit 2 and supports --help', async () => {
    const bad = await runNode('test/all.mjs', ['--only', 'types', '--chnaged', '--list'])
    assert.equal(bad.status, 2, `expected exit 2 on unknown flag, got ${bad.status}\n${bad.stdout}\n${bad.stderr}`)
    assert.match(bad.stderr, /unknown option: --chnaged/)

    const help = await runNode('test/all.mjs', ['--help'])
    assert.equal(help.status, 0, help.stdout + help.stderr)
    assert.match(help.stdout, /Usage:/)
    for (const flags of ['--list --verbose', '--no-draw --list', '--ci --list']) assert.ok(help.stdout.includes(flags), flags)
  })

  test('all.mjs exits non-zero when --changed selects 0 checks, and --list still exits 0', async () => {
    const list = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: 'README.md' })
    assert.equal(list.status, 0, list.stdout + list.stderr)
    assert.match(list.stdout, /\bnothing\b/)

    const run = await runNode('test/all.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'README.md' })
    assert.equal(run.status, 1, `expected exit 1 on empty run, got ${run.status}\n${run.stdout}\n${run.stderr}`)
    assert.match(run.stderr, /nothing to run/i)
  })

  test('all.mjs --changed picks up formerly orphaned suites and flags standalone checks', async () => {
    for (const name of ['server-security', 'feedback-anomalies', 'network-opt', 'ragdoll-live', 'almanac']) {
      const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: `engine/test/${name}.mjs` })
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.ok(r.stdout.includes(name), `expected ${name} in:\n${r.stdout}`)
    }

    const standalone = await runNode('test/all.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'engine/test/player.mjs' })
    assert.equal(standalone.status, 1, `expected exit 1 when only standalone check changed\n${standalone.stdout}\n${standalone.stderr}`)
    assert.match(standalone.stdout, /node engine\/test\/player\.mjs/)
  })

  test('all.mjs --changed keeps a Perf Lab change to the Perf Lab checks (#2862)', async () => {
    const listed = async (file) => {
      const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return r.stdout.trim().split('\n').at(-1).split(', ').sort()
    }
    const lab = (...names) => ['types', ...names.map((n) => 'perf-' + n)].sort()
    assert.deepEqual(await listed('engine/perf/ab-lib.mjs'), lab(
      'ab', 'audio-unit', 'autopsy', 'ceilings-unit', 'damage-unit', 'frame-unit', 'isa-unit', 'mcp', 'mem-unit', 'readiness-unit', 'sim-gate-unit', 'sim-lab-unit', 'tape',
      'timeline-unit', 'gpu-counters-unit', 'look-dev-unit', 'shader-audit-unit', 'mobile-telemetry-unit', 'shader-lint-unit', 'roofline-unit', 'shader-qa-unit',
      'shader-hotswap-unit', 'sass-analyze-unit', 'frame-debug-unit', 'liveness-unit'))
    assert.deepEqual(await listed('engine/studio/perf.ts'), ['perf-mcp', 'types'])
    // A tool the others do not read runs its own check and the one of the command line (#2883).
    for (const tool of ['timeline', 'gpu-counters', 'mobile-telemetry', 'shader-audit', 'shader-lint', 'roofline', 'shader-qa']) {
      const gate = ['shader-lint', 'shader-audit'].includes(tool) ? [tool] : []
      assert.deepEqual(await listed(`engine/perf/${tool}.ts`), lab(tool + '-unit', 'ceilings-unit', ...gate), tool)
    }
    assert.deepEqual(await listed('engine/perf/look-dev.ts'), lab('look-dev-unit', 'shader-qa-unit', 'ceilings-unit'))
    assert.deepEqual(await listed('engine/perf/frame-debug.ts'), lab('frame-debug-unit', 'frame-unit'))
    assert.deepEqual(await listed('engine/perf/sass-analyze.ts'), lab('sass-analyze-unit', 'isa-unit', 'shader-audit-unit', 'shader-lint-unit', 'mcp'))
    assert.deepEqual(await listed('engine/perf/spirv-liveness.ts'), lab('liveness-unit', 'ceilings-unit'))
    assert.deepEqual(await listed('engine/perf/spirv-liveness.test.ts'), lab('liveness-unit'))
    assert.deepEqual(await listed('engine/perf/shader-qa.test.ts'), lab('shader-qa-unit'))
    // mobile-telemetry.ts imports it. The other scripts still select nothing.
    assert.deepEqual(await listed('scripts/report-triage.ts'), lab('mobile-telemetry-unit'))
    assert.deepEqual([...covering(['scripts/docs.ts']).names], [])
    for (const file of ['engine/page/shader-hotswap.ts', 'engine/page/shader-hotswap-classify.ts', 'engine/serve/shader-hotswap.ts']) {
      const gates = file.startsWith('engine/page/') ? ['shader-audit', 'shader-lint'] : []
      assert.deepEqual(await listed(file), [...lab('shader-hotswap-unit', ...gates), 'studio'].sort(), file)
    }
  })

  test('--changed adds the offline shader and simulation gates to the checks for their inputs (#2883)', async () => {
    const shaders = ['perf-shader-audit', 'perf-shader-lint']
    const sim = ['perf-sim-gate']
    for (const [files, expected] of [
      [['engine/page/taa.ts', 'engine/shader/compile.ts', 'kits/weather/rain.vxshader', 'engine/perf/shader-isa.mjs', 'kits/weather/example.wgsl'], shaders],
      [['engine/core/src/bodies/mod.rs', 'engine/core/src/bodies/sim_scenarios.rs', 'engine/core/src/bin/sim_lab.rs', 'engine/perf/sim-gate.ts'], sim],
      [['README.md', 'engine/perf/ab-lib.mjs'], []],
    ]) {
      for (const file of files) {
        const r = await runNode('test/all.mjs', ['--changed', '--only', [...shaders, ...sim].join(','), '--no-draw', '--list'], { ENGINE_CHANGED_FILES: file })
        assert.equal(r.status, 0, r.stdout + r.stderr)
        const last = r.stdout.trim().split('\n').at(-1)
        const listed = last === 'nothing' ? [] : last.split(', ')
        assert.deepEqual(listed.sort(), expected, file)
      }
    }
  })

  test('every Perf Lab test file is a check of all.mjs that needs no GPU and no core (#2883)', () => {
    const src = withoutComments(readFileSync(join(here, 'test/all.mjs'), 'utf8')), { perf } = scanRunner(src)
    const files = readdirSync(join(here, 'perf')).filter((f) => /\.test\.(mjs|ts)$/.test(f))
    assert.ok(files.length >= 24)
    for (const f of files) {
      assert.ok(perf.has(`perf/${f}`), `engine/perf/${f} has no check in test/all.mjs`)
      const line = src.split('\n').find((l) => l.includes(`'perf/${f}'`) || l.includes(`"perf/${f}"`))
      assert.match(line, /^  \[['"]perf-[\w-]+['"], ['"]node['"], \[['"]perf\/[^\]]+\], false\b/, `${f} must be a check that does not draw`)
      // Only the tape's own check replays the core.
      if (f !== 'tape.test.mjs') assert.match(line, /noCore: true/, f)
      if (f.endsWith('.ts')) assert.match(line, /['"]--unit['"]/, f)
    }
    for (const path of perf) assert.ok(existsSync(join(here, path)), `test/all.mjs runs engine/${path}, which does not exist`)
  })

  test('all.mjs validates --timeout and kills a hanging check after --timeout seconds', async () => {
    for (const bad of [['--timeout', '0'], ['--timeout', 'abc'], ['--timeout']]) {
      const r = await runNode('test/all.mjs', [...bad, '--list'])
      assert.equal(r.status, 2, `expected exit 2 for ${bad.join(' ')}, got ${r.status}`)
      assert.match(r.stderr, /--timeout/i)
    }

    const bin = mkdtempSync(join(tmpdir(), 'all-timeout-'))
    try {
      const shim = join(bin, 'cargo')
      writeFileSync(shim, '#!/bin/sh\nexec sleep 30\n')
      chmodSync(shim, 0o755)
      const began = Date.now()
      const r = await runNode('test/all.mjs', ['--only', 'core', '--timeout', '1'], { PATH: `${bin}:${process.env.PATH ?? ''}` })
      const elapsed = (Date.now() - began) / 1000
      assert.equal(r.status, 1, `expected exit 1 on timeout\n${r.stdout}\n${r.stderr}`)
      assert.match(r.stdout, /timed out after 1 s/i)
      assert.ok(elapsed < 10, `timed-out check took too long (${elapsed.toFixed(1)} s)`)
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })

  test('sf.mjs opens the supplied absolute build directory before starting the browser', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'sf-absolute-dist-'))
    try {
      mkdirSync(join(dist, 'sf'))
      writeFileSync(join(dist, 'sf', 'current.json'), 'absolute-build-probe')
      const result = await runNode('test/sf.mjs', ['--no-build', '--dist', dist, '--shots', dist])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /absolute-build-probe/)
      const look = await runNode('test/sf-look.mjs', ['--no-build', '--dist', dist, '--shots', dist, '--only', 'look'])
      assert.equal(look.status, 1)
      assert.equal(look.stderr.trim(), `No SF build at ${dist}. Build it first or omit --no-build.`)
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  })

  for (const runner of ['sf', 'sf-look', 'sf-loader']) {
    test(`${runner} preserves existing directories when building to --dist`, async (t) => {
      const dist = mkdtempSync(join(tmpdir(), 'sf-keep-dist-'))
      t.after(() => rmSync(dist, { recursive: true, force: true }))
      const marker = join(dist, 'keep.txt')
      writeFileSync(marker, 'keep the existing output')
      const script = runner === 'sf-loader' ? '../games/voxels-world/test/sf-loader.mjs' : `test/${runner}.mjs`
      const result = await runNode(script, ['--dist', dist, '--shots', dist])
      assert.equal(result.status, 1, `${runner}: ${result.stderr}`)
      assert.ok(result.stderr.includes(`Output already exists at ${dist}`), result.stderr)
      assert.equal(readFileSync(marker, 'utf8'), 'keep the existing output')
    })
  }

  test('a failed SF build can retry the same fresh output directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-retry-dist-'))
    try {
      const dist = join(dir, 'output')
      const missing = join(dir, 'missing-street-manifest.json')
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await runNode('sf/build.ts', ['--out', dist, '--fresh-out', '--street-manifest', missing])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /ENOENT.*missing-street-manifest\.json/)
        assert.equal(existsSync(dist), false)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('interrupting a fresh SF build leaves its output path available for retry', { timeout: 8000, skip: process.platform === 'win32' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-signal-dist-'))
    const out = join(dir, 'output')
    const builder = pathToFileURL(join(here, 'sf/build-output.ts')).href
    const script = `
      import { createFreshSfOutput } from ${JSON.stringify(builder)}
      if (!createFreshSfOutput(process.argv[1])) process.exit(2)
      console.log('ready')
      setInterval(() => {}, 500)
    `
    try {
      for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
        const child = spawn(process.execPath, ['--input-type=module', '--eval', script, out], { stdio: ['ignore', 'pipe', 'inherit'] })
        const stopped = once(child, 'close')
        try {
          const ready = await Promise.race([once(child.stdout, 'data').then(([data]) => data.toString().trim()), stopped])
          assert.equal(ready, 'ready')
          assert.ok(existsSync(out))
          assert.ok(child.kill(signal))
          assert.deepEqual(await stopped, [expected, null])
          assert.equal(existsSync(out), false)
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('standalone SF recovery builds a fresh distribution and reuses one with --no-build', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-recovery-dist-'))
    try {
      const dist = join(dir, 'output'), preload = join(dir, 'preload.mjs')
      writeFileSync(preload, `
        import { createRequire, syncBuiltinESMExports } from 'node:module'
        const { mkdirSync } = createRequire(import.meta.url)('node:fs')
        const child = createRequire(import.meta.url)('node:child_process')
        child.spawnSync = (_bin, args) => {
          console.log(JSON.stringify(args))
          if (args[0] === 'sf/build.ts') mkdirSync(args[2])
          return { status: 0 }
        }
        syncBuiltinESMExports()
      `)
      const args = ['--only', 'sf-recovery', '--dist', dist]
      const env = { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` }
      const run = async (...opts) => {
        const result = await runNode('test/sf-suite.mjs', [...args, ...opts], env)
        assert.equal(result.status, 0, result.stderr)
        return result.stdout.trim().split('\n').map((line) => JSON.parse(line))
      }
      const check = ['../games/voxels-world/test/sf-recovery.mjs', '--dist', dist]
      assert.deepEqual(await run('--no-build'), [check])
      assert.deepEqual(await run(), [['sf/build.ts', '--out', dist, '--fresh-out'], check])
      assert.deepEqual(await run('--no-build'), [check])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('sf-suite.mjs rejects unknown/empty --only, exits non-zero on empty --changed, and picks changed soaks', async () => {
    for (const args of [['--only', 'bogus'], ['--only', 'sf-drive,bogus'], ['--only=bogus'], ['--only']]) {
      const r = await runNode('test/sf-suite.mjs', args)
      assert.equal(r.status, 2, `expected exit 2 for sf-suite ${args.join(' ')}, got ${r.status}`)
      assert.match(r.stderr, /unknown check|--only requires/i)
    }

    const eq = await runNode('test/sf-suite.mjs', ['--only=sf-drive', '--list'])
    assert.equal(eq.status, 0, eq.stdout + eq.stderr)
    assert.equal(eq.stdout.trim(), 'all: sf-drive')

    const empty = await runNode('test/sf-suite.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'README.md' })
    assert.equal(empty.status, 1, `expected exit 1 on empty sf-suite run\n${empty.stdout}\n${empty.stderr}`)
    assert.match(empty.stderr, /nothing to run/i)

    const soaks = [
      ['engine/test/drive-soak.mjs', 'sf-drive'],
      ['engine/test/chaos-soak.mjs', 'sf-chaos'],
      ['engine/test/stress-memory.mjs', 'sf-memory'],
      ['engine/test/scenarios.mjs', 'sf-scenarios'],
      ['engine/test/play-gate.mjs', 'sf-play'],
      ['engine/test/webkit-footprint.mjs', 'sf-webkit'],
    ]
    for (const [file, step] of soaks) {
      const r = await runNode('test/sf-suite.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
      assert.equal(r.status, 0, r.stdout + r.stderr)
      const listed = r.stdout.trim().split('\n').at(-1).split(',').map((s) => s.trim())
      assert.ok(listed.includes(step), `expected ${file} to include ${step}, got ${listed.join(', ')}\n${r.stdout}`)
    }
  })
})

test('a check renamed to TypeScript is still found, mapped and listed as it was (#2877)', async () => {
  for (const f of ['falls.ts', 'unit/a.ts', 'feature-cuts/compatibility.test.ts']) assert.ok(isTestScript(f), f)
  for (const f of ['fixtures/a.ts', 'kit.d.ts', 'lib/a.ts']) assert.ok(!isTestScript(f), f)
  for (const file of ['engine/sf/landing.ts', 'engine/test/falls.mjs', 'engine/test/player.mjs', 'games/voxels-world/test/unit/play-gate-crash.mjs', 'games/voxels-world/test/lib/garage-city.mjs', 'kits/test/lane-grid.mjs', 'engine/plugins.ts']) {
    assert.deepEqual([...covering([file.replace(/mjs$/, 'ts')]).names], [...covering([file]).names], file)
  }
  const player = await runNode('test/all.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'engine/test/player.ts' })
  assert.match(player.stdout, /node engine\/test\/player\.mjs/, 'the script on disk is the one named')
})

/** The folder a script is in, one of TEST_DIRS, from its path as the runners write it. */
const dirOf = (f, path) => (path.startsWith('../') ? path.slice(3) : 'engine/' + path).slice(0, -f.length - 1)

function assertRegistered(files, referenced) {
  const validKinds = new Set(['runner', 'helper', 'sf-closer', 'gpu-standalone', 'tool'])
  const missing = []
  for (const [f, path] of files) {
    if (referenced.has(path)) continue
    // The list's key stays as it was when a script is renamed to TypeScript (#2877).
    const dir = dirOf(f, path), entry = outsideRunner(dir, f) ?? outsideRunner(dir, f.replace(/ts$/, 'mjs'))
    if (!entry || !validKinds.has(entry.kind) || !entry.reason?.trim()) missing.push(path)
  }
  assert.deepEqual(missing, [], [
    'Unregistered test scripts:',
    ...missing.map((path) => '  ' + (path.startsWith('../') ? path.slice(3) : 'engine/' + path)),
    'Register each check in engine/test/all.mjs and map its inputs in engine/test/changed.mjs.',
    'For intentional exceptions, add a kind and reason to OUTSIDE_RUNNERS in engine/test/changed.mjs.',
  ].join('\n'))
}

test('registration errors name each missing file and both places to register a check', () => {
  const files = [['unit/missing.ts', 'test/unit/missing.ts'], ['motion/missing.test.ts', '../kits/test/motion/missing.test.ts']]
  assert.throws(() => assertRegistered(files, new Set()), (error) => {
    for (const text of ['engine/test/unit/missing.ts', 'kits/test/motion/missing.test.ts',
      'engine/test/all.mjs', 'engine/test/changed.mjs', 'OUTSIDE_RUNNERS']) assert.ok(error.message.includes(text), text)
    return true
  })
})

test('every engine/test/ script and kit or game test, including nested units, has a runner or a reason', () => {
  const workflow = readFileSync(join(here, '../.github/workflows/check.yml'), 'utf8')
  for (const [, path] of workflow.matchAll(/- run: node ((?:\.\.\/(?:kits|games\/voxels-world)\/)?test\/[\w./-]+\.(?:mjs|ts))\b/g)) {
    assert.ok(existsSync(join(here, path)), `CI runs missing engine check ${path}`)
  }
  const files = ['test', '../kits/test', '../games/voxels-world/test'].flatMap((dir) =>
    readdirSync(join(here, dir), { recursive: true })
      // Nested libraries, fixtures and bench inputs are not standalone checks.
      .filter((f) => isTestScript(f))
      .map((f) => [f, dir + '/' + f]))
  const { tests: referenced } = registeredScripts()

  assertRegistered(files, referenced)
  const gone = [...referenced].filter((path) => !existsSync(join(here, path)))
  assert.deepEqual(gone, [], `runners name test scripts that do not exist: ${gone.join(', ')}`)

  const stale = Object.entries(OUTSIDE_RUNNERS).filter(([f, { dir = 'engine/test' }]) => !files.some(([name, path]) =>
    dirOf(name, path) === dir && (name === f || name.replace(/ts$/, 'mjs') === f) && !referenced.has(path))).map(([f]) => f)
  assert.deepEqual(stale, [], `stale or duplicate entries in OUTSIDE_RUNNERS: ${stale.join(', ')}`)
})

test('both powered strike suites and the SF bridge select the combined check', () => {
  for (const file of [
    'kits/test/motion/powered-strike.test.ts',
    'games/voxels-world/test/powered-strike.test.ts',
    'games/voxels-world/places/sf/main/local-strike.ts',
    'games/voxels-world/places/sf/main/physics-bridge.ts',
  ]) assert.ok(covering([file]).names.has('powered-strike'), file)
})

test('the shared garage city loader runs the checks for the buildings it opens', () => {
  const { names } = covering(['games/voxels-world/test/lib/garage-city.mjs'])
  for (const name of ['house-rooms', 'garages', 'heist', 'walkin-offframe', 'ffi-abi']) assert.ok(names.has(name), name)
  assert.ok(!names.has(EVERY))
})

test('sculpted car runtime modules select the same checks as the entry point', () => {
  const base = 'engine/page/sculpted-car-runtime'
  const { names } = covering([base + '.ts'])
  assert.ok(names.has('sculpted-car-integration') && !names.has(EVERY))
  assert.deepEqual(covering([base + '/poses.ts']).names, names)
})

test('lighting edits select the CPU regression and leave Phase 6 GPU available by name', async () => {
  for (const file of ['restir', 'restir-lights', 'restir-wgsl', 'restir-spatial-wgsl', 'march/draw-lighting', 'phase6-gi']) {
    const { names } = covering(['engine/page/' + file + '.ts'])
    assert.ok(names.has('phase6-restir-march'), file)
    assert.ok(!names.has('phase6-gi-rays-gpu') && !names.has(EVERY), file)
    assert.ok(names.has('restir-reprojection') && names.has('wgsl-dawn-check'), file)
  }
  const gpu = await runNode('test/all.mjs', ['--only', 'phase6-gi-rays-gpu', '--list'])
  assert.equal(gpu.status, 0, gpu.stderr)
  assert.equal(gpu.stdout.trim(), 'all 1: phase6-gi-rays-gpu')
})

test('whatever puts a thing in the city at a height of its own asks what stands under it (#2580)', () => {
  const sf = 'games/voxels-world/places/sf/'
  for (const file of [sf + 'placed-things.ts', sf + 'ad-boards/placed.ts', sf + 'ad-boards/board.ts', sf + 'flight/pads.ts', 'engine/page/boards.ts', 'engine/page/eggs-things.ts',
    'engine/sf/boards.ts', 'engine/sf/boards.json', 'engine/sf/build.ts', 'engine/sf/placed-things.ts', 'games/voxels-world/test/sf-placed-things.mjs']) {
    const { names } = covering([file])
    assert.ok(names.has('sf-placed-things') || names.has(EVERY), file)
  }
  // A thing's own module is any module of the page: it keeps every check.
  assert.ok(covering(['engine/page/eggs-things.ts']).names.has(EVERY))
  for (const file of ['engine/sf/build.ts', 'engine/sf/placed-things.ts', 'engine/test/placed-things.mjs']) assert.ok(covering([file]).names.has('placed-things'), file)
})

test('nested test edits select just their registered check', async () => {
  for (const [file, check] of [
    ['unit/1875-phase6-restir-march.test.mjs', 'phase6-restir-march'],
    ['unit/play-gate-crash.mjs', 'play-gate-crash'],
    ['feature-cuts/compatibility.test.mjs', 'feature-cuts-compatibility'],
  ]) {
    const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: 'games/voxels-world/test/' + file })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim().split('\n').at(-1), check, file)
  }
})

test('shader selections and recorded replies trigger both offline and GPU replay', () => {
  for (const path of ['engine/shader/selection.ts', 'engine/test/fixtures/shader/replacements.json']) {
    const { names } = covering([path])
    assert.ok(names.has('shader-authoring'), path)
    assert.ok(names.has('shader-trials'), path)
  }
})

test('compiler edits select GPU replay of authoring trials', () => {
  assert.ok(covering(['engine/shader/compile.ts']).names.has('shader-trials'))
})

test('changed.mjs narrows server/rules/make files and covers car checks on engine/sf/cars.ts', () => {
  const cars = covering(['engine/sf/cars.ts'])
  for (const want of ['sculpt-cars', 'smooth-cars', 'made-cars', 'sf-life', 'street']) {
    assert.ok(cars.names.has(want), `engine/sf/cars.ts should cover ${want}`)
  }

  for (const narrow of ['engine/world.ts', 'engine/serve.ts', 'engine/plugins.ts', 'engine/rules/blows.ts', 'engine/make/rules.ts']) {
    const cov = covering([narrow])
    assert.ok(!cov.names.has(EVERY), `${narrow} should not expand to EVERY`)
    assert.ok(cov.names.size > 0, `${narrow} should select targeted checks`)
  }

  // Helper imports inside engine/test/ propagate regardless of quote style.
  const picked = pick([['sf-drive', 'drive-soak'], ['sf-chaos', 'chaos-soak']], 'origin/main', ['engine/test/phone-memory.mjs'])
  assert.ok(picked.run.includes('sf-drive') && picked.run.includes('sf-chaos'))
})

test('kit.mjs shortens the launch environment under a 120-char TMPDIR without mutating process.env.TMPDIR (#431)', async () => {
  const longTmp = mkdtempSync(join('/tmp', `vw-long-tmp-${'a'.repeat(97)}`))
  assert.equal(Buffer.byteLength(longTmp, 'utf8'), 120)
  try {
    // Keep the real browsers.chrome() path and isolate TMPDIR in a child. Stub the
    // Playwright boundary before calling it, with an unusable executable as a backstop.
    const r = await runNode('--input-type=module', ['-e', `
      import { EventEmitter } from 'node:events'
      import { existsSync } from 'node:fs'
      import { browsers, loadPlaywright } from './test/kit.mjs'
      const before = process.env.TMPDIR
      const { chromium } = await loadPlaywright()
      let dir, exists, unchangedAtLaunch
      chromium.launch = async ({ env }) => {
        dir = env.TMPDIR
        exists = existsSync(dir)
        unchangedAtLaunch = process.env.TMPDIR === before
        const browser = new EventEmitter()
        browser.newPage = async () => ({ goto: async () => {}, evaluate: async (fn, arg) => arg ? 1 : fn(), close: async () => {} })
        browser.close = async () => browser.emit('disconnected')
        return browser
      }
      const browser = await browsers.chrome()
      const page = await browser.newPage()
      const ok = await page.evaluate(() => 2 + 2)
      await browser.close()
      console.log(JSON.stringify({ ok, dir, exists, removed: !existsSync(dir), sameTmp: unchangedAtLaunch && process.env.TMPDIR === before }))
    `], { TMPDIR: longTmp, CHROME_EXECUTABLE_PATH: join(longTmp, 'no-browser') })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
    assert.equal(out.ok, 4)
    assert.equal(out.sameTmp, true)
    assert.ok(out.exists && Buffer.byteLength(out.dir) <= kit.MAX_CHROME_TMPDIR_BYTES)
    assert.ok(out.removed, 'disconnect must remove the private launch directory')

    // Unit check for chromeLaunchEnv: short TMPDIR stays untouched; long TMPDIR gets a short private dir cleaned up.
    assert.equal(typeof kit.chromeLaunchEnv, 'function', 'kit.mjs should export chromeLaunchEnv')
    const shortRes = kit.chromeLaunchEnv({ TMPDIR: '/tmp' })
    assert.equal(shortRes.dir, null)
    const beforeTmp = process.env.TMPDIR
    const longRes = kit.chromeLaunchEnv({ TMPDIR: longTmp })
    try {
      assert.ok(longRes.dir && Buffer.byteLength(longRes.dir, 'utf8') <= kit.MAX_CHROME_TMPDIR_BYTES, `expected short dir <= ${kit.MAX_CHROME_TMPDIR_BYTES} bytes, got ${longRes.dir}`)
      assert.equal(longRes.env.TMPDIR, longRes.dir)
      assert.equal(process.env.TMPDIR, beforeTmp, 'chromeLaunchEnv must not mutate process.env.TMPDIR')
      assert.ok(existsSync(longRes.dir))
    } finally {
      longRes.cleanup()
    }
    assert.ok(!existsSync(longRes.dir), 'cleanup() must remove the temporary Chrome dir')
  } finally {
    rmSync(longTmp, { recursive: true, force: true })
  }
})

test('all.mjs lists drawing and CI modes, flags browser launches and rejects excluded --only names', async () => {
  const noDraw = await runNode('test/all.mjs', ['--no-draw', '--list'])
  assert.equal(noDraw.status, 0, noDraw.stdout + noDraw.stderr)
  const noDrawNames = noDraw.stdout.trim().replace(/^all \d+:\s*/, '').split(',').map((s) => s.trim())
  assert.ok(noDrawNames.includes('core') && noDrawNames.includes('types') && noDrawNames.includes('pwa') && noDrawNames.includes('city-glass'))
  for (const drawing of ['city', 'falls', 'rubble-ground', 'flight']) {
    assert.ok(!noDrawNames.includes(drawing), `--no-draw must exclude drawing check ${drawing}`)
  }

  const ci = await runNode('test/all.mjs', ['--no-draw', '--ci', '--list'])
  assert.equal(ci.status, 0, ci.stdout + ci.stderr)
  const ciNames = ci.stdout.trim().replace(/^all \d+:\s*/, '').split(',').map((s) => s.trim())
  for (const want of ['runners', 'phase6-restir-march', 'play-gate-crash', 'almanac', 'pwa', 'city-glass', 'social-ui', 'traffic-dead-end', 'server-security']) {
    assert.ok(ciNames.includes(want), `--no-draw --ci should include ${want}`)
  }
  for (const skip of ['core', 'types', 'doorsmash-ui', 'hud-ui', 'judged', 'drivable', 'rulewrite']) {
    assert.ok(!ciNames.includes(skip), `--no-draw --ci must exclude ${skip}`)
  }

  const verbose = await runNode('test/all.mjs', ['--list', '--verbose'])
  assert.equal(verbose.status, 0, verbose.stderr)
  const rows = verbose.stdout.trim().split('\n').map((row) => row.split('\t'))
  assert.deepEqual(rows.filter(([, mode]) => mode === 'ci').map(([name]) => name), ciNames)
  assert.deepEqual(rows.filter(([, mode]) => mode !== 'gpu').map(([name]) => name), noDrawNames)
  assert.match(verbose.stdout, /^falls\tgpu$/m)
  assert.match(verbose.stdout, /^types\tno-draw\t/m)
  assert.match(verbose.stdout, /^hud-ui\tno-draw\t.*Chromium/m)
  assert.match(verbose.stdout, /^page-zoom\tci\tlaunches Chromium$/m)
  assert.match(verbose.stdout, /^runners\tci$/m)
  const unsafe = await runNode('test/all.mjs', ['--verbose', '--changed'], { ENGINE_CHANGED_FILES: 'README.md' })
  assert.equal(unsafe.status, 2)
  assert.match(unsafe.stderr, /--verbose requires --list/)

  const badDraw = await runNode('test/all.mjs', ['--no-draw', '--only', 'falls', '--list'])
  assert.equal(badDraw.status, 2, `expected exit 2 when --only names a drawing check with --no-draw\n${badDraw.stdout}\n${badDraw.stderr}`)
  assert.match(badDraw.stderr, /excluded by --no-draw: falls/)

  const badCi = await runNode('test/all.mjs', ['--no-draw', '--ci', '--only', 'doorsmash-ui', '--list'])
  assert.equal(badCi.status, 2, `expected exit 2 when --only names a ciSkip check with --ci\n${badCi.stdout}\n${badCi.stderr}`)
  assert.match(badCi.stderr, /skipped in --ci: doorsmash-ui/)
})

test('coreTimingFailures and coreRerunPassed only accept pure wall-clock timing failures in --lib', () => {
  const timingOut = `
running 566 tests
melee::tests::perf_16_dueling_weapons_one_second --- FAILED
failures:

---- melee::tests::perf_16_dueling_weapons_one_second stdout ----
melee perf: 16 dueling weapons x 120 ticks (240 substeps) = 1.695 ms (661 events)

thread 'melee::tests::perf_16_dueling_weapons_one_second' (123) panicked at src/melee.rs:4288:9:
16 dueling weapons x 120 ticks (240 substeps) took 1.695 ms (budget < 1.5 ms; 661 events)
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace


failures:
    melee::tests::perf_16_dueling_weapons_one_second

test result: FAILED. 541 passed; 1 failed; 24 ignored; 0 measured; 0 filtered out; finished in 30.0s

error: test failed, to rerun pass \`--lib\`
`
  assert.deepEqual(coreTimingFailures(timingOut), ['melee::tests::perf_16_dueling_weapons_one_second'])

  // A non-timing test failing beside a timing test must stay red (return null).
  const mixedOut = timingOut
    .replace('1 failed;', '2 failed;')
    .replace(
      '    melee::tests::perf_16_dueling_weapons_one_second',
      '    bodies::tests::some_logic_test\n    melee::tests::perf_16_dueling_weapons_one_second',
    )
  assert.equal(coreTimingFailures(mixedOut), null)

  // A timing test failing a logic assertion (even after printing ms earlier in stdout) must return null.
  const logicPanicInTimingTest = `
running 566 tests
failures:

---- nav::tests::rvo2_200_agent_antipodal_crossing_and_narrow_doorway stdout ----
RVO2 200-agent antipodal crossing: mean step=0.514 ms, arrived=10/200

thread 'nav::tests::rvo2_200_agent_antipodal_crossing_and_narrow_doorway' (456) panicked at src/nav/mod.rs:691:9:
expected >= 180/200 agents to cross antipodal ring without deadlock (got 10)


failures:
    nav::tests::rvo2_200_agent_antipodal_crossing_and_narrow_doorway

test result: FAILED. 541 passed; 1 failed; 24 ignored; 0 measured; 0 filtered out; finished in 30.0s

error: test failed, to rerun pass \`--lib\`
`
  assert.equal(coreTimingFailures(logicPanicInTimingTest), null)

  // Integration test failure or count mismatch must return null.
  assert.equal(coreTimingFailures(timingOut.replace('`--lib`', '`--test probe_shift`')), null)
  assert.equal(coreTimingFailures(timingOut.replace('1 failed;', '2 failed;')), null)

  assert.equal(coreRerunPassed('test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 565 filtered out; finished in 0.1s\n', 1), true)
  assert.equal(coreRerunPassed('test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 566 filtered out; finished in 0.0s\n', 1), false)
  assert.equal(coreRerunPassed('test result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 564 filtered out; finished in 0.1s\n', 1), false)
})

test('all.mjs --only core reruns timing-only --lib failures once alone, runs integration/doc targets, and keeps real failures red', async () => {
  const withFakeCargo = async (scriptBody) => {
    const bin = mkdtempSync(join(tmpdir(), 'all-core-shim-'))
    const logFile = join(bin, 'calls.log')
    try {
      const shim = join(bin, 'cargo')
      writeFileSync(shim, `#!/bin/sh\necho "$*" >> "${logFile}"\n${scriptBody}\n`)
      chmodSync(shim, 0o755)
      const r = await runNode('test/all.mjs', ['--only', 'core'], { PATH: `${bin}:${process.env.PATH ?? ''}` })
      const calls = readFileSync(logFile, 'utf8').trim().split('\n')
      return { r, calls }
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  }

  const timingFailBlock = `cat <<'EOF'
running 566 tests
failures:

---- melee::tests::perf_16_dueling_weapons_one_second stdout ----
melee perf: 16 dueling weapons x 120 ticks (240 substeps) = 1.620 ms (661 events)

thread 'melee::tests::perf_16_dueling_weapons_one_second' (99) panicked at src/melee.rs:4288:9:
16 dueling weapons x 120 ticks (240 substeps) took 1.620 ms (budget < 1.5 ms; 661 events)


failures:
    melee::tests::perf_16_dueling_weapons_one_second

test result: FAILED. 541 passed; 1 failed; 24 ignored; 0 measured; 0 filtered out; finished in 1.0s

error: test failed, to rerun pass '--lib'
EOF
exit 101`

  // 1. Timing-only flake passes single-threaded rerun + integration + doc -> exits 0 and reports flake.
  {
    const { r, calls } = await withFakeCargo(`
case "$*" in
  *"--test-threads=1"*)
    echo "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 565 filtered out; finished in 0.1s"
    exit 0 ;;
  *"--test *"*)
    echo "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.1s"
    exit 0 ;;
  *"--doc"*)
    echo "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.0s"
    exit 0 ;;
  *)
    ${timingFailBlock} ;;
esac`)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /flaked beside others, passed alone: core/)
    assert.equal(calls.length, 4, `expected initial + timing rerun + integration + doc, got:\n${calls.join('\n')}`)
    assert.match(calls[1], /--lib --quiet -- --test-threads=1 --exact melee::tests::perf_16_dueling_weapons_one_second/)
    assert.match(calls[2], /--test \*/)
    assert.match(calls[3], /--doc/)
  }

  // 2. Non-timing test failing beside timing test -> never retried, exits 1.
  {
    const { r, calls } = await withFakeCargo(`
cat <<'EOF'
running 566 tests
failures:

---- melee::tests::perf_16_dueling_weapons_one_second stdout ----
thread 'melee::tests::perf_16_dueling_weapons_one_second' (99) panicked at src/melee.rs:4288:9:
16 dueling weapons x 120 ticks (240 substeps) took 1.620 ms (budget < 1.5 ms; 661 events)

---- bodies::tests::broken_physics stdout ----
thread 'bodies::tests::broken_physics' (100) panicked at src/bodies.rs:10:5:
assertion failed: left == right


failures:
    bodies::tests::broken_physics
    melee::tests::perf_16_dueling_weapons_one_second

test result: FAILED. 540 passed; 2 failed; 24 ignored; 0 measured; 0 filtered out; finished in 1.0s

error: test failed, to rerun pass '--lib'
EOF
exit 101`)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.equal(calls.length, 1, `mixed failure must never trigger a rerun, got:\n${calls.join('\n')}`)
  }

  // 3. Integration test failing after timing rerun passes -> stays red (exits 1).
  {
    const { r, calls } = await withFakeCargo(`
case "$*" in
  *"--test-threads=1"*)
    echo "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 565 filtered out; finished in 0.1s"
    exit 0 ;;
  *"--test *"*)
    echo "shifted core unit tests failed"
    exit 101 ;;
  *)
    ${timingFailBlock} ;;
esac`)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.equal(calls.length, 3, `expected initial + timing rerun + failing integration, got:\n${calls.join('\n')}`)
  }

  // 4. Real slowdown: timing rerun also fails -> stays red (exits 1).
  {
    const { r, calls } = await withFakeCargo(`
case "$*" in
  *"--test-threads=1"*)
    ${timingFailBlock} ;;
  *)
    ${timingFailBlock} ;;
esac`)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.equal(calls.length, 2, `expected initial + failed timing rerun only, got:\n${calls.join('\n')}`)
  }
})

test('all.mjs refuses drawing checks in a CPU slot of the heavy queue, before the core or Chrome (#3004)', async () => {
  // No browser to start: were the refusal gone, this fails at once and draws nothing.
  const cpu = { VW_HEAVY_CLASS: 'cpu', CHROME_EXECUTABLE_PATH: '/nonexistent/chrome' }, took = []
  const refused = async (args) => {
    const began = performance.now()
    const r = await runNode('test/all.mjs', args, cpu)
    took.push(performance.now() - began)
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.doesNotMatch(r.stdout, /^(core:|ok |FAILED)/m, 'nothing was built or run')
    for (const fix of ['--no-draw', 'heavy.ts gpu']) assert.ok(r.stderr.includes(fix), r.stderr)
    return r.stderr
  }
  assert.match(await refused(['--only', 'far-jitter']), /1 drawing check selected .*: far-jitter$/m)
  assert.match(await refused(['--only', 'film-lens,far-jitter']), /1 drawing check selected .*: far-jitter$/m)

  const listed = await runNode('test/all.mjs', ['--list', '--verbose'], cpu)
  assert.equal(listed.status, 0, listed.stderr)
  const draws = listed.stdout.trim().split('\n').map((row) => row.split('\t')).filter(([, mode]) => mode === 'gpu').map(([name]) => name)
  assert.ok(draws.length > 8)
  const all = await refused([])
  assert.ok(all.includes(`: ${draws.slice(0, 8).join(', ')}, +${draws.length - 8} more\n`), all)
  assert.ok(!all.includes(draws[8] + ','), all)
  const eight = await refused(['--only', draws.slice(0, 8).join(',')])
  assert.ok(eight.includes(`: ${draws.slice(0, 8).join(', ')}\n`), eight)
  // The quickest of them: a busy machine can hold up any one.
  assert.ok(Math.min(...took) < 2000, `refused in ${took.map(Math.round).join(', ')} ms`)

  const list = await runNode('test/all.mjs', ['--only', 'far-jitter', '--list'], cpu)
  assert.equal(list.status, 0, list.stderr)
  assert.equal(list.stdout.trim(), 'all 1: far-jitter')
  for (const args of [['--only', 'film-lens'], ['--only', 'film-lens', '--no-draw']]) {
    const r = await runNode('test/all.mjs', args, cpu)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^ok +film-lens/m)
  }
})

test('all.mjs --changed --no-draw and --changed --ci report excluded checks', async () => {
  const r = await runNode('test/all.mjs', ['--changed', '--no-draw', '--list'], { ENGINE_CHANGED_FILES: 'engine/test/falls.mjs' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /--no-draw: skipped 1 drawing check: falls/)
  assert.match(r.stdout, /\bnothing\b/)

  const rCi = await runNode('test/all.mjs', ['--changed', '--no-draw', '--ci', '--list'], { ENGINE_CHANGED_FILES: 'games/voxels-world/test/doorsmash-ui.mjs' })
  assert.equal(rCi.status, 0, rCi.stdout + rCi.stderr)
  assert.match(rCi.stdout, /--ci: skipped 1 check: doorsmash-ui/)
  assert.match(rCi.stdout, /\bnothing\b/)
})

/** A browser whose pages answer `requestAdapter` with null `nulls` times, then with a card: what NVIDIA's driver does once. */
function fakeBrowser(nulls, log = []) {
  let asked = 0
  return {
    log,
    newPage: async () => ({
      goto: async (url) => { log.push(`goto ${new URL(url).hostname}`) },
      // The real page runs the function in the browser; here it runs against a stand-in for `navigator`.
      evaluate: async (fn, arg) => {
        const had = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { gpu: { requestAdapter: async () => (asked++ < nulls ? null : {}) } } })
        try { return await fn(arg) } finally { if (had) Object.defineProperty(globalThis, 'navigator', had); else delete globalThis.navigator }
      },
      close: async () => { log.push('closed') },
    }),
  }
}

test('kit.mjs warmAdapter asks again after a first null adapter, on a secure page, and closes its page (#1867)', async () => {
  const { warmAdapter } = await import('./kit.mjs')
  const first = fakeBrowser(1)
  assert.equal(await warmAdapter(first, { pause: 1 }), 2, 'given at the second try, as on the RTX 4090')
  assert.deepEqual(first.log, ['goto 127.0.0.1', 'closed'])
  assert.equal(await warmAdapter(fakeBrowser(0), { pause: 1 }), 1, 'given at once elsewhere')
  const never = fakeBrowser(Infinity)
  assert.equal(await warmAdapter(never, { tries: 3, pause: 1 }), 0, 'never given: says 0 and leaves it to the check')
  assert.deepEqual(never.log, ['goto 127.0.0.1', 'closed'])
  assert.equal(await warmAdapter({ newPage: async () => { throw new Error('browser gone') } }), 0, 'never throws')
})

test('kit.mjs Linux Vulkan flags omit --disable-vulkan-surface so canvas readback and screenshots work (#319)', async () => {
  const kit = await import('./kit.mjs')
  assert.ok(!kit.CHROME.args.includes('--disable-vulkan-surface'), `CHROME.args must not disable Vulkan surface: ${kit.CHROME.args.join(' ')}`)
  assert.ok(!kit.REALM_CHROME.args.includes('--disable-vulkan-surface'), `REALM_CHROME.args must not disable Vulkan surface: ${kit.REALM_CHROME.args.join(' ')}`)
  if (process.platform === 'linux') {
    for (const flag of ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan']) {
      assert.ok(kit.CHROME.args.includes(flag), `Linux CHROME.args must include ${flag}`)
    }
  }
})

test('all.mjs passes a shortened TMPDIR to child checks and cleans it up on exit, and drive-smooth uses launchChrome (#431)', async () => {
  const longTmp = mkdtempSync(join('/tmp', `vw-all-long-tmp-${'x'.repeat(93)}`))
  assert.equal(Buffer.byteLength(longTmp, 'utf8'), 120)
  const bin = mkdtempSync(join(tmpdir(), 'all-tmpdir-shim-'))
  const outFile = join(bin, 'child-tmpdir.txt')
  try {
    const shim = join(bin, 'cargo') // what the `core` check runs
    writeFileSync(shim, `#!/bin/sh\nprintf '%s' "$TMPDIR" > "${outFile}"\nexit 0\n`)
    chmodSync(shim, 0o755)
    const r = await runNode('test/all.mjs', ['--only', 'core'], {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      TMPDIR: longTmp,
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const childTmp = readFileSync(outFile, 'utf8').trim()
    assert.notEqual(childTmp, longTmp, 'all.mjs must shorten an overly long TMPDIR for spawned checks')
    assert.ok(
      Buffer.byteLength(childTmp, 'utf8') <= kit.MAX_CHROME_TMPDIR_BYTES,
      `expected child TMPDIR <= ${kit.MAX_CHROME_TMPDIR_BYTES} bytes, got ${childTmp} (${Buffer.byteLength(childTmp, 'utf8')} bytes)`,
    )
    assert.match(childTmp, /vw-chrome-/, `expected vw-chrome-* temp dir, got ${childTmp}`)
    assert.ok(!existsSync(childTmp), `all.mjs must clean up ${childTmp} before exiting`)
  } finally {
    rmSync(longTmp, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  }

  const driveSmoothSrc = readFileSync(join(here, 'test', 'drive-smooth.mjs'), 'utf8')
  assert.match(driveSmoothSrc, /\blaunchChrome\s*\(/, 'drive-smooth.mjs must launch Chromium via kit.mjs launchChrome')
  assert.doesNotMatch(driveSmoothSrc, /\bchromium\.launch\s*\(/, 'drive-smooth.mjs must not bypass launchChrome with chromium.launch')
})

test('CORE_TIMING_TESTS covers newly added wall-clock tests and excludes warm-sector regression (#431)', () => {
  const expected = [
    'bodies::living::handling_307_tests::box18_edited_sectors_phone_tier_no_kept_thrash',
    'bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles',
    'bodies::tests::clocks::blast_release_slices_fresh_sectors_without_stall_and_finishes_within_200ms',
    'bodies::tests::resting::buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms',
    'bodies::tests::streaming::sf_like_bay_barrage_profile_and_worst_step',
    'water::tests::a_tank_with_a_hole_in_it_empties_over_the_yard',
  ]
  for (const name of expected) {
    assert.ok(kit.CORE_TIMING_TESTS.has(name), `expected ${name} in CORE_TIMING_TESTS`)
  }
  assert.ok(
    !kit.CORE_TIMING_TESTS.has('tests::world_warm_sector_keeps_a_sector_and_hits_it_again'),
    'warm-sector regression test must NOT be in CORE_TIMING_TESTS',
  )

  const twoTimingOut = `
running 665 tests
failures:

---- bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles stdout ----
thread 'bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles' (12) panicked at src/bodies/sleeping.rs:1547:9:
18 mid-air crates took 2.410 ms (expected < 2 ms)
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace

---- bodies::tests::resting::buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms stdout ----
buried 4096-cell lay_spilt (dense): 6.14 ms
thread 'bodies::tests::resting::buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms' (34) panicked at src/bodies/tests/resting.rs:1063:9:
buried 4096-cell lay_spilt (dense) took 6.14 ms (budget < 5 ms)


failures:
    bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles
    bodies::tests::resting::buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms

test result: FAILED. 663 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 12.0s

error: test failed, to rerun pass \`--lib\`
`
  assert.deepEqual(coreTimingFailures(twoTimingOut), [
    'bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles',
    'bodies::tests::resting::buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms',
  ])

  // Logic failure in detector_scales_linearly must NOT be treated as a timing flake.
  const detectorLogicOut = `
running 665 tests
failures:

---- bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles stdout ----
18 mid-air crates (3x3x2): hanging=18, 0.4100 ms
thread 'bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles' (12) panicked at src/bodies/sleeping.rs:1570:9:
assertion \`left == right\` failed: door + 12 crates on hinged door must be 0 hanging, 13 unjudged
  left: (1, 12)
 right: (0, 13)


failures:
    bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles

test result: FAILED. 664 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 12.0s

error: test failed, to rerun pass \`--lib\`
`
  assert.equal(coreTimingFailures(detectorLogicOut), null)

  // Warm-sector regression must NOT be treated as a timing flake.
  const warmOut = `
running 665 tests
failures:

---- tests::world_warm_sector_keeps_a_sector_and_hits_it_again stdout ----
thread 'tests::world_warm_sector_keeps_a_sector_and_hits_it_again' (55) panicked at src/lib.rs:4079:9:
a kept sector is a hit: 1.5ms again against 1.2ms the first time


failures:
    tests::world_warm_sector_keeps_a_sector_and_hits_it_again

test result: FAILED. 664 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 12.0s

error: test failed, to rerun pass \`--lib\`
`
  assert.equal(coreTimingFailures(warmOut), null)
})

test('a mesh car registry change runs every gate test that reads it (#798 changed the patrol wheel; only gates-geometry-2 pinned it)', () => {
  for (const file of ['engine/sf/hero-vehicles.ts']) {
    const { names } = covering([file])
    for (const check of ['gates-geometry', 'gates-geometry-2', 'gates-lights', 'gates-oracle']) assert.ok(names.has(check), `${file} runs ${check}`)
  }
  for (const check of ['gates-geometry', 'gates-geometry-2', 'gates-lights']) assert.ok(covering(['engine/sf/gates/tyres.ts']).names.has(check))
})

/**
 * A hub over a mock page, turn and clock. `acquire(n, grant, options)` stands in for the n-th wait for a turn,
 * `evaluate(kind, run)` for the page's `pause` and `unpause` evaluations, `reply(command)` for the page's answers.
 */
const makeMockSessionHarness = ({ pauseable = true, turnDelayMs = 0, initiallyPaused = false, idleMs = 0, resumeWaitMs, acquire, evaluate, reply, launching } = {}) => {
  let clock = 10_000
  let turnsHeld = 0
  let turnsAcquired = 0
  let turnCalls = 0
  let browser = null
  const commands = []
  const events = []
  const engine = { resting: initiallyPaused, frames: 100, pause(on) { this.resting = Boolean(on) } }
  const advanceFrame = () => { if (!engine.resting) engine.frames++ }
  const hubRef = { current: null }

  const loadRuntime = async () => ({
    CHROME: {},
    acquireGpuTurn: async (options) => {
      const grant = () => {
        turnsHeld++
        turnsAcquired++
        let released = false
        return () => { if (!released) { released = true; turnsHeld-- } }
      }
      turnCalls++
      if (acquire) return acquire(turnCalls, grant, options)
      if (turnDelayMs > 0) {
        clock += turnDelayMs
        await new Promise((r) => setTimeout(r, 15))
      }
      return grant()
    },
    launchChrome: async () => {
      await launching
      const b = new EventEmitter()
      browser = b
      b.isConnected = () => true
      b.close = async () => { b.closed = true }
      b.process = () => ({ kill() {} })
      b.newContext = async () => ({
        newPage: async () => {
          const p = new EventEmitter()
          p.isClosed = () => false
          p.evaluate = async (fn) => {
            if (!pauseable) return { ok: false, reason: 'no engine on page' }
            const run = async () => {
              globalThis.engine = engine
              try {
                return typeof fn === 'function' ? await fn() : await eval(fn)
              } finally {
                delete globalThis.engine
              }
            }
            const source = String(fn)
            const kind = source.includes('e.pause(true)') ? 'pause' : source.includes('e.pause(false)') ? 'unpause' : 'other'
            return evaluate && kind !== 'other' ? evaluate(kind, run) : run()
          }
          p.goto = async (urlStr) => {
            const sid = new URLSearchParams(new URL(urlStr).hash.slice(1)).get('session')
            const ws = new EventEmitter()
            ws.open = true
            ws.sendJson = (m) => {
              if (m.type === 'command') {
                commands.push(m.op)
                queueMicrotask(() => {
                  ws.emit('message', JSON.stringify({
                    type: 'response',
                    id: m.id,
                    ok: true,
                    result: { paused: engine.resting, frames: engine.frames },
                    ...reply?.(m),
                  }))
                })
              }
            }
            ws.close = () => { ws.open = false; ws.emit('close') }
            hubRef.current.attachSocket(ws, { sessionId: sid, kind: 'headless' })
            ws.emit('message', JSON.stringify({ type: 'register', sessionId: sid, tools: [] }))
          }
          return p
        },
        newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }),
      })
      return b
    },
  })

  const hub = new GameSessionHub({
    bridgeUrl: 'http://127.0.0.1:1',
    secret: 'sec',
    turnIdleMs: 5_000,
    idleMs,
    ...(resumeWaitMs !== undefined ? { resumeWaitMs } : {}),
    now: () => clock,
    loadRuntime,
  })
  hubRef.current = hub
  hub.onEvent((event) => events.push(event.type))
  const mcp = createMcpHandler(hub)
  /** Spawns a session on the mock page and returns its id. */
  const spawn = async () => (await mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })).structuredContent.sessionId
  /** Spawns a session and lets it idle until it has paused and given its turn back. */
  const spawnPaused = async () => {
    const sid = await spawn()
    clock += 6_000
    await hub.checkIdle()
    assert.equal(turnsHeld, 0)
    return sid
  }
  return {
    hub,
    mcp,
    engine,
    commands,
    events,
    spawn,
    spawnPaused,
    getBrowser: () => browser,
    advanceFrame,
    getTurnsHeld: () => turnsHeld,
    getTurnsAcquired: () => turnsAcquired,
    advanceClock: (ms) => { clock += ms },
  }
}

test('GameSessionHub pauses idle headless sessions to release GPU turns and resumes transparently on next MCP call (#1867)', async () => {
  assert.equal(DEFAULT_TURN_IDLE_MS, 90_000)

  // 1. Active session keeps turn; idle session pauses, frees turn, stays paused across game_session_list, and resumes transparently.
  {
    const h = makeMockSessionHarness({ turnDelayMs: 350 })
    const spawned = await h.mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })
    const sid = spawned.structuredContent.sessionId
    assert.equal(h.getTurnsHeld(), 1)

    // Still active before 5000 ms: keeps turn.
    h.advanceClock(3_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 1)
    assert.equal(h.engine.resting, false)

    // A tool call resets the idle timer.
    const activeStatus = await h.mcp.callTool('game_status', { sessionId: sid })
    assert.equal(activeStatus.structuredContent.sessionResumed, undefined)
    h.advanceClock(4_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 1)

    // Past 5000 ms without calls: page pauses and GPU turn is released.
    h.advanceClock(2_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 0)
    assert.equal(h.engine.resting, true)

    // While paused, frame counter does not advance and game_session_list does NOT wake the session.
    const framesWhilePaused = h.engine.frames
    h.advanceFrame()
    h.advanceFrame()
    assert.equal(h.engine.frames, framesWhilePaused)
    const listed = await h.mcp.callTool('game_session_list', {})
    assert.equal(listed.structuredContent.sessions[0].turnPaused, true)
    assert.equal(h.getTurnsHeld(), 0)

    // Next tool call waits for a turn, re-acquires it, unpauses, and reports pause + wait in the tool result.
    h.advanceClock(12_000)
    const resumed = await h.mcp.callTool('game_status', { sessionId: sid })
    assert.equal(h.getTurnsHeld(), 1)
    assert.equal(h.getTurnsAcquired(), 2)
    assert.equal(h.engine.resting, false)
    h.advanceFrame()
    assert.ok(h.engine.frames > framesWhilePaused)
    assert.equal(resumed.structuredContent.paused, false)
    assert.equal(resumed.structuredContent.sessionResumed?.wasPaused, true)
    assert.equal(resumed.structuredContent.sessionResumed?.turnWaitMs, 350)
    assert.ok(resumed.structuredContent.sessionResumed?.pausedMs >= 12_000)
    assert.match(resumed.content[0].text, /paused while idle/i)

    // Pause again, then close: closing a paused session must NOT re-acquire a GPU turn.
    h.advanceClock(6_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 0)
    await h.mcp.callTool('game_session_close', { sessionId: sid })
    assert.equal(h.getTurnsHeld(), 0)
    assert.equal(h.getTurnsAcquired(), 2)
    await h.hub.closeAll()
  }

  // 2. Agent-paused session stays paused after idle turn release & resume.
  {
    const h = makeMockSessionHarness({ initiallyPaused: true })
    const spawned = await h.mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })
    const sid = spawned.structuredContent.sessionId
    h.advanceClock(6_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 0)
    const resumed = await h.mcp.callTool('game_status', { sessionId: sid })
    assert.equal(h.getTurnsHeld(), 1)
    assert.equal(h.engine.resting, true)
    assert.equal(resumed.structuredContent.sessionResumed?.wasPaused, true)
    await h.hub.closeAll()
  }

  // 3. Unpausable page falls back to closing the idle session and explains how to spawn again on next call.
  {
    const h = makeMockSessionHarness({ pauseable: false })
    const spawned = await h.mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false })
    const sid = spawned.structuredContent.sessionId
    assert.equal(h.getTurnsHeld(), 1)
    h.advanceClock(6_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 0)
    assert.equal(h.hub.getSession(sid), null)
    const errRes = await h.mcp.callTool('game_status', { sessionId: sid })
    assert.equal(errRes.isError, true)
    assert.match(errRes.content[0].text, /closed while idle/i)
    assert.match(errRes.content[0].text, /game_session_spawn/)
    await h.hub.closeAll()
  }
})

// Keep the watchdog on real time even when the test advances the hub's clock.
const realTimeout = setTimeout, cancelTimeout = clearTimeout
const soon = async (promise, ms = 8_000) => {
  let timer = null
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = realTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms) })])
  } finally { cancelTimeout(timer) }
}
const gate = () => {
  let open
  const closed = new Promise((r) => { open = r })
  return { closed, open }
}
// The page runs in this process. Let its promise handlers settle, then advance only the
// setTimeout clock to the real production deadline. The harness owns the session idle clock.
async function atDeadline(t, promise, ms) {
  await nextTask()
  t.mock.timers.tick(ms)
  return soon(promise)
}

test('idle turn review 1: a call that never returns, and a resume, are still hard-closed (#1867)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = makeMockSessionHarness({ idleMs: 20_000 })
  const sid = await h.spawn()
  void h.mcp.callTool('game_eval', { sessionId: sid, expression: 'new Promise(() => {})' })
  await nextTask()
  h.advanceClock(6_000)
  await h.hub.checkIdle()
  assert.equal(h.getTurnsHeld(), 1, 'a running call keeps its turn past the 90 s pause')
  assert.equal(h.engine.resting, false)
  h.advanceClock(15_000)
  await atDeadline(t, h.hub.checkIdle(), 2000)
  assert.equal(h.hub.getSession(sid), null)
  assert.equal(h.getTurnsHeld(), 0)
  await h.hub.closeAll()

  const r = makeMockSessionHarness({ idleMs: 20_000, acquire: (n, grant) => (n === 1 ? grant() : new Promise(() => {})) })
  const waiting = await r.spawnPaused()
  const call = r.mcp.callTool('game_status', { sessionId: waiting })
  await nextTask()
  r.advanceClock(21_000)
  await r.hub.checkIdle()
  assert.equal(r.hub.getSession(waiting), null)
  assert.equal((await soon(call)).isError, true)
  await r.hub.closeAll()
})

test('idle turn review 2: a GPU drain that fails or never ends closes the session (#1867)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const [drain, reason] of [
    [() => Promise.reject(new Error('device lost')), /failed to drain: device lost/],
    [() => new Promise(() => {}), /did not drain within 4 s/],
  ]) {
    const h = makeMockSessionHarness()
    h.engine.gpu = { device: { queue: { onSubmittedWorkDone: drain } } }
    const sid = await h.spawn()
    h.advanceClock(6_000)
    await atDeadline(t, h.hub.checkIdle(), 4000)
    assert.equal(h.hub.getSession(sid), null)
    assert.equal(h.getTurnsHeld(), 0)
    assert.match((await h.mcp.callTool('game_status', { sessionId: sid })).content[0].text, reason)
    await h.hub.closeAll()
  }
})

test('idle turn review 3: a recording session is not paused until recordStop returns or throws (#1867)', async () => {
  for (const stop of [undefined, { ok: false, error: 'no frames' }]) {
    const h = makeMockSessionHarness({ reply: (m) => (m.op === 'recordStop' ? stop : undefined) })
    const sid = await h.spawn()
    await h.mcp.callTool('game_record_start', { sessionId: sid })
    h.advanceClock(95_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 1)
    assert.equal(h.engine.resting, false)
    const stopped = await h.mcp.callTool('game_record_stop', { sessionId: sid })
    assert.equal(Boolean(stopped.isError), Boolean(stop))
    h.advanceClock(6_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
  const h = makeMockSessionHarness({ idleMs: 20_000 })
  const sid = await h.spawn()
  await h.mcp.callTool('game_record_start', { sessionId: sid })
  h.advanceClock(21_000)
  await h.hub.checkIdle()
  assert.equal(h.hub.getSession(sid), null, 'the hard close still applies to a recording')
  await h.hub.closeAll()
})

test('idle turn re-check: a stop that never reached the page leaves the recording exempt, and a session closed while Chrome starts opens no page (#1867)', async (t) => {
  {
    const h = makeMockSessionHarness()
    const sid = await h.spawn()
    await h.mcp.callTool('game_record_start', { sessionId: sid })
    const ws = h.hub.getSession(sid).ws
    ws.open = false
    assert.equal((await h.mcp.callTool('game_record_stop', { sessionId: sid })).isError, true)
    ws.open = true
    h.advanceClock(95_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 1, 'the page still records, so it keeps its turn')
    assert.equal(h.engine.resting, false)
    await h.hub.closeAll()
  }
  {
    const scheduled = t.mock.method(globalThis, 'setTimeout')
    const cancelled = t.mock.method(globalThis, 'clearTimeout')
    const launching = gate()
    const h = makeMockSessionHarness({ idleMs: 20_000, launching: launching.closed })
    const spawning = h.mcp.callTool('game_session_spawn', { url: 'http://127.0.0.1:1/city', waitSettled: false }).then((r) => JSON.stringify(r), (e) => e.message)
    await nextTask()
    assert.equal(h.getTurnsHeld(), 1)
    h.advanceClock(21_000)
    await h.hub.checkIdle()
    assert.equal(h.getTurnsHeld(), 0, 'the hard close gave the turn back')
    launching.open()
    assert.match(await spawning, /closed while Chrome was starting/)
    const registration = scheduled.mock.calls.find(({ arguments: args }) => args[1] === 45_000)
    assert.ok(registration && cancelled.mock.calls.some(({ arguments: args }) => args[0] === registration.result),
      'a failed launch must cancel the Studio Bridge registration timer')
    assert.equal(h.getBrowser().closed, true, 'the late browser is closed')
    assert.equal(h.commands.length, 0)
    assert.equal(h.hub.listSessions().length, 0, 'no page registered a session without a turn')
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
})

test('idle turn review 4: an unpause that is not confirmed closes the session, its turn kept until then (#1867)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // (a) A call arrives while the pause runs and the page does not unpause again.
  {
    const pausing = gate()
    const h = makeMockSessionHarness({
      evaluate: async (kind, run) => {
        if (kind === 'unpause') return false
        const res = await run()
        await pausing.closed
        return res
      },
    })
    const sid = await h.spawn()
    h.advanceClock(6_000)
    const sweep = h.hub.checkIdle()
    await nextTask()
    const call = h.mcp.callTool('game_status', { sessionId: sid })
    pausing.open()
    await sweep
    const res = await soon(call)
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /could not confirm that the page resumed/)
    assert.equal(h.hub.getSession(sid), null)
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
  // (b) On resume the unpause throws after the page unpaused, or never answers.
  for (const answer of [() => Promise.reject(new Error('context destroyed')), () => new Promise(() => {})]) {
    let heldAtClose = null
    const h = makeMockSessionHarness({ evaluate: async (kind, run) => { const res = await run(); return kind === 'unpause' ? answer() : res } })
    const sid = await h.spawnPaused()
    h.getBrowser().close = async () => { heldAtClose = h.getTurnsHeld() }
    const res = await atDeadline(t, h.mcp.callTool('game_status', { sessionId: sid }), 5000)
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /could not confirm that the page resumed/)
    assert.equal(h.hub.getSession(sid), null)
    assert.equal(heldAtClose, 1, 'the page that may be drawing keeps its turn until the browser is gone')
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
})

test('idle turn review 5: death or close while resuming ends in a closed session (#1867)', async () => {
  // (a) The browser dies while the session waits for a turn.
  {
    let h = null
    h = makeMockSessionHarness({ acquire: (n, grant) => { if (n > 1) h.getBrowser().isConnected = () => false; return grant() } })
    const sid = await h.spawnPaused()
    assert.equal((await h.mcp.callTool('game_status', { sessionId: sid })).isError, true)
    assert.equal(h.hub.getSession(sid), null)
    assert.equal(h.getTurnsHeld(), 0)
    assert.ok(h.events.includes('session.deadClosed'))
    await h.hub.closeAll()
  }
  // (b) The session is closed while the unpause runs.
  {
    const unpausing = gate()
    const h = makeMockSessionHarness({ evaluate: async (kind, run) => { const res = await run(); if (kind === 'unpause') await unpausing.closed; return res } })
    const sid = await h.spawnPaused()
    const record = h.hub.getSession(sid)
    const call = h.mcp.callTool('game_status', { sessionId: sid })
    await nextTask()
    await h.mcp.callTool('game_session_close', { sessionId: sid })
    unpausing.open()
    assert.equal((await soon(call)).isError, true)
    assert.equal(record.headless.turnState, 'closed')
    assert.ok(!h.events.includes('session.turnResumed'))
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
  // (c) A transition state with nothing to finish it throws instead of looping.
  for (const state of ['pausing', 'resuming']) {
    const h = makeMockSessionHarness()
    const sid = await h.spawn()
    const record = h.hub.getSession(sid)
    record.headless.turnState = state
    let reads = 0
    // (A loop on a null transition never lets a timer fire: count its reads to end it.)
    Object.defineProperty(record.headless, 'turnTransition', { get: () => { if (++reads > 1000) throw new Error('looped'); return null }, set: () => {} })
    const res = await h.mcp.callTool('game_status', { sessionId: sid })
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /nothing to finish it/)
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
})

test('idle turn review 6: a resume waits a bounded time for a turn, and closing ends the wait (#1867)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Stands for a kit that ignores `waitMs` and `signal`: the grant comes when the test says.
  const lateGrants = []
  const asked = []
  const acquire = (n, grant, options) => {
    if (n === 1) return grant()
    asked.push(options)
    return new Promise((r) => { lateGrants.push(() => r(grant())) })
  }
  {
    const h = makeMockSessionHarness({ resumeWaitMs: 100, acquire })
    const sid = await h.spawnPaused()
    const res = await atDeadline(t, h.mcp.callTool('game_status', { sessionId: sid }), 100 + 2000)
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /did not run and the session stays paused/)
    assert.equal(asked[0].waitMs, 100)
    assert.equal(asked[0].signal.aborted, true)
    assert.equal(h.hub.listSessions()[0].turnPaused, true)
    lateGrants.shift()()
    await nextTask()
    assert.equal(h.getTurnsAcquired(), 2)
    assert.equal(h.getTurnsHeld(), 0, 'a late grant goes straight back')
    assert.deepEqual(h.commands, [], 'and the command does not run')
    await h.hub.closeAll()
  }
  {
    asked.length = 0
    const h = makeMockSessionHarness({ acquire })
    const sid = await h.spawnPaused()
    const call = h.mcp.callTool('game_status', { sessionId: sid })
    await nextTask()
    assert.equal(asked[0].waitMs, DEFAULT_RESUME_WAIT_MS)
    await h.mcp.callTool('game_session_close', { sessionId: sid })
    const res = await soon(call, 1_000)
    assert.match(res.content[0].text, /closed while waiting for a GPU turn/)
    assert.equal(asked[0].signal.aborted, true)
    lateGrants.shift()()
    await nextTask()
    assert.equal(h.getTurnsHeld(), 0)
    await h.hub.closeAll()
  }
})

test('changed.mjs selects targeted all.mjs, sf-suite, and standalone checks for froxel-fog, road-runoff, and volumetric-clouds (#2883)', async () => {
  const allChecks = new Set([...readFileSync(join(here, 'test', 'all.mjs'), 'utf8').matchAll(/^\s*\['([\w-]+)', '/gm)].map((m) => m[1]))
  const sfChecks = new Set([...readFileSync(join(here, 'test', 'sf-suite.mjs'), 'utf8').matchAll(/^\s*\['([\w-]+)', '/gm)].map((m) => m[1]))
  const cases = [
    {
      file: 'engine/page/froxel-fog.ts',
      requiredAll: ['types', 'froxel-seam', 'fog-water-rooms', 'warm-sweep', 'pipeline-registry', 'pipeline-chokepoint', 'first-use-warmup', 'wgsl-dawn-check'],
      expectedSf: ['sf', 'sf-look'],
      expectedStandalone: ['froxel-fog'],
    },
    {
      file: 'engine/page/road-runoff.ts',
      requiredAll: ['types', 'road-runoff', 'warm-sweep', 'pipeline-registry', 'pipeline-chokepoint', 'first-use-warmup', 'wgsl-dawn-check'],
      expectedSf: [],
      expectedStandalone: [],
    },
    {
      file: 'engine/page/volumetric-clouds.ts',
      requiredAll: ['types', 'volumetric-clouds-look', 'warm-sweep', 'pipeline-registry', 'pipeline-chokepoint', 'first-use-warmup', 'wgsl-dawn-check'],
      expectedSf: ['sf', 'sf-look'],
      expectedStandalone: ['volumetric-clouds'],
    },
  ]
  for (const { file, requiredAll, expectedSf, expectedStandalone } of cases) {
    const { names } = covering([file])
    assert.ok(!names.has(EVERY), `${file} must not fall through to EVERY`)
    assert.ok(names.size > 0 && names.size < 30, `${file} should select a narrow check set (got ${names.size})`)
    for (const check of [...requiredAll, ...expectedSf, ...expectedStandalone]) assert.ok(names.has(check), `${file} should include ${check}`)

    // Every selected name must be registered in all.mjs, sf-suite.mjs, or an intentional standalone script in OUTSIDE_RUNNERS.
    const unknown = [...names].filter((name) => !allChecks.has(name) && !sfChecks.has(name) && !OUTSIDE_RUNNERS[`${name}.mjs`])
    assert.deepEqual(unknown, [], `${file} selected unknown checks: ${unknown.join(', ')}`)

    const expectedAll = [...names].filter((name) => allChecks.has(name)).sort()
    const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const listed = r.stdout.trim().split('\n').at(-1).split(', ').sort()
    assert.deepEqual(listed, expectedAll, `${file} all.mjs --changed --list matches registered all.mjs subset`)
    for (const standalone of expectedStandalone) {
      assert.match(r.stdout, new RegExp(`node engine/test/${standalone}\\.mjs`), `${file} hints standalone ${standalone}`)
    }
    if (expectedSf.length) {
      assert.match(r.stdout, /npm --prefix engine run sf -- --changed/, `${file} hints SF suite`)
      const sfRun = await runNode('test/sf-suite.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
      assert.equal(sfRun.status, 0, sfRun.stdout + sfRun.stderr)
      const sfListed = sfRun.stdout.trim().split('\n').at(-1).split(', ').sort()
      assert.deepEqual(sfListed, [...expectedSf].sort(), `${file} sf-suite.mjs --changed --list includes live city smoke checks`)
    }
  }
})

test('changed.mjs triggers runners for static player and SF --no-bundle import-graph roots (#3004)', () => {
  for (const file of [
    'engine/player/build.ts',
    'engine/player/player.ts',
    'engine/blocks/renderer.ts',
    'engine/kit/src/index.ts',
    'engine/page/build-skew.ts',
    'games/voxels-world/places/sf/client.ts',
  ]) {
    const { names } = covering([file])
    assert.ok(!names.has(EVERY), `${file} must keep a narrow rule`)
    assert.ok(names.has('runners'), `${file} should trigger runners`)
  }
  assert.ok(!covering(['engine/kit/voxelmorphism.css']).names.has('runners'), 'non-source kit assets stay off runners')
  assert.ok(!covering(['games/voxels-world/places/sf/almanac.ts']).names.has('runners'), 'narrow SF files stay off runners')
  assert.ok(!covering(['games/voxels-world/src/something.ts']).names.has('runners'), 'broad games/voxels-world/src/ rule stays off runners')
})

const UNREGISTERED = [
  'engine/test/unregistered-probe.ts',
  'engine/test/unit/unregistered-probe.ts',
  'kits/test/unregistered-probe.ts',
  'kits/test/motion/unregistered-probe.test.ts',
  'games/voxels-world/test/unregistered-probe.ts',
  'games/voxels-world/test/unit/unregistered-probe.ts',
  'engine/perf/unregistered-probe.test.ts',
]

test('--changed runs runners for a test script no runner knows, and does not call it a standalone check (#3004)', async () => {
  await Promise.all(UNREGISTERED.map(async (file) => {
    const { why, names } = covering([file])
    assert.ok(names.has('runners'), `${file} should select runners`)
    assert.equal(why[0].checks.filter((n) => n === 'runners').length, 1, `${file} names runners once`)
    const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.ok(r.stdout.trim().split('\n').at(-1).split(', ').includes('runners'), `${file} should list runners:\n${r.stdout}`)
    assert.doesNotMatch(r.stdout, /standalone checks outside all\.mjs also cover it/, file)
  }))
})

test('--changed leaves runners out for registered test scripts and for files that are not checks (#3004)', () => {
  for (const file of ['engine/test/falls.mjs', 'engine/test/player.mjs', 'kits/test/lane-grid.mjs', 'engine/perf/spirv-liveness.test.ts',
    'engine/test/lib/helper.ts', 'engine/test/fixtures/sample.ts', 'engine/test/kit.d.ts']) {
    assert.ok(!covering([file]).names.has('runners'), file)
  }
})

test('--changed runs runners for a half-done rename and for a deleted script still registered (#3004)', () => {
  const runs = (file, onDisk) => covering([file], { exists: () => onDisk }).names.has('runners')
  const mjsOnly = (file) => covering([file], { exists: (path) => path.endsWith('.mjs') }).names.has('runners')
  // all.mjs still runs falls.mjs: a real falls.ts is an unfinished rename, a name that is not on disk is not.
  assert.ok(runs('engine/test/falls.ts', true))
  assert.ok(!mjsOnly('engine/test/falls.ts'))
  assert.ok(!covering(['engine/test/falls.ts']).names.has('runners'))
  // Registered in all.mjs, in OUTSIDE_RUNNERS, from the kits, and in the Perf Lab.
  for (const file of ['engine/test/falls.mjs', 'engine/test/player.mjs', 'kits/test/lane-grid.mjs', 'engine/perf/spirv-liveness.test.ts']) {
    assert.ok(runs(file, false), `${file} deleted`)
    assert.ok(!runs(file, true), `${file} on disk`)
  }
})

test('--changed runs runners for a deleted .ts script whose entry still says .mjs (#3004)', () => {
  // Converted, its entry left as `.mjs`, then deleted: neither file is there, and the entry is stale.
  for (const file of ['kits/test/street-cost.ts', 'engine/test/player.ts', 'engine/test/falls.ts', 'kits/test/lane-grid.ts']) {
    assert.ok(covering([file], { exists: () => false }).names.has('runners'), `${file}: neither on disk`)
    assert.ok(!covering([file], { exists: (path) => path.endsWith('.mjs') }).names.has('runners'), `${file}: the .mjs on disk`)
  }
})

test('an OUTSIDE_RUNNERS entry excuses the script in its own folder only (#3004)', async () => {
  const name = 'bullet-glass-photo-measure'
  const file = `engine/test/${name}.ts`
  assert.ok(!covering([`kits/test/${name}.mjs`]).names.has('runners'))
  for (const onDisk of [true, false]) assert.ok(covering([file], { exists: () => onDisk }).names.has('runners'), `${file}, on disk: ${onDisk}`)
  assertRegistered([[`${name}.mjs`, `../kits/test/${name}.mjs`], [`${name}.ts`, `../kits/test/${name}.ts`]], new Set())
  for (const path of [`test/${name}.ts`, `../games/voxels-world/test/${name}.ts`]) {
    assert.throws(() => assertRegistered([[`${name}.ts`, path]], new Set()), /Unregistered test scripts/, path)
  }
  const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.stdout.trim().split('\n').at(-1), 'runners')
  assert.doesNotMatch(r.stdout, /standalone checks/)
  for (const [f, { dir = 'engine/test' }] of Object.entries(OUTSIDE_RUNNERS)) {
    assert.ok(TEST_DIRS.includes(dir), `${f}: ${dir}`)
    assert.ok([f, f.replace(/mjs$/, 'ts')].some((n) => existsSync(join(here, '..', dir, n))), `${dir}/${f} is not on disk`)
  }
})

test('a commented-out runner entry registers nothing, and either quote does (#3004)', () => {
  const src = readFileSync(join(here, 'test/all.mjs'), 'utf8')
  const line = src.split('\n').find((l) => /^  \[['"]far-jitter['"],/.test(l))
  const path = 'test/far-jitter.mjs', files = [['far-jitter.mjs', path]]
  assertRegistered(files, scanRunner(src).tests)
  for (const off of [`  // ${line.trim()}`, `  /* ${line.trim()} */`, `  /*\n${line}\n  */`]) {
    const { tests } = scanRunner(src.replace(line, () => off))
    assert.ok(!tests.has(path), off)
    assert.equal(tests.size, scanRunner(src).tests.size - 1, 'nothing else goes with it')
    assert.throws(() => assertRegistered(files, tests), /engine\/test\/far-jitter\.mjs/)
  }
  // A comment's marks inside a string are text.
  const kept = `const a = 'http://x/*', b = "// b", c = \`/* \${a} */\`, d = 'it\\'s // d'`
  assert.equal(withoutComments(kept), kept)
  assert.deepEqual([...scanRunner(`['u', 'node', ['https://x', 'test/u.mjs']] // 'test/gone.mjs'`).tests], ['test/u.mjs'])
  const rows = `['a', 'node', ['test/a.mjs']],\n['b', 'node', ['../kits/test/b.ts']],\n['perf-c', 'node', ['perf/c.test.ts', '--unit']],\n// ['perf-d', 'node', ['perf/d.test.mjs']],`
  assert.deepEqual(scanRunner(rows), { tests: new Set(['test/a.mjs', '../kits/test/b.ts']), perf: new Set(['perf/c.test.ts']) })
  assert.deepEqual(scanRunner(rows.replaceAll("'", '"')), scanRunner(rows))
})

test('a script of sf-suite.mjs is registered only while its step is there and its command runs it (#3004)', () => {
  const src = readFileSync(join(here, 'test/sf-suite.mjs'), 'utf8')
  const path = 'test/tier-repeat.mjs', files = [['tier-repeat.mjs', path]], all = scanSfSuite(src).tests
  // Every command in the file belongs to a step today.
  assert.deepEqual(all, scanRunner(src).tests)
  assertRegistered(files, all)
  const step = src.split('\n').find((l) => /^  \[['"]sf-tier['"],/.test(l))
  const command = src.split('\n').find((l) => l.startsWith('if (') && l.includes(path))
  for (const line of [step, command]) {
    for (const off of [`// ${line}`, `/* ${line} */`, '']) {
      const { tests } = scanSfSuite(src.replace(line, () => off))
      assert.ok(!tests.has(path), off || `without ${line}`)
      assert.equal(tests.size, all.size - 1, 'nothing else goes with it')
      assert.throws(() => assertRegistered(files, tests), /engine\/test\/tier-repeat\.mjs/)
    }
  }
})

test('--changed names the runner that has each check all.mjs does not (#3004)', async () => {
  const sf = 'npm --prefix engine run sf -- --changed', lobby = 'npm --prefix engine run lobby -- --only '
  await Promise.all([
    ['kits/test/street-cost.mjs', 'node kits/test/street-cost.mjs', [sf, lobby]],
    ['games/voxels-world/test/sf-free-roam.mjs', 'node games/voxels-world/test/sf-free-roam.mjs', [sf, lobby]],
    ['engine/test/sf-lobbies.mjs', `${lobby}sf-lobbies,sf-lobbies-phone)`, [sf, 'standalone checks']],
    ['engine/test/door-silent.mjs', `${lobby}door-silent)`, [sf, 'standalone checks']],
    ['engine/test/sbv-hit.mjs', sf, [lobby, 'standalone checks']],
    ['kits/test/junction-release.mjs', sf, [lobby, 'standalone checks']],
  ].map(async ([file, hint, not]) => {
    const r = await runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.ok(r.stdout.includes(hint), `expected ${hint} in:\n${r.stdout}`)
    for (const text of not) assert.ok(!r.stdout.includes(text), `${file} should not say ${text}:\n${r.stdout}`)
  }))
  // The commands it gives do select the check.
  const suite = await runNode('test/lobby-suite.mjs', ['--only', 'sf-lobbies,sf-lobbies-phone', '--list'])
  assert.equal(suite.stdout.trim(), 'sf-lobbies, sf-lobbies-phone', suite.stderr)
})

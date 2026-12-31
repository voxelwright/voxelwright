// node engine/perf/sim-lab.test.ts --unit
import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { ANOMALY_CAUSES, ANOMALY_EVENTS } from '../page/anomalies.ts'
import { MATERIALS } from '../rules/blows.ts'
import { formatCauses } from './causes.ts'
import {
  buildCargoArgs,
  formatSimLabReport,
  parseArgs,
  parseSimLabJson,
  runSimLab,
  SCENARIOS,
  type SimLabRunReport,
} from './sim-lab.ts'

const UNIT_ONLY = process.argv.includes('--unit')

function sampleReport(overrides: Partial<SimLabRunReport> = {}): SimLabRunReport {
  return {
    version: 1,
    pass: true,
    verdict: 'PASS',
    wall_ms: 420.5,
    config: {
      scenario: 'clay',
      rockets: 50,
      recovery_s: 30,
      hz: 60,
      tier: 'desktop',
      bay: null,
      thresholds: {
        max_recovery_ms: 2000,
        min_realtime: 1.0,
        max_step_ms: null,
      },
    },
    scenarios: [
      {
        scenario: 'clay',
        tier: 'desktop',
        hz: 60,
        rockets: 50,
        recovery_s: 30,
        bay: null,
        wall_ms: 420.5,
        sim_s: 42.25,
        sim_realtime_ratio: 100.48,
        blast_ms: { p50: 0.12, p95: 0.34, max: 0.56, total: 8.9 },
        step_ms: { p50: 0.08, p95: 0.25, max: 4.12, total: 403.1, steps: 2535 },
        worst_step_ms: 4.12,
        recovery_ms: 266.7,
        first_drain_ms: 266.7,
        reopenings: 0,
        forced_flushes: 0,
        max_support_depth: 4,
        max_solve_cells: 65536,
        asleep_unsupported: 0,
        asleep_unsupported_peak: 0,
        final_bodies: 12,
        peak_bodies: 84,
        burning_peak: 42,
        burning_end: 0,
        pass: true,
        failures: [],
      },
    ],
    ...overrides,
  }
}

function mockSpawnResult(status: number, stdout = '', stderr = ''): SpawnSyncReturns<string> {
  return {
    pid: 1234,
    output: [null, stdout, stderr],
    stdout,
    stderr,
    status,
    signal: null,
  }
}

test('SCENARIOS exposes clay, tower, shops, and all', () => {
  assert.deepEqual([...SCENARIOS], ['clay', 'tower', 'shops', 'all'])
})

test('parseArgs parses defaults, all flags, and resolves paths relative to caller cwd', () => {
  const def = parseArgs([], '/work/dir')
  assert.equal(def.kind, 'run')
  assert.equal(def.options.scenario, 'clay')
  assert.equal(def.options.rockets, 50)
  assert.equal(def.options.recoveryS, 30)
  assert.equal(def.options.hz, 60)
  assert.equal(def.options.tier, 'desktop')
  assert.equal(def.options.bayPath, null)
  assert.equal(def.options.outPath, null)
  assert.equal(def.options.noBuild, false)
  assert.equal(def.options.json, false)
  assert.equal(def.options.causes, false)

  const custom = parseArgs(
    [
      '--scenario=all',
      '--rockets', '12',
      '--recovery', '5.5',
      '--hz', '25',
      '--tier', 'phone',
      '--bay', 'tiles/sf.bayc',
      '--max-recovery-ms', '1500',
      '--min-realtime', '2.5',
      '--max-step-ms', '16.5',
      '--out', 'reports/sim.json',
      '--json',
      '--no-build',
      '--jobs', '2',
      '--causes',
    ],
    '/work/dir',
  )
  assert.equal(custom.kind, 'run')
  assert.equal(custom.options.scenario, 'all')
  assert.equal(custom.options.rockets, 12)
  assert.equal(custom.options.recoveryS, 5.5)
  assert.equal(custom.options.hz, 25)
  assert.equal(custom.options.tier, 'phone')
  assert.equal(custom.options.bayPath, resolve('/work/dir', 'tiles/sf.bayc'))
  assert.equal(custom.options.outPath, resolve('/work/dir', 'reports/sim.json'))
  assert.equal(custom.options.maxRecoveryMs, 1500)
  assert.equal(custom.options.minRealtime, 2.5)
  assert.equal(custom.options.maxStepMs, 16.5)
  assert.equal(custom.options.json, true)
  assert.equal(custom.options.noBuild, true)
  assert.equal(custom.options.jobs, 2)
  assert.equal(custom.options.causes, true)
})

test('parseArgs handles --help/-h and rejects invalid flags cleanly', () => {
  assert.equal(parseArgs(['--help']).kind, 'help')
  assert.equal(parseArgs(['-h']).kind, 'help')

  for (const bad of [
    ['--scenario', 'invalid'],
    ['--rockets', '-1'],
    ['--rockets', 'abc'],
    ['--rockets', '10001'],
    ['--recovery', '-2'],
    ['--hz', '30'],
    ['--tier', 'console'],
    ['--min-realtime', '0'],
    ['--max-step-ms', '-1'],
    ['--jobs', '0'],
    ['--json=true'],
    ['--unknown-flag'],
    ['--out'],
  ]) {
    const res = parseArgs(bad)
    assert.equal(res.kind, 'error', `expected error for ${bad.join(' ')}`)
  }
})

test('buildCargoArgs builds sim-lab profile args and caps CARGO_BUILD_JOBS cleanly', () => {
  const parsed = parseArgs(['--scenario', 'tower', '--hz', '25', '--max-step-ms', '12.5', '--bay', '/tmp/a.bayc'])
  assert.equal(parsed.kind, 'run')

  const capped = buildCargoArgs(parsed.options, {}, 16)
  assert.equal(capped.cargoBuildJobs, '4')
  assert.ok(capped.cargoArgs.includes('--profile'))
  assert.ok(capped.cargoArgs.includes('sim-lab'))
  assert.ok(capped.cargoArgs.includes('offline-tools'))
  assert.ok(capped.cargoArgs.includes('sim-lab'))
  assert.ok(capped.binArgs.includes('--scenario'))
  assert.ok(capped.binArgs.includes('tower'))
  assert.ok(capped.binArgs.includes('--bay'))
  assert.ok(capped.binArgs.includes('/tmp/a.bayc'))
  assert.ok(capped.binArgs.includes('--max-step-ms'))
  assert.ok(capped.binArgs.includes('12.5'))
  assert.ok(capped.binArgs.includes('--json'))

  assert.ok(!capped.binArgs.includes('--causes'))
  const causes = parseArgs(['--causes'])
  assert.equal(causes.kind, 'run')
  assert.deepEqual(buildCargoArgs(causes.options, {}, 16).binArgs.slice(-2), ['--causes', '--json'])

  const fromEnv = buildCargoArgs(parsed.options, { CARGO_BUILD_JOBS: '3' }, 16)
  assert.equal(fromEnv.cargoBuildJobs, '3')

  const withJobs = parseArgs(['--jobs', '2'])
  assert.equal(withJobs.kind, 'run')
  const explicit = buildCargoArgs(withJobs.options, { CARGO_BUILD_JOBS: '3' }, 16)
  assert.equal(explicit.cargoBuildJobs, '2')

  // Relative CARGO_TARGET_DIR and CARGO_BUILD_TARGET_DIR resolve against caller cwd and pass --target-dir.
  const relTarget = buildCargoArgs(parsed.options, { CARGO_TARGET_DIR: 'out/cargo-target' }, 16, '/caller/dir')
  const expectedTarget = resolve('/caller/dir', 'out/cargo-target')
  assert.equal(relTarget.targetDir, expectedTarget)
  assert.equal(relTarget.cargoArgs[relTarget.cargoArgs.indexOf('--target-dir') + 1], expectedTarget)
  assert.ok(relTarget.binPath.startsWith(expectedTarget))

  const relBuildTarget = buildCargoArgs(parsed.options, { CARGO_BUILD_TARGET_DIR: 'custom-target' }, 16, '/caller/dir')
  const expectedBuildTarget = resolve('/caller/dir', 'custom-target')
  assert.equal(relBuildTarget.targetDir, expectedBuildTarget)
  assert.ok(relBuildTarget.binPath.startsWith(expectedBuildTarget))
})

test('parseSimLabJson validates schema and formatSimLabReport renders PASS and FAIL cleanly', () => {
  const passReport = parseSimLabJson(JSON.stringify(sampleReport()))
  const passText = formatSimLabReport(passReport)
  assert.match(passText, /clay\s+PASS/)
  assert.match(passText, /100\.5x/)
  assert.match(passText, /266\.7/)
  assert.match(passText, /verdict: PASS/)

  const baseScenario = sampleReport().scenarios[0]
  assert.ok(baseScenario)
  const failInput = sampleReport({
    pass: false,
    verdict: 'FAIL',
    scenarios: [
      {
        ...baseScenario,
        recovery_ms: null,
        reopenings: 2,
        pass: false,
        failures: ['recovery_ms is null (support_jobs still open)', 'reopenings 2 > 0'],
      },
    ],
  })
  const failText = formatSimLabReport(failInput)
  assert.match(failText, /clay\s+FAIL/)
  assert.match(failText, /OPEN/)
  assert.match(failText, /FAIL \[clay\]: recovery_ms is null/)
  assert.match(failText, /verdict: FAIL/)

  assert.throws(() => parseSimLabJson('{}'))
  assert.throws(() => parseSimLabJson('{"version":1,"pass":"yes"}'))
})

test('--causes adds a Pareto table per scenario, and a run without it reads and prints as before', () => {
  const plain = sampleReport()
  const base = plain.scenarios[0]
  assert.ok(base)
  assert.deepEqual(parseSimLabJson(JSON.stringify(plain)), plain)
  assert.ok(!formatSimLabReport(plain).includes('Pareto'))

  const group = { max_cells: 60000, first_tick: 4, last_tick: 90, sample_body_id: 0 }
  const told = sampleReport({ scenarios: [{ ...base, causes: { enabled: true, total: 4, dropped: 9, groups: [
    { event: 'SUPPORT_REOPENED', cause: 'BLAST', material: 'none', count: 3, total_cells: 90000, ...group },
    { event: 'FORCED_FLUSH', cause: 'FIRE_BURN', material: 'wood', count: 1, total_cells: 60000, ...group, sample_body_id: 12 },
  ] } }] })
  const read = parseSimLabJson(JSON.stringify(told))
  assert.deepEqual(read, told)
  const text = formatSimLabReport(read)
  assert.match(text, /Pareto Cause Attribution \[clay\]: 4 events in 2 groups; 9 more dropped/)
  assert.match(text, /SUPPORT_REOPENED +BLAST +none +3 +75\.0% +75\.0% +90000 +60000 +4-90 +-\n/)
  assert.match(text, /FORCED_FLUSH +FIRE_BURN +wood +1 +25\.0% +100\.0% +60000 +60000 +4-90 +12\n/)
  assert.match(text, /verdict: PASS .*$/)

  const quiet = sampleReport({ scenarios: [{ ...base, causes: { enabled: true, total: 0, dropped: 0, groups: [] } }] })
  assert.match(formatSimLabReport(quiet), /Pareto Cause Attribution \[clay\]: nothing told/)
  assert.throws(() => parseSimLabJson(JSON.stringify(told).replace('"dropped":9', '"dropped":"9"')), /dropped/)

  // Hand-edited JSON with total <= 0 alongside non-empty groups must emit 0.0%, never NaN% or Infinity%.
  for (const badTotal of [0, -3]) {
    const lines = formatCauses({
      total: badTotal,
      dropped: 0,
      groups: [{
        event: 'FORCED_FLUSH', cause: 'BLAST', material: 'none', count: 2,
        totalCells: 100, maxCells: 100, firstTick: 1, lastTick: 2, sampleBodyId: 0,
      }],
    }, 'edited')
    const joined = lines.join('\n')
    assert.doesNotMatch(joined, /NaN|Infinity/)
    assert.match(joined, /0\.0%\s+0\.0%/)
  }
})

test('the core names its events, causes and materials as the page and the rules do', () => {
  const source = (path: string) => readFileSync(join(import.meta.dirname, '../core/src', path), 'utf8')
  const anomalies = source('bodies/anomalies.rs')
  for (const [prefix, table] of [['EVENT', ANOMALY_EVENTS], ['CAUSE', ANOMALY_CAUSES]] as const) {
    const names = [...anomalies.matchAll(new RegExp(`^ +${prefix}_(\\w+) => "(\\w+)",$`, 'gm'))].map(([, constant, name]) => [constant, name])
    assert.deepEqual(names, Object.keys(table).map((name) => [name, name]), prefix)
  }
  const list = /const NAMES: [^=]+= \[([^\]]+)\]/.exec(source('kinds.rs'))?.[1] ?? ''
  assert.deepEqual([...list.matchAll(/"(\w+)"/g)].map((m) => m[1]), ['none', ...MATERIALS.slice(1)])
})

test('runSimLab orchestrates build, run, --out, --json, --no-build, and exit codes with mocked runner', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-lab-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const calls: { cmd: string; args: readonly string[] }[] = []
  let outBuf = ''
  let errBuf = ''

  const outFile = join(dir, 'nested', 'report.json')
  const passJson = JSON.stringify(sampleReport())
  const code = await runSimLab(['--scenario', 'clay', '--out', outFile], {
    cwd: dir,
    env: { CARGO_BUILD_JOBS: '3' },
    spawn(cmd, args) {
      calls.push({ cmd, args })
      if (cmd === 'cargo') return mockSpawnResult(0)
      return mockSpawnResult(0, passJson)
    },
    stdout: { write: (s) => { outBuf += s } },
    stderr: { write: (s) => { errBuf += s } },
  })
  assert.equal(code, 0)
  assert.equal(errBuf, '')
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.cmd, 'cargo')
  assert.match(outBuf, /verdict: PASS/)
  const written = parseSimLabJson(readFileSync(outFile, 'utf8'))
  assert.equal(written.verdict, 'PASS')

  // --no-build skips cargo and forwards FAIL exit code 1 + clean --json stdout.
  const noBuildCalls: string[] = []
  let jsonOut = ''
  const failJson = JSON.stringify(sampleReport({ pass: false, verdict: 'FAIL' }))
  const failCode = await runSimLab(['--no-build', '--json'], {
    cwd: dir,
    exists: () => true,
    spawn(cmd) {
      noBuildCalls.push(cmd)
      return mockSpawnResult(1, failJson)
    },
    stdout: { write: (s) => { jsonOut += s } },
    stderr: { write: () => {} },
  })
  assert.equal(failCode, 1)
  assert.equal(noBuildCalls.length, 1)
  assert.notEqual(noBuildCalls[0], 'cargo')
  assert.equal(parseSimLabJson(jsonOut).verdict, 'FAIL')

  // --no-build with missing binary returns exit 2.
  let missingErr = ''
  const missingCode = await runSimLab(['--no-build'], {
    cwd: dir,
    exists: () => false,
    stderr: { write: (s) => { missingErr += s } },
  })
  assert.equal(missingCode, 2)
  assert.match(missingErr, /compiled binary is missing/)

  // --out write error (e.g. pointing --out at an existing directory -> EISDIR) emits stdout first,
  // writes a clean 1-line stderr message, and returns exit code 2.
  let dirOutStdout = ''
  let dirOutStderr = ''
  const dirOutCode = await runSimLab(['--no-build', '--out', dir], {
    cwd: dir,
    exists: () => true,
    spawn: () => mockSpawnResult(0, passJson),
    stdout: { write: (s) => { dirOutStdout += s } },
    stderr: { write: (s) => { dirOutStderr += s } },
  })
  assert.equal(dirOutCode, 2)
  assert.match(dirOutStdout, /verdict: PASS/)
  assert.match(dirOutStderr, /^sim-lab: failed to write --out .+\n$/)

  // Native runner JSON error (e.g. missing --bay file) formats cleanly to stderr instead of raw JSON.
  let bayErr = ''
  const bayCode = await runSimLab(['--no-build', '--bay', 'missing.bayc'], {
    cwd: dir,
    exists: () => true,
    spawn: () => mockSpawnResult(2, JSON.stringify({ version: 1, pass: false, verdict: 'ERROR', error: 'failed to read bay pack missing.bayc: No such file' })),
    stdout: { write: () => {} },
    stderr: { write: (s) => { bayErr += s } },
  })
  assert.equal(bayCode, 2)
  assert.equal(bayErr, 'sim-lab: failed to read bay pack missing.bayc: No such file\n')
})

test('CLI subprocess --help exits 0 and bad flags exit 2 without invoking cargo', () => {
  const script = join(import.meta.dirname, 'sim-lab.ts')
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /sim-lab — native CPU SF Bay demolition scenario runner/)

  const bad = spawnSync(process.execPath, [script, '--scenario', 'mars'], { encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /invalid --scenario/)
})

if (!UNIT_ONLY) {
  test('live native run at 25 Hz that saturates the queue names what forced each flush', () => {
    const script = join(import.meta.dirname, 'sim-lab.ts')
    const res = spawnSync(
      process.execPath,
      [script, '--scenario', 'shops', '--rockets', '12', '--recovery', '1', '--hz', '25', '--tier', 'phone', '--causes', '--json'],
      { encoding: 'utf8', env: { ...process.env, CARGO_BUILD_JOBS: '3' } },
    )
    assert.ok(res.status === 0 || res.status === 1, `unexpected exit ${res.status}: ${res.stderr}`)
    const causes = parseSimLabJson(res.stdout).scenarios[0]?.causes
    assert.ok(causes && causes.total > 0 && causes.groups.some((g) => g.cause !== 'UNKNOWN'))
  })

  test('live native binary smoke pass (2 rockets, 1s recovery)', () => {
    const script = join(import.meta.dirname, 'sim-lab.ts')
    const res = spawnSync(
      process.execPath,
      [script, '--scenario', 'clay', '--rockets', '2', '--recovery', '1', '--json'],
      { encoding: 'utf8', env: { ...process.env, CARGO_BUILD_JOBS: '3' } },
    )
    assert.ok(res.status === 0 || res.status === 1, `unexpected exit ${res.status}: ${res.stderr}`)
    const report = parseSimLabJson(res.stdout)
    assert.equal(report.scenarios.length, 1)
    assert.equal(report.scenarios[0]?.scenario, 'clay')
    assert.ok((report.scenarios[0]?.step_ms.steps ?? 0) >= 60)
  })
}

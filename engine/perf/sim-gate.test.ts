// node engine/perf/sim-gate.test.ts --unit
//
// The gate on a stand-in for every program it starts: no cargo, no scenario, no browser.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  BUDGET_MS, GATE_SCENARIOS, type GateDeps, type GateReport, JS_CHECKS, judgeJsCheck, judgeRustTests, judgeScenario, outProblem, parseGateArgs,
  processRunner, runSimGate, RUST_FILTERS, type RunResult,
} from './sim-gate.ts'

const UNIT_ONLY = process.argv.includes('--unit')
const SCRIPT = join(import.meta.dirname, 'sim-gate.ts')

const said = (stdout = '', status = 0, stderr = ''): RunResult => ({ status, stdout, stderr })
const timing = { p50: 1, p95: 2, max: 3, total: 4 }

function simReport(scenario: string, { failures = [], causes = false }: { failures?: string[], causes?: boolean } = {}): RunResult {
  const pass = !failures.length
  return said(JSON.stringify({
    version: 1, pass, verdict: pass ? 'PASS' : 'FAIL', wall_ms: 10,
    config: { scenario, rockets: 50, recovery_s: 30, hz: 60, tier: 'desktop', bay: null, thresholds: { max_recovery_ms: 2000, min_realtime: 1, max_step_ms: null } },
    scenarios: [{
      scenario, tier: 'desktop', hz: 60, rockets: 50, recovery_s: 30, bay: null, wall_ms: 10, sim_s: 42, sim_realtime_ratio: 4.6,
      blast_ms: timing, step_ms: { ...timing, steps: 9 }, worst_step_ms: 18.04, recovery_ms: pass ? 216.7 : null, first_drain_ms: 50,
      reopenings: 0, forced_flushes: 0, max_support_depth: 1, max_solve_cells: 1, asleep_unsupported: 0, asleep_unsupported_peak: 0,
      final_bodies: 1, peak_bodies: 2, burning_peak: 3, burning_end: 0, pass, failures,
      ...(causes ? { causes: { enabled: true, total: 1, dropped: 0, groups: [
        { event: 'FORCED_FLUSH', cause: 'BLAST', material: 'none', count: 1, total_cells: 9, max_cells: 9, first_tick: 1, last_tick: 1, sample_body_id: 0 }] } } : {}),
    }],
  }), pass ? 0 : 1)
}

const rustTests = (filters: readonly string[] = RUST_FILTERS): RunResult => said([
  `running ${filters.length} tests`, ...filters.map((f) => `test ${f}::works ... ok`), '',
  `test result: ok. ${filters.length} passed; 0 failed; 0 ignored; 0 measured; 9 filtered out; finished in 1.00s`,
].join('\n'))

interface Call { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }

/** Runs the gate with every program answering well, but for what `answers` (by a word in its command line) says. */
async function gate(argv: string[], { answers = {}, ...deps }: GateDeps & { answers?: Record<string, RunResult> } = {}) {
  const calls: Call[] = []
  let out = '', err = '', running = 0, most = 0
  const code = await runSimGate(argv, {
    cwd: '/work', env: {}, modified: () => 2, coreModified: () => 1,
    async run(command, args, { env }) {
      calls.push({ command, args, env })
      most = Math.max(most, ++running)
      await new Promise((done) => setImmediate(done))
      running--
      const line = [command, ...args].join(' ')
      const special = Object.entries(answers).find(([word]) => line.includes(word))
      if (special) return special[1]
      if (command === 'cargo') return args.includes('build') || args.includes('--no-run') ? said() : rustTests()
      if (command === process.execPath) return said('# pass 30\n# fail 0\n')
      return simReport(args[args.indexOf('--scenario') + 1] ?? '', { causes: args.includes('--causes') })
    },
    stdout: { write: (s) => { out += s } },
    stderr: { write: (s) => { err += s } },
    ...deps,
  })
  const report = (): GateReport => JSON.parse(out)
  const stages = () => Object.fromEntries(report().stages.map((s) => [s.name, s.status]))
  return { code, out, err, calls, most, report, stages }
}

test('arguments: defaults, the shared flags as sim-lab reads them, and paths from the folder of the caller', () => {
  const def = parseGateArgs([], '/work')
  assert.equal(def.kind, 'run')
  assert.deepEqual(def.options.scenarios.map((s) => [s.scenario, s.rockets, s.recoveryS, s.tier, s.hz, s.causes]),
    GATE_SCENARIOS.map((name) => [name, 50, 30, 'desktop', 60, false]))
  assert.deepEqual([def.options.noBuild, def.options.skipJs, def.options.skipRust, def.options.json, def.options.outPath], [false, false, false, false, null])

  const all = parseGateArgs(['--scenarios', 'shops, clay,shops', '--rockets=10', '--recovery', '2', '--tier', 'phone', '--bay', 'a.bayc',
    '--causes', '--no-build', '--skip-js', '--skip-rust', '--json', '--out', 'r/gate.json'], '/work')
  assert.equal(all.kind, 'run')
  assert.deepEqual(all.options.scenarios.map((s) => [s.scenario, s.rockets, s.recoveryS, s.tier, s.bayPath, s.causes]),
    ['shops', 'clay'].map((name) => [name, 10, 2, 'phone', resolve('/work/a.bayc'), true]))
  assert.deepEqual([all.options.noBuild, all.options.skipJs, all.options.skipRust, all.options.json, all.options.outPath], [true, true, true, true, resolve('/work/r/gate.json')])

  for (const flag of ['--help', '-h']) assert.equal(parseGateArgs([flag]).kind, 'help')
  for (const bad of [['--scenarios', 'mars'], ['--scenarios', ''], ['--scenarios', 'clay,'], ['--scenarios', 'clay,all'], ['--rockets', '-1'],
    ['--rockets=99999'], ['--recovery', 'x'], ['--tier', 'console'], ['--bay='], ['--out='], ['--json=1'], ['--hz', '25'], ['extra']]) {
    assert.equal(parseGateArgs(bad).kind, 'error', bad.join(' '))
  }
})

test('a good run builds once, tests, runs every scenario, and prints a scoreboard', async () => {
  const { code, out, calls, most } = await gate([])
  assert.equal(code, 0, out)
  const lines = calls.map((c) => [c.command, ...c.args].join(' '))
  assert.equal(lines.filter((l) => l.startsWith('cargo build')).length, 1)
  assert.equal(lines.filter((l) => l.includes('--no-run')).length, 1)
  assert.deepEqual(calls.filter((c) => c.args.includes('--scenario')).map((c) => c.args[1]), [...GATE_SCENARIOS])
  for (const filter of RUST_FILTERS) assert.ok(calls.some((c) => c.command === 'cargo' && c.args.includes(filter)), filter)
  for (const { name } of JS_CHECKS) assert.ok(lines.some((l) => l.endsWith(`${name}.mjs`)), name)
  assert.ok(calls.every((c) => c.env.CARGO_BUILD_JOBS === '3' && c.env.RUST_TEST_THREADS === '3'))
  assert.equal(most, 3, 'as many checks at once as CARGO_BUILD_JOBS')
  assert.match(out, /^Stage +\| Status \| Wall ms \| Summary\n/)
  assert.match(out, /\nsim tower +\| PASS +\| +\d+ \| 4\.6x realtime, recovery 217 ms, worst step 18\.0 ms\n/)
  assert.match(out, new RegExp(`\\nrust tests +\\| PASS +\\| +\\d+ \\| ${RUST_FILTERS.length} passed\\n`))
  assert.match(out, /\nverdict: PASS \(8 PASS; checks took 0\.0 s of the 15\.0 s budget, .* with the builds\)\n$/)

  const own = await gate(['--scenarios', 'clay'], { env: { CARGO_BUILD_JOBS: '1', NODE_TEST_CONTEXT: 'child-v8' } })
  assert.equal(own.most, 1)
  assert.ok(own.calls.every((c) => c.env.CARGO_BUILD_JOBS === '1' && !('NODE_TEST_CONTEXT' in c.env)))
})

test('--json prints the report alone, and --out saves the same after it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'new', 'gate.json')
  const { code, err, report } = await gate(['--json', '--out', file])
  assert.deepEqual([code, err], [0, ''])
  assert.deepEqual([report().verdict, report().pass, report().budget_ms], ['PASS', true, BUDGET_MS])
  assert.equal(report().stages.find((s) => s.name === 'sim clay')?.scenario?.scenario, 'clay')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), report())
})

test('a path that cannot be written, a bad flag and a missing pack stop the gate before it starts anything', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'file')
  writeFileSync(file, '')
  assert.equal(outProblem(join(dir, 'a', 'b.json')), null)
  assert.equal(outProblem(file), null)
  assert.ok(!existsSync(join(dir, 'a')), 'asking makes nothing')
  for (const argv of [['--out', dir], ['--out', join(file, 'below.json')], ['--scenarios', 'mars'], ['--rockets', 'many']]) {
    const { code, calls, err, out } = await gate(argv)
    assert.deepEqual([code, calls.length, out], [2, 0, ''], argv.join(' '))
    assert.match(err, /^sim-gate: /)
  }
  const missing = await gate(['--bay', 'gone.bayc', '--json'], { modified: () => null })
  assert.deepEqual([missing.code, missing.calls.length, missing.report().verdict], [2, 0, 'ERROR'])
  assert.match(missing.err, /gone\.bayc does not exist/)
})

test('a failed scenario, Rust test or JavaScript check fails the gate, and the others still run', async () => {
  const sim = await gate([], { answers: { '--scenario tower': simReport('tower', { failures: ['reopenings 2 > 0'] }) } })
  assert.equal(sim.code, 1)
  assert.match(sim.out, /sim tower +\| FAIL +\| +\d+ \| reopenings 2 > 0 \(4\.6x realtime, recovery OPEN/)
  assert.match(sim.out, /What opened its queues: node engine\/perf\/sim-lab\.ts --scenario tower --rockets 50 --recovery 30 --tier desktop --causes\n/)
  assert.match(sim.out, /verdict: FAIL \(7 PASS, 1 FAIL;/)

  const causes = await gate(['--causes'], { answers: { '--scenario tower': simReport('tower', { failures: ['forced_flushes 1 > 0'], causes: true }) } })
  assert.match(causes.out, /Pareto Cause Attribution \[tower\]: 1 event in 1 group\n/)
  assert.doesNotMatch(causes.out, /What opened its queues/)

  const rust = await gate(['--json'], { answers: { [RUST_FILTERS[0]]: said('test a::b ... ok\ntest a::c ... FAILED\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored', 101) } })
  assert.equal(rust.code, 1)
  assert.equal(rust.report().stages.find((s) => s.name === 'rust tests')?.summary, '1 failed: a::c')
  assert.equal(rust.stages()['sim shops'], 'PASS')

  const js = await gate(['--json'], { answers: { 'paged-turns': said('not ok 2 - a rocket lands\n# pass 1\n# fail 1\n', 1) } })
  assert.equal(js.code, 1)
  assert.equal(js.report().stages.find((s) => s.name === 'js paged-turns')?.summary, '1 failed: a rocket lands')
})

test('what could not run is an ERROR with exit 2, what depends on it is skipped, and a FAIL beside it still says FAIL', async () => {
  const broken = await gate(['--json'], { answers: { 'cargo build': said('', 101, 'error[E0382]: borrow of moved value') } })
  assert.equal(broken.code, 2)
  assert.deepEqual([broken.stages()['build sim-lab'], broken.stages()['sim clay'], broken.stages()['rust tests']], ['ERROR', 'SKIP', 'PASS'])
  assert.match(broken.report().stages[0]?.detail ?? '', /E0382/)

  const unbuilt = await gate(['--json'], { answers: { '--no-run': said('', 101, 'error') } })
  assert.deepEqual([unbuilt.code, unbuilt.stages()['build rust tests'], unbuilt.stages()['rust tests'], unbuilt.stages()['sim clay']], [2, 'ERROR', 'SKIP', 'PASS'])

  const both = await gate([], { answers: { 'cargo build': said('', 101), 'paged-turns': said('not ok 1 - x\n# pass 0\n', 1) } })
  assert.equal(both.code, 1)
})

test('--no-build, --skip-js, --skip-rust and a missing core.wasm each leave out their own stages, and say so', async () => {
  const quick = await gate(['--json', '--no-build', '--skip-js', '--skip-rust', '--scenarios=clay'])
  assert.equal(quick.code, 0)
  assert.deepEqual(quick.stages(), { 'build sim-lab': 'SKIP', 'build rust tests': 'SKIP', 'rust tests': 'SKIP', 'sim clay': 'PASS', 'js sleep-watch': 'SKIP', 'js paged-turns': 'SKIP' })
  assert.equal(quick.calls.length, 1)

  const none = await gate(['--json', '--no-build', '--skip-js', '--skip-rust'], { modified: () => null })
  assert.equal(none.code, 2)
  assert.equal(none.calls.length, 0)

  const noCore = await gate([], { modified: (path) => (path.endsWith('core.wasm') ? null : 2) })
  assert.equal(noCore.code, 0)
  assert.match(noCore.out, /js paged-turns +\| SKIP +\| +0 \| needs engine\/page\/core\.wasm/)
  assert.match(noCore.out, /verdict: PASS \(7 PASS, 1 SKIP;/)

  // An old binary or core.wasm answers for old code.
  const old = await gate(['--no-build'], { coreModified: () => 3 })
  assert.match(old.out, /build sim-lab .*the binary is older than engine\/core\/src/)
  assert.match(old.out, /js paged-turns .*30 passed; core\.wasm is older than engine\/core\/src/)
  assert.doesNotMatch(old.out, /sleep-watch .*older/)
})

test('an answer that is not one never passes', () => {
  assert.equal(judgeScenario(said('not json')).status, 'ERROR')
  assert.equal(judgeScenario({ ...said(), error: 'timed out after 180 s' }).summary, 'timed out after 180 s')
  assert.equal(judgeScenario(said('{"version":1,"verdict":"ERROR","error":"failed to read bay pack x"}', 2)).summary, 'failed to read bay pack x')
  assert.equal(judgeRustTests(said('error: could not compile', 101)).status, 'ERROR')
  // A renamed module matches nothing, and cargo calls that ok.
  const renamed = judgeRustTests(rustTests(RUST_FILTERS.slice(1)))
  assert.equal(renamed.status, 'FAIL')
  assert.ok(renamed.summary.includes(RUST_FILTERS[0]))
  // A filter whose matching tests are all #[ignore] must also fail rather than silently pass.
  const ignoredOnly = judgeRustTests(said([
    `running ${RUST_FILTERS.length} tests`,
    `test ${RUST_FILTERS[0]}::works ... ignored`,
    ...RUST_FILTERS.slice(1).map((f) => `test ${f}::works ... ok`),
    '',
    `test result: ok. ${RUST_FILTERS.length - 1} passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 1.00s`,
  ].join('\n')))
  assert.equal(ignoredOnly.status, 'FAIL')
  assert.match(ignoredOnly.summary, /no passing test matches/)
  assert.ok(ignoredOnly.summary.includes(RUST_FILTERS[0]))
  assert.equal(judgeJsCheck(said('', 1, 'SyntaxError')).status, 'ERROR')
  assert.equal(judgeJsCheck(said('# pass 0\n')).status, 'FAIL')
})

test('the runner keeps output and exit code, and ends what is missing, too slow or stopped', async () => {
  const node = (code: string) => ['-e', code]
  const env = process.env
  const ok = await processRunner()(process.execPath, node('console.log("out"); console.error("err"); process.exitCode = 3'), { env, timeoutMs: 10_000 })
  assert.deepEqual(ok, { status: 3, stdout: 'out\n', stderr: 'err\n' })
  assert.match((await processRunner()('/no/such/program', [], { env, timeoutMs: 1000 })).error ?? '', /ENOENT/)
  assert.match((await processRunner()(process.execPath, node('setTimeout(() => {}, 1e5)'), { env, timeoutMs: 100 })).error ?? '', /timed out/)
  assert.equal((await processRunner(AbortSignal.abort())(process.execPath, node('setTimeout(() => {}, 1e5)'), { env, timeoutMs: 10_000 })).error, 'stopped')
})

test('every check and module the gate names is there', () => {
  for (const { name } of JS_CHECKS) {
    const source = readFileSync(join(import.meta.dirname, '../test', `${name}.mjs`), 'utf8')
    assert.doesNotMatch(source, /playwright|chromium|launchChrome|navigator\.gpu/, `${name} must stay off the browser and the GPU`)
  }
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /node engine\/perf\/sim-gate\.ts/)
  assert.equal(spawnSync(process.execPath, [SCRIPT, '--scenarios', 'mars'], { encoding: 'utf8' }).status, 2)
})

if (!UNIT_ONLY) {
  test('live: a short gate on the real core', () => {
    const res = spawnSync(process.execPath, [SCRIPT, '--scenarios', 'clay', '--rockets', '2', '--recovery', '1', '--json'], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stdout + res.stderr)
    const report: GateReport = JSON.parse(res.stdout)
    assert.equal(report.stages.find((s) => s.name === 'rust tests')?.status, 'PASS')
  })
}

#!/usr/bin/env node
// The CPU gate of the simulation (Perf Lab Pillar 3, #2883): run it before anything that needs the GPU.
//
//   node engine/perf/sim-gate.ts [options]
//
// It builds what is out of date, runs the core's own tests of the demolition code, and then the native scenarios
// (sim-lab.ts) and the offline checks of the physics worker, as many at once as CARGO_BUILD_JOBS says. It opens no browser, builds no Wasm and never touches the GPU.
import { spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  buildCargoArgs, type CargoInvocation, extractRunnerError, formatScenarioCauses, parseArgs as parseSimLabArgs, parseSimLabJson,
  resolveCallerCwd, type ScenarioReport, type SimLabOptions,
} from './sim-lab.ts'

const ENGINE = fileURLToPath(new URL('..', import.meta.url))
const CORE = join(ENGINE, 'core')
const CORE_WASM = join(ENGINE, 'page/core.wasm')

export const GATE_SCENARIOS = ['clay', 'tower', 'shops'] as const
/** What the checks should take, once built. Going over is said, and fails nothing. */
export const BUDGET_MS = 15_000
const BUILD_TIMEOUT_MS = 20 * 60_000
const CHECK_TIMEOUT_MS = 3 * 60_000

/** Modules of the core's tests that cover what the scenarios run, about two seconds in all. Each must match a test. */
export const RUST_FILTERS = [
  'bodies::tests::anomalies', 'bodies::sim_scenarios', 'bodies::tests::releases', 'bodies::sleep::tests',
  'bodies::tests::burning', 'fire::tests',
] as const

/**
 * Checks of the simulation's JavaScript side that need Node alone. (`brickmap-bmd2` and `build-server-regressions` need
 * no browser either, but they are about the brick pool and the bundler, and take three seconds and more.)
 */
export const JS_CHECKS = [
  { name: 'sleep-watch', needsCore: false },
  { name: 'paged-turns', needsCore: true },
] as const

export const USAGE = `sim-gate — CPU-only simulation gate to run before any GPU proof (#2883)

Usage:
  node engine/perf/sim-gate.ts [options]
  npm --prefix engine run -s perf -- sim-gate [options]

Options:
  --scenarios <list|all>   Comma-separated sim-lab scenarios (default: ${GATE_SCENARIOS.join(',')})
  --rockets <N>            Rockets per scenario (default: 50)
  --recovery <sec>         Simulated recovery tail seconds (default: 30)
  --tier <desktop|phone>   Memory/body budget tier (default: desktop)
  --bay <path>             Optional cooked (BAYC) or raw (BAY1) Bay pack file
  --causes                 Print what opened the queues in each scenario (Pareto table)
  --no-build               Reuse the compiled sim-lab binary (cargo still builds the Rust tests)
  --skip-js                Leave out the offline JavaScript checks
  --skip-rust              Leave out the Rust unit tests (the scenarios still run)
  --out <file.json>        Write the JSON report to a file as well
  --json                   Print the JSON report to stdout
  -h, --help               Show this help and exit

CARGO_BUILD_JOBS (default 3) bounds the build and how many checks run at once.

Exit codes:
  0  PASS
  1  FAIL (a scenario, a Rust test or a JavaScript check failed)
  2  Usage or IO error, or a stage that could not run (a broken build, a missing binary)`

export interface GateOptions {
  scenarios: SimLabOptions[]
  causes: boolean
  noBuild: boolean
  skipJs: boolean
  skipRust: boolean
  json: boolean
  outPath: string | null
}

export type GateParse = { kind: 'help' } | { kind: 'run'; options: GateOptions } | { kind: 'error'; message: string }

/** SKIP did not run, by a flag or for want of a file. ERROR could not run, and says nothing about the simulation. */
export type StageStatus = 'PASS' | 'FAIL' | 'SKIP' | 'ERROR'

export interface StageResult {
  name: string
  status: StageStatus
  wall_ms: number
  exit_code: number | null
  summary: string
  /** The end of what the stage printed, when it did not pass. */
  detail?: string
  scenario?: ScenarioReport
}

export interface GateReport {
  version: 1
  pass: boolean
  verdict: 'PASS' | 'FAIL' | 'ERROR'
  wall_ms: number
  /** Wall time of the checks, without the builds: what the budget is for. */
  checks_ms: number
  budget_ms: number
  stages: StageResult[]
}

export interface RunResult {
  status: number | null
  stdout: string
  stderr: string
  /** Why it did not run to its end: not found, timed out, stopped. */
  error?: string
}

export type Runner = (command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<RunResult>

export interface GateDeps {
  cwd?: string
  env?: NodeJS.ProcessEnv
  run?: Runner
  /** When a file was last changed, null where there is none. */
  modified?: (path: string) => number | null
  /** When the core's sources were last changed. */
  coreModified?: () => number
  stdout?: { write: (chunk: string) => unknown }
  stderr?: { write: (chunk: string) => unknown }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Runs a program to its end and keeps what it prints. `stop` ends the ones still running. */
export function processRunner(stop?: AbortSignal): Runner {
  return (command, args, { env, timeoutMs }) => new Promise((done) => {
    const limit = AbortSignal.timeout(timeoutMs)
    const child = spawn(command, args, { cwd: ENGINE, env, stdio: ['ignore', 'pipe', 'pipe'], signal: stop ? AbortSignal.any([stop, limit]) : limit })
    let stdout = '', stderr = '', error: string | undefined
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('error', (e) => { error = stop?.aborted ? 'stopped' : limit.aborted ? `timed out after ${timeoutMs / 1000} s` : e.message })
    child.on('close', (status, signal) => {
      error ??= signal ? `killed by ${signal}` : undefined
      done({ status, stdout, stderr, ...(error === undefined ? {} : { error }) })
    })
  })
}

const CLI_OPTIONS = {
  scenarios: { type: 'string' },
  rockets: { type: 'string' },
  recovery: { type: 'string' },
  tier: { type: 'string' },
  bay: { type: 'string' },
  causes: { type: 'boolean', default: false },
  'no-build': { type: 'boolean', default: false },
  'skip-js': { type: 'boolean', default: false },
  'skip-rust': { type: 'boolean', default: false },
  out: { type: 'string' },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const

export function parseGateArgs(argv: readonly string[], cwd: string = process.cwd()): GateParse {
  const bad = (message: string): GateParse => ({ kind: 'error', message })
  let values: ReturnType<typeof parseArgs<{ options: typeof CLI_OPTIONS; strict: true; allowPositionals: false }>>['values']
  try {
    values = parseArgs({ args: [...argv], options: CLI_OPTIONS, strict: true, allowPositionals: false }).values
  } catch (error) {
    return bad(messageOf(error))
  }
  if (values.help) return { kind: 'help' }

  const listed = values.scenarios ?? 'all'
  const names = listed === 'all' ? [...GATE_SCENARIOS] : [...new Set(listed.split(',').map((name) => name.trim()))]
  const unknown = names.find((name) => !GATE_SCENARIOS.some((known) => known === name))
  if (unknown !== undefined) return bad(`invalid --scenarios ${JSON.stringify(listed)} (expected all, or a comma-separated list of ${GATE_SCENARIOS.join(', ')})`)
  if (values.out !== undefined && !values.out.trim()) return bad('missing value for --out')

  // sim-lab checks the flags it shares, so that both read them alike.
  const shared = [
    ...(['rockets', 'recovery', 'tier', 'bay'] as const).flatMap((flag) => (values[flag] === undefined ? [] : [`--${flag}=${values[flag]}`])),
    ...(values.causes ? ['--causes'] : []),
  ]
  const scenarios: SimLabOptions[] = []
  for (const name of names) {
    const parsed = parseSimLabArgs([`--scenario=${name}`, ...shared], cwd)
    if (parsed.kind !== 'run') return bad(parsed.kind === 'error' ? parsed.message : 'invalid options')
    scenarios.push(parsed.options)
  }
  return { kind: 'run', options: {
    scenarios, causes: values.causes, noBuild: values['no-build'], skipJs: values['skip-js'], skipRust: values['skip-rust'],
    json: values.json, outPath: values.out === undefined ? null : resolve(cwd, values.out),
  } }
}

/** Why `--out` could not be written, or null. Asked before the gate runs, not after. */
export function outProblem(path: string): string | null {
  try {
    const there = statSync(path, { throwIfNoEntry: false })
    if (there?.isDirectory()) return `--out ${path} is a directory`
    if (there) {
      accessSync(path, constants.W_OK)
      return null
    }
    let folder = dirname(path)
    while (!statSync(folder, { throwIfNoEntry: false }) && dirname(folder) !== folder) folder = dirname(folder)
    if (!statSync(folder).isDirectory()) return `--out ${path}: ${folder} is not a directory`
    accessSync(folder, constants.W_OK)
    return null
  } catch (error) {
    return `--out ${path} cannot be written: ${messageOf(error)}`
  }
}

function newestCoreSource(): number {
  const src = join(CORE, 'src')
  return readdirSync(src, { recursive: true, encoding: 'utf8' })
    .reduce((newest, name) => Math.max(newest, statSync(join(src, name), { throwIfNoEntry: false })?.mtimeMs ?? 0), 0)
}

const tail = (text: string, lines = 20): string => text.trim().split('\n').slice(-lines).join('\n')

type Judged = Omit<StageResult, 'name' | 'wall_ms' | 'exit_code'>

/** What a program that never got to answer means. */
const unanswered = (what: string, result: RunResult): Judged => {
  const detail = tail(`${result.stdout}\n${result.stderr}`)
  return { status: 'ERROR', summary: result.error ?? `${what} (exit ${result.status ?? 'unknown'})`, ...(detail ? { detail } : {}) }
}

export function judgeScenario(result: RunResult): Judged {
  if (result.error !== undefined || (result.status !== 0 && result.status !== 1)) {
    const why = extractRunnerError(result.stdout.trim(), result.stderr.trim())
    return result.error === undefined && why ? { status: 'ERROR', summary: tail(why, 1), detail: tail(why) } : unanswered('sim-lab failed', result)
  }
  let scenario: ScenarioReport | undefined
  try {
    scenario = parseSimLabJson(result.stdout).scenarios[0]
  } catch (error) {
    return { status: 'ERROR', summary: `unreadable sim-lab report: ${messageOf(error)}` }
  }
  if (!scenario) return { status: 'ERROR', summary: 'sim-lab reported no scenario' }
  const recovery = scenario.recovery_ms === null ? 'recovery OPEN' : `recovery ${scenario.recovery_ms.toFixed(0)} ms`
  const numbers = `${scenario.sim_realtime_ratio.toFixed(1)}x realtime, ${recovery}, worst step ${scenario.worst_step_ms.toFixed(1)} ms`
  return { status: scenario.pass ? 'PASS' : 'FAIL', summary: scenario.pass ? numbers : `${scenario.failures.join('; ')} (${numbers})`, scenario }
}

export function judgeRustTests(result: RunResult): Judged {
  const counts = /^test result: \w+\. (\d+) passed; (\d+) failed/m.exec(result.stdout)
  if (result.error !== undefined || !counts) return unanswered('cargo test did not finish', result)
  const ran = [...result.stdout.matchAll(/^test (\S+)(?: - should panic)? \.\.\. (\w+)/gm)]
  const failed = ran.filter((m) => m[2] === 'FAILED').map((m) => m[1])
  if (result.status !== 0 || counts[2] !== '0') return { status: 'FAIL', summary: `${counts[2]} failed: ${failed.join(', ')}`, detail: tail(result.stdout, 40) }
  // A module that was renamed or has only #[ignore] tests would otherwise pass by running nothing.
  const empty = RUST_FILTERS.filter((filter) => !ran.some((m) => m[2] === 'ok' && m[1]?.includes(filter)))
  if (empty.length) return { status: 'FAIL', summary: `no passing test matches ${empty.join(', ')}: update RUST_FILTERS in engine/perf/sim-gate.ts` }
  return { status: 'PASS', summary: `${counts[1]} passed` }
}

export function judgeJsCheck(result: RunResult): Judged {
  const passed = /^# pass (\d+)$/m.exec(result.stdout)?.[1]
  if (result.error !== undefined || passed === undefined) return unanswered('node --test did not finish', result)
  if (result.status !== 0) {
    const failed = [...result.stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1])
    return { status: 'FAIL', summary: `${failed.length} failed: ${failed.join('; ')}`, detail: tail(result.stdout, 40) }
  }
  // (A file that found nothing to test exits 0.)
  return passed === '0' ? { status: 'FAIL', summary: 'no test ran' } : { status: 'PASS', summary: `${passed} passed` }
}

export function formatGateReport(report: GateReport): string {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  const rows = [['Stage', 'Status', 'Wall ms', 'Summary'], ...report.stages.map((s) => [s.name, s.status, s.wall_ms.toFixed(0), s.summary])]
  const width = (i: number) => Math.max(...rows.map((row) => row[i]?.length ?? 0))
  const widths = [width(0), width(1), width(2)]
  const lines = rows.map((row) => row.map((cell, i) => (i === 2 ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0))).join(' | '))
  lines.splice(1, 0, widths.map((n) => '-'.repeat(n)).concat('-------').join('-|-'))
  for (const s of report.stages) {
    if (s.detail) lines.push('', `${s.status} ${s.name}:`, ...s.detail.split('\n').map((line) => '  ' + line))
    if (s.scenario) {
      const causes = formatScenarioCauses(s.scenario)
      if (causes.length) lines.push('', ...causes)
      else if (s.status === 'FAIL') {
        const { scenario, rockets, recovery_s, tier, bay } = s.scenario
        lines.push('', `What opened its queues: node engine/perf/sim-lab.ts --scenario ${scenario} --rockets ${rockets} --recovery ${recovery_s} --tier ${tier}${bay ? ` --bay ${JSON.stringify(bay)}` : ''} --causes`)
      }
    }
  }
  const count = (status: StageStatus) => report.stages.filter((s) => s.status === status).length
  const tally = (['PASS', 'FAIL', 'ERROR', 'SKIP'] as const).filter((status) => count(status)).map((status) => `${count(status)} ${status}`).join(', ')
  const budget = `${report.checks_ms > report.budget_ms ? 'OVER' : 'of'} the ${seconds(report.budget_ms)} budget`
  lines.push('', `verdict: ${report.verdict} (${tally}; checks took ${seconds(report.checks_ms)} ${budget}, ${seconds(report.wall_ms)} with the builds)`)
  return lines.join('\n')
}

export async function runSimGate(argv: readonly string[], deps: GateDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const callerEnv = deps.env ?? process.env
  const cwd = resolveCallerCwd(callerEnv, deps.cwd ?? process.cwd())
  const run = deps.run ?? processRunner()
  const modified = deps.modified ?? ((path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null)
  const refuse = (message: string, usage = ''): 2 => {
    if (argv.includes('--json')) stdout.write(JSON.stringify({ version: 1, pass: false, verdict: 'ERROR', error: message }) + '\n')
    stderr.write(`sim-gate: ${message}\n${usage}`)
    return 2
  }

  const parsed = parseGateArgs(argv, cwd)
  if (parsed.kind === 'help') {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (parsed.kind === 'error') return refuse(parsed.message, `\n${USAGE}\n`)
  const { options } = parsed
  const bay = options.scenarios[0]?.bayPath ?? null
  if (bay !== null && modified(bay) === null) return refuse(`--bay ${bay} does not exist`)
  const outBad = options.outPath === null ? null : outProblem(options.outPath)
  if (outBad !== null) return refuse(outBad)

  const jobs = /^[1-9]\d*$/.test(callerEnv.CARGO_BUILD_JOBS?.trim() ?? '') ? Number(callerEnv.CARGO_BUILD_JOBS) : 3
  // (Inside `node --test`, a nested one would run nothing.)
  const { NODE_TEST_CONTEXT: _nested, ...inherited } = callerEnv
  const env: NodeJS.ProcessEnv = { ...inherited, CARGO_BUILD_JOBS: String(jobs), RUST_TEST_THREADS: String(jobs) }
  const invocations: { options: SimLabOptions; cargo: CargoInvocation }[] =
    options.scenarios.map((scenario) => ({ options: scenario, cargo: buildCargoArgs(scenario, env, jobs, cwd) }))
  const first = invocations[0]?.cargo
  if (!first) return refuse('no scenario to run')

  let source: number | undefined
  const staleNote = (path: string, name: string): string => {
    source ??= (deps.coreModified ?? newestCoreSource)()
    return (modified(path) ?? Infinity) < source ? `; ${name} is older than engine/core/src` : ''
  }
  const stage = async (name: string, command: string, args: readonly string[], timeoutMs: number, judge: (result: RunResult) => Judged): Promise<StageResult> => {
    if (!options.json) stderr.write(`sim-gate: ${name}...\n`)
    const began = performance.now()
    const result = await run(command, args, { env, timeoutMs })
    return { name, wall_ms: performance.now() - began, exit_code: result.status, ...judge(result) }
  }
  const skipped = (name: string, summary: string): StageResult => ({ name, status: 'SKIP', wall_ms: 0, exit_code: null, summary })
  const judgeBuild = (result: RunResult): Judged =>
    result.status === 0 && result.error === undefined ? { status: 'PASS', summary: 'built' } : unanswered('cargo build failed', result)

  const began = performance.now()
  // The builds, one after the other: cargo locks the folder they share.
  let simBuild: StageResult
  if (!options.noBuild) simBuild = await stage('build sim-lab', 'cargo', first.cargoArgs, BUILD_TIMEOUT_MS, judgeBuild)
  else if (modified(first.binPath) !== null) simBuild = skipped('build sim-lab', `--no-build${staleNote(first.binPath, 'the binary')}`)
  else simBuild = { ...skipped('build sim-lab', `--no-build, but there is no ${first.binPath}`), status: 'ERROR' }

  const cargoTest = ['test', '--manifest-path', first.manifestPath, '--target-dir', first.targetDir, '--features', 'offline-tools', '--lib']
  const rustBuild = options.skipRust
    ? skipped('build rust tests', '--skip-rust')
    : await stage('build rust tests', 'cargo', [...cargoTest, '--no-run'], BUILD_TIMEOUT_MS, judgeBuild)
  const built = performance.now()

  // The tests take every place there is, for two seconds. The rest takes one each, the long ones first.
  let rustTests: StageResult
  if (options.skipRust) rustTests = skipped('rust tests', '--skip-rust')
  else if (rustBuild.status === 'ERROR') rustTests = skipped('rust tests', 'the tests are not built')
  else rustTests = await stage('rust tests', 'cargo', [...cargoTest, '--', ...RUST_FILTERS], CHECK_TIMEOUT_MS, judgeRustTests)
  const checks: (() => Promise<StageResult>)[] = [
    ...invocations.map(({ options: { scenario }, cargo }) => async () => {
      const name = `sim ${scenario}`
      return simBuild.status === 'ERROR' ? skipped(name, 'sim-lab is not built') : stage(name, cargo.binPath, cargo.binArgs, CHECK_TIMEOUT_MS, judgeScenario)
    }),
    ...JS_CHECKS.map((check) => async () => {
      const name = `js ${check.name}`
      if (options.skipJs) return skipped(name, '--skip-js')
      if (check.needsCore && modified(CORE_WASM) === null) return skipped(name, 'needs engine/page/core.wasm (node engine/core/build.ts)')
      const args = ['--test', '--test-reporter=tap', join(ENGINE, 'test', `${check.name}.mjs`)]
      const result = await stage(name, process.execPath, args, CHECK_TIMEOUT_MS, judgeJsCheck)
      return check.needsCore ? { ...result, summary: result.summary + staleNote(CORE_WASM, 'core.wasm') } : result
    }),
  ]
  const results: StageResult[] = []
  let next = 0
  const place = async () => {
    for (let i = next++; i < checks.length; i = next++) {
      const check = checks[i]
      if (check) results[i] = await check()
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, checks.length) }, place))
  const ended = performance.now()

  const stages = [simBuild, rustBuild, rustTests, ...results]
  const verdict = stages.some((s) => s.status === 'FAIL') ? 'FAIL' : stages.some((s) => s.status === 'ERROR') ? 'ERROR' : 'PASS'
  const report: GateReport = { version: 1, pass: verdict === 'PASS', verdict, wall_ms: ended - began, checks_ms: ended - built, budget_ms: BUDGET_MS, stages }
  stdout.write((options.json ? JSON.stringify(report) : formatGateReport(report)) + '\n')
  if (options.outPath !== null) {
    try {
      mkdirSync(dirname(options.outPath), { recursive: true })
      writeFileSync(options.outPath, JSON.stringify(report, null, 2) + '\n')
    } catch (error) {
      stderr.write(`sim-gate: failed to write --out ${options.outPath}: ${messageOf(error)}\n`)
      return 2
    }
  }
  return verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2
}

if (import.meta.main) {
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())
  process.exitCode = await runSimGate(process.argv.slice(2), { run: processRunner(stop.signal) })
}

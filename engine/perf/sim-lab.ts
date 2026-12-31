#!/usr/bin/env node
// Native CPU SF Bay demolition scenario runner wrapper (Perf Lab Pillar 1, #2883).
//
// Usage:
//   node engine/perf/sim-lab.ts [options]
//
// Builds and runs `engine/core/src/bin/sim_lab.rs` under `--profile sim-lab` with
// zero Wasm-opt, zero SF bundle, and zero Chrome/GPU contention.

import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { formatCauses } from './causes.ts'

export const SCENARIOS = ['clay', 'tower', 'shops', 'all'] as const
export type ScenarioOption = (typeof SCENARIOS)[number]

export const TIERS = ['desktop', 'phone'] as const
export type TierOption = (typeof TIERS)[number]

export const RATES_HZ = [60, 25] as const
export type RateHzOption = (typeof RATES_HZ)[number]

export const MAX_ROCKETS = 10_000

export interface SimLabOptions {
  scenario: ScenarioOption
  rockets: number
  recoveryS: number
  hz: RateHzOption
  tier: TierOption
  bayPath: string | null
  maxRecoveryMs: number
  minRealtime: number
  maxStepMs: number | null
  json: boolean
  outPath: string | null
  noBuild: boolean
  jobs: number | null
  causes: boolean
}

export type ParseResult =
  | { kind: 'help' }
  | { kind: 'run'; options: SimLabOptions }
  | { kind: 'error'; message: string }

export interface TimingSummary {
  p50: number
  p95: number
  max: number
  total: number
}

export interface StepTimingSummary extends TimingSummary {
  steps: number
}

/** One event, cause and material of `ScenarioCauses`, as `sim_scenarios.rs` writes it. */
export interface ScenarioCauseGroup {
  event: string
  cause: string
  material: string
  count: number
  total_cells: number
  max_cells: number
  first_tick: number
  last_tick: number
  sample_body_id: number
}

export interface ScenarioCauses {
  enabled: boolean
  total: number
  dropped: number
  groups: ScenarioCauseGroup[]
}

export interface ScenarioReport {
  scenario: string
  tier: string
  hz: number
  rockets: number
  recovery_s: number
  bay: string | null
  wall_ms: number
  sim_s: number
  sim_realtime_ratio: number
  blast_ms: TimingSummary
  step_ms: StepTimingSummary
  worst_step_ms: number
  recovery_ms: number | null
  first_drain_ms: number | null
  reopenings: number
  forced_flushes: number
  max_support_depth: number
  max_solve_cells: number
  asleep_unsupported: number
  asleep_unsupported_peak: number
  final_bodies: number
  peak_bodies: number
  burning_peak: number
  burning_end: number
  pass: boolean
  failures: string[]
  /** Only from a run with `--causes`. */
  causes?: ScenarioCauses
}

export interface SimLabRunReport {
  version: number
  pass: boolean
  verdict: string
  wall_ms: number
  config: {
    scenario: string
    rockets: number
    recovery_s: number
    hz: number
    tier: string
    bay: string | null
    thresholds: {
      max_recovery_ms: number
      min_realtime: number
      max_step_ms: number | null
    }
  }
  scenarios: ScenarioReport[]
}

export interface CargoInvocation {
  manifestPath: string
  targetDir: string
  cargoArgs: string[]
  binPath: string
  binArgs: string[]
  cargoBuildJobs: string
}

export interface SimLabDeps {
  cwd?: string
  env?: NodeJS.ProcessEnv
  cpuCount?: number
  spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => SpawnSyncReturns<string>
  exists?: (path: string) => boolean
  writeOut?: (path: string, content: string) => void
  stdout?: { write: (chunk: string) => unknown }
  stderr?: { write: (chunk: string) => unknown }
}

const CORE_DIR = fileURLToPath(new URL('../core', import.meta.url))
const MANIFEST_PATH = join(CORE_DIR, 'Cargo.toml')

export const USAGE = `sim-lab — native CPU SF Bay demolition scenario runner (#2883)

Usage:
  node engine/perf/sim-lab.ts [options]
  npm --prefix engine run -s perf -- sim-lab [options]

Options:
  --scenario <clay|tower|shops|all>  Scenario to run (default: clay)
  --rockets <N>                      Number of rockets to fire at 4/s (default: 50)
  --recovery <sec>                   Simulated recovery tail seconds (default: 30)
  --hz <60|25>                       Step cadence in Hz (default: 60)
  --tier <desktop|phone>             Memory/body budget tier (default: desktop)
  --bay <path>                       Optional cooked (BAYC) or raw (BAY1) Bay pack file
  --max-recovery-ms <N>              Max simulated recovery time in ms (default: 2000)
  --min-realtime <f>                 Min simulated-to-wall realtime ratio (default: 1.0)
  --max-step-ms <f>                  Optional max single-step wall time in ms
  --causes                           Say which event, cause and material opened the queues (Pareto table)
  --out <file.json>                  Write machine-readable JSON report to file
  --json                             Print machine-readable JSON report to stdout
  --no-build                         Skip cargo build and run compiled sim-lab binary
  --jobs <N>                         Override CARGO_BUILD_JOBS (default: env or min(4, CPUs))
  -h, --help                         Show this help and exit

Exit codes:
  0  PASS (all invariants met)
  1  FAIL (one or more invariants failed)
  2  Usage, build, or execution error`

function isScenario(value: string): value is ScenarioOption {
  return value === 'clay' || value === 'tower' || value === 'shops' || value === 'all'
}

function isTier(value: string): value is TierOption {
  return value === 'desktop' || value === 'phone'
}

function parseNonNegInt(flag: string, raw: string): { ok: true; value: number } | { ok: false; error: string } {
  if (!/^\d+$/.test(raw)) return { ok: false, error: `invalid integer for ${flag}: ${raw}` }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 0) return { ok: false, error: `invalid integer for ${flag}: ${raw}` }
  return { ok: true, value: n }
}

function parsePosInt(flag: string, raw: string): { ok: true; value: number } | { ok: false; error: string } {
  const res = parseNonNegInt(flag, raw)
  if (!res.ok) return res
  if (res.value < 1) return { ok: false, error: `${flag} must be >= 1, got ${raw}` }
  return res
}

function parseFiniteFloat(
  flag: string,
  raw: string,
  minExclusive: number | null,
  minInclusive: number | null,
): { ok: true; value: number } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: false, error: `invalid number for ${flag}: ${raw}` }
  const n = Number(raw)
  if (!Number.isFinite(n)) return { ok: false, error: `invalid number for ${flag}: ${raw}` }
  if (minExclusive !== null && n <= minExclusive) {
    return { ok: false, error: `${flag} must be > ${minExclusive}, got ${raw}` }
  }
  if (minInclusive !== null && n < minInclusive) {
    return { ok: false, error: `${flag} must be >= ${minInclusive}, got ${raw}` }
  }
  return { ok: true, value: n }
}

export function resolveCallerCwd(env: NodeJS.ProcessEnv, fallbackCwd: string): string {
  const initCwd = env.INIT_CWD
  if (env.npm_lifecycle_event === 'perf' && typeof initCwd === 'string' && isAbsolute(initCwd)) {
    try {
      if (existsSync(initCwd) && statSync(initCwd).isDirectory()) return initCwd
    } catch {
      return fallbackCwd
    }
  }
  return fallbackCwd
}

const CLI_OPTIONS = {
  scenario: { type: 'string' },
  rockets: { type: 'string' },
  recovery: { type: 'string' },
  hz: { type: 'string' },
  tier: { type: 'string' },
  bay: { type: 'string' },
  'max-recovery-ms': { type: 'string' },
  'min-realtime': { type: 'string' },
  'max-step-ms': { type: 'string' },
  out: { type: 'string' },
  json: { type: 'boolean', default: false },
  'no-build': { type: 'boolean', default: false },
  jobs: { type: 'string' },
  causes: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const

function parseSimLabArgs(argv: readonly string[], cwd: string = process.cwd()): ParseResult {
  let values: ReturnType<typeof parseArgs<{ options: typeof CLI_OPTIONS; strict: true; allowPositionals: false }>>['values']
  try {
    values = parseArgs({ args: [...argv], options: CLI_OPTIONS, strict: true, allowPositionals: false }).values
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
  }

  if (values.help) return { kind: 'help' }

  const options: SimLabOptions = {
    scenario: 'clay',
    rockets: 50,
    recoveryS: 30,
    hz: 60,
    tier: 'desktop',
    bayPath: null,
    maxRecoveryMs: 2000,
    minRealtime: 1.0,
    maxStepMs: null,
    json: Boolean(values.json),
    outPath: null,
    noBuild: Boolean(values['no-build']),
    jobs: null,
    causes: Boolean(values.causes),
  }

  if (values.scenario !== undefined) {
    if (!isScenario(values.scenario)) {
      return { kind: 'error', message: `invalid --scenario ${JSON.stringify(values.scenario)} (expected ${SCENARIOS.join(', ')})` }
    }
    options.scenario = values.scenario
  }
  if (values.rockets !== undefined) {
    const parsed = parseNonNegInt('--rockets', values.rockets)
    if (!parsed.ok) return { kind: 'error', message: parsed.error }
    if (parsed.value > MAX_ROCKETS) {
      return { kind: 'error', message: `--rockets ${parsed.value} exceeds maximum ${MAX_ROCKETS}` }
    }
    options.rockets = parsed.value
  }
  if (values.recovery !== undefined) {
    const parsed = parseFiniteFloat('--recovery', values.recovery, null, 0)
    if (!parsed.ok) return { kind: 'error', message: parsed.error }
    options.recoveryS = parsed.value
  }
  if (values.hz !== undefined) {
    if (values.hz === '60') options.hz = 60
    else if (values.hz === '25') options.hz = 25
    else return { kind: 'error', message: `invalid --hz ${JSON.stringify(values.hz)} (expected 60 or 25)` }
  }
  if (values.tier !== undefined) {
    if (!isTier(values.tier)) {
      return { kind: 'error', message: `invalid --tier ${JSON.stringify(values.tier)} (expected ${TIERS.join(', ')})` }
    }
    options.tier = values.tier
  }
  if (values.bay !== undefined) {
    if (!values.bay.length) return { kind: 'error', message: 'missing value for --bay' }
    options.bayPath = resolve(cwd, values.bay)
  }
  if (values.out !== undefined) {
    if (!values.out.length) return { kind: 'error', message: 'missing value for --out' }
    options.outPath = resolve(cwd, values.out)
  }
  if (values['max-recovery-ms'] !== undefined) {
    const parsed = parseFiniteFloat('--max-recovery-ms', values['max-recovery-ms'], null, 0)
    if (!parsed.ok) return { kind: 'error', message: parsed.error }
    options.maxRecoveryMs = parsed.value
  }
  if (values['min-realtime'] !== undefined) {
    const parsed = parseFiniteFloat('--min-realtime', values['min-realtime'], 0, null)
    if (!parsed.ok) return { kind: 'error', message: parsed.error }
    options.minRealtime = parsed.value
  }
  if (values['max-step-ms'] !== undefined) {
    const parsed = parseFiniteFloat('--max-step-ms', values['max-step-ms'], 0, null)
    if (!parsed.ok) return { kind: 'error', message: parsed.error }
    options.maxStepMs = parsed.value
  }
  if (values.jobs !== undefined) {
    const parsed = parsePosInt('--jobs', values.jobs)
    if (!parsed.ok) return { kind: 'error', message: parsed.error }
    options.jobs = parsed.value
  }

  return { kind: 'run', options }
}

export { parseSimLabArgs as parseArgs }

export function buildCargoArgs(
  options: SimLabOptions,
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = cpus().length,
  cwd: string = process.cwd(),
): CargoInvocation {
  const defaultJobs = String(Math.max(1, Math.min(4, cpuCount || 1)))
  const envJobs = typeof env.CARGO_BUILD_JOBS === 'string' && /^[1-9]\d*$/.test(env.CARGO_BUILD_JOBS.trim())
    ? env.CARGO_BUILD_JOBS.trim()
    : null
  const cargoBuildJobs = options.jobs !== null ? String(options.jobs) : (envJobs ?? defaultJobs)

  const rawTargetDir =
    (typeof env.CARGO_TARGET_DIR === 'string' && env.CARGO_TARGET_DIR.trim()) ||
    (typeof env.CARGO_BUILD_TARGET_DIR === 'string' && env.CARGO_BUILD_TARGET_DIR.trim()) ||
    ''
  const targetDir = rawTargetDir ? resolve(cwd, rawTargetDir) : join(CORE_DIR, 'target')
  const exeName = process.platform === 'win32' ? 'sim-lab.exe' : 'sim-lab'
  const binPath = join(targetDir, 'sim-lab', exeName)

  const cargoArgs = [
    'build',
    '--manifest-path',
    MANIFEST_PATH,
    '--target-dir',
    targetDir,
    '--profile',
    'sim-lab',
    '--features',
    'offline-tools',
    '--bin',
    'sim-lab',
  ]

  const binArgs = [
    '--scenario',
    options.scenario,
    '--rockets',
    String(options.rockets),
    '--recovery',
    String(options.recoveryS),
    '--hz',
    String(options.hz),
    '--tier',
    options.tier,
    '--max-recovery-ms',
    String(options.maxRecoveryMs),
    '--min-realtime',
    String(options.minRealtime),
  ]
  if (options.bayPath !== null) {
    binArgs.push('--bay', options.bayPath)
  }
  if (options.maxStepMs !== null) {
    binArgs.push('--max-step-ms', String(options.maxStepMs))
  }
  if (options.causes) binArgs.push('--causes')
  // Always request JSON from the Rust binary so the Node wrapper can both save `--out`
  // and render a consistent human summary table or forward raw JSON cleanly.
  binArgs.push('--json')

  return {
    manifestPath: MANIFEST_PATH,
    targetDir,
    cargoArgs,
    binPath,
    binArgs,
    cargoBuildJobs,
  }
}

function asObject(value: unknown, label: string): object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`sim-lab report ${label} must be an object`)
  }
  return value
}

function readNum(obj: object, key: string): number {
  const v: unknown = Reflect.get(obj, key)
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`sim-lab report missing finite number "${key}"`)
  }
  return v
}

function readOptNum(obj: object, key: string): number | null {
  const v: unknown = Reflect.get(obj, key)
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`sim-lab report "${key}" must be a finite number or null`)
  }
  return v
}

function readStr(obj: object, key: string): string {
  const v: unknown = Reflect.get(obj, key)
  if (typeof v !== 'string') {
    throw new Error(`sim-lab report missing string "${key}"`)
  }
  return v
}

function readOptStr(obj: object, key: string): string | null {
  const v: unknown = Reflect.get(obj, key)
  if (v === null || v === undefined) return null
  if (typeof v !== 'string') {
    throw new Error(`sim-lab report "${key}" must be a string or null`)
  }
  return v
}

function readBool(obj: object, key: string): boolean {
  const v: unknown = Reflect.get(obj, key)
  if (typeof v !== 'boolean') {
    throw new Error(`sim-lab report missing boolean "${key}"`)
  }
  return v
}

function readTiming(obj: object, key: string): TimingSummary {
  const rec = asObject(Reflect.get(obj, key), key)
  return {
    p50: readNum(rec, 'p50'),
    p95: readNum(rec, 'p95'),
    max: readNum(rec, 'max'),
    total: readNum(rec, 'total'),
  }
}

function readStepTiming(obj: object, key: string): StepTimingSummary {
  const rec = asObject(Reflect.get(obj, key), key)
  return {
    p50: readNum(rec, 'p50'),
    p95: readNum(rec, 'p95'),
    max: readNum(rec, 'max'),
    total: readNum(rec, 'total'),
    steps: readNum(rec, 'steps'),
  }
}

function readCauses(obj: object): ScenarioCauses {
  const rawGroups: unknown = Reflect.get(obj, 'groups')
  if (!Array.isArray(rawGroups)) throw new Error('sim-lab report missing "causes.groups" array')
  return {
    enabled: readBool(obj, 'enabled'),
    total: readNum(obj, 'total'),
    dropped: readNum(obj, 'dropped'),
    groups: rawGroups.map((entry, i) => {
      const rec = asObject(entry, `causes.groups[${i}]`)
      return {
        event: readStr(rec, 'event'),
        cause: readStr(rec, 'cause'),
        material: readStr(rec, 'material'),
        count: readNum(rec, 'count'),
        total_cells: readNum(rec, 'total_cells'),
        max_cells: readNum(rec, 'max_cells'),
        first_tick: readNum(rec, 'first_tick'),
        last_tick: readNum(rec, 'last_tick'),
        sample_body_id: readNum(rec, 'sample_body_id'),
      }
    }),
  }
}

export function extractRunnerError(rawStdout: string, rawStderr: string): string {
  if (rawStdout) {
    try {
      const parsed: unknown = JSON.parse(rawStdout)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const msg: unknown = Reflect.get(parsed, 'error')
        if (typeof msg === 'string' && msg.trim()) return msg.trim()
      }
    } catch {
      // Non-JSON stdout; fall back to stderr/stdout text below.
    }
  }
  return rawStderr || rawStdout
}

export function parseSimLabJson(raw: string): SimLabRunReport {
  const parsed: unknown = JSON.parse(raw)
  const root = asObject(parsed, 'root')
  const configRec = asObject(Reflect.get(root, 'config'), 'config')
  const threshRec = asObject(Reflect.get(configRec, 'thresholds'), 'config.thresholds')
  const rawScenarios: unknown = Reflect.get(root, 'scenarios')
  if (!Array.isArray(rawScenarios)) {
    throw new Error('sim-lab report missing "scenarios" array')
  }

  const scenarios: ScenarioReport[] = rawScenarios.map((entry, idx) => {
    const rec = asObject(entry, `scenarios[${idx}]`)
    const rawFailures: unknown = Reflect.get(rec, 'failures')
    if (!Array.isArray(rawFailures) || !rawFailures.every((f): f is string => typeof f === 'string')) {
      throw new Error(`sim-lab report scenarios[${idx}].failures must be a string[]`)
    }
    const rawCauses: unknown = Reflect.get(rec, 'causes')
    return {
      scenario: readStr(rec, 'scenario'),
      tier: readStr(rec, 'tier'),
      hz: readNum(rec, 'hz'),
      rockets: readNum(rec, 'rockets'),
      recovery_s: readNum(rec, 'recovery_s'),
      bay: readOptStr(rec, 'bay'),
      wall_ms: readNum(rec, 'wall_ms'),
      sim_s: readNum(rec, 'sim_s'),
      sim_realtime_ratio: readNum(rec, 'sim_realtime_ratio'),
      blast_ms: readTiming(rec, 'blast_ms'),
      step_ms: readStepTiming(rec, 'step_ms'),
      worst_step_ms: readNum(rec, 'worst_step_ms'),
      recovery_ms: readOptNum(rec, 'recovery_ms'),
      first_drain_ms: readOptNum(rec, 'first_drain_ms'),
      reopenings: readNum(rec, 'reopenings'),
      forced_flushes: readNum(rec, 'forced_flushes'),
      max_support_depth: readNum(rec, 'max_support_depth'),
      max_solve_cells: readNum(rec, 'max_solve_cells'),
      asleep_unsupported: readNum(rec, 'asleep_unsupported'),
      asleep_unsupported_peak: readNum(rec, 'asleep_unsupported_peak'),
      final_bodies: readNum(rec, 'final_bodies'),
      peak_bodies: readNum(rec, 'peak_bodies'),
      burning_peak: readNum(rec, 'burning_peak'),
      burning_end: readNum(rec, 'burning_end'),
      pass: readBool(rec, 'pass'),
      failures: [...rawFailures],
      ...(rawCauses === undefined ? {} : { causes: readCauses(asObject(rawCauses, `scenarios[${idx}].causes`)) }),
    }
  })

  return {
    version: readNum(root, 'version'),
    pass: readBool(root, 'pass'),
    verdict: readStr(root, 'verdict'),
    wall_ms: readNum(root, 'wall_ms'),
    config: {
      scenario: readStr(configRec, 'scenario'),
      rockets: readNum(configRec, 'rockets'),
      recovery_s: readNum(configRec, 'recovery_s'),
      hz: readNum(configRec, 'hz'),
      tier: readStr(configRec, 'tier'),
      bay: readOptStr(configRec, 'bay'),
      thresholds: {
        max_recovery_ms: readNum(threshRec, 'max_recovery_ms'),
        min_realtime: readNum(threshRec, 'min_realtime'),
        max_step_ms: readOptNum(threshRec, 'max_step_ms'),
      },
    },
    scenarios,
  }
}

/** The Pareto table of one scenario, none for a run without `--causes`. */
export function formatScenarioCauses(s: ScenarioReport): string[] {
  if (!s.causes) return []
  return formatCauses({
    total: s.causes.total,
    dropped: s.causes.dropped,
    groups: s.causes.groups.map((g) => ({
      event: g.event, cause: g.cause, material: g.material, count: g.count, totalCells: g.total_cells, maxCells: g.max_cells,
      firstTick: g.first_tick, lastTick: g.last_tick, sampleBodyId: g.sample_body_id,
    })),
  }, s.scenario)
}

export function formatSimLabReport(report: SimLabRunReport): string {
  const header = [
    'SCENARIO'.padEnd(8),
    'STATE'.padEnd(6),
    'WALL(ms)'.padStart(9),
    'SIM(s)'.padStart(7),
    'SPEED'.padStart(8),
    'STEP_MAX'.padStart(9),
    'BLAST_P95'.padStart(10),
    'RECOV(ms)'.padStart(10),
    'REOPEN'.padStart(7),
    'FLUSH'.padStart(6),
    'UNSUP'.padStart(7),
    'BODIES'.padStart(10),
    'FIRE'.padStart(10),
  ].join(' ')

  const lines: string[] = [
    `sim-lab (${report.config.tier} @ ${report.config.hz} Hz, ${report.config.rockets} rockets, ${report.config.recovery_s.toFixed(1)}s recovery)`,
    header,
    '-'.repeat(header.length),
  ]

  for (const s of report.scenarios) {
    const recov = s.recovery_ms === null ? 'OPEN' : s.recovery_ms.toFixed(1)
    const unsup = `${s.asleep_unsupported}/${s.asleep_unsupported_peak}`
    const bodies = `${s.final_bodies}/${s.peak_bodies}`
    const fire = `${s.burning_end}/${s.burning_peak}`
    lines.push([
      s.scenario.padEnd(8),
      (s.pass ? 'PASS' : 'FAIL').padEnd(6),
      s.wall_ms.toFixed(1).padStart(9),
      s.sim_s.toFixed(2).padStart(7),
      `${s.sim_realtime_ratio.toFixed(1)}x`.padStart(8),
      `${s.worst_step_ms.toFixed(2)}ms`.padStart(9),
      `${s.blast_ms.p95.toFixed(2)}ms`.padStart(10),
      recov.padStart(10),
      String(s.reopenings).padStart(7),
      String(s.forced_flushes).padStart(6),
      unsup.padStart(7),
      bodies.padStart(10),
      fire.padStart(10),
    ].join(' '))
    for (const failure of s.failures) {
      lines.push(`  FAIL [${s.scenario}]: ${failure}`)
    }
  }

  for (const s of report.scenarios) {
    const causes = formatScenarioCauses(s)
    if (causes.length) lines.push('', ...causes, '')
  }

  lines.push(
    `verdict: ${report.verdict} (${report.scenarios.length} scenario${report.scenarios.length === 1 ? '' : 's'}, total wall ${report.wall_ms.toFixed(1)} ms)`,
  )
  return lines.join('\n')
}

export async function runSimLab(argv: readonly string[], deps: SimLabDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const callerCwd = resolveCallerCwd(env, deps.cwd ?? process.cwd())
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const spawn = deps.spawn ?? spawnSync
  const exists = deps.exists ?? existsSync
  const writeOut = deps.writeOut ?? ((outPath: string, content: string) => {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, content, 'utf8')
  })

  const parsed = parseSimLabArgs(argv, callerCwd)
  if (parsed.kind === 'help') {
    stdout.write(`${USAGE}\n`)
    return 0
  }
  if (parsed.kind === 'error') {
    stderr.write(`sim-lab: ${parsed.message}\n\n${USAGE}\n`)
    return 2
  }

  const { options } = parsed
  const invocation = buildCargoArgs(options, env, deps.cpuCount ?? cpus().length, callerCwd)
  const childEnv: NodeJS.ProcessEnv = { ...env, CARGO_BUILD_JOBS: invocation.cargoBuildJobs }

  if (!options.noBuild) {
    const buildRes = spawn('cargo', invocation.cargoArgs, {
      cwd: CORE_DIR,
      env: childEnv,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (buildRes.error) {
      stderr.write(`sim-lab: failed to run cargo: ${buildRes.error.message}\n`)
      return 2
    }
    if (buildRes.status !== 0) {
      const detail = `${buildRes.stderr ?? ''}${buildRes.stdout ?? ''}`.trim()
      stderr.write(`sim-lab: cargo build failed (exit ${buildRes.status ?? 1})\n${detail ? `${detail}\n` : ''}`)
      return 2
    }
  } else if (!exists(invocation.binPath)) {
    stderr.write(`sim-lab: --no-build requested but compiled binary is missing at ${invocation.binPath}\n`)
    return 2
  }

  const runRes = spawn(invocation.binPath, invocation.binArgs, {
    cwd: callerCwd,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (runRes.error) {
    stderr.write(`sim-lab: failed to run ${invocation.binPath}: ${runRes.error.message}\n`)
    return 2
  }

  const rawStdout = (runRes.stdout ?? '').trim()
  const rawStderr = (runRes.stderr ?? '').trim()
  if (runRes.status !== 0 && runRes.status !== 1) {
    const detail = extractRunnerError(rawStdout, rawStderr)
    stderr.write(
      detail
        ? `sim-lab: ${detail}\n`
        : `sim-lab: runner exited with code ${runRes.status ?? 2}\n`,
    )
    return 2
  }

  let report: SimLabRunReport
  try {
    report = parseSimLabJson(rawStdout)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    stderr.write(`sim-lab: invalid JSON from native runner: ${msg}\n`)
    return 2
  }

  if (options.json) {
    stdout.write(`${JSON.stringify(report)}\n`)
  } else {
    stdout.write(`${formatSimLabReport(report)}\n`)
  }

  if (options.outPath !== null) {
    const prettyJson = `${JSON.stringify(report, null, 2)}\n`
    try {
      writeOut(options.outPath, prettyJson)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      stderr.write(`sim-lab: failed to write --out ${options.outPath}: ${msg}\n`)
      return 2
    }
  }

  return report.pass ? 0 : 1
}

if (import.meta.main) {
  process.exitCode = await runSimLab(process.argv.slice(2))
}

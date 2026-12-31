// Offline Nsight Compute CSV reader. Only "run" starts a profiler (for CUDA workloads).
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const permissionHelp = 'NVIDIA performance counters are restricted. Ask the administrator about an authorized sudo run or enabling profiling (NVreg_RestrictProfilingToAdminUsers=0) or use parse on a saved CSV.'
const installHelp = 'Install NVIDIA Nsight Compute and set NCU_BIN or add ncu to PATH.'

interface Discovery {
  uid?: number
  env?: NodeJS.ProcessEnv
  platform?: string
  paramsPath?: string
  standardDirs?: string[]
}

function findFile(paths: string[], mode: number) {
  for (const path of paths) {
    try {
      accessSync(path, mode)
      if (statSync(path).isFile()) return resolve(path)
    } catch { /* Absent or inaccessible installation. */ }
  }
  return null
}

export function detectGpuCounterTools({
  uid = process.getuid?.(), env = process.env, platform = process.platform, paramsPath = '/proc/driver/nvidia/params',
  standardDirs = ['/usr/local/cuda/bin', ...globSync('/opt/nvidia/nsight-{compute,systems}*{,/bin,/*,/*/bin}')],
}: Discovery = {}) {
  const dirs = [...(env.PATH ?? '').split(delimiter).filter(Boolean), ...standardDirs]
  const binary = (name: string, override?: string) => findFile(
    override ? [override] : dirs.map(dir => join(dir, platform === 'win32' ? name + '.exe' : name)), constants.X_OK)
  const ncu = binary('ncu', env.NCU_BIN)
  const nsys = binary('nsys', env.NSYS_BIN)
  const libraries = [...(env.LD_LIBRARY_PATH ?? '').split(delimiter).filter(Boolean),
    '/usr/local/cuda/lib64', '/usr/local/cuda/extras/CUPTI/lib64', '/usr/lib/x86_64-linux-gnu', '/usr/lib64']
  const cupti = findFile(libraries.flatMap(dir => globSync(join(dir, 'libcupti.so*'))), constants.R_OK)
  let adminOnly: boolean | null = null
  if (platform === 'linux') {
    try {
      const flag = readFileSync(paramsPath, 'utf8').match(/^\s*(?:RmProfilingAdminOnly|(?:NVreg_)?RestrictProfilingToAdminUsers)\s*[:=]\s*([01])\b/m)
      if (flag) adminOnly = flag[1] === '1'
    } catch { /* The driver setting is unknown. ncu may still report ERR_NVGPUCTRPERM. */ }
  }
  const restricted = adminOnly && uid !== 0
  const status = !ncu ? 'missing_binary' : restricted ? 'permission_restricted' : 'available'
  const remediation = [!ncu && installHelp, restricted && permissionHelp, !nsys && 'For timelines install Nsight Systems or set NSYS_BIN.'].filter(Boolean).join(' ')
  return { status, ncu, nsys, cupti, adminOnly, remediation }
}

type WarpState = { reason: string } & (
  | { pct: number; warpsPerIssue?: number }
  | { pct?: undefined; warpsPerIssue: number }
)
export interface Metrics {
  smPct?: number
  l1TexPct?: number
  l1Pct?: number
  l2Pct?: number
  dramPct?: number
  occupancyPct?: number
  durationUs?: number
  stalls?: WarpState[]
}

// Compare mixed captures by the fraction of each unit's warning threshold.
function stallStrength(state: WarpState) {
  return state.pct === undefined ? state.warpsPerIssue / 2 : state.pct / 25
}

function formatStall(state: WarpState) {
  return state.pct === undefined ? `${state.warpsPerIssue} warps/issue` : `${Number(state.pct.toFixed(2))}%`
}

function rankStalls(states: WarpState[]) {
  const selection = (s: WarpState) => s.reason === 'selected' || s.reason === 'not_selected'
  // Selection states contribute to active warps, but never describe stalls.
  // Without them a partial list has no reliable percentage denominator.
  const total = states.some(s => selection(s) && s.warpsPerIssue !== undefined)
    ? states.reduce((sum, s) => sum + (s.warpsPerIssue ?? 0), 0) : 0
  return states.filter(s => !selection(s)).map((s): WarpState => {
    if (s.pct !== undefined) return { reason: s.reason, pct: s.pct }
    return total > 0 ? { reason: s.reason, pct: 100 * s.warpsPerIssue / total } : s
  }).sort((a, b) => stallStrength(b) - stallStrength(a))
}

export function classifyBottleneck(m: Metrics) {
  return classify(m, rankStalls(m.stalls ?? [])[0])
}

function classify(m: Metrics, stall?: WarpState) {
  const loads = [
    { limiter: 'memory-dram', pct: m.dramPct ?? 0 },
    { limiter: 'tex-l1', pct: Math.max(m.l1TexPct ?? 0, m.l1Pct ?? 0) },
    { limiter: 'l2-cache', pct: m.l2Pct ?? 0 },
    { limiter: 'compute-sm', pct: m.smPct ?? 0 },
  ].sort((a, b) => b.pct - a.pct)
  const peak = loads[0]
  // Heuristic: call a unit saturated above 70% only with a five-point lead.
  if (peak.pct >= 70 && peak.pct - loads[1].pct >= 5) {
    return { limiter: peak.limiter, reason: `${peak.limiter} reaches ${peak.pct}% of peak throughput` }
  }
  if (peak.pct < 70 && stall && stallStrength(stall) >= 1) {
    return { limiter: 'latency-stall', reason: `${stall.reason} at ${formatStall(stall)}` }
  }
  return { limiter: 'balanced', reason: 'No clear dominant unit or stall in the reported counters' }
}

function fields(line: string) {
  const row: string[] = []
  let field = '', quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"') {
      if (quoted && line[i + 1] === '"') { field += '"'; i++ }
      else quoted = !quoted
    } else if (c === ',' && !quoted) {
      row.push(field.trim())
      field = ''
    } else field += c
  }
  if (quoted) return null // Interleaved application output need not be CSV.
  row.push(field.trim())
  return row
}

const names = new Map<string, Exclude<keyof Metrics, 'stalls'>>([
  ['sm__throughput.avg.pct_of_peak_sustained_elapsed', 'smPct'], ['compute (sm) throughput', 'smPct'],
  ['l1tex__throughput.avg.pct_of_peak_sustained_active', 'l1TexPct'], ['texture throughput', 'l1TexPct'],
  ['l1tex__throughput.avg.pct_of_peak_sustained_elapsed', 'l1Pct'], ['l1/tex cache throughput', 'l1Pct'],
  ['lts__throughput.avg.pct_of_peak_sustained_elapsed', 'l2Pct'], ['l2 cache throughput', 'l2Pct'],
  ['dram__throughput.avg.pct_of_peak_sustained_elapsed', 'dramPct'], ['dram throughput', 'dramPct'],
  ['sm__warps_active.avg.pct_of_peak_sustained_active', 'occupancyPct'], ['achieved occupancy', 'occupancyPct'],
  ['gpu__time_duration.sum', 'durationUs'], ['duration', 'durationUs'],
])

function record(metrics: Metrics, name: string, unit: string, raw: string) {
  const key = names.get(name)
  const perIssue = /^smsp__average_warps_issue_stalled_(\w+)_per_issue_active(?:\.ratio)?$/.exec(name)
  const stall = perIssue ?? /^smsp__warp_issue_stalled_(\w+)_per_warp_active\.pct$/.exec(name)
  if (!key && !stall) return false
  let numeric = raw.trim().replace(/\s+|%$/g, '')
  if (!numeric) return false
  // NCU prints grouped integers and decimal values, e.g. 1,234.50 or 1.234,50.
  if (numeric.includes(',')) {
    const grouped = /^\d{1,3}(,\d{3})+$/.test(numeric)
    if ((grouped && unit !== '%' && !perIssue) || numeric.lastIndexOf('.') > numeric.lastIndexOf(',')) numeric = numeric.replaceAll(',', '')
    else numeric = numeric.replaceAll('.', '').replace(',', '.')
  }
  const value = Number(numeric)
  if (!Number.isFinite(value)) return false
  if (key === 'durationUs') {
    const scale = new Map([['ns', .001], ['nsecond', .001], ['us', 1], ['µs', 1], ['μs', 1], ['usecond', 1],
      ['ms', 1000], ['msecond', 1000], ['s', 1e6], ['second', 1e6], ['', name === 'duration' ? 1 : .001]]).get(unit)
    if (scale === undefined) return false
    metrics.durationUs = value * scale
  } else if (stall) {
    if (!perIssue && unit && unit !== '%') return false
    const states = metrics.stalls ??= []
    const reason = stall[1], ratio = perIssue && unit !== '%'
    // Retain both measurements until the launch's complete denominator is known.
    const previous = states.find(s => s.reason === reason)
    if (!previous) states.push(ratio ? { reason, warpsPerIssue: value } : { reason, pct: value })
    else if (ratio) previous.warpsPerIssue = value
    else previous.pct = value
  } else if (key) {
    if (unit && unit !== '%') return false
    metrics[key] = value
  }
  return true
}

// Details output has one row per metric. Raw output has a second header with units
// and one row per launch. ID alone can repeat across profiled child processes.
export function parseNcuCsv(csvText: string) {
  const launches = new Map<string, { id: string; processId: string; kernel: string; metrics: Metrics }>()
  let header: string[] = [], units: string[] = []
  for (const line of csvText.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('==')) continue
    const row = fields(line)
    if (!row || row.length < 2) continue
    const lower = row.map(s => s.toLowerCase())
    if (lower.includes('metric name') || lower.includes('kernel name') || (lower.includes('id') && lower.includes('kernel'))) {
      header = lower
      units = []
      continue
    }
    if (!header.length || row.length !== header.length) continue
    const get = (k: string) => row[header.indexOf(k)] ?? ''
    const id = get('id'), processId = get('process id'), kernel = get('kernel name') || get('kernel')
    if (!kernel && !id && !get('metric name')) { units = row; continue }
    const key = JSON.stringify([processId, id, kernel])
    const launch = launches.get(key) ?? { id, processId, kernel: kernel || '(unknown)', metrics: {} }
    const add = (metric: string, unit: string, value: string) => {
      if (record(launch.metrics, metric.toLowerCase(), unit, value)) launches.set(key, launch)
    }
    if (get('metric name')) add(get('metric name'), get('metric unit') || get('unit'), get('metric value') || get('value'))
    else header.forEach((metric, i) => add(metric, units[i] ?? '', row[i] ?? ''))
  }
  return Array.from(launches.values(), launch => {
    const { metrics } = launch
    if (metrics.stalls) metrics.stalls = rankStalls(metrics.stalls)
    return { ...launch, bottleneck: classify(metrics, metrics.stalls?.[0]) }
  })
}

export function parseNcuReport(raw: string) {
  if (/ERR_NVGPUCTRPERM|permission.*performance counters/i.test(raw)) throw Error(permissionHelp)
  const kernels = parseNcuCsv(raw)
  if (!kernels.length) throw Error('No recognized metrics. Supply ncu --csv output from a CUDA workload.')
  return { kernels }
}

export function profile(command: string[], set: string, kernel?: string, tools = detectGpuCounterTools()) {
  if (!tools.ncu || tools.status !== 'available') throw Error(tools.remediation)
  const temp = mkdtempSync(join(tmpdir(), 'gpu-counters-'))
  try {
    // Separate profiler output from arbitrary application stdout, including in JSON mode.
    const log = join(temp, 'metrics.csv')
    const args = ['--csv', '--page', 'raw', '--print-units', 'base', '--log-file', log, '--set', set]
    if (kernel) args.push('--kernel-name', kernel)
    const result = spawnSync(tools.ncu, [...args, ...command], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['inherit', 'ignore', 'pipe'] })
    if (result.error) throw result.error
    const raw = existsSync(log) ? readFileSync(log, 'utf8') : ''
    const diagnostic = result.stderr + '\n' + raw
    if (/ERR_NVGPUCTRPERM/i.test(diagnostic)) throw Error(permissionHelp)
    if (result.status !== 0) throw Error(`ncu failed (${result.status ?? result.signal}): ${diagnostic.trim().slice(-800)}`)
    return parseNcuReport(raw)
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

const usage = `node engine/perf/gpu-counters.ts status [--json]
  parse <ncu.csv> [--top N] [--json] [--out <file>]   Show N longest launches
  run [--ncu-set full] [--kernel <name>] [--json] [--out <file>] -- <CUDA command ...>
Set NCU_BIN / NSYS_BIN to override discovery. --out always saves JSON.`

function main(args: string[]) {
  const split = args.indexOf('--')
  const command = split < 0 ? [] : args.slice(split + 1)
  const string = { type: 'string' } as const
  const { positionals, values: opts } = parseArgs({ args: split < 0 ? args : args.slice(0, split), allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, top: string, kernel: string, 'ncu-set': string, out: string } })
  if (opts.help) return console.log(usage)
  const [mode, file] = positionals
  if (!['status', 'parse', 'run'].includes(mode) || positionals.length !== (mode === 'parse' ? 2 : 1)
    || (mode === 'run' ? !command[0] || command[0].startsWith('-') : split >= 0 || opts.kernel !== undefined || opts['ncu-set'] !== undefined)
    || (mode !== 'parse' && opts.top !== undefined)) throw Error(usage)
  for (const [name, value] of Object.entries(opts)) if (typeof value === 'string' && !value.trim()) throw Error(`Missing --${name} value`)
  const top = Number(opts.top ?? Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(top) || top < 1) throw Error('--top must be a positive integer')
  if (opts.out) {
    if (existsSync(opts.out) && !statSync(opts.out).isFile()) throw Error('--out must be a file')
    if (file && resolve(file) === resolve(opts.out)) throw Error('--out would overwrite the input')
    mkdirSync(dirname(opts.out), { recursive: true })
    accessSync(existsSync(opts.out) ? opts.out : dirname(opts.out), constants.W_OK)
  }
  function emit(report: object, text: string) {
    const json = JSON.stringify(report, null, 2) + '\n'
    process.stdout.write(opts.json ? json : text + '\n')
    if (opts.out) writeFileSync(opts.out, json)
  }
  if (mode === 'status') {
    const tools = detectGpuCounterTools()
    return emit(tools, Object.entries(tools).map(([k, v]) => `${k}: ${v ?? (k === 'adminOnly' ? 'unknown' : 'missing')}`).join('\n'))
  }
  const report = mode === 'run' ? profile(command, opts['ncu-set'] ?? 'full', opts.kernel) : parseNcuReport(readFileSync(file, 'utf8'))
  const kernels = report.kernels.sort((a, b) => (b.metrics.durationUs ?? -1) - (a.metrics.durationUs ?? -1)).slice(0, top)
  emit({ kernels }, kernels.map(({ kernel, metrics, bottleneck }) => {
    const { stalls, ...values } = metrics
    const summary = Object.entries(values).map(([k, v]) => k + '=' + v).join(' ')
    return `${kernel} | ${bottleneck.limiter} | ${bottleneck.reason}\n  ${summary} ${stalls?.map(s => s.reason + '=' + formatStall(s)).join(' ') ?? ''}`
  }).join('\n'))
}

if (import.meta.main) {
  try { main(process.argv.slice(2)) }
  catch (error) { console.error('gpu-counters:', error instanceof Error ? error.message : error); process.exitCode = 2 }
}

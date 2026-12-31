// node engine/perf/gpu-counters.test.ts --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { classifyBottleneck, detectGpuCounterTools, parseNcuCsv, parseNcuReport } from './gpu-counters.ts'

const csv = `==PROF== Disconnected from process 42
"ID","Process ID","Kernel Name","Section Name","Metric Name","Metric Unit","Metric Value"
"0","42","shade<int, float>","GPU Speed Of Light Throughput","Duration","us","1,234.56"
"0","42","shade<int, float>","GPU Speed Of Light Throughput","Compute (SM) Throughput","%","41,25"
"0","42","shade<int, float>","GPU Speed Of Light Throughput","DRAM Throughput","%","92.7"
"0","42","shade<int, float>","Memory Workload Analysis","DRAM Throughput","Gbyte/s","341.92"
"0","42","shade<int, float>","Occupancy","Achieved Occupancy","%","49"
"0","42","shade<int, float>","GPU Speed Of Light Throughput","Elapsed Cycles","cycle","32,000"
"1","42","tiny ""test""","Speed Of Light","Duration","msecond","0.05"
"1","42","tiny ""test""","Speed Of Light","DRAM Throughput","%","n/a"`

test('details rows group by launch and preserve CSV names, scales and missing values', () => {
  const { kernels } = parseNcuReport(csv)
  assert.equal(kernels.length, 2)
  assert.equal(kernels[0].kernel, 'shade<int, float>')
  assert.deepEqual(kernels[0].metrics, { durationUs: 1234.56, smPct: 41.25, dramPct: 92.7, occupancyPct: 49 })
  assert.equal(kernels[0].bottleneck.limiter, 'memory-dram')
  assert.equal(kernels[1].kernel, 'tiny "test"')
  assert.deepEqual(kernels[1].metrics, { durationUs: 50 })
})

test('raw page reads horizontal units and separates child processes', () => {
  const [a, b] = parseNcuCsv(`"ID","Process ID","Kernel Name","gpu__time_duration.sum","sm__throughput.avg.pct_of_peak_sustained_elapsed","l1tex__throughput.avg.pct_of_peak_sustained_active","l1tex__throughput.avg.pct_of_peak_sustained_elapsed","lts__throughput.avg.pct_of_peak_sustained_elapsed","dram__throughput.avg.pct_of_peak_sustained_elapsed","sm__warps_active.avg.pct_of_peak_sustained_active"
"","","","nsecond","%","%","%","%","%","%"
0,42,blur,"2,600",17,18,21,94,20,52
0,43,blur,400,95,1,2,3,4,5`)
  assert.deepEqual(a.metrics, { durationUs: 2.6, smPct: 17, l1TexPct: 18, l1Pct: 21, l2Pct: 94, dramPct: 20, occupancyPct: 52 })
  assert.equal(a.bottleneck.limiter, 'l2-cache')
  assert.equal(b.bottleneck.limiter, 'compute-sm')
})

test('flat metric rows rank stalls, preserving underscores', () => {
  const reasons = ['short_scoreboard', 'long_scoreboard', 'tex_throttle', 'math_pipe_throttle']
  const rows = reasons.map((s, i) => `0,warp,smsp__warp_issue_stalled_${s}_per_warp_active.pct,%,${10 * i}`)
  const [row] = parseNcuCsv(['ID,Kernel Name,Metric Name,Metric Unit,Metric Value', ...rows].join('\r\n'))
  assert.deepEqual(row.metrics.stalls?.map(s => s.reason), reasons.reverse())
  assert.equal(row.bottleneck.limiter, 'latency-stall')
  assert.match(row.bottleneck.reason, /math_pipe_throttle/)
})

test('decimal comma percentages, repeated headers and kernel names resembling headers', () => {
  const [launch] = parseNcuCsv(`ID,Kernel Name,Metric Name,Metric Unit,Metric Value
0,kernel,sm__throughput.avg.pct_of_peak_sustained_elapsed,%,"88,125"
ID,Kernel Name,Metric Name,Metric Unit,Metric Value
0,kernel,gpu__time_duration.sum,us,"1.234,50"`)
  assert.deepEqual(launch.metrics, { smPct: 88.125, durationUs: 1234.5 })
})

test('near ties and sparse captures avoid false saturation', () => {
  assert.equal(classifyBottleneck({}).limiter, 'balanced')
  assert.equal(classifyBottleneck({ dramPct: 92, smPct: 91 }).limiter, 'balanced')
  assert.equal(classifyBottleneck({ l1TexPct: 80, l1Pct: 78 }).limiter, 'tex-l1')
  assert.throws(() => parseNcuReport('==ERROR== ERR_NVGPUCTRPERM'), /NVreg/)
  assert.throws(() => parseNcuReport('unrelated data'), /No recognized/)
})

function temporary(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'counters-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('discovery checks executable paths and both driver parameter spellings without spawning tools', t => {
  const dir = temporary(t), ncu = join(dir, 'ncu'), paramsPath = join(dir, 'params')
  const opts = { uid: 1000, platform: 'linux', paramsPath, standardDirs: [], env: { PATH: dir, NSYS_BIN: process.execPath } }
  assert.equal(detectGpuCounterTools(opts).status, 'missing_binary')
  writeFileSync(ncu, '', { mode: 0o755 })
  assert.equal(detectGpuCounterTools(opts).adminOnly, null)
  for (const key of ['RmProfilingAdminOnly: ', 'RestrictProfilingToAdminUsers=']) {
    writeFileSync(paramsPath, key + '1')
    const tools = detectGpuCounterTools(opts)
    assert.equal(tools.status, 'permission_restricted')
    assert.equal(tools.nsys, process.execPath)
    assert.equal(tools.ncu, ncu)
    assert.match(tools.remediation, /NVreg/)
    writeFileSync(paramsPath, key + '0')
    assert.equal(detectGpuCounterTools(opts).status, 'available')
  }
})

function cli(...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, 'gpu-counters.ts'), ...args], {
    encoding: 'utf8', env: { ...process.env, NCU_BIN: join(import.meta.dirname, 'absent-ncu') },
  })
}

test('CLI status and parse work offline, --top limits launches and --out gets JSON', t => {
  const dir = temporary(t), file = join(dir, 'in.csv'), out = join(dir, 'reports', 'out.json')
  writeFileSync(file, csv)
  const status = cli('status', '--json')
  assert.equal(status.status, 0)
  assert.equal(JSON.parse(status.stdout).status, 'missing_binary')
  const parsed = cli('parse', file, '--top', '1', '--out', out, '--json')
  assert.equal(parsed.status, 0, parsed.stderr)
  assert.equal(readFileSync(out, 'utf8'), parsed.stdout)
  assert.deepEqual(JSON.parse(parsed.stdout), { kernels: parseNcuCsv(csv).slice(0, 1) })
})

test('CLI reports missing profiler and invalid arguments with exit 2', () => {
  const result = cli('run', '--ncu-set', 'full', '--kernel', 'a', '--', 'noop')
  assert.equal(result.status, 2)
  assert.match(result.stderr, /NCU_BIN/)
  const invalid = cli('run', '--out', tmpdir(), '--', 'noop')
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /--out/)
  assert.equal(cli('parse', 'missing', '--top', '0').status, 2)
  assert.equal(cli('run').status, 2)
  assert.equal(cli('-h').status, 0)
})

const triage = `ID,Kernel Name,Metric Name,Metric Unit,Metric Value
0,shade,smsp__average_warps_issue_stalled_long_scoreboard_per_issue_active.ratio,ratio,"0,400"
0,shade,smsp__average_warps_issue_stalled_wait_per_issue_active.ratio,cycle,0.125
0,shade,smsp__average_warps_issue_stalled_not_selected_per_issue_active.ratio,,0.45`

test('Compute Triage ratios rank by issue activity even with stray quotes in the log', () => {
  const [row] = parseNcuCsv('Loading 3" texture\n' + triage + '\nDone, "bye')
  const stalls = row.metrics.stalls
  assert.ok(stalls)
  assert.deepEqual(stalls.map(s => s.reason), ['long_scoreboard', 'wait'])
  assert.ok(Math.abs((stalls[0].pct ?? 0) - 100 * .4 / .975) < 1e-8)
  assert.equal(row.bottleneck.limiter, 'latency-stall')
  assert.match(row.bottleneck.reason, /long_scoreboard/)
})

test('neither selection state can mask a latency stall', () => {
  const stalls = [{ reason: 'selected', pct: 15 }, { reason: 'not_selected', pct: 45 }, { reason: 'long_scoreboard', pct: 40 }]
  assert.equal(classifyBottleneck({ stalls }).limiter, 'latency-stall')
  assert.equal(classifyBottleneck({ stalls: stalls.slice(0, 2) }).limiter, 'balanced')
})

test('text status distinguishes an absent binary from unknown permissions', () => {
  assert.match(cli('status').stdout, /ncu: missing/)
})

test('admin-only policy permits root and run uses the portable full set with room for verbose diagnostics', async t => {
  const dir = temporary(t), paramsPath = join(dir, 'params'), ncu = join(dir, 'ncu')
  writeFileSync(paramsPath, 'RmProfilingAdminOnly: 1')
  // Only this stub runs. It checks the arguments and never starts the named command.
  writeFileSync(ncu, `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes('--metrics') || args[args.indexOf('--set') + 1] !== 'full') process.exit(4)
if (args[args.indexOf('--kernel-name') + 1] !== 'shade') process.exit(5)
require('node:fs').writeFileSync(args[args.indexOf('--log-file') + 1], ${JSON.stringify(triage)})
process.stderr.write('x'.repeat(2 * 1024 * 1024))
`, { mode: 0o755 })
  const opts = { platform: 'linux', env: { NCU_BIN: ncu }, paramsPath }
  const restricted = detectGpuCounterTools({ ...opts, uid: 1000 })
  assert.match(restricted.remediation, /sudo/)
  const root = detectGpuCounterTools({ ...opts, uid: 0 })
  assert.equal(root.adminOnly, true)
  assert.equal(root.status, 'available')
  const { profile } = await import('./gpu-counters.ts')
  assert.throws(() => profile(['noop'], 'full', 'shade', restricted), /sudo/)
  assert.equal(profile(['noop'], 'full', 'shade', root).kernels[0].bottleneck.limiter, 'latency-stall')
})

test('raw capture uses issue ratios without double counting direct warp percentages', () => {
  const [a, b] = parseNcuCsv(`ID,Kernel Name,smsp__average_warps_issue_stalled_wait_per_issue_active.ratio,smsp__warp_issue_stalled_wait_per_warp_active.pct
,,cycle,%
0,a,0.35,n/a
1,b,0.35,18`)
  assert.deepEqual(a.metrics.stalls, [{ reason: 'wait', warpsPerIssue: .35 }])
  assert.deepEqual(b.metrics.stalls, [{ reason: 'wait', pct: 18 }])
  assert.equal(a.bottleneck.limiter, 'balanced')
  assert.equal(b.bottleneck.limiter, 'balanced')
})

function issueCsv(states: Record<string, number>) {
  return ['ID,Kernel Name,Metric Name,Metric Unit,Metric Value',
    '0,shade,sm__throughput.avg.pct_of_peak_sustained_elapsed,%,65',
    ...Object.entries(states).map(([reason, ratio]) =>
      `0,shade,smsp__average_warps_issue_stalled_${reason}_per_issue_active.ratio,warp,${ratio}`),
  ].join('\n')
}

test('selected and not_selected contribute to the denominator without counting as stalls', () => {
  for (const reason of ['selected', 'not_selected']) {
    const [row] = parseNcuCsv(issueCsv({ [reason]: .9, wait: .1 }))
    assert.equal(row.bottleneck.limiter, 'balanced')
    assert.deepEqual(row.metrics.stalls?.map(s => [s.reason, s.pct]), [['wait', 10]])
  }
})

test('small partial ratios at 65% SM load stay balanced and the two warps/issue boundary is inclusive', () => {
  for (const wait of [.3, 1.99, 2]) {
    const [row] = parseNcuCsv(issueCsv({ wait }))
    assert.equal(row.bottleneck.limiter, wait < 2 ? 'balanced' : 'latency-stall')
    assert.deepEqual(row.metrics.stalls, [{ reason: 'wait', warpsPerIssue: wait }])
  }
})

test('heavy stalls are normalized against all reported issue states', () => {
  const [row] = parseNcuCsv(issueCsv({ long_scoreboard: 4.5, selected: .8, not_selected: .2 }))
  assert.equal(row.bottleneck.limiter, 'latency-stall')
  assert.match(row.bottleneck.reason, /long_scoreboard/)
  assert.ok(Math.abs((row.metrics.stalls?.[0].pct ?? 0) - 450 / 5.5) < 1e-8)
})

test('partial captures print raw warps/issue for either instruction metric spelling', t => {
  const path = join(temporary(t), 'partial.csv')
  for (const reason of ['no_instruction', 'no_instructions']) {
    writeFileSync(path, issueCsv({ [reason]: 2.4 }))
    const result = cli('parse', path)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes(reason + '=2.4 warps/issue'))
    assert.doesNotMatch(result.stdout, /%/)
  }
})

test('direct percentages win without removing a ratio from the other states’ denominator', () => {
  const [row] = parseNcuCsv(issueCsv({ wait: 1, long_scoreboard: 2, selected: 1 })
    + '\n0,shade,smsp__warp_issue_stalled_long_scoreboard_per_warp_active.pct,%,48')
  assert.deepEqual(row.metrics.stalls, [{ reason: 'long_scoreboard', pct: 48 }, { reason: 'wait', pct: 25 }])
  assert.deepEqual(classifyBottleneck(row.metrics), row.bottleneck)
})

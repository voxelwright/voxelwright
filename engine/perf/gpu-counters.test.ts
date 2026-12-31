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
  assert.deepEqual(a.metrics, { durationUs: 2.6, smPct: 17, texPct: 18, l1Pct: 21, l2Pct: 94, dramPct: 20, occupancyPct: 52 })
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
  assert.equal(classifyBottleneck({ texPct: 80, l1Pct: 78 }).limiter, 'tex-l1')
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
  const opts = { platform: 'linux', paramsPath, standardDirs: [], env: { PATH: dir, NSYS_BIN: process.execPath } }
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

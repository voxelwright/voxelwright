// Offline only. Both node --test and direct invocation with --unit use the same suite.
// Fixtures keep the fields of real frame-lab, play-gate and shader-isa reports, with their numbers rounded.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { classifyGpuPassLabel, GPU_PASS_KEYS } from '../page/gpu-frame-cost.ts'
import {
  bandwidthFloor, canonicalPass, catalogReport, collectEvidence, evaluateRoofline, formatScorecard, GPU_PROFILES, hiZBytes,
  PASS_ROOFLINE_CATALOG, runRoofline, TARGET_BUDGETS, type ProfileName, type RooflineReport, type Settings, type TargetName,
} from './roofline.ts'

const dir = mkdtempSync(join(tmpdir(), 'perf-roofline-'))
after(() => rmSync(dir, { recursive: true, force: true }))
let files = 0
function save(data: unknown) {
  const path = join(dir, `input-${files++}.json`)
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
  return path
}
const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, 'roofline.ts'), ...args], { encoding: 'utf8' })
const near = (actual: number | null | undefined, expected: number, tolerance = 1e-9) =>
  assert.ok(actual != null && Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`)

const ultrawide: Settings = { profile: 'rtx4090', target: 'ultrawide-82' }
type Inputs = { frames?: unknown[], census?: unknown, isa?: unknown[], counters?: unknown }
const input = (data: unknown, i = 0) => ({ source: `input-${i}`, data })
const collect = ({ frames, census, isa, counters }: Inputs) => collectEvidence({
  frames: frames?.map(input), isa: isa?.map(input),
  census: census === undefined ? undefined : input(census), counters: counters === undefined ? undefined : input(counters),
})
const score = (inputs: Inputs, settings = ultrawide) => evaluateRoofline(settings, collect(inputs))
function pass(report: RooflineReport, name: string) {
  const found = report.passes.find(p => p.name === name)
  assert.ok(found, `no row ${name}`)
  return found
}
const kinds = (report: RooflineReport, name: string) => report.findings.filter(f => f.pass === name && f.level === 'FAIL').map(f => f.kind)
function catalog(name: string) {
  const found = PASS_ROOFLINE_CATALOG.find(e => e.name === name)
  assert.ok(found, `no catalog entry ${name}`)
  return found
}

const frame = (labels: string[], more = {}) => ({
  pose: null, scale: 1, view: 0, width: 3384, height: 1289, upgradesPending: 0,
  passes: labels.map(label => ({ label, pipelines: [], draws: 0, dispatches: 1, outputs: [] })), ...more,
})
const timing = (label: string, baseMs: number, candMs = baseMs) => ({ label, baseMs, candMs })
const variant = (name: string, ...passTimings: ReturnType<typeof timing>[]) => ({
  name, pairs: 24, baseMs: passTimings.reduce((a, t) => a + t.baseMs, 0), candMs: passTimings.reduce((a, t) => a + t.candMs, 0), passTimings,
})
const census = (passes: Record<string, number | null>, more: { scale?: number, shed?: number, total?: number, target?: number[] } = {}) => {
  const { scale = 1, shed = 0, total = 10, target = [3384, 1289] } = more
  return {
    samples: [{ at: 1, scale, gpuMs: total, passes: null, governor: { scale, shed } }],
    governor: { scale, shed, cost: { p50: total, p95: total + 1 } },
    census: { frames: 90, totals: { gpuMs: total }, passes: [
      { name: 'render glow-composite', gpuMs: 0.1, target },
      { name: 'render dynamic-shadows-pass-c#', gpuMs: 0.05, target: [2048, 2048] },
      ...Object.entries(passes).map(([name, gpuMs]) => ({ name, gpuMs, target: null })),
    ] },
  }
}
const gtao = { 'compute gtao-horizon': 0.02, 'compute gtao-denoise': 0.01 }
const shader = (label: string, primary: object, more = {}) => ({ label, primary, ...more })
const good = { registers: 64, localMemoryBytes: 0, estimatedOccupancyPct: 66.7, binarySizeBytes: 30000 }

test('the bandwidth floor is traffic over peak bandwidth, exactly', () => {
  const taa = { resScale: 1, fixedBytes: 0, bytesPerPixel: { total: 149 } }
  assert.equal(catalog('taa').bytesPerPixel.total, 149)
  near(bandwidthFloor(taa, 3384, 1289, 1008).bandwidthFloorMs, 3384 * 1289 * 149 / 1008e9 * 1000)
  near(bandwidthFloor(taa, 3384, 1289, 1008).bandwidthFloorMs, 0.644776, 1e-6)
  near(bandwidthFloor(taa, 1920, 1080, 1008).bandwidthFloorMs, 0.306514, 1e-6)
  near(bandwidthFloor(taa, 3384, 1289, 68).bandwidthFloorMs, 9.557859, 1e-6)
  near(bandwidthFloor(taa, 1920, 1080, 68).bandwidthFloorMs, 4.543624, 1e-6)
  const half = bandwidthFloor({ ...taa, resScale: 1 / 4, fixedBytes: 1000 }, 1920, 1080, 1008)
  assert.equal(half.effectivePixels, 960 * 540)
  assert.equal(half.trafficBytes, 960 * 540 * 149 + 1000)
})

test('profiles and targets hold the agreed numbers', () => {
  assert.deepEqual(GPU_PROFILES.rtx4090, { label: 'RTX 4090', bandwidthGBs: 1008, l1ICacheKiB: 128, warpSize: 32, maxRegsPerSm: 65536 })
  assert.deepEqual(GPU_PROFILES.phone, { label: 'Phone reference (68 GB/s)', bandwidthGBs: 68, l1ICacheKiB: 32, warpSize: 32, maxRegsPerSm: 65536 })
  assert.deepEqual(TARGET_BUDGETS['ultrawide-82'], { frameBudgetMs: 12.2, width: 3384, height: 1289, requireScale: 1, requireShed: 0 })
  assert.deepEqual(TARGET_BUDGETS['1080p-120'], { frameBudgetMs: 8.33, width: 1920, height: 1080, requireScale: 1, requireShed: 0 })
  assert.deepEqual(TARGET_BUDGETS['phone-60'], { frameBudgetMs: 16.67, width: 780, height: 1688, requireScale: 1, requireShed: 0 })
})

test('budgets fit in every frame, and no budget is below its own floor', () => {
  const cases: [ProfileName, TargetName][] = [['rtx4090', 'ultrawide-82'], ['rtx4090', '1080p-120'], ['phone', 'phone-60']]
  for (const [profile, target] of cases) {
    const report = catalogReport({ profile, target })
    const total = report.passes.reduce((a, p) => a + p.budgetMs, 0)
    assert.ok(total <= TARGET_BUDGETS[target].frameBudgetMs, `${target}: ${total} ms`)
    near(report.budgetedMs + report.otherBudgetMs, TARGET_BUDGETS[target].frameBudgetMs, 1e-3)
    for (const p of report.passes) {
      assert.ok(p.budgetMs === 0 || p.budgetMs >= p.bandwidthFloorMs, `${target} ${p.name}: ${p.budgetMs} < ${p.bandwidthFloorMs}`)
      assert.ok(p.maxBinaryKiB <= GPU_PROFILES[profile].l1ICacheKiB)
    }
  }
})

test('the catalog is consistent with itself', () => {
  assert.equal(new Set(PASS_ROOFLINE_CATALOG.map(e => e.name)).size, PASS_ROOFLINE_CATALOG.length)
  for (const e of PASS_ROOFLINE_CATALOG) {
    near(e.bytesPerPixel.total, e.bytesPerPixel.read + e.bytesPerPixel.write)
    assert.ok(e.bytesPerPixel.total > 0 || e.fixedBytes !== 0, e.name)
    assert.match(e.bytesPerPixel.breakdown, /^read .+; write /)
    assert.ok(e.maxRegisters <= (e.tier === 'simple' ? 64 : 128), e.name)
    if (e.hotFullscreen) assert.equal(e.maxLocalMemBytes, 0, e.name)
    assert.equal(canonicalPass(e.name), e.name)
    for (const label of e.stages.flat()) assert.equal(canonicalPass(label), e.name, label)
  }
  assert.equal(catalog('march-shade').minOccupancyPct, 33.3)
})

test('pass names of every tool map to one catalog name', () => {
  const names: Record<string, string | null> = {
    marchVis: 'march-vis', 'compute march-vis-edges': 'march-vis', 'marchVis:cs_vis_flat': 'march-vis', 'compute march-beam': 'march-vis',
    marchShade: 'march-shade', 'render march-shade': 'march-shade', marchRefl: 'march-refl', 'march-refl-trace': 'march-refl',
    'march-sun-tiles': 'sun-shadow', 'sun-shadow': 'sun-shadow', 'far cull': 'far', 'overlay-tbdr': 'overlay', froxelFog: 'froxel-fog',
    volClouds: 'vol-clouds', 'compute gi-inject-c#': 'gi', 'taa-accumulate': 'taa', 'paged-cascade-mips': 'paged-cascade-mips',
    pagedCascadeMips: 'paged-cascade-mips', 'render dynamic-shadows-pass-c#': 'dynamic-shadows', skyLut: 'sky', dynShadows: 'dynamic-shadows', 'glow-composite': 'glow',
    'render hw-ui': null, 'compute wind-field-update': null, farther: null, constructor: null, toString: null, '': null,
  }
  for (const [label, name] of Object.entries(names)) assert.equal(canonicalPass(label), name, label)
  assert.equal(canonicalPass('__proto__'), null)
})

test('each entry sits in the bucket that the page itself gives its passes', () => {
  // Labels of a real census.
  for (const label of ['march-vis-edges', 'march-beam', 'march-shade', 'world-decals-apply', 'march-refl-trace', 'march-env-probe-trace', 'gi-trace',
    'gtao-horizon', 'vol-clouds-trace', 'taa-accumulate', 'far', 'hiz-pyramid-spd', 'overlay-tbdr', 'grass-and-wildflowers', 'pieces-gpu-cull',
    'car-refl-prep', 'post-car-reflections', 'post-puffs+#', 'post-contact-shadows', 'glow-composite', 'march-sun-compute-pass',
    'dynamic-shadows-pass-c#', 'catenary-wire-shadows-c#', 'sky-view', 'paged-cascade-mips-write-L#']) {
    const name = canonicalPass(label)
    assert.ok(name)
    assert.equal(GPU_PASS_KEYS[classifyGpuPassLabel(label)], catalog(name).bucket, label)
  }
})

test('a pass faster than its floor is marked cache accelerated, not clamped', () => {
  const report = score({ census: census({ 'compute taa-prepare': 0.2, 'compute taa-accumulate': 0.3 }) })
  const taa = pass(report, 'taa')
  near(taa.efficiencyPct, 0.644775 / 0.5 * 100, 1e-3)
  assert.equal(taa.cacheAccelerated, true)
  assert.equal(taa.status, 'PASS')
  near(taa.headroomMs, 0.15)
  assert.match(formatScorecard(report), /129\.0\*/)
})

test('a pass of 0 ms has no efficiency, and never NaN or Infinity', () => {
  const report = score({ census: census({ 'compute gi-trace': 0, 'compute gi-svgf-temporal': 0 }) })
  assert.equal(pass(report, 'gi').efficiencyPct, null)
  assert.equal(pass(report, 'gi').cacheAccelerated, false)
  assert.doesNotMatch(formatScorecard(report), /NaN|Infinity|undefined/)
})

test('hard shader limits fail a pass', () => {
  assert.deepEqual(kinds(score({ isa: [{ pass: 'marchShade', primary: { ...good, localMemoryBytes: 16 } }] }), 'march-shade'), ['local-memory'])
  assert.deepEqual(kinds(score({ isa: [{ pass: 'gtao', primary: { ...good, registers: 65 } }] }), 'gtao'), ['registers'])
  assert.deepEqual(kinds(score({ isa: [{ pass: 'gtao', primary: { ...good, estimatedOccupancyPct: 58.3 } }] }), 'gtao'), ['occupancy'])
  assert.deepEqual(kinds(score({ isa: [{ pass: 'gtao', primary: { ...good, binarySizeBytes: 32 * 1024 + 1 } }] }), 'gtao'), ['binary-size'])
  const clean = score({ isa: [{ pass: 'gtao', primary: { ...good, binarySizeBytes: 32 * 1024 } }] })
  assert.equal(clean.ok, true)
  assert.equal(pass(clean, 'gtao').status, 'PASS')
})

test("a phone's smaller instruction cache lowers the code limit", () => {
  const isa = [{ pass: 'marchVis', primary: { ...good, binarySizeBytes: 100 * 1024 } }]
  assert.deepEqual(kinds(score({ isa }), 'march-vis'), [])
  assert.deepEqual(kinds(score({ isa }, { profile: 'phone', target: 'phone-60' }), 'march-vis'), ['binary-size'])
})

test('a lowered scale or shed quality fails the gate however fast the frame is', () => {
  for (const [more, reason] of [[{ scale: 0.7 }, /scale fell to 0\.7/], [{ shed: 2 }, /shed 2 quality steps/], [{ target: [1920, 1080] }, /1920x1080 drawn/]] as const) {
    const saved = census(gtao, { total: 5, ...more, target: 'target' in more ? [...more.target] : undefined })
    const report = score({ census: saved })
    assert.equal(report.governor.governorNonCompliant, true)
    assert.match(report.governor.reasons.join(), reason)
    assert.ok(report.frame.actualMs !== null && report.frame.actualMs < report.frame.budgetMs)
    assert.equal(report.ok, false)
    assert.equal(pass(report, 'gtao').status, 'GOVERNED')
    assert.match(formatScorecard(report), /GOVERNOR NON-COMPLIANT/)
    assert.equal(cli('--census', save(saved), '--strict').status, 1)
    assert.equal(cli('--census', save(saved)).status, 0)
  }
  assert.equal(score({ census: census(gtao) }).ok, true)
})

test('the lowest scale and highest shed of the whole run count, not the last ones', () => {
  const saved = census(gtao)
  saved.samples.push({ at: 2, scale: 0.85, gpuMs: 9, passes: null, governor: { scale: 0.85, shed: 3 } })
  const { governor } = score({ census: saved })
  assert.equal(governor.scale, 0.85)
  assert.equal(governor.shed, 3)
})

test('a scaled capture has no efficiency, because the floor is for full scale', () => {
  assert.equal(pass(score({ census: census(gtao, { scale: 0.7 }) }), 'gtao').efficiencyPct, null)
})

test('frame-lab bench: repeated labels add up, and the shipped shader is the actual time', () => {
  const report = score({ frames: [{
    frame: frame(['march-vis-coarse', 'march-vis-flat', 'march-vis-edges', 'march-vis-walls', 'march-vis-walls']),
    clockDriftWarning: null,
    ...variant('candidate', timing('march-vis-coarse', 0.5), timing('march-vis-flat', 1), timing('march-vis-edges', 1, 0.5),
      timing('march-vis-walls', 0.2), timing('march-vis-walls', 0.3)),
  }] })
  const vis = pass(report, 'march-vis')
  near(vis.actualMs, 3)
  near(vis.candMs, 2.5)
  assert.equal(vis.status, 'PASS')
  assert.equal(report.frame.wholeFrame, false)
  assert.match(formatScorecard(report), /at least 3\.00 of 12\.20 ms/)
  assert.match(formatScorecard(report), /shed not recorded/)
})

test('frame-lab ablate: the median baseline of the variants, and the fastest candidate', () => {
  const report = score({ frames: [{ frame: frame(['march-shade']), markdown: '', rows: [
    variant('no-ao', timing('march-shade', 4, 3.5)), variant('no-gi', timing('march-shade', 4.2, 3)), variant('null', timing('march-shade', 3.8, 3.9)),
  ] }] })
  near(pass(report, 'march-shade').actualMs, 4)
  near(pass(report, 'march-shade').candMs, 3)
  near(report.findings[0].msOverBudget, 1.5)
})

test('a bench without per-pass timings uses its own row', () => {
  near(pass(score({ frames: [{ frame: frame(['march-shade']), baseMs: 2, candMs: 1 }] }), 'march-shade').actualMs, 2)
})

test('timing only some stages of a pass is not a pass', () => {
  const edges = { frame: frame(['march-vis-edges']), ...variant('c', timing('march-vis-edges', 1)) }
  const vis = pass(score({ frames: [edges] }), 'march-vis')
  assert.equal(vis.status, 'PARTIAL')
  assert.equal(vis.efficiencyPct, null)
  // With a list of the frame, whatever it runs beyond the timed labels is known.
  const refl = { frame: frame(['march-shade']), ...variant('c', timing('march-shade', 2)) }
  assert.equal(pass(score({ frames: [refl, frame(['march-shade', 'far'])] }), 'march-shade').status, 'PASS')
  const both = score({ frames: [refl, frame(['march-shade', 'world-decals'])] })
  assert.equal(pass(both, 'march-shade').status, 'PARTIAL')
  assert.match(both.findings.map(f => f.message).join(), /only march-shade timed, not world-decals/)
  assert.equal(both.ok, false)
})

test('a frame-lab list has no timings: strict refuses to judge it', () => {
  const list = save(frame(['march-shade', 'far']))
  assert.equal(cli('--frame', list).status, 0)
  const strict = cli('--frame', list, '--strict')
  assert.equal(strict.status, 2)
  assert.match(strict.stderr, /needs pass timings/)
})

test('two reports of one pass: the slower one is judged and both are kept', () => {
  const report = score({
    frames: [{ frame: frame(['march-shade']), ...variant('c', timing('march-shade', 4)) }],
    census: census({ 'render march-shade': 2 }),
  })
  near(pass(report, 'march-shade').actualMs, 4)
  assert.deepEqual(pass(report, 'march-shade').timings.map(t => t.ms), [4, 2])
  assert.equal(report.frame.actualMs, 10)
})

test('play-gate census: stages add up, unlisted passes go to other, and the size is the screen', () => {
  const report = score({ census: census({ 'compute gi-trace': 0.4, 'compute gi-inject-c#': 0.2, 'compute cull-things': 0.7, 'render hw-ui': null }, { total: 13 }) })
  near(pass(report, 'gi').actualMs, 0.6)
  near(pass(report, 'other').actualMs, 0.7)
  assert.deepEqual(kinds(report, 'other'), ['budget'])
  assert.deepEqual(kinds(report, 'frame'), ['frame-budget'])
  assert.deepEqual([report.captures[0].width, report.captures[0].height], [3384, 1289])
  assert.equal(report.frame.p95, 14)
})

test('play-gate without a census falls back to the page buckets', () => {
  const bucket = (marchVis: number) => ({ supported: true, mode: 'full', totalGpuMs: 9, marchVis, marchShade: 3, taa: 0.5, windField: 0.1, other: 0.2, gi: null })
  const report = score({ census: {
    census: null, governor: null, gpuPassMs: bucket(9), screen: { probe: { window: [3384, 1289] } },
    samples: [2, 3, 4].map(ms => ({ at: ms, scale: 1, passes: bucket(ms), governor: { scale: 1, shed: 0 } })),
  } })
  const vis = pass(report, 'march-vis')
  assert.deepEqual([vis.actualMs, vis.p50, vis.p95], [3, 3, 4])
  const joined = pass(report, 'march-shade + march-refl + env-probe')
  near(joined.budgetMs, 3.1)
  assert.equal(joined.status, 'PASS')
  near(pass(report, 'other').actualMs, 0.3)
  assert.equal(pass(report, 'gi').status, 'NO DATA')
  assert.equal(report.frame.actualMs, 9)
  assert.equal(report.captures[0].width, 3384)
})

test('shader-isa: the worst live shader of a pass counts, under any of its names', () => {
  const report = score({ isa: [{ pass: 'all', passes: {
    marchVis: { pass: 'marchVis', pipelines: [
      shader('coarse', { ...good, registers: 80, localMemoryBytes: 16, estimatedOccupancyPct: 50 }, { role: 'live' }),
      shader('panes', { ...good, registers: 128, estimatedOccupancyPct: 33.3 }, { role: 'live' }),
      shader('cs_vis', { ...good, registers: 168 }, { role: 'fallback' }),
    ] },
    marchShade: { pass: 'marchShade', primary: { vgprs: 90, lmemBytes: 4, occupancyPct: 40, binaryBytes: 2048 } },
  } }] })
  const { isa } = pass(report, 'march-vis')
  assert.ok(isa)
  assert.deepEqual(isa.registers, { value: 128, at: 'panes' })
  assert.deepEqual(isa.localMemoryBytes, { value: 16, at: 'coarse' })
  assert.deepEqual(isa.occupancyPct, { value: 33.3, at: 'panes' })
  assert.equal(isa.occupancyEstimated, true)
  assert.equal(isa.shaders, 3)
  const shade = pass(report, 'march-shade').isa
  assert.deepEqual([shade?.registers?.value, shade?.localMemoryBytes?.value, shade?.binaryBytes?.value, shade?.occupancyEstimated], [90, 4, 2048, false])
})

test('shader-isa: arrays, a matrix baseline, a frame and SASS metrics', () => {
  const irAnalysis = { available: true, totalInstructions: 900, spills: { total: 12 }, hotBlocks: [{ label: 'L_7', densityPct: 31 }] }
  const report = score({ isa: [
    [{ pass: 'taa', executables: [{ ...good, localMemoryBytes: 8, irAnalysis }] }],
    { mode: 'matrix', target: { pass: 'gtao' }, variants: [{ isBaseline: true, primary: good }, { isBaseline: false, primary: { ...good, registers: 200 } }] },
    { pass: 'frame', mode: 'from-frame', pipelines: [shader('x', good, { framePasses: ['far'] }), shader('mystery', good, { framePasses: ['cull-things'] })] },
  ] })
  assert.deepEqual(pass(report, 'taa').isa?.ir, { at: 'taa', instructions: 900, spillOps: 12, hottestBlock: 'L_7 (31% local memory)' })
  assert.match(report.findings.map(f => f.message).join(), /hottest block L_7/)
  assert.equal(pass(report, 'gtao').isa?.registers?.value, 64)
  assert.ok(pass(report, 'far').isa)
  assert.match(report.notes.join(), /1 inspected shaders belong to no pass/)
})

test('counters: real gpu-counters launches, shares by pass, and none', () => {
  const timed = census({ 'compute gi-trace': 0.4 })
  // The JSON of gpu-counters.ts, with kernels named after passes.
  const kernel = (name: string, metrics: object, limiter: string) => ({ id: '1', processId: '42', kernel: name, metrics, bottleneck: { limiter, reason: '' } })
  const real = score({ census: timed, counters: { kernels: [
    kernel('marchShade', { smPct: 20, l1TexPct: 94, l1Pct: 18, l2Pct: 12, dramPct: 9, occupancyPct: 25, durationUs: 2800,
      stalls: [{ reason: 'long_scoreboard', pct: 48.127 }, { reason: 'texture', pct: 20 }] }, 'tex-l1'),
    kernel('gi-trace', { smPct: 40, l2Pct: 55, stalls: [{ reason: 'selected', warpsPerIssue: 1 }, { reason: 'long_scoreboard', warpsPerIssue: 3.5 }] }, 'latency-stall'),
    kernel('unrelated', { smPct: 99 }, 'compute-sm'),
  ] } })
  assert.deepEqual(pass(real, 'march-shade').counters, { solPct: 94, memSolPct: 94, computeSolPct: 20, topWarpStall: 'long_scoreboard 48.13%', limiter: 'tex-l1' })
  assert.deepEqual(pass(real, 'gi').counters, { solPct: 55, memSolPct: 55, computeSolPct: 40, topWarpStall: 'long_scoreboard 3.5 warps/issue', limiter: 'latency-stall' })
  assert.match(formatScorecard(real), /94% tex-l1 \/ long_scoreboard 48\.13%/)
  assert.match(real.notes.join(), /1 counter rows/)
  const named = score({ census: timed, counters: { passes: { gi: { solPct: 61, memSolPct: 61, computeSolPct: 30, topWarpStall: 'TEX' } } } })
  assert.deepEqual(pass(named, 'gi').counters, { solPct: 61, memSolPct: 61, computeSolPct: 30, topWarpStall: 'TEX', limiter: null })
  assert.match(formatScorecard(named), /61% \/ TEX/)
  assert.equal(pass(score({ census: timed, counters: { gi: { texPct: 70 } } }), 'gi').counters?.solPct, 70)
  assert.equal(pass(score({ census: timed }), 'gi').counters, null)
})

test('findings rank by failure, ms over budget, local memory, then efficiency', () => {
  const isa = [{ pass: 'taa', primary: { ...good, localMemoryBytes: 32 } }, { pass: 'gtao', primary: { ...good, localMemoryBytes: 64 } },
    { pass: 'marchShade', primary: { ...good, localMemoryBytes: 4 } }]
  const inputs = {
    isa, census: census({ 'render march-shade': 3, 'compute march-vis-coarse': 1, 'compute march-vis-flat': 1, 'compute march-vis-edges': 2 }),
    frames: [{ frame: frame(['gi-trace']), ...variant('c', timing('gi-trace', 0.5)) }],
  }
  const { findings } = score(inputs)
  assert.deepEqual(findings.map(f => [f.level, f.pass, f.kind]), [
    ['FAIL', 'march-vis', 'budget'], ['FAIL', 'march-shade', 'budget'], ['FAIL', 'march-shade', 'local-memory'],
    ['FAIL', 'gtao', 'local-memory'], ['FAIL', 'taa', 'local-memory'], ['PARTIAL', 'gi', 'partial'],
  ])
  assert.deepEqual(score({ ...inputs, isa: isa.toReversed() }).findings, findings)
  // Same time over budget and no shader data: the least efficient pass first.
  const tied = score({ census: census({ 'compute vol-clouds-trace': 0.15, 'compute vol-clouds-reproject': 0.5, 'compute froxel-fog': 0.25 + 0.5 }) }).findings
  assert.deepEqual(tied.map(f => f.pass), ['vol-clouds', 'froxel-fog'])
})

test('a pass that a phone does not run has no budget there', () => {
  const report = score({ census: census({ 'compute gi-trace': 0.1 }, { target: [780, 1688] }) }, { profile: 'phone', target: 'phone-60' })
  assert.deepEqual(kinds(report, 'gi'), ['budget'])
})

test('the canvas and the smallest scene target set the resolution, not the largest', () => {
  const strict = (data: unknown) => cli('--census', save(data), '--strict', '--target', 'ultrawide-82').status
  const bare = { ...census({ 'render march-shade': 1 }), screen: null }
  const untargeted = { ...bare, census: { ...bare.census, passes: bare.census.passes.map(p => ({ ...p, target: null })) } }
  assert.equal(strict({ ...untargeted, device: { window: [3384, 1289], canvas: [3384, 1289] } }), 0)
  assert.equal(strict({ ...untargeted, device: { window: [3384, 1289], canvas: [1920, 1080] } }), 1)
  assert.equal(strict({ ...untargeted, device: { canvas: null }, screen: { probe: { window: [1920, 1080] } } }), 1)
  // A HUD of the full size over a smaller scene.
  for (const name of ['render march-shade', 'render far']) {
    const masked = { ...bare, device: { canvas: [3384, 1289] }, census: { ...bare.census, passes: [
      { name: 'render hw-ui', gpuMs: 0.1, target: [3384, 1289] }, { name, gpuMs: 0.4, target: [1692, 645] },
    ] } }
    assert.deepEqual(score({ census: masked }).captures.map(c => [c.width, c.height]), [[1692, 645]])
    assert.equal(strict(masked), 1)
  }
  // Half-res and shadow targets are not the picture.
  const small = { ...bare, census: { ...bare.census, passes: [...bare.census.passes, { name: 'render march-refl-raw-clear', gpuMs: 0, target: [1692, 645] }] } }
  assert.equal(score({ census: small }).captures[0].width, 3384)
})

test('a scale recorded only in a stall counts', () => {
  const saved = { ...census(gtao), stalls: [{ gapMs: 180, scale: 0.6 }] }
  assert.equal(score({ census: saved }).governor.scale, 0.6)
  assert.equal(cli('--census', save(saved), '--strict').status, 1)
})

test('stages add up iteration by iteration, not as medians', () => {
  // In ABBA order. The two stages trade places, and every iteration takes 0.8 ms.
  const stage = (label: string, base: number[], cand: number[]) => {
    const samplesMs = base.flatMap((_, i) => i % 2 ? [] : [base[i], cand[i], cand[i + 1], base[i + 1]])
    return { label, baseMs: 0.3, candMs: 0.3, samplesMs }
  }
  const low = 0.3, high = 0.5
  const bench = { frame: frame(['taa-prepare', 'taa-accumulate']), name: 'c', baseMs: 0.8, candMs: 0.8, passTimings: [
    stage('taa-prepare', [low, low, high, low, high, high], [low, low, low, low, low, low]),
    stage('taa-accumulate', [high, high, low, high, low, low], [low, low, low, low, low, low]),
  ] }
  const taa = pass(score({ frames: [bench] }), 'taa')
  near(taa.actualMs, 0.8)
  near(taa.candMs, 0.6)
  assert.equal(taa.status, 'FAIL')
  assert.equal(cli('--frame', save(bench), '--strict').status, 1)
  const noSamples = { ...bench, passTimings: bench.passTimings.map(({ samplesMs: _, ...t }) => t) }
  near(pass(score({ frames: [noSamples] }), 'taa').actualMs, 0.8)
  // Several passes without samples: nothing tells how their stages go together.
  const mixed = { ...noSamples, passTimings: [...noSamples.passTimings, timing('march-shade', 1)] }
  assert.throws(() => score({ frames: [mixed] }), /taa: taa-prepare, taa-accumulate cannot be added up without samplesMs/)
})

test('an ablation candidate is one whole variant, never the best stages of several', () => {
  const rows = [variant('a', timing('taa-prepare', 0.4, 0.1), timing('taa-accumulate', 0.4, 0.5)),
    variant('b', timing('taa-prepare', 0.4, 0.5), timing('taa-accumulate', 0.4, 0.1))]
  const taa = pass(score({ frames: [{ frame: frame(['taa-prepare', 'taa-accumulate']), rows }] }), 'taa')
  near(taa.candMs, 0.6)
  near(taa.actualMs, 0.8)
})

test('stages timed in two captures do not add up to a pass', () => {
  const one = (label: string) => ({ frame: frame([label]), ...variant('c', timing(label, 0.1)) })
  const report = score({ frames: [one('taa-prepare'), one('taa-accumulate')] })
  assert.equal(pass(report, 'taa').status, 'PARTIAL')
  assert.equal(report.ok, false)
})

test('a census stage without a time falls back to the page bucket, or is partial', () => {
  const bucket = (taa: number | null) => ({ mode: 'full', totalGpuMs: 9, taa })
  const untimed = census({ 'compute taa-prepare': 0.1, 'compute taa-accumulate': null })
  const filled = score({ census: { ...untimed, gpuPassMs: bucket(2) } })
  near(pass(filled, 'taa').actualMs, 2)
  assert.deepEqual(kinds(filled, 'taa'), ['budget'])
  assert.equal(cli('--census', save({ ...untimed, gpuPassMs: bucket(2) }), '--strict').status, 1)
  for (const saved of [untimed, { ...untimed, gpuPassMs: bucket(null) }, census({ 'compute taa-prepare': 0.1 }), census({ 'render march-shade': null })]) {
    const report = score({ census: saved })
    assert.equal(report.passes.filter(p => p.status === 'PARTIAL').length, 1)
    assert.equal(report.ok, false)
    assert.equal(cli('--census', save(saved), '--strict').status, 1)
  }
  assert.match(formatScorecard(score({ census: untimed })), /PARTIAL taa partial: only compute taa-prepare timed, not compute taa-accumulate/)
  // A pass that the census does not name at all, but the page timed.
  near(pass(score({ census: { ...census(gtao), gpuPassMs: bucket(2) } }), 'taa').actualMs, 2)
})

test('clock mode: the march span counts, nested light passes count once, and the frame is a lower bound', () => {
  const clock = (marchSpan: number) => ({ supported: true, mode: 'clock', totalGpuMs: marchSpan + 0.3, marchMs: marchSpan, marchSpan, marchVis: null, marchShade: null, gtao: 0.2, taa: 0.3 })
  const play = (marchSpan: number) => ({ census: null, device: { canvas: [3384, 1289] }, samples: [], gpuPassMs: clock(marchSpan), governor: { scale: 1, shed: 0, cost: { on: false, p50: 0, p95: 0 } } })
  const slow = score({ census: play(19) }), span = pass(slow, 'march-vis + march-shade + march-refl + gi + restir + gtao')
  near(span.actualMs, 19)
  assert.equal(span.status, 'FAIL')
  assert.equal(span.efficiencyPct, null)
  near(slow.frame.actualMs, 19.3)
  assert.equal(slow.frame.wholeFrame, false)
  assert.ok(kinds(slow, 'frame').includes('frame-budget'))
  // Fast enough, but overlays, glow and the rest were never timed.
  const quick = score({ census: play(5) })
  assert.deepEqual(quick.findings.map(f => [f.level, f.pass]), [['PARTIAL', 'frame']])
  assert.equal(cli('--census', save(play(5)), '--strict').status, 1)
  // Clock samples from before the page timed every pass do not count beside full ones.
  const full = { mode: 'full', totalGpuMs: 9, marchVis: 3, marchShade: 2, taa: 0.5 }
  const late = score({ census: { ...play(5), gpuPassMs: full, samples: [{ scale: 1, passes: clock(19) }, { scale: 1, passes: full }] } })
  assert.equal(late.frame.actualMs, 9)
  assert.ok(!late.passes.some(p => p.actualMs === 19))
})

test('a shader report without statistics is no evidence', () => {
  const empty = save({ pass: 'taa', primary: {} })
  const alone = cli('--isa', empty, '--strict')
  assert.equal(alone.status, 2)
  assert.match(alone.stderr, /needs pass timings or shader statistics/)
  assert.equal(cli('--isa', empty, '--census', save(census(gtao)), '--strict').status, 1)
  const mixed = score({ isa: [{ pass: 'taa', pipelines: [shader('taa-prepare', good), shader('taa-accumulate', {})] }] })
  assert.equal(pass(mixed, 'taa').status, 'PARTIAL')
  assert.match(mixed.findings[0].message, /no shader statistics for taa-accumulate/)
})

test('every executable is judged, and a fallback shader may not spill either', () => {
  const second = { pass: 'taa', primary: good, executables: [{ ...good, name: 'CS' }, { ...good, name: 'CS 2', localMemoryBytes: 12 }] }
  const report = score({ isa: [second] })
  assert.deepEqual(pass(report, 'taa').isa?.localMemoryBytes, { value: 12, at: 'taa (CS 2)' })
  assert.deepEqual(kinds(report, 'taa'), ['local-memory'])
  assert.equal(cli('--isa', save(second), '--strict').status, 1)
  const fallback = score({ isa: [{ pass: 'marchVis', pipelines: [
    shader('coarse', good, { role: 'live' }), shader('cs_vis', { ...good, registers: 168, localMemoryBytes: 8 }, { role: 'fallback' }),
  ] }] })
  assert.deepEqual(kinds(fallback, 'march-vis'), ['local-memory'])
  assert.equal(pass(fallback, 'march-vis').isa?.registers?.value, 64)
})

test('GTAO: a full-res depth pyramid and quarter-count AO stages', () => {
  // Bytes: vis1 in and 5 pyramid mips out for each pixel. On a quarter of them the horizon reads the pyramid and vis0
  // and writes raw, and the denoise reads raw, vis0 and history and writes denoised and history.
  const prefilter = 16 + 4 * (1 + 1 / 4 + 1 / 16 + 1 / 64 + 1 / 256), horizon = 4 + 16 + 8, denoise = 8 + 16 + 8 + 8 + 8
  const bytes = 3384 * 1289 * (prefilter + (horizon + denoise) / 4)
  const gtaoFloor = bandwidthFloor(catalog('gtao'), 3384, 1289, 1008)
  near(gtaoFloor.trafficBytes, bytes, 1)
  near(gtaoFloor.bandwidthFloorMs, 0.174514, 1e-6)
})

test('far: the Hi-Z pyramid is a capped power of two, not half the screen', () => {
  // 512x256 with 10 mips, and 256x256 with 9.
  assert.equal(hiZBytes(3384, 1289), 699052)
  assert.equal(hiZBytes(1920, 1080), 699052)
  assert.equal(hiZBytes(780, 1688), 349524)
  const far = bandwidthFloor(catalog('far'), 3384, 1289, 1008)
  assert.equal(far.trafficBytes, 3384 * 1289 * 28 + 699052)
  near(far.bandwidthFloorMs, 0.12186, 1e-5)
  assert.equal(catalogReport({ profile: 'phone', target: 'phone-60' }).passes.find(p => p.name === 'far')?.fixedBytes, 349524)
})

test('an impossible picture size is refused at once, and never hangs', () => {
  const huge = 2147483648, bench = variant('c', timing('far', 0.1)), play = census({ 'render far': 0.1 })
  const saved = (data: unknown, flag = '--frame') => [flag, save(data)]
  const calls = [
    ['--catalog', '--width', `${huge}`], ['--catalog', '--height', `${huge}`], ['--catalog', '--width', '65537'],
    saved({ frame: frame(['far'], { width: huge }), ...bench }), saved({ frame: frame(['far'], { height: huge }), ...bench }),
    saved({ ...play, device: { canvas: [huge, 1289] } }, '--census'), saved(census({ 'render far': 0.1 }, { target: [3384, huge] }), '--census'),
  ]
  for (const args of calls) {
    // A process of its own with a limit first, so that a hang fails here and does not stop the suite.
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'roofline.ts'), ...args], { encoding: 'utf8', timeout: 10_000 })
    assert.equal(result.status, 2, args.join(' '))
    assert.match(result.stderr, /^roofline: .*(width|height) \d+ is not a picture size, at most 65536/)
    assert.equal(result.stdout, '')
    const start = performance.now()
    assert.throws(() => runRoofline(args, () => {}), /is not a picture size/)
    assert.ok(performance.now() - start < 100, args.join(' '))
  }
  assert.throws(() => hiZBytes(huge, 1), /not a picture size/)
  assert.throws(() => catalogReport({ ...ultrawide, width: huge }), /not a picture size/)
  assert.equal(runRoofline(['--catalog', '--width', '65536', '--height', '65536'], () => {}), 0)
})

test('a list of a frame without the pass does not make one stage of it complete', () => {
  const prepare = { frame: frame(['taa-prepare']), ...variant('c', timing('taa-prepare', 0.1)) }
  for (const frames of [[prepare, frame(['march-shade'])], [frame(['march-shade']), prepare]]) {
    const report = score({ frames })
    assert.equal(pass(report, 'taa').status, 'PARTIAL')
    assert.equal(report.ok, false)
  }
  assert.equal(cli('--frame', save(prepare), '--frame', save(frame(['march-shade'])), '--strict').status, 1)
})

test('a slower complete time does not hide a partial one of another capture', () => {
  const complete = { frame: frame(['taa-prepare', 'taa-accumulate']), ...variant('c', timing('taa-prepare', 0.2), timing('taa-accumulate', 0.2)) }
  const partial = census({ 'compute taa-prepare': 0.1, 'compute taa-accumulate': null })
  const report = score({ frames: [complete], census: partial }), taa = pass(report, 'taa')
  near(taa.actualMs, 0.4)
  assert.equal(taa.status, 'PARTIAL')
  assert.match(report.findings.map(f => f.message).join(), /not compute taa-accumulate.*input-0/)
  assert.equal(cli('--frame', save(complete), '--census', save(partial), '--strict').status, 1)
  assert.equal(cli('--frame', save(complete), '--strict').status, 0)
})

test('an exact tie is within budget, and 1 ns more is not', () => {
  assert.ok(0.2 + 0.1 > 0.3)
  const tie = census({ 'compute gtao-horizon': 0.2, 'compute gtao-denoise': 0.1 })
  assert.equal(pass(score({ census: tie }), 'gtao').status, 'PASS')
  assert.equal(cli('--census', save(tie), '--strict').status, 0)
  assert.deepEqual(kinds(score({ census: census({ 'compute gtao-horizon': 0.2, 'compute gtao-denoise': 0.10001 }) }), 'gtao'), ['budget'])
  assert.equal(score({ census: census(gtao, { total: 12.2 + 1e-12 }) }).ok, true)
})

test('arithmetic that leaves the range of numbers is refused', () => {
  assert.throws(() => evaluateRoofline({ ...ultrawide, bandwidthGBs: 1e-320 }, collect({ census: census(gtao) })), /bandwidth floor is out of range/)
  assert.throws(() => catalogReport({ ...ultrawide, bandwidthGBs: 1e308 }), /memory bandwidth is out of range/)
  assert.throws(() => score({ census: census({ 'compute gtao-horizon': 1e308, 'compute gtao-denoise': 1e308 }) }), /out of range/)
  assert.throws(() => score({ census: census({ 'compute gtao-horizon': 0, 'compute gtao-denoise': 1e-320 }) }), /efficiency of gtao is out of range/)
})

test('malformed fields are refused with the file and field, not read as zero', () => {
  const bad: [Inputs, RegExp][] = [
    [{ frames: [[]] }, /input-0: expected an object/], [{ frames: [{ passes: 3 }] }, /frame\.passes/],
    [{ frames: [{ frame: frame(['far']), ...variant('c', timing('far', -1)) }] }, /invalid baseMs/],
    [{ frames: [{ ...frame(['far']), scale: '1' }] }, /invalid scale/],
    [{ census: {} }, /expected play-gate/], [{ census: { census: { passes: [{ gpuMs: 1 }] } } }, /expected a name/],
    [{ isa: [{ diff: [] }] }, /expected primary or executables/], [{ isa: [[]] }, /holds no shader/],
    [{ isa: [{ pass: 'taa', primary: { registers: 'many' } }] }, /invalid registers/], [{ counters: 4 }, /expected an object/],
  ]
  for (const [inputs, message] of bad) assert.throws(() => collect(inputs), message)
})

test('--catalog needs no input and prints every pass', () => {
  const text = cli('--catalog', '--profile', 'rtx4090', '--target', 'ultrawide-82')
  assert.equal(text.status, 0)
  for (const e of PASS_ROOFLINE_CATALOG) assert.ok(text.stdout.includes(e.name), e.name)
  const json = JSON.parse(cli('--catalog', '--json', '--profile', 'phone').stdout)
  assert.equal(json.target.name, 'phone-60')
  assert.equal(json.passes.length, PASS_ROOFLINE_CATALOG.length)
  const custom = JSON.parse(cli('--catalog', '--json', '--width', '1000', '--height', '500', '--bandwidth-gbs', '149').stdout)
  near(custom.passes.find((p: { name: string }) => p.name === 'taa').bandwidthFloorMs, 0.5)
})

test('--json, --md and --out', () => {
  const file = save(census({ 'compute a|b\nc': 0.1, 'render march-shade': 2 }))
  const json = join(dir, 'report.json'), md = join(dir, 'report.md'), txt = join(dir, 'report.txt')
  const result = cli('--census', file, '--json', '--out', json)
  assert.equal(result.status, 0)
  assert.equal(readFileSync(json, 'utf8'), result.stdout)
  assert.equal(JSON.parse(result.stdout).ok, true)
  const markdown = cli('--census', file, '--md', '--out', md)
  assert.equal(readFileSync(md, 'utf8'), markdown.stdout)
  assert.match(markdown.stdout, /^\| Pass +\| Actual ms \| Budget ms \| BW Floor ms \| +Eff % \| Regs \| Lmem B \| Occ % \| Bin KiB \| SOL \/ Stall \| Status \|$/m)
  let printed = ''
  assert.equal(runRoofline(['--census', file, '--out', txt], s => { printed += s }), 0)
  assert.equal(readFileSync(txt, 'utf8'), printed + '\n')
})

test('strict exits 0 on a clean frame and 1 on an overrun', () => {
  assert.equal(cli('--census', save(census({ 'render march-shade': 2 })), '--strict').status, 0)
  const over = save(census({ 'render march-shade': 3 }))
  assert.equal(cli('--census', over, '--strict').status, 1)
  assert.equal(cli('--census', over).status, 0)
})

test('bad options, paths and JSON exit 2 and write nothing', () => {
  const file = save(census({ 'render march-shade': 2 })), out = join(dir, 'never.json')
  const calls = [
    [], ['--nope'], ['--census', join(dir, 'missing.json')], ['--census', dir], ['--census', save('(node:1) Warning\n{}')], ['--census', save('')],
    ['--census', file, '--profile', 'toaster'], ['--census', file, '--profile', 'constructor'], ['--census', file, '--target', 'toString'],
    ['--census', file, '--width', '0'], ['--census', file, '--height', '1.5'], ['--census', file, '--bandwidth-gbs', 'fast'], ['--census', ''],
    ['--census', file, '--json', '--md'], ['--census', file, '--catalog'], ['--catalog', '--strict'], ['--catalog', '--bandwidth-gbs', '1e-320'], ['--catalog', '--bandwidth-gbs', '1e308'],
    ['--census', file, '--bandwidth-gbs', '1e-320'], ['--census', file, '--out', file],
    ['--census', file, '--out', join(dir, 'no', 'such.json')], ['--census', file, '--out', dir], ['--isa', file],
  ]
  for (const args of calls) {
    const result = cli(...args, ...(args.includes('--out') ? [] : ['--out', out]))
    assert.equal(result.status, 2, args.join(' '))
    assert.match(result.stderr, /^roofline: /)
    assert.equal(result.stdout, '')
  }
  assert.equal(existsSync(out), false)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).census.frames, 90)
  const help = cli('--help')
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--bandwidth-gbs/)
})

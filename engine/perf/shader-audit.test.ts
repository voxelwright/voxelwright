// Offline only: no browser, no GPU. `node shader-audit.test.ts --unit` and `node --test shader-audit.test.ts` run the same suite.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  auditPermutations, auditShaders, benchCompile, DEFAULT_BUDGETS, effectiveConstants, extractSpecs, formatAudit, overrideDecls,
  type PipelineSpec, rankCompile, readChromeTrace, readReadiness, runShaderAudit,
} from './shader-audit.ts'
import { CORE_ENGINE_PASSES, ENGINE_PASSES } from './shader-isa.mjs'

const dir = mkdtempSync(join(tmpdir(), 'vw-shader-audit-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))

function save(name: string, content: unknown): string {
  const path = join(dir, name)
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}
function cli(args: readonly string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(import.meta.dirname, 'shader-audit.ts'), ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } })
}
async function run(...args: string[]) {
  let printed = ''
  const code = await runShaderAudit(args, async (text) => { printed += text })
  return { code, printed }
}

/** A module of `blocks` empty blocks: a valid header, and no more than the audit reads of it. */
const spirv = (blocks: number) => Buffer.from(new Uint32Array([0x07230203, 0x10300, 0, 99, 0, ...Array<number>(blocks).fill((2 << 16) | 248).flatMap((op) => [op, 7])]).buffer).toString('base64')

/** Stands in for a compiler: notes its arguments, and fails on source with BROKEN in it. The last argument that ends in .spv is the output. */
function fakeCompiler(name: 'naga' | 'tint', blocks: number) {
  const path = join(dir, `fake-${name}`), log = `${path}.log`
  writeFileSync(path, `#!${process.execPath}
const fs = require('node:fs'), argv = process.argv.slice(2)
if (argv[0] === '--version') { console.log('99.0.0'); process.exit(0) }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n')
if (fs.readFileSync(argv.find((a) => a.endsWith('.wgsl')), 'utf8').includes('BROKEN')) { console.error('no such value'); process.exit(1) }
fs.writeFileSync(argv.find((a) => a.endsWith('.spv')), Buffer.from('${spirv(blocks)}', 'base64'))
`)
  chmodSync(path, 0o755)
  const calls = (): string[][] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [])
  return { path, calls }
}
const naga = fakeCompiler('naga', 2), tint = fakeCompiler('tint', 5)

const WGSL = [
  'override RAIN: bool = false;', 'override STEPS: u32 = 8u;', 'override GAIN = 1.5;', 'override LEGS: u32 = STEPS * 2u;',
  '@compute @workgroup_size(8) fn cs_a() { if (RAIN) { let n = f32(LEGS) * GAIN; } }', '@compute @workgroup_size(8) fn cs_b() {}',
].join('\n')
const spec = (label: string, more: Partial<PipelineSpec> = {}): PipelineSpec =>
  ({ pass: 'toy', label, stage: 'compute', entryPoint: 'cs_a', overrides: {}, wgsl: WGSL, shader: 'toy', state: 'one', warmPhase: 'boot', ...more })
const kinds = (audit: ReturnType<typeof auditPermutations>) => audit.violations.map((v) => v.kind)

const all = await extractSpecs(ENGINE_PASSES)

test('the audit of every engine pass counts what the page makes, and is within its budgets', () => {
  const audit = auditPermutations(all, { passes: ENGINE_PASSES })
  assert.deepEqual(audit.passes.map((p) => p.pass), [...ENGINE_PASSES])
  assert.deepEqual(audit.violations, [])
  assert.equal(audit.totals.psos, all.length)
  assert.equal(audit.totals.modules, new Set(all.map((s) => s.wgsl)).size)
  assert.ok(all.length > 90, `only ${all.length} pipelines`)

  const vis = audit.modules.find((m) => m.shader === 'march-vis')
  assert.ok(vis)
  assert.ok(vis.overrides.some((d) => d.name === 'MIRRORS' && d.type === 'bool' && d.default === 'true'))
  assert.equal(vis.possibleVariants, 2 ** vis.boolOverrides)
  assert.ok(vis.boolOverrides < vis.overrides.length, 'march-vis also has numbers')
  assert.ok(vis.combos > 1 && vis.combos < vis.psos, 'its entry points share sets of constants')

  const [largest] = audit.modules
  assert.equal(largest.shader, 'march-shade')
  assert.ok(largest.overrides.length > 30 && largest.explosionFactor > 1e6)
  assert.ok(largest.overrides.every((d) => ['bool', 'u32', 'i32', 'f32'].includes(d.type)))
  assert.ok(audit.modules.every((m, i) => i === 0 || audit.modules[i - 1].bytes >= m.bytes))
  assert.ok(audit.modules.every((m) => m.usedEntryPoints >= 1 && m.usedEntryPoints <= m.entryPoints), 'every entry point is found in its module')
})

test('every engine pipeline has a warm phase and the warm sweep can draw far depth', () => {
  const report = auditShaders(all, { passes: ENGINE_PASSES })
  assert.deepEqual(report.unsweepable, [])
  assert.equal(report.warmPhases.unrecorded ?? 0, 0)
  assert.deepEqual(report.notes, [])
  assert.ok(report.warmPhases.first5m > 0 && report.warmPhases.idle > 0)
  const farDepth = all.find((s) => s.label === 'far depth')
  assert.ok(farDepth?.state)
  assert.equal(farDepth.autoLayout, false)
  const fixed: unknown = JSON.parse(farDepth.state)
  assert.ok(Array.isArray(fixed))
  const entries = [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } }]
  assert.deepEqual(fixed[0], { __pl: { bindGroupLayouts: [{ __bgl: { entries } }] } })
  assert.deepEqual(all.filter((s) => s.pass === 'marchVis').map((s) => s.warmPhase), Array(7).fill('boot'))
  assert.deepEqual(all.filter((s) => s.pass === 'marchShade').map((s) => [s.label, s.warmPhase]), [
    ['marchShade:day', 'boot'], ['marchShade:night', 'upgrade'], ['marchShade:live-sun', 'upgrade'],
  ])
})

test('missing registrations and auto layouts outside Studio fail the structural audit', () => {
  const report = auditShaders([
    spec('unknown', { warmPhase: undefined }), spec('auto', { autoLayout: true, state: 'two' }),
    spec('editor', { warmPhase: 'studio', autoLayout: true, state: 'three' }),
  ], { passes: ['toy'] })
  assert.equal(report.ok, false)
  assert.deepEqual(kinds(report), ['unrecorded', 'unsweepable'])
  assert.deepEqual(report.unsweepable, [{ pass: 'toy', label: 'auto' }])
})

test('one shader for two target formats is a state variant, not a redundant pipeline', () => {
  const fog = auditPermutations(all.filter((s) => s.pass === 'froxelFog'))
  assert.deepEqual(fog.duplicates.map((d) => [d.kind, d.labels]), [
    ['state-variant', ['froxel-composite-rgba16float', 'froxel-composite-rg11b10ufloat']],
    ['state-variant', ['froxel-composite-rgba16float-react', 'froxel-composite-rg11b10ufloat-react']],
  ])
  assert.deepEqual([fog.passes[0].redundant, fog.passes[0].stateVariants, fog.passes[0].violations], [0, 2, 0])
})

test('--pass core and a kebab-case name choose their passes, and two runs give the same report', async () => {
  const core = await run('--pass', 'core', '--json')
  assert.equal(core.code, 0)
  const report = JSON.parse(core.printed)
  assert.deepEqual(report.passes.map((p: { pass: string }) => p.pass), [...CORE_ENGINE_PASSES])
  assert.equal((await run('--pass', 'core', '--json')).printed, core.printed)
  assert.match((await run('--pass', 'froxel-fog')).printed, /froxelFog +3 +7 /)
})

test('override types and values are read as WGSL means them', () => {
  const decls = overrideDecls(WGSL)
  assert.deepEqual(decls.map((d) => [d.name, d.type, d.default]), [['RAIN', 'bool', 'false'], ['STEPS', 'u32', '8u'], ['GAIN', 'f32', '1.5'], ['LEGS', 'u32', 'STEPS * 2u']])
  assert.equal(effectiveConstants(decls, {}), 'RAIN=false,STEPS=8,GAIN=1.5,LEGS=(STEPS * 2u)')
  assert.equal(effectiveConstants(decls, { RAIN: 0, STEPS: 8, GAIN: 1.5 }), effectiveConstants(decls, {}), 'a default that is written out changes nothing')
  assert.equal(effectiveConstants(decls, { RAIN: 1 }), effectiveConstants(decls, { RAIN: true }))
  assert.notEqual(effectiveConstants(decls, { RAIN: 1 }), effectiveConstants(decls, {}))
  assert.deepEqual(overrideDecls('override A = true;\noverride B = 3u;\noverride C = 0x1Fu;\noverride D = -2;\noverride E: f32;').map((d) => d.type), ['bool', 'u32', 'u32', 'i32', 'f32'])
  assert.equal(effectiveConstants(overrideDecls('override C = 0x1Fu;\noverride E: f32;'), {}), 'C=31,E=unset')
})

test('overrides are found on one line, with an @id, and never in a comment', () => {
  const wgsl = 'override A: bool = true; override B: u32 = 1u;\n@id( 7 ) override C: u32 = 2u;\n/* override X: bool = false; */ // override Y: bool = false;'
  const decls = overrideDecls(wgsl)
  assert.deepEqual(decls.map((d) => [d.name, d.id, d.type]), [['A', null, 'bool'], ['B', null, 'u32'], ['C', 7, 'u32']])
  assert.equal(effectiveConstants(decls, { 7: 5 }), 'A=true,B=1,C=5')
  assert.equal(effectiveConstants(decls, { 7: 5 }), effectiveConstants(decls, { C: 5 }))
  assert.equal(auditPermutations([spec('a', { wgsl })]).modules[0].boolOverrides, 1)
})

test('the same pipeline under several labels is redundant, however its constants are written', () => {
  const audit = auditPermutations([
    spec('a'), spec('b', { overrides: { RAIN: 0, STEPS: 8 } }), spec('other format', { state: 'two' }),
    spec('wet', { overrides: { RAIN: 1 } }), spec('other entry', { entryPoint: 'cs_b' }), spec('elsewhere', { pass: 'toy2' }),
  ])
  assert.deepEqual(audit.duplicates.map((d) => [d.kind, d.labels, d.passes]), [
    ['redundant', ['a', 'b', 'elsewhere'], ['toy', 'toy2']], ['state-variant', ['a', 'other format'], ['toy']],
  ])
  assert.deepEqual(kinds(audit), ['redundant-pso'])
  assert.deepEqual(audit.passes.map((p) => p.violations), [1, 1])
  assert.equal(audit.modules[0].combos, 2)
  const unrecorded = auditPermutations([spec('a', { state: undefined }), spec('b', { state: undefined })])
  assert.deepEqual(kinds(unrecorded), ['redundant-pso'], 'with no state recorded nothing says that they differ')
})

test('budgets hold at their limit and fail one past it', () => {
  const specs = [spec('a'), spec('b', { entryPoint: 'cs_b' })]
  assert.deepEqual(kinds(auditPermutations(specs, { budgets: { maxOverrides: 4, maxPsosPerPass: 2 } })), [])
  assert.deepEqual(kinds(auditPermutations(specs, { budgets: { maxOverrides: 3, maxPsosPerPass: 1 } })), ['max-overrides', 'max-psos-per-pass'])
  const many = Array.from({ length: DEFAULT_BUDGETS.maxOverrides + 1 }, (_, i) => `override F${i}: bool = false;`).join('\n')
  const [module] = auditPermutations([spec('many', { wgsl: `${many}\n${WGSL}` })]).modules
  assert.equal(module.possibleVariants, 2 ** (DEFAULT_BUDGETS.maxOverrides + 2))
  assert.match(auditPermutations([spec('many', { wgsl: `${many}\n${WGSL}` })]).violations[0].message, /toy declares 53 overrides, over 48/)
  assert.deepEqual(kinds(auditPermutations([spec('late', { warmPhase: 'lazy' })])), ['unwarmed'])
})

const readiness = {
  verdict: 'FAIL', before: { playCompilesStarted: 0, latePipelineCompiles: 0, coldDraws: 1 },
  transitions: [
    { phase: 'day-clear', camera: 'close', playCompilesStarted: 0, latePipelineCompiles: 0, coldDraws: 0 },
    { phase: 'night-rain', camera: 'far', coldDraws: 3, coldDrawLabels: ['glow last rain', 'march night'], playCompilesStarted: 1, playCompileLabels: ['some-overlay'],
      latePipelineCompiles: 1, lateCompiles: [{ label: 'some-overlay', compileMs: 41.5, warmPhase: 'lazy' }] },
    { phase: 'night-rain', camera: 'hood', coldDraws: 1, coldDrawLabels: ['glow last rain'], playCompilesStarted: 0, latePipelineCompiles: 0 },
  ],
}

test('a readiness report names the cold pipelines, counts those it left out, and keeps to the audited passes', () => {
  const evidence = readReadiness(readiness)
  assert.deepEqual(evidence.unnamed, { coldDraws: 2, playCompiles: 0, lateCompiles: 0 })
  const audit = auditPermutations(all, { passes: ENGINE_PASSES, readiness: evidence })
  assert.deepEqual(audit.cold.map((c) => [c.label, c.pass, c.extracted, c.warmPhase, c.coldDraws, c.playCompiles, c.lateCompiles, c.views]), [
    ['glow last rain', 'glow', true, 'first5m', 2, 0, 0, ['night-rain/far', 'night-rain/hood']],
    ['march night', 'marchShade', false, null, 1, 0, 0, ['night-rain/far']],
    ['some-overlay', null, false, null, 0, 1, 1, ['night-rain/far']],
  ])
  assert.equal(kinds(audit).filter((k) => k === 'cold-draw').length, 4)
  assert.equal(audit.passes.find((p) => p.pass === 'glow')?.violations, 1)

  const glow = auditPermutations(all.filter((s) => s.pass === 'glow'), { readiness: evidence })
  assert.deepEqual(glow.cold.map((c) => c.label), ['glow last rain'])
  assert.equal(glow.violations.length, 1)
  for (const bad of [[], {}, { ok: false, error: 'SF failed to start' }, { transitions: [{ coldDraws: -1 }] }, { transitions: [{ coldDrawLabels: [3] }] }, { transitions: [4] }]) {
    assert.throws(() => readReadiness(bad), { exitCode: 2 })
  }
})

test('a Chrome trace gives the build of each pipeline, with the part of Tint in it', () => {
  const span = (name: string, tid: number, ts: number, dur: number, label?: string) => ({ ph: 'X', pid: 1, tid, name, ts, dur, args: label === undefined ? {} : { label } })
  const trace = [
    span('DeviceBase::APICreateRenderPipelineAsync', 1, 0, 200, 'glow last'), span('CreatePipelineAsyncEvent::InitializeImpl', 2, 300, 90_000, 'glow last'),
    span('tint::spirv::writer::Generate()', 2, 400, 30_000), span('tint::spirv::writer::Generate()', 3, 400, 5_000), span('DawnCommands', 1, 0, 9e6, 'glow last'),
    { ph: 'B', pid: 1, tid: 4, name: 'DeviceBase::APICreateComputePipeline', ts: 1000, args: { label: 'gi-mip' } }, { ph: 'E', pid: 1, tid: 4, ts: 5000 },
    { ph: 'E', pid: 1, tid: 4, ts: 6000 }, { ph: 'M', name: 'thread_name' },
  ]
  assert.deepEqual(readChromeTrace({ traceEvents: trace }), [
    { label: 'glow last', pass: 'glow', source: 'chrome-trace', count: 1, compileMs: 90, tintMs: 30 },
    { label: 'gi-mip', pass: 'gi', source: 'chrome-trace', count: 1, compileMs: 4 },
  ])
  // Two async builds at once, a third whose worker the trace missed, a synchronous one, and one of another process.
  const call = 'DeviceBase::APICreateComputePipelineAsync', worker = 'CreatePipelineAsyncEvent::InitializeImpl', label = 'gi-mip'
  const several = [
    span(worker, 2, 100, 3000, label), span(call, 1, 0, 10, label), span(call, 1, 20, 10, label), span(worker, 3, 110, 4000, label),
    span(call, 1, 5000, 10, label), span('DeviceBase::APICreateComputePipeline', 1, 6000, 20, label), { ...span(worker, 9, 7000, 50, label), pid: 2 },
  ]
  assert.deepEqual(readChromeTrace(several).map((c) => [c.label, c.count, c.compileMs]), [[label, 5, 4]])
  // Tint's part is of the slowest build only.
  const fastWithTint = [span(worker, 2, 0, 5000, label), span('tint::spirv::writer::Generate()', 2, 10, 4000)], slowWithout = span(worker, 2, 9000, 8000, label)
  assert.deepEqual(readChromeTrace([...fastWithTint, slowWithout]), [{ label, pass: 'gi', source: 'chrome-trace', count: 2, compileMs: 8 }])
  assert.deepEqual(readChromeTrace(fastWithTint).map((c) => c.tintMs), [4])
  assert.deepEqual(readChromeTrace([]), [])
  assert.throws(() => readChromeTrace({}), { exitCode: 2 })
})

test('the benchmark compiles every pipeline with every compiler, ranks them, and puts live times beside', () => {
  const compilers = [{ name: 'naga', bin: naga.path, version: null }, { name: 'tint', bin: tint.path, version: null }] as const
  const specs = [spec('a', { overrides: { STEPS: 3 } }), spec('b', { entryPoint: 'cs_b' }), spec('bad', { wgsl: `${WGSL}\n// BROKEN` })]
  const rows = benchCompile(specs, compilers)
  assert.deepEqual(rows.map((r) => `${r.label} ${r.compiler}`), ['a naga', 'a tint', 'b naga', 'b tint', 'bad naga', 'bad tint'])
  assert.deepEqual(rows.map((r) => r.spirvBytes), [36, 60, 36, 60, 0, 0])
  assert.ok(rows.every((r) => (r.error === undefined) === (r.ms > 0)))
  assert.match(rows[4].error ?? '', /naga WGSL->SPIR-V compilation failed for toy\/bad.*\n.*no such value/)
  assert.deepEqual(kinds(auditPermutations(specs, { compile: rows })), ['compile-error', 'compile-error'])

  const before = naga.calls().length
  const slow = benchCompile([spec('a')], compilers.slice(0, 1), 0)
  assert.equal(naga.calls().length, before + 3, 'one over its cap is timed again')
  assert.deepEqual(kinds(auditPermutations([spec('a')], { compile: slow, budgets: { maxCompileMs: 0 } })), ['max-compile-ms'])

  const timed = (label: string, ms: number, spirvBytes: number) => ({ pass: 'toy', label, compiler: 'naga' as const, ms, spirvBytes })
  const list = [timed('z', 25, 10), timed('y', 25, 70), timed('x', 50, 20)]
  const live = [{ label: 'x', pass: null, source: 'readiness' as const, count: 1, compileMs: 400 }]
  assert.deepEqual(rankCompile(list, 'ms', 2, live).map((r) => [r.label, r.sharePct, r.cumulativePct, r.liveMs]), [['x', 50, 50, 400], ['y', 25, 75, undefined]])
  assert.deepEqual(rankCompile(list, 'spirvBytes', 3).map((r) => r.label), ['y', 'x', 'z'])
})

test('--bench-compile uses naga, or Tint as well, and says which', async () => {
  const env = { NAGA_BIN: naga.path, TINT_BIN: tint.path }
  const report = (args: string[], tools: Record<string, string>) => {
    const res = cli(['--pass', 'gtao', '--bench-compile', '--json', ...args], tools)
    assert.equal(res.status, 0, res.stderr)
    return JSON.parse(res.stdout)
  }
  const plain = report([], env)
  assert.deepEqual(plain.compilers, [{ name: 'naga', version: '99.0.0' }])
  assert.equal(plain.passes[0].compile.naga.spirvBytes, 5 * 36)
  for (const choice of ['tint', 'auto']) {
    const both = report(['--compiler', choice], env)
    assert.deepEqual(both.compilers.map((c: { name: string }) => c.name), ['naga', 'tint'])
    assert.equal(both.passes[0].compile.tint.spirvBytes, 5 * 60)
    assert.equal(both.compile.length, 10)
  }
  assert.deepEqual(report(['--compiler', 'auto'], { ...env, TINT_BIN: join(dir, 'gone') }).compilers, [{ name: 'naga', version: '99.0.0' }])
  const text = cli(['--pass', 'gtao', '--bench-compile', '--compiler', 'tint'], env).stdout
  assert.match(text, /compiled with naga 99\.0\.0 and tint sha256:[\s\S]*naga [\d.]+ \/ [\d.]+ · tint [\d.]+ \/ [\d.]+/)
})

test('--strict exits with 1 on a violation, and with 0 without one or without the flag', async () => {
  const report = save('readiness.json', readiness)
  assert.equal((await run('--pass', 'glow', '--strict')).code, 0)
  assert.equal((await run('--pass', 'glow', '--readiness', report)).code, 0)
  assert.equal((await run('--pass', 'glow', '--readiness', report, '--strict')).code, 1)
  assert.equal((await run('--pass', 'glow', '--max-psos-per-pass', '20', '--strict')).code, 1)
  const res = cli(['--pass', 'glow', '--max-overrides=2', '--strict'])
  assert.equal(res.status, 1, res.stderr)
  assert.match(res.stdout, /max-overrides: glow declares 3 overrides, over 2/)
})

test('Markdown has the summary table, and live compiles beside it', async () => {
  const { printed } = await run('--pass', 'glow', '--md', '--readiness', save('r.json', readiness), '--top', '3')
  assert.match(printed, /\| Pass \| Modules \| PSOs \| Unique Combos \| Max Overrides \| Compile ms \(sum\/max\) \| SPIR-V KiB \| Duplicates \| Status \|\n\| --- \|/)
  assert.match(printed, /\| glow \| 8 \| 21 \| 14 \| 3 \| - \| - \| 0 \| 1 violation \|/)
  assert.match(printed, /### Live WebGPU compiles\n\n.*\n.*\n\| some-overlay \| - \| readiness \| 1 \| 41\.5 \| - \|/)
  const quoted = auditShaders([spec('a|b')], { passes: ['toy'], compilers: [{ name: 'naga', bin: naga.path, version: null }] })
  assert.match(formatAudit(quoted, { markdown: true }), /\| a\\\|b \| naga \|/)
})

test('--out is written after stdout, as JSON or with --md as Markdown, in a new folder', async () => {
  for (const [flag, name] of [['--json', 'a.json'], ['--md', 'a.md']]) {
    const out = join(dir, 'new', flag, name)
    let printed = ''
    await runShaderAudit(['--pass', 'gtao', flag, '--out', out], async (text) => {
      await Promise.resolve()
      assert.equal(existsSync(out), false, 'stdout must finish before the file write')
      printed = text
    })
    assert.equal(readFileSync(out, 'utf8'), printed)
  }
  const out = join(dir, 'text.json')
  assert.match((await run('--pass', 'gtao', '--out', out)).printed, /^Shader audit: 5 pipelines/)
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).mode, 'shader-audit')
})

test('--out never replaces a report that is read, however the path is written', async () => {
  const ready = save('ready.json', readiness), trace = save('trace.json', []), link = join(dir, 'ready-link.json')
  const hard = join(dir, 'ready-hard.json')
  symlinkSync(ready, link)
  linkSync(ready, hard)
  for (const [args, out] of [
    [['--readiness', ready], hard], [['--readiness', `${dir}/absent/../ready.json`], hard], [['--readiness', `${dir}/absent/../ready.json`], link],
    [['--readiness', ready], `${dir}/absent/../ready.json`], [['--readiness', ready], link], [['--readiness', link], ready],
    [['--readiness', ready, '--chrome-trace', trace], `${dir}/absent/../trace.json`],
  ] satisfies [string[], string][]) {
    await assert.rejects(run('--pass', 'gtao', ...args, '--out', out), { exitCode: 2, message: /would overwrite/ })
  }
  // Free at the start, and a link to the report by the time of the write.
  const late = join(dir, 'late.json')
  await assert.rejects(runShaderAudit(['--pass', 'gtao', '--readiness', ready, '--out', late], async () => symlinkSync(ready, late)), { exitCode: 2, message: /would overwrite/ })
  assert.deepEqual(JSON.parse(readFileSync(ready, 'utf8')), readiness)
  assert.equal(readFileSync(trace, 'utf8'), '[]')
  assert.equal(existsSync(join(dir, 'absent')), false)
})

test('bad flags, files and compilers exit with 2 before any work, and say what is wrong', () => {
  const file = save('file.txt', 'not json'), good = save('good.json', readiness)
  mkdirSync(join(dir, 'folder'), { recursive: true })
  for (const [args, pattern, env] of [
    [['--nope'], /--nope/], [['--pass', 'nope'], /unknown --pass 'nope'/], [['--pass='], /missing value for --pass/], [['stray'], /stray/],
    [['--top', '0'], /--top cannot be 0/], [['--max-overrides', '1.5'], /--max-overrides cannot be 1\.5/], [['--max-psos-per-pass', '-1'], /max-psos-per-pass/],
    [['--max-compile-ms', '5'], /needs --bench-compile/], [['--bench-compile', '--max-compile-ms', 'fast'], /--max-compile-ms cannot be fast/],
    [['--json', '--md'], /not both/], [['--readiness', join(dir, 'gone.json')], /cannot read .*gone\.json/], [['--readiness', file], /is not JSON/],
    [['--readiness', dir], /not a regular file/], [['--chrome-trace', save('t.json', { a: 1 })], /not a Chrome trace/],
    [['--out', join(dir, 'folder')], /existing directory/], [['--out', join(file, 'x.json')], /not a directory/], [['--readiness', good, '--out', good], /would overwrite/],
    [['--compiler', 'bogus'], /Unknown --compiler 'bogus'/], [['--compiler', 'tint'], /TINT_BIN=.* is not a file that can be run/, { TINT_BIN: join(dir, 'gone') }],
    [['--bench-compile'], /Could not find 'naga'/, { NAGA_BIN: '', PATH: '', HOME: dir }],
  ] satisfies [string[], RegExp, Record<string, string>?][]) {
    const res = cli(args, env)
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.status} ${res.stderr}`)
    assert.match(res.stderr, pattern)
    assert.equal(res.stdout, '')
  }
  assert.deepEqual(JSON.parse(readFileSync(good, 'utf8')), readiness)
  const help = cli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--bench-compile[\s\S]*Exit codes/)
})

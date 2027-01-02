// node engine/perf/mcp-perf.test.mjs [--unit] — offline fixtures, plus marchVis when Vulkan and naga are available.
// --unit, or a heavy.ts cpu slot, leaves out the live Vulkan test.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { splitSymbols } from '../core/build.ts'
import { coreBuildOf } from '../page/core-meta.ts'
import { createMcpHandler } from '../studio/mcp.ts'
import { MARK_NAME } from '../test/play-trace.mjs'
import { assertReport } from './autopsy.mjs'
import { ENGINE_PASSES, extractEnginePassShaders } from './shader-isa.mjs'
import { writeTape } from './tape-lib.mjs'
import { loadSymbols, parseWasm, verifySymbols } from './wasm-symbols.mjs'

const dir = mkdtempSync(join(tmpdir(), 'vw-perf-mcp-'))
after(() => rmSync(dir, { recursive: true, force: true }))
function json(name, value) {
  const file = join(dir, name)
  writeFileSync(file, JSON.stringify(value))
  return file
}

const mcp = createMcpHandler({ listExtensionTools: () => [] })
const request = (tool, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'game_perf_' + tool, arguments: args } })
async function call(tool, args, error) {
  const { result } = await mcp.handleJsonRpc(request(tool, args))
  const text = result.content[0].text
  if (error) {
    assert.equal(result.isError, true)
    assert.match(text, error)
    return
  }
  assert.ok(!result.isError, text)
  assert.deepEqual(JSON.parse(text), result.structuredContent)
  return result.structuredContent
}

test('tools/list advertises seven distinct Perf Lab tools with closed object schemas', async () => {
  const tools = await mcp.listTools()
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length)
  const lab = tools.filter(t => t.name.startsWith('game_perf_'))
  assert.deepEqual(lab.map(t => t.name).sort(), ['ab', 'autopsy', 'ceilings', 'frame_bench', 'isa', 'mem_ledger', 'tape'].map(n => 'game_perf_' + n))
  const { iters, size: frameSize } = lab.find(t => t.name === 'game_perf_frame_bench').inputSchema.properties
  assert.equal(iters.minimum, 2)
  assert.equal(iters.multipleOf, 2)
  assert.match(frameSize.description, /3384x1289.*1920x1080/)
  const ceilProps = lab.find(t => t.name === 'game_perf_ceilings').inputSchema.properties
  assert.match(ceilProps.size.description, /3384x1289/)
  assert.match(ceilProps.dist.description, /frame-lab/)
  // Studio spells the passes out, so a pass added to shader-isa.mjs has to be added there too.
  const { pass } = lab.find(t => t.name === 'game_perf_isa').inputSchema.properties
  assert.deepEqual(pass.enum, ['all', ...ENGINE_PASSES])
  assert.deepEqual(ceilProps.isaPass.enum, pass.enum)
  for (const { inputSchema: schema } of lab) {
    assert.equal(schema.type, 'object')
    assert.equal(schema.additionalProperties, false)
    assert.equal(schema.properties.worktreePath?.type, 'string')
    assert.match(schema.properties.worktreePath.description, /Relative paths/)
    assert.equal(schema.required.includes('worktreePath'), false)
    for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, key))
    for (const spec of Object.values(schema.properties)) {
      assert.ok(spec.type || spec.anyOf)
      if (spec.enum) assert.ok(spec.enum.every(v => typeof v === spec.type))
    }
  }
})

test('A/B exposes all presets, a dry plan and an inconclusive judgement without launching captures', async () => {
  const { presets } = await call('ab', { action: 'presets' })
  assert.equal(new Set(presets.map(p => p.name)).size, 10)
  const preset = 'clay-calm'
  const plan = await call('ab', { action: 'plan', preset, base: 'before', cand: 'after', maxAttempts: 3 })
  assert.equal(plan.dryRun, true)
  assert.equal(plan.attempts.length, 3)
  assert.ok(plan.attempts[0].runs[0].command.includes('engine/heavy.ts'))
  const matched = json('matched.json', { preset, pairs: [] })
  assert.equal((await call('ab', { action: 'judge', matched })).verdict, 'INCONCLUSIVE')
})

test('A/B provider diagnostics stay off stdout and cannot hide a child signal', async () => {
  const root = mkdtempSync(join(dir, 'diagnostics-'))
  mkdirSync(join(root, 'studio'))
  mkdirSync(join(root, 'perf'))
  const provider = join(root, 'studio', 'perf.ts')
  copyFileSync(new URL('../studio/perf.ts', import.meta.url), provider)
  writeFileSync(join(root, 'perf', 'ab.mjs'), `
    console.log('module loaded')
    export function main(args) {
      console.log('preparing result')
      if (args.includes('judge')) {
        console.error('routine warning')
        process.kill(process.pid, 'SIGTERM')
      }
      console.log(JSON.stringify({ dryRun: true }))
    }
  `)
  const { callPerf } = await import(pathToFileURL(provider))
  assert.deepEqual(await callPerf('game_perf_ab', { action: 'plan' }), { dryRun: true })
  await assert.rejects(callPerf('game_perf_ab', { action: 'judge', matched: 'matched.json' }), /SIGTERM[\s\S]*routine warning/)
})

test('stdio serves local Perf Lab calls even without a bridge', () => {
  const server = fileURLToPath(new URL('../studio/mcp.ts', import.meta.url))
  const input = JSON.stringify(request('ab', { action: 'presets' })) + '\n'
  const p = spawnSync(process.execPath, [server, '--bridge', 'http://127.0.0.1:1'], { input, encoding: 'utf8', timeout: 10000 })
  assert.equal(p.status, 0, p.stderr)
  assert.equal(JSON.parse(p.stdout).result.structuredContent.presets.length, 10)
})

// One exported function answer() -> i32 and a memory. Keep sections small enough for one-byte lengths.
const vec = bytes => [bytes.length, ...bytes]
const str = s => vec(Buffer.from(s))
const section = (id, data) => [id, ...vec(data)]
const custom = (name, data) => section(0, [...str(name), ...data])
const header = [0, 97, 115, 109, 1, 0, 0, 0]
const body = [
  ...section(1, [1, 96, 0, 1, 127]), ...section(3, [1, 0]), ...section(5, [1, 0, 1]),
  ...section(7, [2, ...str('memory'), 2, 0, ...str('answer'), 0, 0]),
  ...section(10, [1, ...vec([0, 65, 42, 11])]), ...custom('vw.build', [1, 2]),
]
const tiny = Buffer.from([...header, ...body])
const named = Buffer.from([...header, ...custom('.debug_info', [5, 6]), ...body,
  ...custom('name', [1, ...vec([1, 0, ...str('answer')])]), ...custom('external_debug_info', [7])])

test('symbol splitting rejects short headers, bad magic and unsupported versions even without names', () => {
  for (const bytes of [tiny.subarray(0, 7), Buffer.alloc(8), Buffer.from([0, 97, 115, 109, 2, 0, 0, 0])]) {
    assert.throws(() => splitSymbols(bytes, 'invalid.wasm'), /Wasm header/)
  }
})

test('automatic symbols preserve all other bytes and verify against the shifted final code offsets', () => {
  const { wasm, table } = splitSymbols(named, 'tiny.wasm')
  assert.ok(wasm.length < named.length)
  assert.deepEqual(wasm, tiny)
  assert.ok(WebAssembly.validate(wasm))
  assert.equal(parseWasm(wasm).names.size, 0)
  assert.equal(table.functions[0].name, 'answer')
  assert.ok(table.functions[0].offset < parseWasm(named).functions[0].offset)
  const result = verifySymbols(loadSymbols(json('tiny.symbols.json', table)), wasm)
  assert.ok(result.ok)
  assert.equal(result.matched, 1)
  assert.deepEqual(result.mismatched, [])
  assert.deepEqual(result.offsets, table.functions.map(f => f.offset))
  assert.equal(table.verified.sha256, result.sha256)
  assert.equal(splitSymbols(tiny, 'tiny.wasm').table, null)
  assert.throws(() => splitSymbols(tiny, 'tiny.wasm', true), /no function names/)
})

async function makeTape() {
  return writeTape(join(dir, 'tiny'), { bytes: Buffer.alloc(0), coreBuild: await coreBuildOf(tiny),
    calls: [{ index: 0, name: 'answer', args: [], expectedReturn: 42, recordedMs: 0, simTimeMs: 0 }] })
}

test('tape verify, bench and diff replay a real Wasm return against the recorded value', async () => {
  const wasm = join(dir, 'tiny.wasm'), tape = await makeTape()
  writeFileSync(wasm, tiny)
  const result = await call('tape', { action: 'verify', tape, wasm })
  assert.equal(result.ok, true)
  assert.equal(result.wasm.mismatches, 0)
  assert.equal(result.wasm.calls.count, 1)
  assert.equal((await call('tape', { action: 'bench', tape, wasm })).warmup, 1)
  assert.ok((await call('tape', { action: 'diff', tape, base: wasm, cand: wasm })).paired)
})

function makeTrace() {
  const { table } = splitSymbols(named, 'trace.wasm')
  const symbols = json('trace.symbols.json', table)
  const ticks = Array.from({ length: 20 }, (_, i) => 32 + 16 * i + (i >= 10 ? 16 : 0))
  const frames = json('frames.json', { ticks, marks: [[0, 10]] })
  const samples = Array.from({ length: 370 }, (_, ms) => ms <= 10 ? 1 : ticks.some(t => ms >= t && ms < t + 6) ? 3 : 4)
  const node = (id, functionName, url = '', columnNumber = 0, children = []) =>
    ({ id, callFrame: { functionName, url, lineNumber: 0, columnNumber }, children })
  json('play.cpuprofile', { startTime: -1000, samples, timeDeltas: samples.map(() => 1000), nodes: [
    node(1, MARK_NAME), node(2, 'frame', 'page/loop.ts', 0, [3]), node(3, 'wasm-function[0]', 'tiny.wasm', table.functions[0].offset), node(4, '(idle)'),
  ] })
  return { frames, symbols }
}

test('autopsy accepts a trace folder and verifies a capture against named Wasm', async () => {
  const { frames, symbols } = makeTrace()
  const report = assertReport(await call('autopsy', { input: dir, symbols: false }))
  assert.equal(report.format, 'voxelwright-autopsy')
  assert.equal(report.frames.late, 1)
  assert.equal(report.symbols, null)
  const decoded = await call('autopsy', { input: frames, symbols })
  assert.equal(decoded.symbols.bodies, '1 / 1')
  assert.ok(decoded.bySelf.some(row => row.name === 'answer'))
})

test('default Wasm and symbols come from the provider checkout, independent of the working directory', async () => {
  // An isolated page directory avoids touching a running game or depending on a local core build.
  const root = mkdtempSync(join(dir, 'checkout-'))
  mkdirSync(join(root, 'page'))
  mkdirSync(join(root, 'studio'))
  symlinkSync(fileURLToPath(new URL('.', import.meta.url)), join(root, 'perf'), 'dir')
  const provider = join(root, 'studio', 'perf.ts')
  copyFileSync(new URL('../studio/perf.ts', import.meta.url), provider)
  const { callPerf } = await import(pathToFileURL(provider))
  const { table, wasm } = splitSymbols(named, 'core.wasm')
  writeFileSync(join(root, 'page', 'core.wasm'), wasm)
  writeFileSync(join(root, 'page', 'core.symbols.json'), JSON.stringify(table))
  const input = makeTrace().frames
  const report = await callPerf('game_perf_autopsy', { input })
  assert.equal(report.symbols.profiled, '1 / 1')
  assert.equal(report.symbols.file, join(root, 'page', 'core.symbols.json'))
  table.functions[0].offset++
  writeFileSync(report.symbols.file, JSON.stringify(table))
  await assert.rejects(callPerf('game_perf_autopsy', { input }), /another build.*symbols: false/)
  assert.equal((await callPerf('game_perf_autopsy', { input, symbols: false })).symbols, null)
  await assert.rejects(callPerf('game_perf_autopsy', { input, symbols: report.symbols.file }),
    err => err.message.includes('another build') && !err.message.includes('symbols: false'))
  await assert.rejects(callPerf('game_perf_autopsy', { input: join(root, 'missing') }),
    err => err.message.includes('does not exist') && !err.message.includes('symbols: false'))
  const verified = await callPerf('game_perf_tape', { action: 'verify', tape: await makeTape() })
  assert.ok(verified.ok)
  // Only this checkout's tiny core exports what the tape calls, so a successful replay proves the default.
  const out = join(root, 'ceilings')
  const scanned = await callPerf('game_perf_ceilings', { action: 'scan', tape: await makeTape(), out })
  assert.deepEqual(scanned.domainsAnalyzed, ['worker-tape'])
  const replay = JSON.parse(readFileSync(join(out, 'raw-tape.json'), 'utf8'))
  assert.equal(replay.ok, true)
  assert.equal(replay.wasm.build.bytes, wasm.length)
})

test('worktreePath validates the target checkout and executes tools against that worktree', async () => {
  // Invalid worktreePath values fail loudly with clear errors.
  await call('ab', { action: 'presets', worktreePath: join(dir, 'does-not-exist') }, /does not exist/)
  const notDir = join(dir, 'plain-file.txt')
  writeFileSync(notDir, 'hi')
  await call('ab', { action: 'presets', worktreePath: notDir }, /not a directory/)
  const notCheckout = mkdtempSync(join(dir, 'empty-dir-'))
  await call('ab', { action: 'presets', worktreePath: notCheckout }, /not a Voxelwright checkout.*engine\/perf\/cli\.mjs/)

  // Valid worktree executes with cwd = worktreePath and resolves perf scripts + page/core.wasm & core.symbols.json inside it.
  const wt = mkdtempSync(join(dir, 'worktree-'))
  mkdirSync(join(wt, 'engine', 'page'), { recursive: true })
  symlinkSync(fileURLToPath(new URL('.', import.meta.url)), join(wt, 'engine', 'perf'), 'dir')
  const { table, wasm } = splitSymbols(named, 'core.wasm')
  writeFileSync(join(wt, 'engine', 'page', 'core.wasm'), wasm)
  writeFileSync(join(wt, 'engine', 'page', 'core.symbols.json'), JSON.stringify(table))

  const presetsRes = await call('ab', { action: 'presets', worktreePath: wt })
  assert.equal(presetsRes.presets.length, 10)

  // Relative worktreePath must resolve once in parent (never double-resolved inside cwd=wt).
  const relWt = relative(process.cwd(), wt)
  const relPresetsRes = await call('ab', { action: 'presets', worktreePath: relWt })
  assert.equal(relPresetsRes.presets.length, 10)

  const verified = await call('tape', { action: 'verify', tape: await makeTape(), worktreePath: wt })
  assert.equal(verified.ok, true)
  assert.equal(verified.wasm.build.bytes, wasm.length)

  const autopsyRes = await call('autopsy', { input: makeTrace().frames, worktreePath: wt })
  assert.equal(autopsyRes.symbols.file, join(wt, 'engine', 'page', 'core.symbols.json'))
  assert.equal(autopsyRes.symbols.profiled, '1 / 1')

  // Older worktree schema compatibility: when target worktree defines its own perfTools schema without a newer arg, reject it loudly.
  const olderWt = mkdtempSync(join(dir, 'older-worktree-'))
  mkdirSync(join(olderWt, 'engine', 'studio'), { recursive: true })
  symlinkSync(fileURLToPath(new URL('.', import.meta.url)), join(olderWt, 'engine', 'perf'), 'dir')
  writeFileSync(join(olderWt, 'engine', 'studio', 'perf.ts'), `
    export const perfTools = [{
      name: 'game_perf_ceilings',
      inputSchema: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['fuse', 'scan'] }, mem: { type: 'string', minLength: 1 } },
        required: ['action'],
        additionalProperties: false,
      },
    }]
  `)
  await call('ceilings', { action: 'scan', mem: 'a.json', size: '1920x1080', worktreePath: olderWt }, /game_perf_ceilings has no argument size/)
})

test('memory ledger attributes a transient spike and judges the phone budget', async () => {
  const samples = [100, 1400, 100].map((mib, tS) => {
    const liveBytes = mib * 1024 ** 2
    return { tS, totalBytes: liveBytes, ledger: { totalLiveBytes: liveBytes, categories: {},
      tags: [{ tag: 'wasm:linear', category: 'wasm', liveBytes, peakBytes: liveBytes, cumulativeBytes: liveBytes, activeCount: 1 }] } }
  })
  const result = await call('mem_ledger', { action: 'analyze', timeline: json('timeline.json', { samples }) })
  assert.equal(result.schema, 'vw-mem-ledger/v1')
  assert.equal(result.transientAttribution[0].tag, 'wasm:linear')
  assert.equal(result.transientAttribution[0].transientMiB, 1300)
  assert.equal(result.budget.phoneBudget.pass, false)
  assert.equal(result.budget.campaignTarget.pass, true)
})

test('ceilings fuses saved reports and scans an offline source, with targets and an out folder', async () => {
  const stats = { count: 8, totalMs: 95, meanMs: 11.8, p50Ms: 10.2, p95Ms: 11, p99Ms: 18.3, maxMs: 18.3 }
  const tape = json('tape-report.json', { ok: true, wasm: { ok: true, mismatches: 0, perExport: { bodies_blast: stats } } })
  const out = join(dir, 'ceilings')
  const fused = await call('ceilings', { action: 'fuse', tape, out })
  assert.deepEqual(fused.domainsAnalyzed, ['worker-tape'])
  assert.equal(fused.leaderboards.workerTape[0].target, 'bodies_blast')
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'ceilings.json'), 'utf8')), fused)
  const frame = json('frame-report.json', { frame: { view: 'clay-wide', width: 1280, height: 720, scale: 1, passes: [{ label: 'march-shade' }] },
    rows: [{ name: 'no-USE_GTAO', baseMs: 9.2, candMs: 6.9, medianSavedMs: 2.3, savedPct: 25, minSavedMs: 2.1, maxSavedMs: 2.5, bitExact: false, differingPixels: 8, totalPixels: 921600 }] })
  const ablated = await call('ceilings', { action: 'fuse', frame: [frame] })
  assert.deepEqual(ablated.domainsAnalyzed, ['gpu-ablation'])
  assert.equal(ablated.leaderboards.gpuAblation[0].target, 'march-shade/no-USE_GTAO')
  const samples = [100, 1900, 100].map((mib, tS) => {
    const liveBytes = mib * 1024 ** 2
    return { tS, totalBytes: liveBytes, ledger: { totalLiveBytes: liveBytes, categories: {},
      tags: [{ tag: 'wasm:linear', category: 'wasm', liveBytes, peakBytes: liveBytes, cumulativeBytes: liveBytes, activeCount: 1 }] } }
  })
  const mem = json('ceilings-timeline.json', { samples })
  for (const targets of [{ phoneCampaignMiB: 1500 }, '{"phoneCampaignMiB":1500}']) {
    const scanned = await call('ceilings', { action: 'scan', mem, targets })
    assert.deepEqual(scanned.domainsAnalyzed, ['memory'])
    assert.equal(scanned.targets.phoneCampaignMiB, 1500)
  }
})

test('ceilings rejects options that do not apply and reports bad inputs', async () => {
  const refuse = (args, error) => call('ceilings', args, error)
  await refuse({ action: 'run' }, /action.*fuse.*scan/)
  await refuse({ action: 'fuse' }, /at least one domain input/)
  await refuse({ action: 'fuse', isa: true }, /saved report path/)
  await refuse({ action: 'fuse', mem: 'a.json', frameVis: true }, /fuse does not accept frameVis/)
  await refuse({ action: 'fuse', frame: [] }, /frame needs a list/)
  await refuse({ action: 'fuse', mem: join(dir, 'missing.json') }, /--mem file not found/)
  await refuse({ action: 'fuse', mem: 'a.json', targets: [1] }, /targets must be a nonempty string/)
  await refuse({ action: 'fuse', symbols: false }, /symbols must be a nonempty string/)
  await refuse({ action: 'scan' }, /at least one source/)
  await refuse({ action: 'scan', frame: ['a.json'] }, /scan does not accept frame/)
  await refuse({ action: 'scan', isa: 'isa.json' }, /isa: true/)
  await refuse({ action: 'scan', frameVis: 'yes' }, /frameVis must be true or false/)
  await refuse({ action: 'scan', mem: 'a.json', view: 'tower' }, /view needs frameVis or frameShade/)
  await refuse({ action: 'scan', mem: 'a.json', wasm: 'core.wasm' }, /wasm needs tape/)
  await refuse({ action: 'scan', mem: 'a.json', isaPass: 'all' }, /isaPass needs isa: true/)
  await refuse({ action: 'scan', mem: 'a.json', iters: 4 }, /iters needs frameVis or frameShade/)
  await refuse({ action: 'scan', mem: 'a.json', symbols: 'core.symbols.json' }, /symbols needs autopsy/)
})

test('invalid arguments return actionable MCP errors and leave the server usable', async () => {
  await call('isa', { pass: 'marchVis', wgsl: 'a.wgsl' }, /exactly one/)
  await call('isa', { diff: ['one.wgsl'] }, /two WGSL paths/)
  await call('isa', { pass: 'water' }, /pass must be one of all, marchVis.*pagedCascadeMips/)
  await call('frame_bench', { action: 'bench' }, /--pass/)
  await call('frame_bench', { action: 'bench', iters: 3 }, /iters.*multiple of 2/)
  await call('frame_bench', { action: 'ablate', pass: 'march-vis', matrix: 'script.mjs' }, /\.json/)
  await call('ab', { action: 'presets', metric: 'lateGaps' }, /presets.*metric/)
  await call('mem_ledger', { action: 'analyze', timeline: 'timeline.json', route: 'clay' }, /analyze.*route/)
  await call('ab', { action: 'launch' }, /action.*presets.*judge.*plan/)
  await call('mem_ledger', { action: 'run', seconds: -1 }, /seconds/)
  await call('tape', { action: 'diff', tape: 'example' }, /base and cand/)
  assert.equal((await call('ab', { action: 'presets' })).presets.length, 10)
})

test('live ISA inspects marchVis, a material and WGSL files including a diff when supported', { skip: process.argv.includes('--unit') ? '--unit' : process.env.VW_HEAVY_CLASS === 'cpu' && 'VW_HEAVY_CLASS=cpu (run under heavy.ts gpu)' }, async t => {
  const { findNaga, listDevices } = await import('./shader-isa.mjs')
  try {
    findNaga()
    if (!listDevices().devices.some(d => d.pipelineExecutableProperties)) return t.skip('Vulkan executable statistics unavailable')
  } catch (err) { return t.skip(err.message) }
  const result = await call('isa', { pass: 'marchVis' })
  assert.equal(result.pass, 'marchVis')
  const expectedVis = (await extractEnginePassShaders('marchVis')).length
  assert.ok(expectedVis >= 6, `expected at least 6 marchVis pipelines, got ${expectedVis}`)
  assert.equal(result.pipelines.length, expectedVis)
  assert.ok(result.pipelines.some(p => p.label === 'marchVis:cs_vis_edges' && p.role === 'live'))
  assert.ok(result.pipelines.some(p => p.label === 'marchVis:cs_vis_edges:panes' && p.role === 'live'))
  assert.ok(result.pipelines.some(p => p.label === 'marchVis:cs_vis' && p.role === 'fallback'))
  const single = await call('isa', { pass: 'marchVis', entryPoint: 'cs_vis' })
  assert.equal(single.entryPoint, 'cs_vis')
  assert.equal(single.role, 'fallback')
  assert.ok(single.executables.length > 0)
  const vxshader = fileURLToPath(new URL('../shader/examples/blur.vxshader', import.meta.url))
  assert.equal((await call('isa', { vxshader })).vxShader.name, 'blur')
  const wgsl = join(dir, 'before.wgsl'), after = join(dir, 'after.wgsl')
  const shader = value => `@group(0) @binding(0) var<storage, read_write> result: u32;
    @compute @workgroup_size(1) fn main() { result = ${value}u; }`
  writeFileSync(wgsl, shader(1))
  writeFileSync(after, shader(2))
  assert.equal((await call('isa', { wgsl })).stage, 'compute')
  assert.ok((await call('isa', { diff: [wgsl, after] })).deltas.registers)
})

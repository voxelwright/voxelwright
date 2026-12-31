// CPU only. All but the final integration test also run without the compiler tools.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { analyzeSpirvDisassembly as analyze, findLivenessTools, profileWgslLiveness } from './spirv-liveness.ts'

const types = `
%1 = OpTypeFloat 32
%2 = OpTypeInt 32 0
%3 = OpTypeBool
%4 = OpTypeVector %1 4
%5 = OpConstant %2 3
%6 = OpConstantNull %4
%7 = OpTypeVector %1 2
%8 = OpTypePointer StorageBuffer %1
`
const linear = types + `
%10 = OpLabel
OpLine %99 1 5
%11 = OpLoad %1 %80
OpLine %99 2 5
%12 = OpLoad %1 %81
OpLine %99 4 5
%13 = OpLoad %1 %82
%14 = OpFAdd %1 %11 %12
OpLine %99 5 1
%15 = OpFMul %1 %14 %13
OpReturnValue %15
`
const wgsl = '  let a = x;\nlet b = y;\n\nlet c = z;\nreturn (a+b)*c;'

test('linear live sets, one maximum per source line, ranked spans and limits', () => {
  const report = analyze(linear, wgsl, { top: 2, contributors: 2 })
  assert.deepEqual(report, {
    peakLiveScalars: 3, peakBlockId: '%10', peakLine: 4, blockCount: 1, instructionCount: 6,
    hotspots: [
      { line: 4, source: 'let c = z;', liveScalars: 3, topContributors: [
        { defLine: 1, defSource: 'let a = x;', scalars: 1, spanLines: 3 },
        { defLine: 2, defSource: 'let b = y;', scalars: 1, spanLines: 2 },
      ] },
      { line: 2, source: 'let b = y;', liveScalars: 2, topContributors: [
        { defLine: 1, defSource: 'let a = x;', scalars: 1, spanLines: 1 },
        { defLine: 2, defSource: 'let b = y;', scalars: 1, spanLines: 0 },
      ] },
    ],
  })
})

const functions = types + `
%20 = OpFunction %1 None %90
%21 = OpLabel
%22 = OpLoad %1 %80
OpReturnValue %22
OpFunctionEnd
%30 = OpFunction %7 None %91
%31 = OpLabel
%32 = OpLoad %7 %81
OpReturnValue %32
OpFunctionEnd
%40 = OpFunction %4 None %92
%41 = OpLabel
%42 = OpLoad %4 %82
OpReturnValue %42
OpFunctionEnd`
const entries = `OpEntryPoint GLCompute %20 "small" %80
OpEntryPoint Fragment %30 "large" %81
` + functions

test('select one function, excluding other entries and uninlined helpers', () => {
  assert.throws(() => analyze(entries), /--entry.*small.*large/)
  assert.throws(() => analyze(entries, '', { entry: 'missing' }), /missing.*small.*large/)
  const small = analyze(entries, '', { entry: 'small' })
  assert.equal(small.blockCount, 1)
  assert.equal(small.instructionCount, 2)
  assert.equal(small.peakLiveScalars, 1)
  assert.equal(small.peakBlockId, '%21')
  const large = analyze(entries, '', { entryPoint: 'large' })
  assert.equal(large.peakLiveScalars, 2)
  assert.equal(large.peakBlockId, '%31')
  assert.deepEqual(analyze('OpEntryPoint Fragment %30 "large"\n' + functions), large)
  assert.deepEqual(analyze(functions.split('%30 =')[0]), small)
  assert.throws(() => analyze(functions), /%20.*%30.*%40/)
})

test('unmatched quotes in comments cannot swallow instructions or expose multiline source', () => {
  const report = analyze(`; Generator: "test
%1 = OpTypeFloat 32 ; type
OpName %10 "main"
OpSource WGSL 0 %99 "let a = 0;
OpEntryPoint GLCompute %30 \\"fake\\"
%10 = OpLabel
"
%10 = OpLabel
%11 = OpLoad %1 %80
OpReturnValue %11`)
  assert.equal(report.peakLiveScalars, 1)
  assert.equal(report.blockCount, 1)
})

test('OpLabel clears a location attached to the label itself', () => {
  const report = analyze(types + `
OpLine %99 17 1
%10 = OpLabel
%11 = OpLoad %1 %80
OpReturnValue %11`)
  assert.equal(report.peakLine, 0)
  assert.equal(report.hotspots[0].topContributors[0].defLine, 0)
})

test('branch phi operands belong only to their predecessor, and only demanded components survive', () => {
  const report = analyze(types + `
%10 = OpLabel
%11 = OpLoad %3 %80
OpBranchConditional %11 %12 %13
%12 = OpLabel
OpLine %99 2 1
%14 = OpLoad %4 %81
OpBranch %16
%13 = OpLabel
OpLine %99 3 1
%15 = OpLoad %4 %82
OpBranch %16
%16 = OpLabel
OpLine %99 4 1
%17 = OpPhi %4 %14 %12 %15 %13
%18 = OpCompositeExtract %1 %17 1
OpReturnValue %18`)
  assert.equal(report.blockCount, 4)
  assert.equal(report.peakLiveScalars, 1)
  for (const line of [2, 3, 4]) {
    assert.equal(report.hotspots.find(h => h.line === line)?.topContributors[0].defLine, line)
  }
})

test('loop back edge keeps the invariant and next accumulator live together', () => {
  const report = analyze(types + `
%10 = OpLabel
%11 = OpLoad %2 %80
OpBranch %12
%12 = OpLabel
%13 = OpPhi %2 %5 %10 %15 %14
%16 = OpULessThan %3 %13 %11
OpBranchConditional %16 %14 %17
%14 = OpLabel
OpLine %99 8 1
%15 = OpIAdd %2 %13 %5
OpLine %99 9 1
OpBranch %12
%17 = OpLabel
OpReturnValue %13`)
  assert.equal(report.peakLiveScalars, 3)
  assert.equal(report.hotspots.find(h => h.line === 9)?.liveScalars, 2)
})

test('switch includes both case labels and the default, but no literal operands', () => {
  const report = analyze(types + `
%10 = OpLabel
%11 = OpLoad %2 %80
%12 = OpLoad %1 %81
%13 = OpLoad %1 %82
%14 = OpLoad %1 %83
OpSwitch %11 %15 0 %16 1 %17
%15 = OpLabel
OpReturnValue %12
%16 = OpLabel
OpReturnValue %13
%17 = OpLabel
OpReturnValue %14`)
  assert.equal(report.peakLiveScalars, 4)
  assert.equal(report.peakBlockId, '%10')
})

test('nested struct, matrix and constant-length array widths count scalar components', () => {
  const report = analyze(types + `
%10 = OpTypeMatrix %7 4
%11 = OpTypeArray %10 %5
%12 = OpTypeStruct %3 %2 %11
%13 = OpLabel
%14 = OpLoad %12 %80
OpReturnValue %14`)
  assert.equal(report.peakLiveScalars, 26)
})

test('construct/extract offsets and shuffles preserve the selected definitions, constants and repeats', () => {
  const report = analyze(types + `
%10 = OpTypeStruct %4 %7
%11 = OpLabel
OpLine %99 1 1
%12 = OpLoad %1 %80
OpLine %99 2 1
%13 = OpLoad %1 %81
%14 = OpCompositeConstruct %7 %12 %13
%15 = OpCompositeConstruct %10 %6 %14
%16 = OpCompositeExtract %7 %15 1
%17 = OpVectorShuffle %4 %16 %16 3 1 3 4294967295
OpLine %99 3 1
OpReturnValue %17`)
  assert.equal(report.peakLiveScalars, 1)
  assert.equal(report.hotspots[0].topContributors[0].defLine, 2)
})

test('insert aliases only the replacement and retained lanes, leaving the original intact', () => {
  const report = analyze(types + `
%10 = OpLabel
OpLine %99 1 1
%11 = OpLoad %4 %80
OpLine %99 2 1
%12 = OpLoad %1 %81
OpLine %99 3 1
%13 = OpCompositeInsert %4 %12 %11 0
%14 = OpCompositeExtract %1 %11 0
%15 = OpCompositeExtract %1 %13 0
%16 = OpCompositeExtract %1 %13 1
%17 = OpFAdd %1 %15 %16
%18 = OpFAdd %1 %17 %14
OpReturnValue %18`)
  assert.equal(report.peakLiveScalars, 3)
  assert.deepEqual(report.hotspots[0].topContributors.map(c => [c.defLine, c.scalars]), [[1, 2], [2, 1]])
})

test('nested insert replaces a whole vector at the correct struct and array offset', () => {
  const report = analyze(types + `
%10 = OpTypeArray %7 %5
%11 = OpTypeStruct %4 %10
%12 = OpLabel
OpLine %99 1 1
%13 = OpLoad %11 %80
OpLine %99 2 1
%14 = OpLoad %7 %81
%15 = OpCompositeInsert %11 %14 %13 1 2
%16 = OpCompositeExtract %7 %15 1 2
OpReturnValue %16`)
  assert.equal(report.peakLiveScalars, 2)
  assert.equal(report.hotspots[0].topContributors[0].defLine, 2)
})

test('extract and insert reject invalid indices at every nesting level', () => {
  const listing = types + `
%10 = OpTypeArray %7 %5
%11 = OpTypeStruct %4 %10
%12 = OpLabel
%13 = OpLoad %11 %80
%14 = OpLoad %1 %81
`
  for (const path of ['-1', '0.5', '2', '0 4', '1 3 0', '1 0 2', '0 1 0']) {
    assert.throws(() => analyze(listing + `%15 = OpCompositeExtract %1 %13 ${path}`), /index/)
    assert.throws(() => analyze(listing + `%15 = OpCompositeInsert %11 %14 %13 ${path}`), /index/)
  }
})

test('a line containing only a copy still sees the live set without double-counting the copy', () => {
  const report = analyze(types + `
%10 = OpLabel
OpLine %99 1 1
%11 = OpLoad %4 %80
OpLine %99 2 1
%12 = OpCompositeExtract %1 %11 3
OpLine %99 3 1
OpReturnValue %12`)
  assert.deepEqual(report.hotspots.map(h => [h.line, h.liveScalars]), [[1, 1], [2, 1], [3, 1]])
})

test('nested dynamic address indices stay live through a later store', () => {
  const report = analyze(types + `
%10 = OpLabel
%11 = OpLoad %2 %80
%12 = OpAccessChain %8 %90 %11 %5
%13 = OpLoad %2 %81
%14 = OpInBoundsAccessChain %8 %12 %13
OpLine %99 5 1
%15 = OpLoad %1 %82
OpStore %14 %15
OpReturn`)
  assert.equal(report.peakLiveScalars, 3)
  assert.equal(report.peakLine, 5)
  assert.equal(report.hotspots[0].topContributors[0].scalars, 2)
})

test('OpNoLine clears attribution, embedded debug source and dead results do not add pressure', () => {
  const report = analyze(types + `
OpSource WGSL 0 %99 "
%19 = OpLabel
OpLine %99 1234 9
"
%10 = OpLabel
OpLine %99 2 1
%11 = OpLoad %4 %80
OpNoLine
%12 = OpLoad %1 %81
OpReturnValue %12`)
  assert.equal(report.peakLiveScalars, 1)
  assert.equal(report.blockCount, 1)
  assert.equal(report.peakLine, 0)
  assert.equal(report.hotspots[0].source, '')
})

test('reject malformed listings and cycles without looping', () => {
  assert.throws(() => analyze('no listing'), /raw-id/)
  assert.throws(() => analyze('%1 = OpLabel\nOpBranch %2'), /branch target/)
  assert.throws(() => analyze(types + '%10 = OpLabel\n%11 = OpCopyObject %1 %11'), /Cyclic/)
  assert.throws(() => analyze('%1 = OpTypeStruct %1\n%2 = OpLabel\n%3 = OpLoad %1 %4'), /Cyclic/)
  assert.throws(() => analyze(linear, '', { top: 0 }), /positive/)
})

const script = fileURLToPath(new URL('./spirv-liveness.ts', import.meta.url))
const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
function run(args: string[], env = process.env, executable = script) {
  return spawnSync(process.execPath, [executable, ...args], { env, encoding: 'utf8', timeout: 20_000 })
}

test('CLI help and invalid options fail before reading files or invoking the toolchain', () => {
  assert.match(run(['-h']).stdout, /--disasm/)
  for (const args of [[], ['--pass', 'taa', '--wgsl', 'bad'], ['--wgsl', 'bad'], ['--pipeline', 'bad'],
    ['--top', '0'], ['--contributors', '1.5'], ['--stage', 'bad'], ['--const', 'bad'], ['--unknown'],
    ['--disasm', 'bad', '--override', 'K=2']]) {
    const result = run(args)
    assert.equal(result.status, 2, result.stderr)
    assert.doesNotMatch(result.stderr, /ENOENT/)
  }
})

const shader = `@group(0) @binding(0) var<storage, read_write> data: array<vec4f>;
@id(7)
override SCALE: f32 =
  0.0;
@compute @workgroup_size(1)
fn main() {
  let a = data[0];
  let b = data[1];
  let c = data[2];
  let d = data[3];
  data[4] = (a * b + c * d) * SCALE;
}`

test('saved multi-entry CLI lists choices on exit 2 and honors --entry', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-liveness-entry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'multi.txt')
  writeFileSync(path, entries)
  const ambiguous = run(['--disasm', path])
  assert.equal(ambiguous.status, 2)
  assert.match(ambiguous.stderr, /--entry.*small.*large/)
  const selected = run(['--disasm', path, '--entry', 'large', '--json'])
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(JSON.parse(selected.stdout), analyze(entries, '', { entry: 'large' }))
})

test('tool discovery skips executable directories on PATH', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-liveness-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, process.platform === 'win32' ? 'spirv-opt.exe' : 'spirv-opt'))
  const path = join(dir, 'input.wgsl')
  writeFileSync(path, shader)
  const result = run(['--wgsl', path, '--entry', 'main'], { ...process.env, PATH: dir, NAGA_BIN: process.execPath })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Missing spirv-opt/)
})

test('unified CLI reads saved disassembly without tools, writes JSON and gives installation errors for WGSL', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-liveness-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const disasm = join(dir, 'saved.txt'), source = join(dir, 'saved.wgsl'), out = join(dir, 'report.json')
  writeFileSync(disasm, linear)
  writeFileSync(source, wgsl)
  const env = { ...process.env, PATH: '', NAGA_BIN: '', HOME: dir, USERPROFILE: dir }
  const result = run(['liveness', '--disasm', disasm, '--wgsl', source, '--json', '--top', '1', '--out', out], env, cli)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readFileSync(out, 'utf8'), result.stdout)
  assert.deepEqual(JSON.parse(result.stdout), analyze(linear, wgsl, { top: 1 }))
  assert.match(run(['--disasm', disasm], env).stdout, /Peak 3 live scalars/)
  writeFileSync(source, shader)
  const args = ['--wgsl', source, '--entry', 'main']
  for (const NAGA_BIN of ['', process.execPath]) {
    const failed = run(args, { ...env, NAGA_BIN })
    assert.equal(failed.status, 2)
    assert.match(failed.stderr, NAGA_BIN ? /spirv-opt.*Install SPIRV-Tools/ : /Install naga-cli/)
  }
})

test('real optimized WGSL keeps four vectors live and preserves multiline override locations', t => {
  try { findLivenessTools() } catch (e) { return t.skip(String(e)) }
  assert.throws(() => profileWgslLiveness(shader, { entry: 'main', stage: 'vertex' }), /No vertex/)
  const report = profileWgslLiveness(shader, { entry: 'main', stage: 'compute', overrides: { 7: 2 } })
  assert.equal(report.peakLiveScalars, 16)
  assert.equal(report.peakLine, 10)
  assert.equal(report.hotspots[0].source, 'let d = data[3];')
  assert.deepEqual(report.hotspots[0].topContributors.map(c => c.defLine), [7, 8, 9, 10])
  const dir = mkdtempSync(join(tmpdir(), 'vw-liveness-shader-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'shader.wgsl')
  writeFileSync(input, shader)
  const args = ['--wgsl', input, '--entry', 'main', '--const', 'SCALE=2', '--json']
  const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir }
  const result = run(args, env)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), report)
  writeFileSync(input, shader + '\ninvalid!')
  assert.equal(run(args, env).status, 2)
  assert.deepEqual(readdirSync(dir), ['shader.wgsl'])
})

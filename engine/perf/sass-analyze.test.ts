// node engine/perf/sass-analyze.test.ts --unit      (it never needs a GPU: --unit is for the runners that pass it)
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  analyzeExecutableIr, analyzeSassIr, analyzeSavedReport, analyzeWgslRisk, CATEGORIES, categoryOf, formatIrAnalysis,
  formatSassAnalysis, runSassAnalyze, stripWgslComments,
} from './sass-analyze.ts'

const CLI = fileURLToPath(new URL('./sass-analyze.ts', import.meta.url))

const LISTING = `
\t.headerflags\t@"EF_CUDA_SM89"
.text.main:
        /*0000*/                   LDC R1, c[0x0][0x37c] ;                 /* 0x0000df00ff017b82 */
                                                                           /* 0x000e220000000800 */
        /*0010*/                   S2R R0, SR_TID.X ;                      /* 0x0000000000007919 */
        /*0020*/                   IADD3 R1, PT, PT, R1, -0x80, RZ ;
        /*0030*/                   STL.64 [R1+0x10], R8 ;
        /*0040*/                   BSSY.RECONVERGENT B0, \`(.L_x_1) ;
.L_x_0:
        /*0050*/                   LDL R4, [R1+0x10] ;
        /*0060*/                   LDL.64 R6, [R1+0x18] ;
        /*0070*/                   FFMA R4, R4, R6, R12 ;
        /*0080*/                   STL [R1+0x10], R4 ;
        /*0090*/                   LDL R9, [R22] ;
        /*00a0*/                   ISETP.LT.AND P0, PT, R9, UR4, PT ;
        /*00b0*/              @P0  BRA \`(.L_x_0) ;
.L_x_1:
        /*00c0*/                   LDG.E.64 R40, [R2] ;
        /*00d0*/                   MUFU.RCP R3, R3 ;
        /*00e0*/                   BAR.SYNC.DEFER_BLOCKING 0x0 ;
        /*00f0*/             @!P1  EXIT ;
        /*0100*/                   TEX.T R0, R4, R5, 0x0, 0x54, 2D ;
        /*0110*/                   EXIT ;
.L_x_2:
        /*0120*/                   BRA \`(.L_x_2) ;
        /*0130*/                   NOP;
`

test('an nvdisasm listing: spills, mix, registers, blocks and the loop around the hot one', () => {
  const a = analyzeSassIr(LISTING)
  assert.equal(a.totalInstructions, 20)
  assert.deepEqual(a.spills, { loads: 3, stores: 2, total: 5, densityPct: 25, fixedSlot: 4, indexed: 1 })
  assert.equal(a.maxRegister, 40)
  assert.deepEqual(
    [a.mix.tex, a.mix.globalMem, a.mix.barrier, a.mix.fp32, a.mix.int, a.mix.special, a.mix.control, a.mix.constMem, a.mix.move, a.mix.nop, a.mix.other],
    [1, 1, 1, 1, 2, 1, 5, 1, 1, 1, 0],
  )
  assert.equal(CATEGORIES.reduce((sum, c) => sum + a.mix[c], 0), a.totalInstructions)
  const [hot, second] = a.hotBlocks
  assert.equal(hot.label, '.L_x_0')
  assert.equal(hot.address, '0x0050')
  assert.deepEqual([hot.loads, hot.stores, hot.instructions, hot.loopDepth], [3, 1, 7, 1])
  assert.equal(second.loopDepth, 0)
  assert.equal(a.spillClusters.length, 1)
  assert.deepEqual([a.spillClusters[0].spillOps, a.spillClusters[0].firstIndex, a.spillClusters[0].lastIndex], [5, 3, 9])
  assert.deepEqual(a.unrecognized, [])
})

test('bare opcode lines, with predicates, comments and prose around them', () => {
  const a = analyzeSassIr(`Shader disassembly for SM89
FRAGMENT SHADER
STL.E [R1+0x4], R7
@!PT LDL.E R7, [R1+0x4]   // reload
TEX.T R0, R0, 0x1
LDG.E.64 R4, [R2]
ATOM.E.ADD R5, [R2], R3
ATOMS.ADD R5, [R2], R3
BAR.SYNC
SSY 0x40
FMUL R1, R2, R3
IMAD R4, R5, R6, R63
UIADD3 UR200, UR4, UR5
FROB.X R1, R2
EXIT`)
  assert.equal(a.totalInstructions, 13)
  assert.deepEqual([a.spills.stores, a.spills.loads], [1, 1])
  assert.deepEqual([a.mix.tex, a.mix.globalMem, a.mix.sharedMem, a.mix.barrier, a.mix.control, a.mix.int, a.mix.fp32], [1, 2, 1, 1, 2, 2, 1])
  assert.equal(a.maxRegister, 63, 'a uniform register is not a register')
  assert.deepEqual(a.unrecognized, [{ opcode: 'FROB', count: 1 }])
  assert.equal(a.hotBlocks[0].address, null)
})

test('a loop closed by an absolute address, and addresses that start again in a second function', () => {
  const loop = '/*0000*/ MOV R1, R2 ;\n/*0010*/ LDL R4, [R1] ;\n/*0020*/ BRA 0x10 ;\n/*0030*/ EXIT ;'
  const a = analyzeSassIr(loop)
  assert.deepEqual([a.hotBlocks[0].firstIndex, a.hotBlocks[0].loopDepth], [1, 1])
  // 0x10 names two places now, so the branch proves no loop.
  assert.equal(analyzeSassIr(`${loop}\n${loop}`).hotBlocks.every((b) => b.loopDepth === 0), true)
})

test('spills far apart make two clusters, and a lone one makes none', () => {
  const add = 'IADD3 R0, R0, R1, RZ ;\n'
  const text = `STL [R1], R0 ;\nLDL R0, [R1] ;\n${add.repeat(7)}LDL R0, [R1] ;\nLDL R2, [R1] ;\nLDL R3, [R1] ;\n${add.repeat(7)}LDL R0, [R1] ;`
  assert.deepEqual(analyzeSassIr(text).spillClusters.map((c) => [c.firstIndex, c.lastIndex]), [[9, 11], [0, 1]])
  assert.equal(analyzeSassIr(text, { clusterGap: 7 }).spillClusters.length, 1)
  assert.equal(analyzeSassIr(text, { top: 1 }).spillClusters.length, 1)
})

test('fixed stack slots: negative offsets and the uniform zero register count, a computed address does not', () => {
  for (const line of ['STL [R1-0x10], R4 ;', 'LDL R4, [R1 - 0x10] ;', 'STL [R1+URZ+0x10], R5 ;', 'STL [R1+URZ], R5 ;', 'LDL R4, [R1+-0x8] ;', 'LDL R4, [R1] ;']) {
    assert.deepEqual([analyzeSassIr(line).spills.fixedSlot, analyzeSassIr(line).spills.indexed], [1, 0], line)
  }
  for (const line of ['LDL R4, [R1+R2] ;', 'LDL R4, [R1+UR4+0x10] ;', 'LDL R4, [R10+0x10] ;']) {
    assert.deepEqual([analyzeSassIr(line).spills.fixedSlot, analyzeSassIr(line).spills.indexed], [0, 1], line)
  }
})

const irOf = (...texts: string[]) => analyzeExecutableIr({ internalRepresentations: texts.map((text) => ({ name: 'IR', isText: true, text })) })

test('GLASM is not SASS: its registers are not allocated, so it must not read as zero spills', () => {
  const body = 'TEMP R0;\nMOV.F R0, fragment.position;\nADD.F R0, R0, R0;\nTEX.F R0, R0, texture[0], 2D;\nEND\n'
  for (const header of ['!!NVfp5.0', '!!NVcp5.0', '  !!NVvp5.0', '!!ARBfp1.0', '# made by the driver\n!!NVfp5.0']) {
    const a = irOf(`${header}\nOPTION NV_bindless_texture;\n${body}`)
    assert.ok(!a.available, header)
    assert.match(a.reason, /GLASM \(NV_gpu_program assembly, !!(?:NV|ARB)\w+\.0\), not SASS/)
  }
  assert.ok(!irOf('!!NVfp5.0 TEMP R0; MOV.F R0, fragment.position; ADD.F R0, R0, R0; END').available)
  assert.ok(!irOf(body).available, 'nor without its header')
  // The SASS beside it is still read, in either order.
  for (const texts of [[`!!NVfp5.0\n${body}`, LISTING], [LISTING, `!!NVfp5.0\n${body}`]]) {
    const both = irOf(...texts)
    assert.ok(both.available)
    assert.equal(both.spills.total, 5)
  }
})

test('prose that starts with an opcode is not SASS, and a short listing without addresses still is', () => {
  for (const text of ['OUT of registers\nEXIT code 0', 'RED flag\nCALL failed', 'EXIT\nOUT', 'RET R1 is the stack pointer', 'NOTE R1 is the stack pointer', 'MOV R0;\nFOO R0;\nBAZ R1;\nQUX R2;']) {
    const a = irOf(text)
    assert.ok(!a.available, text)
    assert.match(a.reason, /no NVIDIA SASS/)
  }
  for (const [text, count] of [
    ['EXIT ;\nNOP ;\nMOV R0, R1 ;', 3], ['MOV R0, 0x1\nEXIT', 2], ['/*0000*/ EXIT ;', 1], ['FADD R0, R1.reuse, -R2\nMOV R20, 32@lo(fn)', 2],
    ['LDG.E R0, desc[UR4][R2.64]\nAST a[0x70], R0\nBRA `(some_label)\nBMOV.32.CLEAR R2, B0\nBSYNC B0\nS2R R0, SR_TID.X', 6],
  ] as const) {
    const a = irOf(text)
    assert.ok(a.available, text)
    assert.equal(a.totalInstructions, count, text)
  }
})

test('text without instructions gives zeros', () => {
  for (const text of ['', 'nothing here\n', '/* 0x000fe200078e00ff */']) {
    const a = analyzeSassIr(text)
    assert.deepEqual([a.totalInstructions, a.spills.total, a.spills.densityPct, a.maxRegister, a.blocks], [0, 0, 0, null, 0])
  }
  assert.equal(categoryOf('TLD4S.AOFFI'), 'tex')
  assert.equal(categoryOf('NOT_AN_OPCODE'), null)
})

const WGSL = `
const N: u32 = 4u;
const DEPTH = N * 8u;
struct Hit { at: vec3f, @align(16) n: vec3<f32>, cells: array<vec4u, N> }
/* fn ghost() { a(); } /* nested */ still a comment */
var<private> seen: array<u32, 16>;
fn leaf(i: u32) -> f32 { // leaf(1)
  var stack: array<vec4<f32>, DEPTH>;
  stack[i] = vec4f(1);

  return stack[0].x + stack[1u].y;
}
fn march(i: u32) -> Hit {
  var h: Hit;
  let x = leaf(i) + leaf(i + 1u);
  h.at = vec3f(x);
  return h;
}
fn unused() { var big: array<u32, 512>; big[seen[3]] = 1u; }
@compute @workgroup_size(8, 8)
fn cs(@builtin(global_invocation_id) id: vec3u) {
  let a = march(id.x);
  let b = march(id.y);
  seen[id.x & 15u] = u32(a.at.x + b.at.x);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(leaf(0u)); }
`

test('WGSL: copies of a function multiply down the calls, from the entry points or from one of them', () => {
  const risk = analyzeWgslRisk(WGSL)
  assert.deepEqual(risk.entryPoints, ['cs', 'fs'])
  assert.equal(risk.functions, 5)
  const of = (r: typeof risk, name: string) => r.topFunctions.find((f) => f.name === name)
  assert.deepEqual([of(risk, 'leaf')?.instances, of(risk, 'leaf')?.callSites, of(risk, 'leaf')?.lines], [5, 3, 3])
  assert.equal(risk.topFunctions[0].name, 'leaf')
  assert.equal(of(risk, 'unused'), undefined)
  assert.equal(risk.expandedLines, 5 * 3 + 2 * 4 + 3 + 1)
  assert.equal(of(analyzeWgslRisk(WGSL, { entryPoint: 'fs' }), 'leaf')?.instances, 1)
})

test('WGSL: arrays indexed at run time come first, with their sizes', () => {
  const { spillRisks } = analyzeWgslRisk(WGSL)
  assert.deepEqual(spillRisks.map((r) => [r.kind, r.function, r.name, r.bytes, r.dynamicIndexes, r.instances]), [
    ['dynamic-array', 'leaf', 'stack', 512, 1, 5],
    ['dynamic-array', null, 'seen', 64, 1, 1],
    // 12 + 12 + 4 x 16: the size without padding.
    ['large-struct', 'march', 'h', 88, 0, 2],
    ['large-struct', 'cs', 'a', 88, 0, 1],
    ['large-struct', 'cs', 'b', 88, 0, 1],
  ])
  assert.equal(analyzeWgslRisk('fn f(i: u32) { var a: array<f32, 2>; g(&a, i); }').spillRisks.length, 0, 'a small array is not worth naming')
  assert.equal(analyzeWgslRisk('fn f(i: u32) { var a: array<f32, 32>; g(&a, i); }').spillRisks[0].addressTaken, true)
})

test('WGSL: comments go and lines stay, and a call cycle does not hang', () => {
  assert.equal(stripWgslComments('a // b\nc /* d /* e */ // f */ g\nh').replace(/ +/g, ' '), 'a \nc g\nh')
  assert.equal(analyzeWgslRisk('fn a() { b(); }\nfn b() { a(); }').functions, 2)
})

test('an executable: the text with the most SASS is read, and none is said and not taken for zero spills', () => {
  const good = analyzeExecutableIr({ internalRepresentations: [
    { name: 'NVVM', isText: true, text: '%1 = add i32 %0, 1' }, { name: 'SASS', isText: true, text: LISTING }, { name: 'blob', isText: false },
  ] }, { wgsl: WGSL, entryPoint: 'cs' })
  assert.ok(good.available)
  assert.equal(good.representation, 'SASS')
  assert.equal(good.spills.total, 5)
  assert.deepEqual(good.wgslRisk?.entryPoints, ['cs'])
  const text = formatIrAnalysis(good)
  assert.match(text, /SASS: 20 instructions in \d+ blocks, highest register R40/)
  assert.match(text, /5 ops \(25%\) = 3 loads \+ 2 stores; 4 fixed stack slots \(spills\), 1 indexed/)
  assert.match(text, /hot block \.L_x_0 @0x0050 .*in 1 loop$/m)
  assert.match(text, /spill risk: leaf: stack: array<vec4<f32>, DEPTH>, 512 B, indexed at run time/)

  for (const [executable, reason] of [
    [{}, /no text representation/], [{ internalRepresentations: [] }, /no text representation/],
    [{ internalRepresentations: [{ name: 'x', text: '%1 = add i32' }] }, /no NVIDIA SASS/],
  ] as const) {
    const none = analyzeExecutableIr(executable)
    assert.ok(!none.available)
    assert.match(none.reason, reason)
    assert.match(formatIrAnalysis(none), /SASS: not available/)
  }
  assert.match(formatSassAnalysis(analyzeSassIr('FROB R1, R2 ;')), /not recognised: FROB 1/)
})

test('a saved report of any mode: every executable, under the name nearest to it', () => {
  const executables = [{ name: 'Fragment', internalRepresentations: [{ name: 'SASS', text: LISTING }] }]
  const found = analyzeSavedReport({ passes: { taa: { pipelines: [{ label: 'taa', executables }, { label: 'taa-meta', executables }] } } })
  assert.deepEqual(found.map((f) => f.label), ['taa [Fragment]', 'taa-meta [Fragment]'])
  assert.ok(found.every((f) => f.analysis.available))

  // The WGSL counts from the entry point that was compiled, unless the caller names one.
  const roots = (options: { wgsl: string; entryPoint?: string }) =>
    analyzeSavedReport({ source: 'a.wgsl', entryPoint: 'fs', executables }, options)[0].analysis.wgslRisk?.entryPoints
  assert.deepEqual(roots({ wgsl: WGSL }), ['fs'])
  assert.deepEqual(roots({ wgsl: WGSL, entryPoint: 'cs' }), ['cs'])
})

test('the command: text and JSON in, summary and JSON out, exit 2 on a file it cannot use', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-sass-'))
  try {
    const at = (name: string, text: string): string => { const file = join(dir, name); writeFileSync(file, text); return file }
    const ir = at('ir.txt', LISTING), wgsl = at('s.wgsl', WGSL)
    assert.match(runSassAnalyze([ir]), /SASS: 20 instructions/)
    const json = JSON.parse(runSassAnalyze([ir, '--wgsl', wgsl, '--entry', 'fs', '--json']))
    assert.equal(json.analyses[0].analysis.spills.total, 5)
    assert.deepEqual(json.analyses[0].analysis.wgslRisk.entryPoints, ['fs'])
    const dump = at('dump.json', JSON.stringify({ source: 'a.wgsl', executables: [{ name: 'Compute', internalRepresentations: [{ name: 'SASS', text: LISTING }] }] }))
    assert.match(runSassAnalyze([dump]), /^a\.wgsl \[Compute\]\nSASS: 20/)

    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15_000 })
    assert.equal(run(ir).status, 0)
    for (const [args, message] of [
      [[], /expected one file/], [[join(dir, 'gone')], /cannot read the IR file/], [[dir], /directory/],
      [[at('bad.json', '{"a": ')], /not valid JSON/], [[at('none.json', '{"a": 1}')], /no internal representation/],
      [[at('prose.txt', 'hello')], /no SASS/], [[ir, '--wgsl', wgsl, '--entry', 'nope'], /no entry point 'nope'/], [[ir, '--nope'], /nope/],
    ] as const) {
      const res = run(...args)
      assert.equal(res.status, 2, res.stderr)
      assert.match(res.stderr, message)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

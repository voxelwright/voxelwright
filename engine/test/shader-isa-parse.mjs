// The shader-statistics reader and its gate, on lines the Mesa Intel driver really printed (#1880). No GPU, no browser:
// the check itself (test/shader-isa.mjs) needs an Intel host, this one runs everywhere and in CI.
// Run with: node --test engine/test/shader-isa-parse.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { TOLERANCE, compareIsa, improvements, isIntelMesa, parseIsa, summarise } from './shader-isa-lib.mjs'

// From Mesa 26.2.5's ANV (INTEL_DEBUG=fs,cs), the lines the wrapper keeps: one header a width, then its statistics. (The
// SIMD32 header's hash is shortened by hand; the numbers are the driver's.)
const FRAGMENT = `Native code for unnamed fragment shader (null) (src_hash 0x9581757f2df8c9e7) (blake3 6f3cfaa97c670c14cc13a3e193ec60d9fee9ed53e2ca96a43a99c46dd275fbf5)
SIMD8 shader: 184579 instructions. 47 loops. 130554216 cycles. 5025:17096 spills:fills, 2821 sends, scheduled with mode none. Promoted 378 constants. GRF registers: 128. Non-SSA regs (after NIR): 3842. Compacted 3573008 to 3142336 bytes (12%)
Native code for unnamed fragment shader (null) (src_hash 0x392382d8272d60b5) (blake3 a7ea30c0c6c6eb817c7e5e57e366afd3d6e1a49e08475be0a13a127e8fede0c4)
SIMD8 shader: 24 instructions. 0 loops. 118 cycles. 0:0 spills:fills, 1 sends, scheduled with mode top-down. Promoted 0 constants. GRF registers: 128. Non-SSA regs (after NIR): 5. Compacted 384 to 272 bytes (29%)
Native code for unnamed fragment shader (null) (src_hash 0x392382d8272d60b5) (blake3 88807cd583585f3ef1fdcecffa293e987c8bae8be9ba0c2cf80aab0c07e6f4fb)
SIMD16 shader: 28 instructions. 0 loops. 190 cycles. 0:0 spills:fills, 1 sends, scheduled with mode top-down. Promoted 0 constants. GRF registers: 128. Non-SSA regs (after NIR): 5. Compacted 480 to 336 bytes (30%)
Native code for unnamed fragment shader (null) (src_hash 0x392382d8272d60b5) (blake3 3d7d53e8d7a53e24f6d2d2b0d3d4a8f58ea7f2c0b2f0c3dd0a4d5a89bc1d92a0)
SIMD32 shader: 74 instructions. 0 loops. 1988 cycles. 0:0 spills:fills, 4 sends, scheduled with mode top-down. Promoted 1 constants. GRF registers: 128. Non-SSA regs (after NIR): 20. Compacted 1232 to 800 bytes (35%)
`
// A compute shader: the same line under a different header (`marchVis`, near, as the driver printed it on knz-omarchy).
const COMPUTE = `Native code for unnamed compute shader (null) (src_hash 0x0a39fb45bdd3fe92) (blake3 5fbc89a33ef1cf1b6f0ccf4bd7201b09a7c87be4063dede5ee40a6aa79bb8340)
SIMD16 shader: 29119 instructions. 17 loops. 517109760 cycles. 1247:2403 spills:fills, 488 sends, scheduled with mode lifo. Promoted 57 constants. GRF registers: 128. Non-SSA regs (after NIR): 894. Compacted 559296 to 491056 bytes (12%)
`

test('reads instructions, loops, cycles, spills, fills and sends of each width, one shader across its widths', () => {
  const blocks = parseIsa(FRAGMENT)
  assert.equal(blocks.length, 2, 'three headers with two hashes are two shaders')
  assert.deepEqual(blocks[0].simd[8], { instructions: 184579, loops: 47, cycles: 130554216, spills: 5025, fills: 17096, sends: 2821 })
  assert.deepEqual(Object.keys(blocks[1].simd).map(Number), [8, 16, 32])
  assert.equal(blocks[1].simd[16].instructions, 28)
  assert.equal(blocks[1].simd[32].sends, 4)
  assert.equal(blocks[0].stage, 'fragment')
})

test('reads a compute shader and keeps stages apart', () => {
  const blocks = parseIsa(FRAGMENT + COMPUTE)
  const cs = blocks.filter((b) => b.stage === 'compute')
  assert.equal(cs.length, 1)
  assert.deepEqual(cs[0].simd[16], { instructions: 29119, loops: 17, cycles: 517109760, spills: 1247, fills: 2403, sends: 488 })
  assert.equal(summarise(blocks, 'compute').shaders, 1)
  assert.equal(summarise(blocks, 'fragment').shaders, 2)
})

test('reads the older "instrs" spelling and ignores lines that are not statistics', () => {
  const old = 'Native code for unnamed fragment shader (null)\nSIMD16 shader: 7 instrs. 0 loops. 40 cycles. 0:0 spills:fills, 1 sends\nGRF registers: 128\nrandom assembly (spill)\n'
  const [b] = parseIsa(old)
  assert.equal(b.simd[16].instructions, 7)
  assert.equal(parseIsa('').length, 0)
  assert.equal(parseIsa('SIMD8 shader: 3 instructions. 0 loops. 1 cycles. 0:0 spills:fills, 0 sends').length, 0, 'statistics with no header belong to no shader')
})

test('a width the compiler gave up is kept as such', () => {
  const [b] = parseIsa('Native code for unnamed fragment shader (null) (src_hash 0x1)\nSIMD8 shader: 10 instructions. 0 loops. 5 cycles. 0:0 spills:fills, 1 sends\nSIMD16 shader failed to compile: too many spills\n')
  assert.deepEqual(b.failed, [16])
  assert.deepEqual(summarise([b], 'fragment').failed, [16])
})

test('several shaders of one stage are summed per width, so their order does not matter', () => {
  const a = parseIsa(COMPUTE), b = parseIsa(COMPUTE.replace('0x0a39fb45bdd3fe92', '0x77').replace('29119', '1000').replace('1247:2403', '10:20'))
  const forward = summarise([...a, ...b], 'compute'), backward = summarise([...b, ...a], 'compute')
  assert.deepEqual(forward, backward)
  assert.equal(forward.simd[16].instructions, 30119)
  assert.equal(forward.simd[16].spills, 1257)
})

const record = (instructions, spills = 0, fills = 0) => ({ stage: 'fragment', shaders: 1, simd: { 8: { instructions, loops: 1, cycles: 1, spills, fills, sends: 1 } } })

test('gate: the same numbers pass; a smaller shader passes and is reported as worth recording', () => {
  assert.deepEqual(compareIsa(record(1000, 5, 9), record(1000, 5, 9)), [])
  assert.deepEqual(compareIsa(record(1000, 5, 9), record(700, 2, 4)), [])
  assert.deepEqual(improvements(record(1000, 5, 9), record(700, 2, 4)), ['SIMD8 spills:fills 5:9 -> 2:4', 'SIMD8 instructions 1000 -> 700'])
  assert.deepEqual(improvements(record(1000, 5, 9), record(1000, 5, 9)), [])
})

test('gate: any rise in spills or fills fails, however small the shader grew', () => {
  assert.match(compareIsa(record(1000, 0, 0), record(1000, 1, 0)).join(), /spills 0 -> 1/)
  assert.match(compareIsa(record(1000, 0, 0), record(1000, 0, 1)).join(), /fills 0 -> 1/)
  assert.match(compareIsa(record(1000, 0, 0), record(900, 3, 3)).join(), /spills 0 -> 3.*fills 0 -> 3/, 'a smaller shader that spills still fails')
})

test('gate: instruction growth is tolerated to 5% and fails beyond it', () => {
  assert.deepEqual(compareIsa(record(10000), record(10499)), [])
  assert.match(compareIsa(record(10000), record(10600)).join(), /instructions 10000 -> 10600 \(\+6\.0%/)
  // The size of the jump the ray to the sun inlined into marchShade made on Intel (#1914): +44%.
  assert.match(compareIsa(record(128000), record(184320)).join(), /\+44\.0%/)
  // A tiny shader gets a few instructions of slack, not a failure for one more.
  assert.deepEqual(compareIsa(record(100), record(112)), [])
  assert.notDeepEqual(compareIsa(record(100), record(120)), [])
  assert.equal(TOLERANCE.instructions, 0.05)
})

test('gate: a shader that printed nothing, a lost width and a changed shader count fail', () => {
  assert.match(compareIsa(record(1000), { stage: 'fragment', shaders: 0, simd: {} }).join(), /printed nothing/)
  const base = { stage: 'fragment', shaders: 1, simd: { 8: record(1000).simd[8], 16: record(900).simd[8] } }
  const lost = { stage: 'fragment', shaders: 1, simd: { 8: record(1000).simd[8] }, failed: [16] }
  assert.match(compareIsa(base, lost).join(), /SIMD16 is gone.*gave it up/)
  assert.match(compareIsa(record(1000), { ...record(1000), shaders: 2 }).join(), /2 fragment shaders compiled, the baseline has 1/)
})

test('gate: a read of another, much smaller shader fails, and so does a header with no statistics', () => {
  // Chromium's own compositor shaders (24, 28 and 74 instructions) sit in the same log as the one that is meant.
  const compositor = summarise(parseIsa(FRAGMENT).slice(1), 'fragment')
  assert.match(compareIsa(record(170406, 4311, 14440), compositor).join(), /another shader was read/)
  const headerOnly = summarise(parseIsa('Native code for unnamed fragment shader (null) (src_hash 0x9)\n'), 'fragment')
  assert.equal(headerOnly.shaders, 0)
  assert.match(compareIsa(record(1000), headerOnly).join(), /printed nothing/)
  assert.match(compareIsa(record(1000), { ...record(1000), stage: 'compute' }).join(), /stage is compute/)
})

test('gate: a width the baseline never had may not spill more than the baseline did', () => {
  const base = record(1000, 5, 9)
  const wider = (spills) => ({ ...base, simd: { ...base.simd, 16: { ...base.simd[8], spills, fills: 9 } } })
  assert.deepEqual(compareIsa(base, wider(5)), [])
  assert.match(compareIsa(base, wider(99999)).join(), /SIMD16 is new and spills 99999/)
})

test('only an Intel GPU on Linux is read; anything else is skipped', () => {
  assert.equal(isIntelMesa({ vendor: 'intel', architecture: 'gen-12lp' }, 'linux'), true)
  assert.equal(isIntelMesa({ vendor: 'amd' }, 'linux'), false)
  assert.equal(isIntelMesa({ vendor: 'nvidia' }, 'linux'), false)
  assert.equal(isIntelMesa({ vendor: 'intel' }, 'darwin'), false)
  assert.equal(isIntelMesa({ vendor: 'apple' }, 'darwin'), false)
  assert.equal(isIntelMesa(undefined, 'linux'), false)
})

test('the committed baseline is complete and readable by the gate', () => {
  const base = JSON.parse(readFileSync(new URL('../shader-isa-baseline.json', import.meta.url), 'utf8'))
  assert.equal(base.issue, 1880)
  assert.ok(base.fingerprint.gpu && base.fingerprint.driver && base.fingerprint.chrome, 'the baseline says which GPU, driver and browser made it')
  for (const name of ['march-shade day min', 'march-shade night min', 'march-shade day med', 'march-shade night med', 'march-shade day med live-sun', 'march-vis warp', 'march-vis far warp', 'taa-resolve', 'fsr-easu', 'fsr-rcas', 'taa-interp-dilate', 'taa-interp-frame', 'taa-prepare', 'taa-accumulate']) {
    const v = base.variants[name]
    assert.ok(v, `${name} has a baseline`)
    assert.ok(v.shaders >= 1 && Object.keys(v.simd).length >= 1, `${name} has a compiled width`)
    for (const w of Object.values(v.simd)) assert.ok(w.instructions > 0 && Number.isInteger(w.spills) && Number.isInteger(w.fills), `${name} reads whole numbers`)
    assert.deepEqual(compareIsa(v, v), [], `${name} passes against itself`)
  }
})

#!/usr/bin/env node
// Unit + live RTX 4090 Vulkan hardware smoke tests for engine/perf/shader-isa.mjs (#2862).
// Run: node engine/perf/shader-isa.test.mjs [--unit]   (--unit: no Vulkan device is asked for anything)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  diffIsa,
  emitResult,
  ensureBinary,
  estimateOccupancyPct,
  extractEnginePassShaders,
  findNaga,
  formatDiff,
  formatReport,
  inspectEnginePass,
  inspectVxShader,
  inspectWgsl,
  listDeclaredOverrides,
  listDevices,
  MARCH_SHADE_VARIANTS,
  MARCH_VIS_ENTRIES,
  MARCH_VIS_LIVE_ENTRIES,
  MARCH_VIS_LIVE_SPECS,
  MARCH_VIS_SPECS,
  materializeOverrides,
  normalizeExecutable,
  parseCli,
  parseVkShaderIsaOutput,
  reflectSpirv,
  wrapVxShaderWgsl,
} from './shader-isa.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_ROOT = dirname(HERE)
const CLI = join(HERE, 'shader-isa.mjs')

let passed = 0
let skipped = 0
let failed = 0

async function test(name, fn) {
  const t0 = performance.now()
  try {
    const res = await fn()
    const ms = (performance.now() - t0).toFixed(1)
    if (res === 'skip') {
      skipped++
      console.log(`  skip  ${name} (${ms} ms)`)
    } else {
      passed++
      console.log(`  ok    ${name} (${ms} ms)`)
    }
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name}`)
    console.error(`        ${err?.stack || err}`)
  }
}

// ── Synthetic SPIR-V builder for C++ --reflect-only unit tests ───────────────

function encodeSpvStr(str) {
  const bytes = Buffer.from(`${str}\0`, 'utf8')
  const words = []
  for (let i = 0; i < bytes.length; i += 4) {
    words.push(
      (bytes[i] ?? 0) |
      ((bytes[i + 1] ?? 0) << 8) |
      ((bytes[i + 2] ?? 0) << 16) |
      ((bytes[i + 3] ?? 0) << 24),
    )
  }
  return words
}

function spvInst(op, ...args) {
  return [((args.length + 1) << 16) | op, ...args]
}

function buildSyntheticSpirv() {
  // Fragment reflection fixture with:
  //   set=0 binding=0 UniformBuffer
  //   set=0 binding=1 StorageBuffer
  //   set=1 binding=0 Sampler
  //   set=1 binding=1 SampledImage (2D)
  //   set=1 binding=2 StorageImage (2D)
  //   PushConstant + FragDepth output + Location(0) input & output
  const words = [
    0x07230203, // magic
    0x00010500, // SPIR-V 1.5
    0,          // generator
    100,        // bound
    0,          // schema
    // OpEntryPoint Fragment %10 "fs_main" %50 %51 %52
    ...spvInst(15, 4, 10, ...encodeSpvStr('fs_main'), 50, 51, 52),
    // Decorations
    ...spvInst(71, 40, 34, 0), ...spvInst(71, 40, 33, 0), // ubo: set 0, binding 0
    ...spvInst(71, 41, 34, 0), ...spvInst(71, 41, 33, 1), // ssbo: set 0, binding 1
    ...spvInst(71, 42, 34, 1), ...spvInst(71, 42, 33, 0), // sampler: set 1, binding 0
    ...spvInst(71, 43, 34, 1), ...spvInst(71, 43, 33, 1), // sampled img: set 1, binding 1
    ...spvInst(71, 44, 34, 1), ...spvInst(71, 44, 33, 2), // storage img: set 1, binding 2
    ...spvInst(71, 50, 30, 0), // input loc 0
    ...spvInst(71, 51, 30, 0), // output loc 0
    ...spvInst(71, 52, 11, 22), // BuiltIn FragDepth
    // Types
    ...spvInst(22, 1, 32),           // %1 = f32
    ...spvInst(23, 2, 1, 4),         // %2 = vec4f
    ...spvInst(30, 3, 2),            // %3 = struct { vec4f }
    ...spvInst(26, 4),               // %4 = sampler
    ...spvInst(25, 5, 1, 1, 0, 0, 0, 1, 0), // %5 = sampled 2D image (sampled=1)
    ...spvInst(25, 6, 1, 1, 0, 0, 0, 2, 0), // %6 = storage 2D image (sampled=2)
    // Pointers
    ...spvInst(32, 20, 2, 3),  // Uniform *struct
    ...spvInst(32, 21, 12, 3), // StorageBuffer *struct
    ...spvInst(32, 22, 0, 4),  // UniformConstant *sampler
    ...spvInst(32, 23, 0, 5),  // UniformConstant *sampledImage
    ...spvInst(32, 24, 0, 6),  // UniformConstant *storageImage
    ...spvInst(32, 25, 9, 3),  // PushConstant *struct
    ...spvInst(32, 26, 1, 2),  // Input *vec4f
    ...spvInst(32, 27, 3, 2),  // Output *vec4f
    ...spvInst(32, 28, 3, 1),  // Output *f32
    // Variables
    ...spvInst(59, 20, 40, 2),
    ...spvInst(59, 21, 41, 12),
    ...spvInst(59, 22, 42, 0),
    ...spvInst(59, 23, 43, 0),
    ...spvInst(59, 24, 44, 0),
    ...spvInst(59, 25, 45, 9),
    ...spvInst(59, 26, 50, 1),
    ...spvInst(59, 27, 51, 3),
    ...spvInst(59, 28, 52, 3),
  ]
  const buf = new Uint32Array(words)
  return new Uint8Array(buf.buffer)
}

// ── Toolchain & hardware probing (never swallow C++ compile errors!) ─────────

const cxx = process.env.CXX || 'g++'
const hasCxx = spawnSync(cxx, ['--version'], { encoding: 'utf8' }).status === 0
const hasVulkanLib = hasCxx && (
  spawnSync('pkg-config', ['--exists', 'vulkan']).status === 0 ||
  spawnSync('ldconfig', ['-p'], { encoding: 'utf8' }).stdout?.includes('libvulkan.so')
)

let nativeBin = null
if (hasCxx && hasVulkanLib) {
  // Compile errors MUST fail loudly rather than skipping silently.
  nativeBin = ensureBinary({ cxx })
}

let hasNaga = false
try {
  findNaga()
  hasNaga = true
} catch {
  hasNaga = false
}

let hasHw = false
let hwSkipReason = ''
if (process.argv.includes('--unit')) hwSkipReason = '--unit'
else if (!hasCxx) hwSkipReason = `C++ compiler '${cxx}' not installed`
else if (!hasVulkanLib) hwSkipReason = 'libvulkan.so not installed'
else if (!hasNaga) hwSkipReason = 'naga CLI not installed'
else {
  try {
    const devs = listDevices({ binaryPath: nativeBin })
    if (devs.devices?.some((d) => d.pipelineExecutableProperties)) {
      hasHw = true
    } else {
      hwSkipReason = 'no Vulkan device with VK_KHR_pipeline_executable_properties'
    }
  } catch (err) {
    hwSkipReason = err.message.split('\n')[0]
  }
}

// ── Unit tests (no GPU required) ─────────────────────────────────────────────

console.log('=== Unit tests (no GPU required) ===')

await test('native C++ --reflect-only extracts entry points, bindings, push constants, and frag depth', () => {
  if (!nativeBin) return 'skip'
  const spv = buildSyntheticSpirv()
  const ref = reflectSpirv(spv, { binaryPath: nativeBin })
  assert.equal(ref.version, '1.5')
  assert.equal(ref.entryPoints.length, 1)
  assert.equal(ref.entryPoints[0].stage, 'fragment')
  assert.equal(ref.entryPoints[0].name, 'fs_main')
  assert.equal(ref.hasPushConstants, true)
  assert.equal(ref.writesFragDepth, true)
  assert.deepEqual(ref.inputs, [{ location: 0, components: 4 }])
  assert.deepEqual(ref.outputs, [{ location: 0, components: 4 }])
  assert.deepEqual(ref.bindings, [
    { set: 0, binding: 0, descriptorType: 'uniformBuffer', count: 1 },
    { set: 0, binding: 1, descriptorType: 'storageBuffer', count: 1 },
    { set: 1, binding: 0, descriptorType: 'sampler', count: 1 },
    { set: 1, binding: 1, descriptorType: 'sampledImage', count: 1 },
    { set: 1, binding: 2, descriptorType: 'storageImage', count: 1 },
  ])
  assert.throws(() => reflectSpirv(new Uint8Array(8), { binaryPath: nativeBin }), /SPIR-V reflection failed|invalid size/)
  assert.throws(() => reflectSpirv(new Uint8Array(24), { binaryPath: nativeBin }), /not a valid SPIR-V binary/)
})

await test('materializeOverrides converts defaults, rejects undeclared keys, and rejects required overrides without defaults', () => {
  const wgsl = [
    'override MIRRORS: bool = false;',
    '@id(2) override STEPS: u32 = 16u;',
    'override GAIN: f32 = 1.5;',
    'override UNTOUCHED: i32 = -3i;',
  ].join('\n')
  const out = materializeOverrides(wgsl, { MIRRORS: 1, STEPS: 32, GAIN: 2 })
  assert.match(out, /const MIRRORS: bool = true;/)
  assert.match(out, /const STEPS: u32 = 32u;/)
  assert.match(out, /const GAIN: f32 = 2\.0;/)
  assert.match(out, /const UNTOUCHED: i32 = -3i;/)
  assert.doesNotMatch(out, /\boverride\b/)

  assert.throws(
    () => materializeOverrides(wgsl, { BOGUS_FLAG: 1 }),
    /Undeclared WGSL override\(s\): BOGUS_FLAG/,
  )

  const requiredWgsl = 'override REQUIRED_COUNT: u32;\nfn f() -> u32 { return REQUIRED_COUNT; }'
  assert.throws(
    () => materializeOverrides(requiredWgsl, {}),
    /override 'REQUIRED_COUNT' has no default; pass --override REQUIRED_COUNT=<value>/,
  )
  const supplied = materializeOverrides(requiredWgsl, { REQUIRED_COUNT: 7 })
  assert.match(supplied, /const REQUIRED_COUNT: u32 = 7u;/)
})

await test('every engine pass default override key is declared in its real WGSL and marchVis matches pipelines.ts exactly', async () => {
  const { visCoarseDesc, visDesc, visEdgeDesc, visFlatDesc } = await import('../page/march/pipelines.ts')
  const stubSt = { farWallsEnabled: true, nearLaterEnabled: true, panesLaterEnabled: true, visExtraConstants: {} }
  const stubMod = {}

  const visSpecs = await extractEnginePassShaders('marchVis')
  assert.deepEqual(visSpecs.map((s) => s.label), MARCH_VIS_SPECS.map((s) => s.label))
  assert.deepEqual(
    visSpecs.filter((s) => s.role === 'live').map((s) => s.label),
    MARCH_VIS_LIVE_SPECS.map((s) => s.label),
  )
  assert.deepEqual(
    visSpecs.filter((s) => s.role === 'fallback').map((s) => s.label),
    ['marchVis:cs_vis'],
  )

  // Assert exact override parity against engine/page/march/pipelines.ts (including FAR_MODEL: 1 and live panes pipeline).
  const visByLabel = Object.fromEntries(visSpecs.map((s) => [s.label, s]))
  assert.deepEqual(visByLabel['marchVis:cs_vis_coarse'].overrides, visCoarseDesc(stubSt, stubMod, true, true, false, true).compute.constants)
  assert.deepEqual(visByLabel['marchVis:cs_vis_edges'].overrides, visEdgeDesc(stubSt, stubMod, true, true, false, true, false).compute.constants)
  assert.deepEqual(visByLabel['marchVis:cs_vis_edges:panes'].overrides, visEdgeDesc(stubSt, stubMod, true, true, false, true, true).compute.constants)
  assert.equal(visByLabel['marchVis:cs_vis_edges:panes'].overrides.PANES_LATER, undefined)
  assert.equal(visByLabel['marchVis:cs_vis_edges:panes'].overrides.FAR_MODEL, 1)
  assert.deepEqual(visByLabel['marchVis:cs_vis_flat'].overrides, visFlatDesc(stubSt, stubMod, true, true, false, true).compute.constants)
  assert.deepEqual(visByLabel['marchVis:cs_vis_near'].overrides, { MIRRORS: 0, FAR_MODEL: 0, UNDERWATER: 0, USE_FOLIAGE_WARP: 0, WARP_LATER: 0, PANES_LATER: 0, FAR_LATER: 1, NEAR_LATER: 0, FAR_PASS: 0 })
  assert.deepEqual(visByLabel['marchVis:cs_vis_walls'].overrides, { MIRRORS: 0, FAR_MODEL: 0, UNDERWATER: 0, USE_FOLIAGE_WARP: 0, FAR_PASS: 1 })
  assert.deepEqual(visByLabel['marchVis:cs_vis'].overrides, visDesc(stubSt, stubMod, true, true, false, true).compute.constants)

  const singleWall = await extractEnginePassShaders('marchVis', { entryPoint: 'cs_vis_walls' })
  assert.equal(singleWall.length, 1)
  assert.equal(singleWall[0].role, 'live')
  const singleFallback = await extractEnginePassShaders('marchVis', { entryPoint: 'cs_vis' })
  assert.equal(singleFallback.length, 1)
  assert.equal(singleFallback[0].role, 'fallback')

  // marchShade defaults to all 3 variants (day, night, live-sun) when --pipeline is omitted.
  const shadeSpecs = await extractEnginePassShaders('marchShade')
  assert.deepEqual(shadeSpecs.map((s) => s.label), MARCH_SHADE_VARIANTS.map((v) => `marchShade:${v}`))

  const checks = [
    ...visSpecs,
    ...shadeSpecs,
    ...(await extractEnginePassShaders('taa')),
    ...(await extractEnginePassShaders('puffs')),
  ]
  assert.ok(checks.length >= 17, `expected >=17 extracted engine pipelines, got ${checks.length}`)
  for (const spec of checks) {
    const declared = listDeclaredOverrides(spec.wgsl)
    const keys = Object.keys(spec.overrides ?? {})
    const undeclared = keys.filter((k) => !declared.has(k))
    assert.deepEqual(
      undeclared,
      [],
      `${spec.label} specifies undeclared override(s): ${undeclared.join(', ')}`,
    )
    // Materialization must succeed cleanly with zero required-without-default errors.
    materializeOverrides(spec.wgsl, spec.overrides)
  }

  // Verify marchShade day/night/live-sun variants match real engine shadeConstants flags.
  const byLabel = Object.fromEntries(shadeSpecs.map((s) => [s.label, s.overrides]))
  assert.equal(byLabel['marchShade:day'].USE_VOL_CLOUDS, 1)
  assert.equal(byLabel['marchShade:day'].USE_BRICK_SURFACE, 1)
  assert.equal(byLabel['marchShade:day'].SUN_SHADOW_TRACE, 0)
  assert.equal(byLabel['marchShade:night'].NIGHT, 1)
  assert.equal(byLabel['marchShade:night'].USE_CLUSTER_LIGHTS, 1)
  assert.equal(byLabel['marchShade:night'].LOCAL_OCCLUDE, 1)
  assert.equal(byLabel['marchShade:live-sun'].SUN_SHADOW_TRACE, 1)
})

await test('--out parses in every mode and rejects a missing path before any device is asked', () => {
  for (const mode of [['--wgsl', 'a.wgsl'], ['--vxshader', 'a.vxshader'], ['--spv', 'a.spv'], ['--pass', 'all'], ['--diff', 'a.wgsl', 'b.wgsl'], ['--list-devices']]) {
    assert.equal(parseCli([...mode, '--out', 'x/isa.json']).out, 'x/isa.json')
    const both = parseCli(['--out=x/a=b.json', ...mode, '--json'])
    assert.equal(both.out, 'x/a=b.json')
    assert.equal(both.json, true)
  }
  assert.equal(parseCli(['--list-devices']).out, undefined)
  for (const bad of [['--out'], ['--out='], ['--out', ''], ['--out', '--json']]) {
    assert.throws(() => parseCli(['--list-devices', ...bad]), /Missing file path for --out/)
  }
  const res = spawnSync(process.execPath, [CLI, '--list-devices', '--out'], { encoding: 'utf8' })
  assert.equal(res.status, 1)
  assert.match(res.stderr, /^shader-isa: Missing file path for --out/)
  assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout, /--out <file>/)
})

await test('--out saves the --json payload in a new folder while stdout keeps the summary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-out-'))
  try {
    const result = { devices: [{ index: 0, name: 'Test GPU' }] }
    const json = emitResult(result, 'summary', { json: true })
    assert.deepEqual(JSON.parse(json), result)
    const out = join(dir, 'new', 'folder', 'isa.json')
    assert.equal(emitResult(result, 'summary', { out }), 'summary\n')
    assert.equal(readFileSync(out, 'utf8'), json)
    rmSync(out)
    assert.equal(emitResult(result, 'summary', { out, json: true }), json)
    assert.equal(readFileSync(out, 'utf8'), json)
    assert.equal(emitResult(result, 'summary'), 'summary\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('unsupported --pipeline and --entry flags are rejected per pass', async () => {
  await assert.rejects(() => extractEnginePassShaders('marchVis', { pipeline: 'day' }), /not supported for pass 'marchVis'/)
  await assert.rejects(() => extractEnginePassShaders('marchVis', { entryPoint: 'nope' }), /Unknown marchVis entry/)
  await assert.rejects(() => extractEnginePassShaders('marchShade', { pipeline: 'dusk' }), /Unknown marchShade variant/)
  await assert.rejects(() => extractEnginePassShaders('marchShade', { entryPoint: 'nope' }), /Unknown marchShade entry/)
  await assert.rejects(() => extractEnginePassShaders('taa', { entryPoint: 'cs_resolve' }), /not supported for pass 'taa'/)
  await assert.rejects(() => extractEnginePassShaders('puffs', { entryPoint: 'fs' }), /not supported for pass 'puffs'/)
  await assert.rejects(() => inspectEnginePass('all', { pipeline: 'day' }), /cannot be combined with --pass all/)
})

await test('normalizeExecutable & parseVkShaderIsaOutput separate NVIDIA localMemoryBytes vs Intel spillCount and strip primary IR', () => {
  const nvJson = JSON.stringify({
    device: 'NVIDIA GeForce RTX 4090',
    vendorId: 0x10de,
    driver: 'NVIDIA 620.85.02',
    stage: 'fragment',
    entryPoint: 'fs',
    reflectedBindings: 43,
    executables: [{
      name: 'FS',
      stages: 'fragment',
      subgroupSize: 32,
      statistics: {
        'Register Count': 64,
        'Binary Size': 4096,
        'Stack Size': 0,
        'Local Memory Size': 68719477136, // 0x10_0000_0190 => 400B in low 32 bits
      },
      internalRepresentations: [{ name: 'SASS', isText: true, dataSize: 12, text: 'MOV R0, R1;' }],
    }],
  })
  const nv = parseVkShaderIsaOutput(nvJson)
  assert.equal(nv.primary.registers, 64)
  assert.equal(nv.primary.localMemoryBytes, 400)
  assert.equal(nv.primary.spillBytes, null)
  assert.equal(nv.primary.spillCount, null)
  assert.equal(nv.primary.instructionCount, 256)
  assert.equal(nv.primary.instructionCountSource, 'binarySize/16')
  assert.equal(nv.primary.occupancyPct, null)
  assert.equal(nv.primary.estimatedOccupancyPct, 66.7)
  assert.equal(nv.primary.statistics['Local Memory Size'], 68719477136)
  assert.equal(nv.primary.internalRepresentations, undefined)
  assert.equal(nv.executables[0].internalRepresentations.length, 1)

  const intelJson = JSON.stringify({
    device: 'Intel(R) Graphics (RPL-S)',
    vendorId: 0x8086,
    driver: 'Intel Mesa',
    stage: 'compute',
    entryPoint: 'main',
    reflectedBindings: 1,
    executables: [{
      name: 'compute',
      stages: 'compute',
      subgroupSize: 16,
      registers: 43,
      statistics: {
        Instructions: 1644,
        'Code size': 25968,
        Spills: 260,
        'Scratch Memory Size': 16384,
      },
    }],
  })
  const intel = parseVkShaderIsaOutput(intelJson)
  assert.equal(intel.primary.spillCount, 260)
  assert.equal(intel.primary.spillBytes, null)
  assert.equal(intel.primary.localMemoryBytes, 16384)
  assert.equal(intel.primary.instructionCount, 1644)
  assert.equal(intel.primary.instructionCountSource, 'driver')

  assert.equal(estimateOccupancyPct({ registers: 16, subgroupSize: 32, vendorId: 0x10de }), 100)
  assert.equal(estimateOccupancyPct({ registers: 40, subgroupSize: 32, vendorId: 0x10de }), 100)
  assert.equal(estimateOccupancyPct({ registers: 48, subgroupSize: 32, vendorId: 0x10de }), 83.3)
  assert.equal(estimateOccupancyPct({ registers: 80, subgroupSize: 32, vendorId: 0x10de }), 50)
  assert.equal(estimateOccupancyPct({ registers: 168, subgroupSize: 32, vendorId: 0x10de }), 25)
  assert.throws(() => parseVkShaderIsaOutput('not-json'), /Failed to parse vk-shader-isa JSON/)
})

await test('diffIsa reports regressed, improved, unchanged, and mixed verdicts accurately', () => {
  const mk = (overrides) => ({
    source: overrides.source ?? 's.wgsl',
    device: 'NVIDIA GeForce RTX 4090',
    driver: 'NVIDIA 620.85.02',
    stage: 'compute',
    entryPoint: 'main',
    primary: normalizeExecutable({
      name: 'CS',
      stages: 'compute',
      subgroupSize: 32,
      registers: overrides.registers,
      localMemoryBytes: overrides.localMemoryBytes ?? 0,
      binarySizeBytes: overrides.binarySizeBytes ?? 1024,
      instructionCount: overrides.instructionCount,
      instructionCountSource: 'binarySize/16',
      statistics: { 'Register Count': overrides.registers, 'Binary Size': overrides.binarySizeBytes ?? 1024 },
    }, 0x10de),
  })

  const base = mk({ source: 'before.wgsl', registers: 32, localMemoryBytes: 0, instructionCount: 64, binarySizeBytes: 1024 })
  const worse = mk({ source: 'after.wgsl', registers: 64, localMemoryBytes: 256, instructionCount: 128, binarySizeBytes: 2048 })
  const mixed = mk({ source: 'mixed.wgsl', registers: 34, localMemoryBytes: 0, instructionCount: 40, binarySizeBytes: 640 })

  const reg = diffIsa(base, worse)
  assert.equal(reg.verdict, 'regressed')
  assert.equal(reg.regressed, true)
  assert.equal(reg.improved, false)
  assert.equal(reg.mixed, false)
  assert.equal(reg.deltas.registers.delta, 32)
  assert.equal(reg.deltas.localMemoryBytes.delta, 256)
  assert.equal(reg.deltas.instructionCount.delta, 64)
  assert.match(formatDiff(reg), /REGRESSED/)
  assert.match(formatDiff(reg), /~64 \(est\) -> ~128 \(est\)/)
  assert.match(formatDiff(reg), /reg-only est/)

  const imp = diffIsa(worse, base)
  assert.equal(imp.verdict, 'improved')
  assert.equal(imp.improved, true)

  const same = diffIsa(base, base)
  assert.equal(same.verdict, 'unchanged')

  const mix = diffIsa(base, mixed)
  assert.equal(mix.verdict, 'mixed')
  assert.equal(mix.mixed, true)
  assert.equal(mix.regressed, false)
  assert.equal(mix.improved, false)
  assert.match(formatDiff(mix), /MIXED/)
})

await test('wrapVxShaderWgsl wraps arbitrary .vxshader IR for fragment and compute stages', () => {
  const ir = {
    name: 'demo',
    inputs: [{ name: 'albedo', type: 'color' }, { name: 'flag', type: 'bool' }],
    params: [{ name: 'gain', type: 'float' }],
    outputs: [{ name: 'albedo', type: 'color' }, { name: 'rough', type: 'unit' }],
  }
  const frag = wrapVxShaderWgsl(ir, '// lib', 'fragment')
  assert.match(frag, /@fragment/)
  assert.match(frag, /demo_eval\(DemoIn\(/)
  const comp = wrapVxShaderWgsl(ir, '// lib', 'compute')
  assert.match(comp, /@compute @workgroup_size\(64\)/)
  assert.match(comp, /vx_out\[gid\.x\] = acc;/)
})

// ── Live Vulkan / RTX 4090 hardware tests ────────────────────────────────────

console.log('\n=== Hardware tests (live Vulkan + naga) ===')
if (!hasHw) {
  console.log(`  skip  hardware tests unavailable: ${hwSkipReason}`)
}

const LIGHT_COMPUTE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> buf: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  buf[i] = buf[i] * 2.0 + vec4f(1.0);
}
`

const HEAVY_COMPUTE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> buf: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let base = id.x * 16u;
  var a0 = buf[base + 0u]; var a1 = buf[base + 1u]; var a2 = buf[base + 2u]; var a3 = buf[base + 3u];
  var a4 = buf[base + 4u]; var a5 = buf[base + 5u]; var a6 = buf[base + 6u]; var a7 = buf[base + 7u];
  var a8 = buf[base + 8u]; var a9 = buf[base + 9u]; var a10 = buf[base + 10u]; var a11 = buf[base + 11u];
  var a12 = buf[base + 12u]; var a13 = buf[base + 13u]; var a14 = buf[base + 14u]; var a15 = buf[base + 15u];
  for (var i = 0u; i < 8u; i = i + 1u) {
    let f = f32(i) * 0.13 + 0.5;
    a0 = sin(a0 * f + a1); a1 = cos(a1 * f + a2); a2 = sin(a2 * f + a3); a3 = cos(a3 * f + a4);
    a4 = sin(a4 * f + a5); a5 = cos(a5 * f + a6); a6 = sin(a6 * f + a7); a7 = cos(a7 * f + a8);
    a8 = sin(a8 * f + a9); a9 = cos(a9 * f + a10); a10 = sin(a10 * f + a11); a11 = cos(a11 * f + a12);
    a12 = sin(a12 * f + a13); a13 = cos(a13 * f + a14); a14 = sin(a14 * f + a15); a15 = cos(a15 * f + a0);
  }
  buf[base + 0u] = a0 + a1 + a2 + a3 + a4 + a5 + a6 + a7 + a8 + a9 + a10 + a11 + a12 + a13 + a14 + a15;
}
`

const SPILL_COMPUTE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> buf: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  var arr: array<vec4f, 64>;
  let idx = id.x & 63u;
  for (var i = 0u; i < 64u; i = i + 1u) {
    arr[i] = buf[id.x + i] * f32(i + 1u);
  }
  var acc = vec4f(0.0);
  for (var j = 0u; j < 64u; j = j + 1u) {
    acc += arr[(idx + j) & 63u];
  }
  buf[id.x] = acc;
}
`

const FRAGMENT_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> params: vec4f;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let c = textureSample(tex, samp, uv);
  return vec4f(c.rgb * params.xyz + params.w, 1.0);
}
`

const VERTEX_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> mvp: mat4x4f;
@vertex fn vs_main(@location(0) pos: vec3f) -> @builtin(position) vec4f {
  return mvp * vec4f(pos, 1.0);
}
`

await test('live GPU: inspect compute, fragment, and vertex WGSL', () => {
  if (!hasHw) return 'skip'
  const c = inspectWgsl(LIGHT_COMPUTE_WGSL, { binaryPath: nativeBin })
  assert.equal(c.stage, 'compute')
  assert.equal(c.entryPoint, 'main')
  assert.ok(c.primary.registers > 0, `expected registers > 0, got ${c.primary.registers}`)
  assert.ok(c.primary.instructionCount > 0, `expected instructionCount > 0, got ${c.primary.instructionCount}`)
  assert.ok(c.primary.instructionCountSource === 'driver' || c.primary.instructionCountSource === 'binarySize/16')
  assert.ok(Number.isFinite(c.timingMs.totalMs) && c.timingMs.totalMs > 0)
  assert.match(formatReport(c), /registers=/)

  const f = inspectWgsl(FRAGMENT_WGSL, { binaryPath: nativeBin })
  assert.equal(f.stage, 'fragment')
  assert.equal(f.entryPoint, 'fs_main')
  assert.equal(f.reflectedBindings, 3)
  assert.ok(f.primary.registers > 0)

  const v = inspectWgsl(VERTEX_WGSL, { binaryPath: nativeBin })
  assert.equal(v.stage, 'vertex')
  assert.equal(v.entryPoint, 'vs_main')
  assert.ok(v.primary.registers > 0)
})

await test('live GPU: --diff detects register pressure and exact localMemoryBytes (0B -> 1024B)', () => {
  if (!hasHw) return 'skip'
  const light = inspectWgsl(LIGHT_COMPUTE_WGSL, { binaryPath: nativeBin })
  const heavy = inspectWgsl(HEAVY_COMPUTE_WGSL, { binaryPath: nativeBin })
  const spill = inspectWgsl(SPILL_COMPUTE_WGSL, { binaryPath: nativeBin })

  assert.equal(light.primary.localMemoryBytes, 0, `expected 0B local memory for light shader, got ${light.primary.localMemoryBytes}`)
  if (light.vendorId === 0x10de) {
    // 64 * vec4f = 1024 bytes; genuinely validates the NVIDIA low-32-bit mask.
    assert.equal(spill.primary.localMemoryBytes, 1024, `expected 1024B local memory for array<vec4f,64>, got ${spill.primary.localMemoryBytes}`)
  } else {
    assert.ok(spill.primary.localMemoryBytes >= 1024)
  }

  const regDiff = diffIsa(light, heavy)
  assert.ok(
    regDiff.deltas.registers.delta > 0,
    `expected heavy shader registers (${heavy.primary.registers}) > light (${light.primary.registers})`,
  )
  assert.ok(
    regDiff.deltas.instructionCount.delta > 0,
    `expected heavy shader instructions (${heavy.primary.instructionCount}) > light (${light.primary.instructionCount})`,
  )
  assert.equal(regDiff.verdict, 'regressed')

  const spillDiff = diffIsa(light, spill)
  assert.ok(spillDiff.deltas.localMemoryBytes.delta >= 1024)
  assert.equal(spillDiff.verdict, 'regressed')
})

await test('live GPU: inspect real .vxshader examples (blur + bundled wet-surface)', async () => {
  if (!hasHw) return 'skip'
  const blur = await inspectVxShader(join(ENGINE_ROOT, 'shader', 'examples', 'blur.vxshader'), { binaryPath: nativeBin })
  assert.equal(blur.vxShader.name, 'blur')
  assert.ok(blur.primary.registers > 0)

  const wet = await inspectVxShader(join(ENGINE_ROOT, 'shader', 'examples', 'wet-surface.vxshader'), { binaryPath: nativeBin })
  assert.equal(wet.vxShader.name, 'wet_surface')
  assert.ok(wet.primary.instructionCount > blur.primary.instructionCount)
})

await test('live GPU: inspect real Voxelwright engine shaders (puffs, taa-prepare, all live marchVis entries, marchShade day, and --pass all)', async () => {
  if (!hasHw) return 'skip'
  const puffsRes = await inspectEnginePass('puffs', { pipeline: 'puffs', binaryPath: nativeBin })
  assert.equal(puffsRes.stage, 'fragment')
  assert.ok(puffsRes.primary.registers >= 16)
  assert.ok(puffsRes.primary.instructionCount > 100)

  const taaPrep = await inspectEnginePass('taa', { pipeline: 'taa-prepare', binaryPath: nativeBin })
  assert.equal(taaPrep.stage, 'compute')
  assert.ok(taaPrep.primary.registers >= 16)

  // Default marchVis inspects all 6 live desktop pipelines (including march-vis-near and march-vis-panes) + fallback cs_vis.
  const vis = await inspectEnginePass('marchVis', { binaryPath: nativeBin })
  assert.equal(vis.pass, 'marchVis')
  assert.equal(vis.pipelines.length, MARCH_VIS_SPECS.length)
  assert.deepEqual(vis.pipelines.map((p) => p.label), MARCH_VIS_SPECS.map((s) => s.label))
  const byLabel = Object.fromEntries(vis.pipelines.map((p) => [p.label, p]))
  for (const spec of MARCH_VIS_LIVE_SPECS) {
    const p = byLabel[spec.label]
    assert.equal(p.role, 'live')
    assert.equal(p.stage, 'compute')
    assert.ok(p.reflectedBindings >= 8, `expected ${spec.label} bindings >= 8, got ${p.reflectedBindings}`)
    assert.ok(p.primary.registers >= 48, `expected ${spec.label} registers >= 48, got ${p.primary.registers}`)
    assert.ok(p.primary.instructionCount > 100)
  }
  assert.equal(byLabel['marchVis:cs_vis'].role, 'fallback')
  assert.ok(byLabel['marchVis:cs_vis_edges:panes'].primary.registers >= 96, `expected panes >= 96 regs, got ${byLabel['marchVis:cs_vis_edges:panes'].primary.registers}`)
  assert.ok(byLabel['marchVis:cs_vis_walls'].primary.registers >= 64)
  const visText = formatReport(vis)
  assert.match(visText, /marchVis:cs_vis_edges \[live\]/)
  assert.match(visText, /marchVis:cs_vis_edges:panes \[live\]/)
  assert.match(visText, /marchVis:cs_vis \[fallback\]/)

  // Explicit --entry cs_vis still inspects single entry cleanly.
  const visSingle = await inspectEnginePass('marchVis', { entryPoint: 'cs_vis', binaryPath: nativeBin })
  assert.equal(visSingle.stage, 'compute')
  assert.equal(visSingle.entryPoint, 'cs_vis')
  assert.equal(visSingle.role, 'fallback')
  assert.ok(visSingle.primary.registers >= 64)
  assert.ok(visSingle.primary.instructionCount > 1000)

  const shade = await inspectEnginePass('marchShade', { pipeline: 'day', binaryPath: nativeBin })
  assert.equal(shade.stage, 'fragment')
  assert.equal(shade.entryPoint, 'fs')
  assert.equal(shade.overrides.USE_VOL_CLOUDS, 1)
  assert.equal(shade.overrides.USE_BRICK_SURFACE, 1)
  assert.equal(shade.overrides.SUN_SHADOW_TRACE, 0)
  assert.ok(shade.reflectedBindings >= 30)
  assert.ok(shade.primary.registers >= 64)
  assert.ok(shade.primary.instructionCount > 1000)

  // --pass all includes all 6 marchVis specs and all 3 marchShade variants + taa + puffs.
  const all = await inspectEnginePass('all', { binaryPath: nativeBin })
  assert.equal(all.pass, 'all')
  assert.deepEqual(all.passes.marchVis.pipelines.map((p) => p.label), MARCH_VIS_SPECS.map((s) => s.label))
  assert.deepEqual(all.passes.marchShade.pipelines.map((p) => p.label), ['marchShade:day', 'marchShade:night', 'marchShade:live-sun'])
  assert.ok(all.passes.taa.pipelines.length >= 1)
  assert.ok(all.passes.puffs.pipelines.length >= 1)
})

await test('live GPU: CLI --diff --json produces strict machine-readable JSON', () => {
  if (!hasHw) return 'skip'
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-cli-'))
  try {
    const beforePath = join(dir, 'before.wgsl')
    const afterPath = join(dir, 'after.wgsl')
    writeFileSync(beforePath, LIGHT_COMPUTE_WGSL)
    writeFileSync(afterPath, HEAVY_COMPUTE_WGSL)
    const res = spawnSync(process.execPath, [CLI, '--diff', beforePath, afterPath, '--json'], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.verdict, 'regressed')
    assert.equal(parsed.regressed, true)
    assert.ok(parsed.deltas.registers.delta > 0)
    assert.ok(parsed.deltas.instructionCount.delta > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('build cache stays outside repository working tree', () => {
  if (!nativeBin) return 'skip'
  assert.ok(existsSync(nativeBin))
  assert.ok(!nativeBin.startsWith(ENGINE_ROOT), `compiled binary must live in cache dir, not repo: ${nativeBin}`)
})

console.log(`\nshader-isa.test.mjs: ${passed} passed, ${skipped} skipped, ${failed} failed`)
if (failed > 0) process.exit(1)

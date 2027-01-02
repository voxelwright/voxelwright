#!/usr/bin/env node
// Unit + live RTX 4090 Vulkan hardware smoke tests for engine/perf/shader-isa.mjs (#2862).
// Run: node engine/perf/shader-isa.test.mjs [--unit]   (--unit, or a heavy.ts cpu slot: no Vulkan device is asked for anything)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ablateFunctions,
  applyWgslReplacements,
  assertVulkanSlot,
  compareCompilers,
  compileWgslWithTint,
  CORE_ENGINE_PASSES,
  diffIsa,
  dumpWgsl,
  emitResult,
  ENGINE_PASSES,
  enginePassName,
  ensureBinary,
  estimateOccupancyPct,
  extractEnginePassShaders,
  extractFrameCapturePipelines,
  findNaga,
  findTint,
  formatDiff,
  formatMatrixReport,
  formatReport,
  inspectDiff,
  inspectEnginePass,
  inspectFromFrame,
  inspectMatrix,
  inspectSpirv,
  inspectVxShader,
  inspectWgsl,
  inspectWgslAsync,
  isNonNvidiaVulkanEnv,
  listDeclaredOverrides,
  listDevices,
  loadMatrixFile,
  mapPool,
  MARCH_SHADE_VARIANTS,
  MARCH_VIS_ENTRIES,
  MARCH_VIS_LIVE_ENTRIES,
  MARCH_VIS_LIVE_SPECS,
  MARCH_VIS_SPECS,
  materializeOverrides,
  normalizeExecutable,
  ON_DEMAND_ENGINE_PASSES,
  parseAblateEntry,
  parseCli,
  parseJobs,
  parseOverrideDecls,
  parseOverrideAssignment,
  parseReplaceAssignment,
  parseVkShaderIsaOutput,
  parseWgslFunctions,
  reachableFunctions,
  reflectSpirv,
  resolveCompiler,
  spirvStats,
  stubWgslFunction,
  stubWgslFunctions,
  validateMatrix,
  validateOutPath,
  wrapVxShaderWgsl,
  writeOutPayload,
} from './shader-isa.mjs'
import { binaryPathFor, SOURCE_PATH } from './vk-shader-isa/build.mjs'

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
else if (process.env.VW_HEAVY_CLASS === 'cpu') hwSkipReason = 'VW_HEAVY_CLASS=cpu (run under heavy.ts gpu for live Vulkan tests)'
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

await test('parseCli supports repeatable --const/--override, --replace (split on first =), and --matrix with exitCode 2 validation', () => {
  const parsed = parseCli([
    '--pass', 'marchShade',
    '--pipeline', 'day',
    '--override', 'CLASS=1',
    '--const', 'CLASS_EXACT=true',
    '--const=USE_GI=0',
    '--override=GLASS_THROUGH=1.5',
    '--const', 'CLASS=3',
    '--replace', 'const A: u32 = 0u;=const A: u32 = 32u;',
    '--replace=foo()=bar(x = 1)',
    '--replace', 'REMOVE_ME=',
    '--replace', '-1.0=-2.0',
    '--matrix', 'variants.json',
    '--json',
  ])
  assert.deepEqual(parsed.overrides, {
    CLASS: 3,
    CLASS_EXACT: true,
    USE_GI: 0,
    GLASS_THROUGH: 1.5,
  })
  assert.deepEqual(parsed.replace, [
    ['const A: u32 ', ' 0u;=const A: u32 = 32u;'],
    ['foo()', 'bar(x = 1)'],
    ['REMOVE_ME', ''],
    ['-1.0', '-2.0'],
  ])
  assert.equal(parsed.matrix, 'variants.json')
  assert.equal(parsed.json, true)

  assert.equal(parseCli(['--wgsl', 'a.wgsl', '--matrix=dir/m=1.json']).matrix, 'dir/m=1.json')
  assert.deepEqual(parseOverrideAssignment('FOO=-4.25', '--const'), ['FOO', -4.25])
  assert.deepEqual(parseOverrideAssignment('FLAG=false', '--const'), ['FLAG', false])
  assert.deepEqual(parseReplaceAssignment('a=b=c'), ['a', 'b=c'])

  const expectUsageError = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err.exitCode, 2, `expected exitCode 2, got ${err.exitCode} for: ${err.message}`)
      assert.match(err.message, pattern)
      return true
    })
  }
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--const']), /Missing argument for --const/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--const', 'NOEQUALS']), /Invalid --const/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--const', '=1']), /Invalid --const/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--const', 'BAD-NAME=1']), /Invalid --const name/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--const', 'FOO=']), /Invalid --const value/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--const', 'FOO=abc']), /Invalid --const value/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--override', 'FOO=NaN']), /Invalid --override value/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--replace']), /Missing argument for --replace/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--replace', 'NOEQUALS']), /Invalid --replace/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--replace', '=new']), /Invalid --replace/)
  expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', '--replace', 'same=same']), /Unchanged --replace/)
  for (const bad of [['--matrix'], ['--matrix='], ['--matrix', ''], ['--matrix', '--json']]) {
    expectUsageError(() => parseCli(['--wgsl', 'a.wgsl', ...bad]), /Missing file path for --matrix/)
  }

  const helpText = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout
  assert.match(helpText, /--const <NAME=VALUE>/)
  assert.match(helpText, /--replace <old=new>/)
  assert.match(helpText, /--matrix <variants\.json>/)
})

await test('applyWgslReplacements performs literal global edits and fails fast with exitCode 2 on missing/invalid edits', () => {
  const src = 'const SHADE_CUT: u32 = 0u;\nlet a = paint(p) + paint(p);'
  assert.equal(
    applyWgslReplacements(src, [
      ['const SHADE_CUT: u32 = 0u;', 'const SHADE_CUT: u32 = 32u;'],
      ['paint(p)', '$&'],
    ]),
    'const SHADE_CUT: u32 = 32u;\nlet a = $& + $&;',
  )
  assert.equal(applyWgslReplacements('abc', [['b', '']]), 'ac')

  const expectCode2 = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err.exitCode, 2)
      assert.match(err.message, pattern)
      return true
    })
  }
  expectCode2(() => applyWgslReplacements(src, [['MISSING_TEXT', 'x']]), /Missing WGSL text: MISSING_TEXT/)
  expectCode2(() => applyWgslReplacements(src, [['', 'x']]), /Expected \[nonempty WGSL, replacement\]/)
  expectCode2(() => applyWgslReplacements(src, [['paint(p)', 'paint(p)']]), /Unchanged WGSL replacement/)
  expectCode2(() => applyWgslReplacements(src, [['paint(p)']]), /Expected \[nonempty WGSL, replacement\]/)

  // inspectWgsl must fail fast BEFORE checking naga or vk-shader-isa binary paths.
  expectCode2(
    () => inspectWgsl(src, {
      isFile: false,
      replace: [['MISSING_TEXT', 'x']],
      nagaPath: '/nonexistent/naga',
      binaryPath: '/nonexistent/vk-shader-isa',
    }),
    /Missing WGSL text: MISSING_TEXT/,
  )
})

await test('CLI --override/--const layer on top of engine pass defaults without mutating cached specs', async () => {
  const baseDay = await extractEnginePassShaders('marchShade', { pipeline: 'day' })
  const layeredDay = await extractEnginePassShaders('marchShade', {
    pipeline: 'day',
    overrides: { CLASS: 2, CLASS_EXACT: true, USE_GI: 1, USE_VOL_CLOUDS: 0 },
  })
  assert.equal(layeredDay.length, 1)
  assert.equal(layeredDay[0].overrides.CLASS, 2)
  assert.equal(layeredDay[0].overrides.CLASS_EXACT, true)
  assert.equal(layeredDay[0].overrides.USE_GI, 1)
  assert.equal(layeredDay[0].overrides.USE_VOL_CLOUDS, 0)
  // Unspecified pass defaults are preserved.
  assert.equal(layeredDay[0].overrides.USE_BRICK_SURFACE, baseDay[0].overrides.USE_BRICK_SURFACE)
  assert.equal(layeredDay[0].overrides.MIRRORS, baseDay[0].overrides.MIRRORS)
  // Re-extracting defaults confirms zero mutation of cached/base specs.
  const baseDayAfter = await extractEnginePassShaders('marchShade', { pipeline: 'day' })
  assert.deepEqual(baseDayAfter[0].overrides, baseDay[0].overrides)
  assert.equal(baseDayAfter[0].overrides.USE_VOL_CLOUDS, 1)

  const baseWalls = await extractEnginePassShaders('marchVis', { entryPoint: 'cs_vis_walls' })
  const layeredWalls = await extractEnginePassShaders('marchVis', {
    entryPoint: 'cs_vis_walls',
    overrides: { FAR_PASS: 0 },
  })
  assert.equal(layeredWalls[0].overrides.FAR_PASS, 0)
  const baseWallsAfter = await extractEnginePassShaders('marchVis', { entryPoint: 'cs_vis_walls' })
  assert.deepEqual(baseWallsAfter[0].overrides, baseWalls[0].overrides)
  assert.equal(baseWallsAfter[0].overrides.FAR_PASS, 1)

  // inspectEnginePass forwards layered overrides + replace cleanly to injected compiler without touching Vulkan.
  const seen = []
  const mockReport = await inspectEnginePass('marchShade', {
    pipeline: 'day',
    overrides: { CLASS: 4, USE_GI: 1 },
    replace: [['override CLASS: u32 = 0u;', 'override CLASS: u32 = 0u; // edited']],
    inspectWgsl: (wgsl, callOpts) => {
      seen.push({ wgsl, callOpts })
      return {
        source: callOpts.sourceLabel,
        device: 'Mock RTX 4090',
        vendorId: 0x10de,
        driver: 'Mock 1.0',
        stage: callOpts.stage,
        entryPoint: callOpts.entryPoint,
        reflectedBindings: 40,
        primary: normalizeExecutable({ registers: 96, localMemoryBytes: 0, binarySizeBytes: 16384 }, 0x10de),
        executables: [normalizeExecutable({ registers: 96, localMemoryBytes: 0, binarySizeBytes: 16384 }, 0x10de)],
        timingMs: { nagaMs: 5, vulkanMs: 10, totalMs: 15 },
      }
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].callOpts.overrides.CLASS, 4)
  assert.equal(seen[0].callOpts.overrides.USE_GI, 1)
  assert.equal(seen[0].callOpts.overrides.USE_VOL_CLOUDS, 1)
  assert.equal(mockReport.overrides.CLASS, 4)
  assert.equal(mockReport.primary.registers, 96)
})

await test('validateMatrix & loadMatrixFile reject malformed matrices upfront with exitCode 2', async () => {
  const validInput = [
    { name: 'base' },
    { name: 'c1', constants: { CLASS: 1, CLASS_EXACT: true } },
    { name: 'cut', overrides: { USE_GI: 1 }, replace: [['old', 'new']] },
  ]
  const snapshot = JSON.stringify(validInput)
  const normalized = validateMatrix(validInput)
  assert.equal(normalized.length, 3)
  assert.equal(JSON.stringify(validInput), snapshot, 'validateMatrix must not mutate caller input')

  const expectCode2 = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err.exitCode, 2, `expected exitCode 2, got ${err.exitCode}: ${err.message}`)
      assert.match(err.message, pattern)
      return true
    })
  }
  expectCode2(() => validateMatrix(null), /non-empty array/)
  expectCode2(() => validateMatrix({}), /non-empty array/)
  expectCode2(() => validateMatrix([]), /non-empty array/)
  expectCode2(() => validateMatrix([null]), /must be an object/)
  expectCode2(() => validateMatrix([{}]), /missing a non-empty string 'name'/)
  expectCode2(() => validateMatrix([{ name: '   ' }]), /missing a non-empty string 'name'/)
  expectCode2(() => validateMatrix([{ name: 'a' }, { name: 'a' }]), /duplicate variant name 'a'/)
  expectCode2(() => validateMatrix([{ name: 'a', constant: { X: 1 } }]), /unknown field 'constant'/)
  expectCode2(() => validateMatrix([{ name: 'a', constants: [] }]), /must be an object/)
  expectCode2(() => validateMatrix([{ name: 'a', constants: { X: '1' } }]), /invalid value for 'X'/)
  expectCode2(() => validateMatrix([{ name: 'a', constants: { X: NaN } }]), /invalid value for 'X'/)
  expectCode2(() => validateMatrix([{ name: 'a', overrides: { X: Infinity } }]), /invalid value for 'X'/)
  expectCode2(() => validateMatrix([{ name: 'a', overrides: { 'bad-key': 1 } }]), /invalid override name/)
  expectCode2(() => validateMatrix([{ name: 'a', replace: 'old=new' }]), /must be an array/)
  expectCode2(() => validateMatrix([{ name: 'a', replace: [['', 'new']] }]), /nonemptyString/)
  expectCode2(() => validateMatrix([{ name: 'a', replace: [['same', 'same']] }]), /identical old and new/)
  expectCode2(() => validateMatrix([{ name: 'a', replace: [['only-one']] }]), /nonemptyString/)
  expectCode2(() => validateMatrix([{ name: 'a', wgsl: '' }]), /non-empty string/)

  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-matrix-load-'))
  try {
    await assert.rejects(() => loadMatrixFile(join(dir, 'missing.json')), (e) => e.exitCode === 2 && /not found/.test(e.message))
    await assert.rejects(() => loadMatrixFile(dir), (e) => e.exitCode === 2 && /got a directory/.test(e.message))
    const badJson = join(dir, 'bad.json')
    writeFileSync(badJson, '{not-json')
    await assert.rejects(() => loadMatrixFile(badJson), (e) => e.exitCode === 2 && /Invalid JSON/.test(e.message))
    const goodJson = join(dir, 'good.json')
    writeFileSync(goodJson, JSON.stringify(validInput))
    const loaded = await loadMatrixFile(goodJson)
    assert.deepEqual(loaded.map((v) => v.name), ['base', 'c1', 'cut'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('inspectMatrix offline: layers overrides/replaces, computes deltas, formats summary table, and fails fast before Vulkan', async () => {
  const sampleWgsl = [
    'override CLASS: u32 = 0u;',
    'override USE_GI: bool = false;',
    'override GAIN: f32 = 1.0;',
    'const SHADE_CUT: u32 = 0u;',
    'fn shade() -> f32 { return GAIN + f32(CLASS) + f32(SHADE_CUT); }',
    '@fragment fn fs() -> @location(0) vec4f { return vec4f(shade()); }',
  ].join('\n')

  const makeMockInspector = (statsByName, vendorId = 0x10de) => {
    const calls = []
    const fn = (wgsl, callOpts) => {
      calls.push({ wgsl, callOpts })
      const key = Object.keys(statsByName).find((k) => callOpts.sourceLabel.endsWith(':' + k))
      const st = statsByName[key]
      const exec = normalizeExecutable({
        name: callOpts.entryPoint ?? 'fs',
        stages: callOpts.stage ?? 'fragment',
        subgroupSize: vendorId === 0x10de ? 32 : 16,
        registers: st.registers,
        localMemoryBytes: st.localMemoryBytes,
        spillCount: st.spillCount ?? null,
        binarySizeBytes: st.binarySizeBytes,
        instructionCount: st.instructionCount ?? null,
        statistics: st.statistics ?? {},
      }, vendorId)
      return {
        source: callOpts.sourceLabel,
        device: vendorId === 0x10de ? 'NVIDIA GeForce RTX 4090' : 'Intel Mesa',
        vendorId,
        driver: vendorId === 0x10de ? 'NVIDIA 620.85.02' : 'Intel Mesa',
        stage: callOpts.stage ?? 'fragment',
        entryPoint: callOpts.entryPoint ?? 'fs',
        reflectedBindings: 12,
        primary: exec,
        executables: [exec],
        timingMs: { nagaMs: 4.5, vulkanMs: 11.5, totalMs: 16.0 },
      }
    }
    return { fn, calls }
  }

  // 1. Single WGSL target with CLI --const + --replace layered under matrix constants/overrides/replace.
  const mock1 = makeMockInspector({
    base: { registers: 128, localMemoryBytes: 512, binarySizeBytes: 65536 },
    'class-1': { registers: 96, localMemoryBytes: 0, binarySizeBytes: 32768 },
    'cut-32': { registers: 112, localMemoryBytes: 64, binarySizeBytes: 49152 },
  })
  const report1 = await inspectMatrix(
    { wgsl: sampleWgsl },
    [
      { name: 'base' },
      { name: 'class-1', constants: { CLASS: 1, USE_GI: true }, overrides: { GAIN: 2.5 } },
      { name: 'cut-32', constants: { CLASS: 2 }, replace: [['const SHADE_CUT: u32 = 0u;', 'const SHADE_CUT: u32 = 32u;']] },
    ],
    {
      isFile: false,
      stage: 'fragment',
      entryPoint: 'fs',
      overrides: { GAIN: 1.5, USE_GI: false },
      replace: [['f32(CLASS)', 'f32(CLASS + 1u)']],
      inspectWgsl: mock1.fn,
    },
  )

  assert.equal(report1.mode, 'matrix')
  assert.equal(report1.baseline, 'base')
  assert.equal(report1.variants.length, 3)
  assert.equal(mock1.calls.length, 3)

  // Verify materialized WGSL and override precedence for every variant.
  assert.match(mock1.calls[0].wgsl, /const GAIN: f32 = 1\.5;/)
  assert.match(mock1.calls[0].wgsl, /f32\(CLASS \+ 1u\)/)
  assert.match(mock1.calls[1].wgsl, /const CLASS: u32 = 1u;/)
  assert.match(mock1.calls[1].wgsl, /const USE_GI: bool = true;/)
  assert.match(mock1.calls[1].wgsl, /const GAIN: f32 = 2\.5;/)
  assert.match(mock1.calls[2].wgsl, /const SHADE_CUT: u32 = 32u;/)
  assert.match(mock1.calls[2].wgsl, /f32\(CLASS \+ 1u\)/)
  assert.equal(report1.variants[0].isBaseline, true)
  assert.equal(report1.variants[0].deltas, null)
  assert.equal(report1.variants[0].binarySizeKB, 64)
  assert.equal(report1.variants[0].estimatedOccupancyPct, 33.3)
  assert.equal(report1.variants[1].deltas.verdict, 'improved')
  assert.equal(report1.variants[1].deltas.registers, -32)
  assert.equal(report1.variants[1].deltas.localMemoryBytes, -512)
  assert.equal(report1.variants[1].deltas.instructionCount, -2048)
  assert.equal(report1.variants[1].deltas.binarySizeBytes, -32768)
  assert.equal(report1.variants[1].deltas.binarySizeKB, -32)
  assert.equal(report1.variants[1].deltas.estimatedOccupancyPct, 8.4)

  const table = formatReport(report1)
  assert.equal(table, formatMatrixReport(report1))
  assert.match(table, /ISA matrix \(<inline-wgsl>\) on NVIDIA GeForce RTX 4090/)
  assert.match(table, /Baseline: base/)
  assert.match(table, /Variant\s+Regs\s+dRegs\s+LocalMem\s+dLocalMem\s+Instr\s+dInstr\s+BinSize\s+dBinSize\s+Occ<=\s+dOcc/)
  assert.match(table, /base\s+128\s+-\s+512B\s+-\s+~4096 \(est\)\s+-\s+64\.0 KB\s+-\s+33\.3%\s+-/)
  assert.match(table, /class-1\s+96\s+-32\s+0B\s+-512B\s+~2048 \(est\)\s+-2048\s+32\.0 KB\s+-32\.0 KB\s+41\.7%\s+\+8\.4%/)

  // Verify --out compatibility via emitResult.
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-matrix-out-'))
  try {
    const outPath = join(dir, 'matrix.json')
    const stdoutText = emitResult(report1, table, { out: outPath })
    assert.equal(stdoutText, table + '\n')
    assert.deepEqual(JSON.parse(readFileSync(outPath, 'utf8')), report1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 2. Real engine pass (marchShade single pipeline + multi-pipeline expansion) with mocked inspectWgsl.
  const mockShadeSingle = makeMockInspector({
    base: { registers: 168, localMemoryBytes: 512, binarySizeBytes: 131072 },
    'c1-exact': { registers: 128, localMemoryBytes: 128, binarySizeBytes: 98304 },
  })
  const shadeSingle = await inspectMatrix(
    { pass: 'marchShade', pipeline: 'day' },
    [
      { name: 'base' },
      { name: 'c1-exact', constants: { CLASS: 1, CLASS_EXACT: true, USE_GI: 1 } },
    ],
    { inspectWgsl: mockShadeSingle.fn },
  )
  assert.equal(shadeSingle.variants.length, 2)
  assert.deepEqual(shadeSingle.variants.map((v) => v.name), ['base', 'c1-exact'])
  assert.equal(shadeSingle.variants[1].overrides.USE_VOL_CLOUDS, 1)
  assert.equal(shadeSingle.variants[1].overrides.CLASS, 1)
  assert.equal(shadeSingle.variants[1].overrides.CLASS_EXACT, true)
  assert.equal(shadeSingle.variants[1].overrides.USE_GI, 1)

  const mockShadeMulti = makeMockInspector({
    base: { registers: 168, localMemoryBytes: 512, binarySizeBytes: 131072 },
    'split-refl': { registers: 144, localMemoryBytes: 256, binarySizeBytes: 114688 },
  })
  const shadeMulti = await inspectMatrix(
    { pass: 'marchShade' },
    [
      { name: 'base' },
      { name: 'split-refl', constants: { SPLIT_REFL: 1 } },
    ],
    { inspectWgsl: mockShadeMulti.fn },
  )
  assert.equal(shadeMulti.variants.length, 6)
  assert.deepEqual(shadeMulti.variants.map((v) => v.name), [
    'marchShade:day:base',
    'marchShade:day:split-refl',
    'marchShade:night:base',
    'marchShade:night:split-refl',
    'marchShade:live-sun:base',
    'marchShade:live-sun:split-refl',
  ])
  assert.equal(shadeMulti.variants[2].isBaseline, true)
  assert.equal(shadeMulti.variants[2].deltas, null)
  assert.equal(shadeMulti.variants[3].baselineName, 'marchShade:night:base')
  assert.equal(shadeMulti.variants[3].deltas.registers, -24)
  assert.match(formatReport(shadeMulti), /Baseline: first variant per pipeline \(base\)/)

  // 3. .vxshader target with --matrix (real blur.vxshader, mocked inspectWgsl).
  const mockVx = makeMockInspector({
    base: { registers: 32, localMemoryBytes: 0, binarySizeBytes: 2048 },
    edited: { registers: 24, localMemoryBytes: 0, binarySizeBytes: 1536 },
  })
  const vxReport = await inspectMatrix(
    { vxshader: join(ENGINE_ROOT, 'shader', 'examples', 'blur.vxshader') },
    [
      { name: 'base' },
      { name: 'edited', replace: [['fn fs_vx', 'fn fs_vx /* matrix */']] },
    ],
    { inspectWgsl: mockVx.fn },
  )
  assert.equal(vxReport.variants.length, 2)
  assert.equal(vxReport.variants[0].vxShader.name, 'blur')
  assert.match(mockVx.calls[1].wgsl, /fn fs_vx \/\* matrix \*\//)

  // 4. Intel Mesa spills column renders when spillCount is present.
  const mockIntel = makeMockInspector({
    base: { registers: 48, localMemoryBytes: 8192, spillCount: 120, binarySizeBytes: 16384, instructionCount: 900 },
    opt: { registers: 32, localMemoryBytes: 2048, spillCount: 20, binarySizeBytes: 12288, instructionCount: 650 },
  }, 0x8086)
  const intelReport = await inspectMatrix(
    { wgsl: sampleWgsl },
    [{ name: 'base' }, { name: 'opt', constants: { CLASS: 1 } }],
    { isFile: false, inspectWgsl: mockIntel.fn },
  )
  const intelTable = formatReport(intelReport)
  assert.match(intelTable, /Spills\s+dSpills/)
  assert.match(intelTable, /120\s+-/)
  assert.match(intelTable, /20\s+-100/)

  // 5. Fail-fast preflight: variant #2 bad replace or undeclared override rejects with exitCode 2 BEFORE inspecting variant #1!
  let calledOnFail = 0
  const spyInspector = () => { calledOnFail++; throw new Error('must not be called') }
  await assert.rejects(
    () => inspectMatrix(
      { wgsl: sampleWgsl },
      [
        { name: 'ok-first', constants: { CLASS: 1 } },
        { name: 'bad-replace', replace: [['NOT_IN_WGSL', 'x']] },
      ],
      { isFile: false, inspectWgsl: spyInspector },
    ),
    (err) => err.exitCode === 2 && /Variant 'bad-replace': Missing WGSL text: NOT_IN_WGSL/.test(err.message),
  )
  assert.equal(calledOnFail, 0, 'preflight must fail before inspecting any variant')

  await assert.rejects(
    () => inspectMatrix(
      { wgsl: sampleWgsl },
      [
        { name: 'ok-first', constants: { CLASS: 1 } },
        { name: 'bad-override', constants: { UNDECLARED_KEY: 1 } },
      ],
      { isFile: false, inspectWgsl: spyInspector },
    ),
    (err) => err.exitCode === 2 && /Variant 'bad-override': Undeclared WGSL override\(s\): UNDECLARED_KEY/.test(err.message),
  )
  assert.equal(calledOnFail, 0)

  await assert.rejects(
    () => inspectMatrix({ pass: 'all' }, [{ name: 'base' }], { inspectWgsl: spyInspector }),
    (err) => err.exitCode === 2 && /cannot be combined with --pass all/.test(err.message),
  )

  // 6. Small binarySize deltas (< 102B, non-zero) render exact signed bytes (never -0.0 KB / +0.0 KB).
  const mockSmallDelta = makeMockInspector({
    base: { registers: 32, localMemoryBytes: 0, binarySizeBytes: 1024 },
    smaller: { registers: 32, localMemoryBytes: 0, binarySizeBytes: 1008 },
    larger: { registers: 32, localMemoryBytes: 0, binarySizeBytes: 1088 },
    same: { registers: 32, localMemoryBytes: 0, binarySizeBytes: 1024 },
  })
  const smallReport = await inspectMatrix(
    { wgsl: sampleWgsl },
    [
      { name: 'base' },
      { name: 'smaller', constants: { CLASS: 1 } },
      { name: 'larger', constants: { CLASS: 2 } },
      { name: 'same', constants: { CLASS: 3 } },
    ],
    { isFile: false, inspectWgsl: mockSmallDelta.fn },
  )
  const smallTable = formatReport(smallReport)
  assert.match(smallTable, /smaller\s+.*-16 B/)
  assert.match(smallTable, /larger\s+.*\+64 B/)
  assert.match(smallTable, /same\s+.*0\.0 KB/)
  assert.doesNotMatch(smallTable, /[+-]0\.0 KB/)
})

await test('materializeOverrides range-checks u32, i32, f32, and f16 with exitCode 2 and matrix preflight fails before inspecting any variant', async () => {
  const wgsl = [
    'override U: u32 = 0u;',
    'override I: i32 = 0i;',
    'override F: f32 = 0.0;',
    'override H: f16 = 0.0h;',
  ].join('\n')

  // Boundary values succeed.
  const maxOk = materializeOverrides(wgsl, { U: 4294967295, I: 2147483647, F: 3.4028234663852886e38, H: 65504 })
  assert.match(maxOk, /const U: u32 = 4294967295u;/)
  assert.match(maxOk, /const I: i32 = 2147483647i;/)
  assert.match(maxOk, /const H: f16 = 65504\.0h;/)
  const minOk = materializeOverrides(wgsl, { U: 0, I: -2147483648, F: -3.4028234663852886e38, H: -65504 })
  assert.match(minOk, /const U: u32 = 0u;/)
  assert.match(minOk, /const I: i32 = -2147483648i;/)
  assert.match(minOk, /const H: f16 = -65504\.0h;/)

  // Out-of-range values fail with exitCode 2.
  const badCases = [
    [{ U: -1 }, /Out-of-range u32/],
    [{ U: -0.5 }, /Out-of-range u32/],
    [{ U: 5000000000 }, /Out-of-range u32/],
    [{ I: -2147483649 }, /Out-of-range i32/],
    [{ I: 2147483648 }, /Out-of-range i32/],
    [{ F: 1e39 }, /Out-of-range f32/],
    [{ F: -1e39 }, /Out-of-range f32/],
    [{ H: 65505 }, /Out-of-range f16/],
    [{ H: -65505 }, /Out-of-range f16/],
  ]
  for (const [overrides, pattern] of badCases) {
    assert.throws(
      () => materializeOverrides(wgsl, overrides),
      (err) => err.exitCode === 2 && pattern.test(err.message),
    )
  }

  // Matrix preflight rejects an out-of-range LAST variant with exitCode 2 and 0 inspector calls.
  for (const [overrides, pattern] of [[{ U: -1 }, /Out-of-range u32/], [{ U: 5000000000 }, /Out-of-range u32/], [{ F: 1e39 }, /Out-of-range f32/], [{ H: 65505 }, /Out-of-range f16/]]) {
    let calls = 0
    await assert.rejects(
      () => inspectMatrix(
        { wgsl },
        [
          { name: 'ok-1', constants: { U: 1 } },
          { name: 'ok-2', constants: { U: 2 } },
          { name: 'bad-last', constants: overrides },
        ],
        { isFile: false, inspectWgsl: () => { calls++; throw new Error('must not be called') } },
      ),
      (err) => err.exitCode === 2 && /Variant 'bad-last':/.test(err.message) && pattern.test(err.message),
    )
    assert.equal(calls, 0, 'out-of-range LAST matrix variant must fail preflight with 0 inspector calls')
  }
})

await test('prototype keys (__proto__/constructor/prototype) are rejected in CLI and matrix overrides with exitCode 2', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => parseCli(['--wgsl', 'a.wgsl', '--const', `${key}=1`]),
      (err) => err.exitCode === 2 && /Invalid --const name/.test(err.message),
    )
    const parsedFromJson = JSON.parse(`[{"name":"bad","constants":{"${key}":1}}]`)
    assert.throws(
      () => validateMatrix(parsedFromJson),
      (err) => err.exitCode === 2 && /invalid override name/.test(err.message),
    )
    const parsedOverrides = JSON.parse(`[{"name":"bad","overrides":{"${key}":1}}]`)
    assert.throws(
      () => validateMatrix(parsedOverrides),
      (err) => err.exitCode === 2 && /invalid override name/.test(err.message),
    )
  }
})

await test('complete preflight across --diff, multi-pipeline --pass, --pass all, and --out fails with exitCode 2 and 0 inspector calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-preflight-'))
  try {
    const beforeWgsl = join(dir, 'before.wgsl')
    const afterWgsl = join(dir, 'after.wgsl')
    const regularFile = join(dir, 'regular.txt')
    writeFileSync(beforeWgsl, 'override U: u32 = 1u;\nfn main() -> u32 { return U + 1u; }\n')
    writeFileSync(afterWgsl, 'override U: u32 = 1u;\nfn main() -> u32 { return U + 2u; }\n')
    writeFileSync(regularFile, 'hello')

    // --diff preflights BOTH operands before calling inspector on operand #1.
    let diffCalls = 0
    const spyDiff = () => { diffCalls++; throw new Error('must not be called') }
    await assert.rejects(
      () => inspectDiff(beforeWgsl, afterWgsl, { replace: [['+ 1u', '+ 9u']], inspectWgsl: spyDiff }),
      (err) => err.exitCode === 2 && /Missing WGSL text: \+ 1u/.test(err.message),
    )
    assert.equal(diffCalls, 0)

    await assert.rejects(
      () => inspectDiff(beforeWgsl, afterWgsl, { overrides: { U: -1 }, inspectWgsl: spyDiff }),
      (err) => err.exitCode === 2 && /Out-of-range u32/.test(err.message),
    )
    assert.equal(diffCalls, 0)

    // --diff rejects .spv operands with --replace or --const/--override.
    await assert.rejects(
      () => inspectDiff(join(dir, 'a.spv'), join(dir, 'b.spv'), { replace: [['a', 'b']], inspectWgsl: spyDiff }),
      (err) => err.exitCode === 2 && /--replace cannot be combined with \.spv inputs in --diff/.test(err.message),
    )
    await assert.rejects(
      () => inspectDiff(beforeWgsl, join(dir, 'b.spv'), { overrides: { U: 1 }, inspectWgsl: spyDiff }),
      (err) => err.exitCode === 2 && /--override\/--const cannot be combined with \.spv inputs in --diff/.test(err.message),
    )
    assert.equal(diffCalls, 0)

    // Multi-pipeline --pass and --pass all preflight ALL pipelines before compiling pipeline #0.
    let passCalls = 0
    const spyPass = () => { passCalls++; throw new Error('must not be called') }
    await assert.rejects(
      () => inspectEnginePass('marchShade', { overrides: { CLASS: -1 }, inspectWgsl: spyPass }),
      (err) => err.exitCode === 2 && /Out-of-range u32/.test(err.message),
    )
    assert.equal(passCalls, 0)

    await assert.rejects(
      () => inspectEnginePass('all', { overrides: { NOPE_NOT_DECLARED: 1 }, inspectWgsl: spyPass }),
      (err) => err.exitCode === 2 && /Undeclared WGSL override\(s\) for --pass all: NOPE_NOT_DECLARED/.test(err.message),
    )
    assert.equal(passCalls, 0)

    await assert.rejects(
      () => inspectEnginePass('all', { overrides: { CLASS: -1 }, inspectWgsl: spyPass }),
      (err) => err.exitCode === 2 && /Out-of-range u32/.test(err.message),
    )
    assert.equal(passCalls, 0)

    // validateOutPath rejects existing directory and paths under a regular file with exitCode 2.
    assert.throws(() => validateOutPath(dir), (err) => err.exitCode === 2 && /existing directory/.test(err.message))
    assert.throws(() => validateOutPath(join(regularFile, 'nested', 'out.json')), (err) => err.exitCode === 2 && /parent path is not a directory/.test(err.message))
    validateOutPath(join(dir, 'new-sub', 'out.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('CLI exits with code 2 on bad --const/--replace/--matrix/--out/.spv inputs before touching Vulkan or naga', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-cli-offline-'))
  try {
    const wgslPath = join(dir, 'sample.wgsl')
    const regularFile = join(dir, 'not-a-dir.txt')
    writeFileSync(wgslPath, 'override FOO: u32 = 0u;\nfn main() -> u32 { return FOO; }\n')
    writeFileSync(regularFile, 'x')

    const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15_000 })

    // Invalid --const / --replace syntax.
    let res = run(['--wgsl', wgslPath, '--const', 'FOO=notanumber'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Invalid --const value/)

    res = run(['--wgsl', wgslPath, '--const', 'FOO=-1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Out-of-range u32/)

    res = run(['--wgsl', wgslPath, '--replace', 'no-equals'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Invalid --replace/)

    res = run(['--wgsl', wgslPath, '--replace', '=new'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Invalid --replace/)

    // Missing <old> text fails fast on both --wgsl and --pass without touching Vulkan.
    res = run(['--wgsl', wgslPath, '--replace', 'MISSING_SNIPPET=x'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Missing WGSL text: MISSING_SNIPPET/)

    res = run(['--pass', 'marchShade', '--pipeline', 'day', '--replace', 'MISSING_SNIPPET=x'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Missing WGSL text: MISSING_SNIPPET/)

    // Undeclared --const fails fast with exit 2 on --wgsl and --pass all.
    res = run(['--wgsl', wgslPath, '--const', 'NO_SUCH_OVERRIDE=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Undeclared WGSL override\(s\): NO_SUCH_OVERRIDE/)

    res = run(['--pass', 'all', '--const', 'NO_SUCH_OVERRIDE=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Undeclared WGSL override\(s\) for --pass all: NO_SUCH_OVERRIDE/)

    // --out preflight fails fast with exit 2 before touching Vulkan.
    res = run(['--list-devices', '--out', dir])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--out path is an existing directory/)

    res = run(['--list-devices', '--out', join(regularFile, 'sub', 'out.json')])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--out parent path is not a directory/)

    // Malformed --matrix files fail fast with exit 2.
    const cases = [
      ['empty.json', '[]', /non-empty array/],
      ['obj.json', '{}', /non-empty array/],
      ['dup.json', JSON.stringify([{ name: 'a' }, { name: 'a' }]), /duplicate variant name/],
      ['bad-val.json', JSON.stringify([{ name: 'a', constants: { FOO: 'bad' } }]), /invalid value for 'FOO'/],
      ['bad-rep.json', JSON.stringify([{ name: 'a', replace: [['', 'x']] }]), /nonemptyString/],
      ['proto.json', '[{"name":"a","constants":{"__proto__":1}}]', /invalid override name '__proto__'/],
      ['preflight-fail.json', JSON.stringify([{ name: 'ok', constants: { FOO: 1 } }, { name: 'bad', replace: [['MISSING', 'x']] }]), /Variant 'bad': Missing WGSL text: MISSING/],
      ['range-fail.json', JSON.stringify([{ name: 'ok', constants: { FOO: 1 } }, { name: 'bad', constants: { FOO: -1 } }]), /Variant 'bad': Out-of-range u32/],
    ]
    for (const [file, content, pattern] of cases) {
      const p = join(dir, file)
      writeFileSync(p, content)
      res = run(['--wgsl', wgslPath, '--matrix', p])
      assert.equal(res.status, 2, `${file} exited ${res.status}: ${res.stderr}`)
      assert.match(res.stderr, pattern)
    }

    // Disallowed mode combinations, unknown pass, missing .vxshader, and .spv with --replace/--const fail fast with exit 2.
    const okMatrix = join(dir, 'ok.json')
    writeFileSync(okMatrix, JSON.stringify([{ name: 'base' }]))
    res = run(['--list-devices', '--matrix', okMatrix])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--matrix can only be combined with/)

    res = run(['--pass', 'all', '--matrix', okMatrix])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /cannot be combined with --pass all/)

    res = run(['--pass', 'nonexistentPass', '--matrix', okMatrix])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Unknown engine pass 'nonexistentPass'/)

    res = run(['--vxshader', join(dir, 'missing.vxshader'), '--matrix', okMatrix])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Cannot find \.vxshader file/)

    res = run(['--spv', 'dummy.spv', '--replace', 'a=b'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--replace cannot be combined with/)

    res = run(['--spv', 'dummy.spv', '--const', 'FOO=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--override\/--const cannot be combined with/)

    res = run(['--spv', 'dummy.spv', '--override', 'FOO=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--override\/--const cannot be combined with/)

    res = run(['--list-devices', '--const', 'FOO=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--override\/--const cannot be combined with/)

    res = run(['--diff', 'a.spv', 'b.spv', '--replace', 'nothing=here', '--const', 'NOPE=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--replace cannot be combined with \.spv inputs in --diff/)

    res = run(['--diff', 'a.spv', 'b.spv', '--const', 'NOPE=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--override\/--const cannot be combined with \.spv inputs in --diff/)

    res = run(['--diff', wgslPath, 'b.spv', '--const', 'FOO=1'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--override\/--const cannot be combined with \.spv inputs in --diff/)

    res = run(['--diff', 'a.spv', wgslPath, '--replace', 'FOO=BAR'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--replace cannot be combined with \.spv inputs in --diff/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Every engine pass, saved frames and IR analysis (#2883) ──────────────────

/** Compiles WGSL to SPIR-V with naga alone, on the CPU. */
function nagaCompile(spec, dir) {
  const wgslPath = join(dir, 'shader.wgsl')
  writeFileSync(wgslPath, materializeOverrides(spec.wgsl, spec.overrides))
  const res = spawnSync(findNaga(), ['--spirv-version', '1.5', '--entry-point', spec.entryPoint, wgslPath, join(dir, 'shader.spv')], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(res.status, 0, `naga refused ${spec.label}: ${(res.stderr || res.stdout || '').slice(0, 800)}`)
}

const SASS_TEXT = '/*0000*/ STL [R1+0x8], R4 ;\n/*0010*/ LDL R4, [R1+0x8] ;\n/*0020*/ FMUL R9, R4, R4 ;\n/*0030*/ EXIT ;'

/** Stands in for naga and Vulkan: notes each call and answers with one executable, with IR only when it is asked for. */
function fakeInspector(seen, { ir = SASS_TEXT } = {}) {
  return async (wgsl, o) => {
    seen.push({ wgsl, ...o })
    const executable = {
      name: 'Main', registers: 32 + seen.length, vgprs: 32, localMemoryBytes: 0, spillCount: null, binarySizeBytes: 64, instructionCount: 4,
      instructionCountSource: 'binarySize/16', occupancyPct: null, estimatedOccupancyPct: 100, statistics: {},
      ...(o.dumpIr ? { internalRepresentations: ir === null ? [] : [{ name: 'SASS', isText: true, text: ir }] } : {}),
    }
    const { internalRepresentations: _, ...primary } = executable
    return {
      source: o.sourceLabel, device: 'fake', vendorId: 0x10de, driver: 'test', stage: o.stage ?? 'compute', entryPoint: o.entryPoint ?? 'main',
      reflectedBindings: 0, executables: [executable], primary, timingMs: { nagaMs: 1, vulkanMs: 1, totalMs: 2 },
    }
  }
}

const PASS_ENTRIES = {
  marchRefl: ['cs_refl_classify', 'cs_shade_tile_spans', 'cs_refl_trace', 'cs_refl_denoise', 'cs_env_probe', 'cs_lamp_tiles', 'cs_lamp_spans'],
  far: ['fs', 'fsOpaque', 'fsBoundaryDepth', 'fsSeed', 'fsNeon', 'fsVel', 'fsOpaqueVel', 'fsBoundaryDepthVel', 'fsSeedVel', 'fsNeonVel', 'cullDraws', 'compactJobs', 'count', 'blocks', 'whole', 'write', 'cs_hiz_spd_base', 'cs_hiz_spd_tail'],
  gi: ['cs_inject_radiance', 'cs_inject_worklist', 'cs_mip_radiance', 'cs_trace_gi', 'cs_svgf_temporal', 'cs_svgf_atrous', 'cs_demand_mark', 'cs_demand_compact', 'cs_demand_finalize', 'cs_demand_clear'],
  gtao: ['prefilter0to3', 'prefilter4', 'gtaoMain', 'denoiseMain', 'fs_contact_shadow'],
  froxelFog: ['cs_discontinuity', 'cs_inject', 'cs_integrate', 'fs', 'fs_react'],
  glow: ['last', 'lastFx', 'lastFxOverlay', 'lastLook', 'brightAlbedo', 'cs_hist_build', 'cs_hist_reduce', 'cs_bloom_spd', 'cs_bloom_spd_mip0', 'cs_bloom_upsample', 'cs_tile_max', 'cs_neighbor_max', 'cs_motion_blur', 'cs_dof_coc', 'cs_dof_gather'],
  pagedCascadeMips: ['cs_invalidate_mip_slots', 'cs_claim_mip_slots', 'cs_write_mip_slots'],
}

await test('ENGINE_PASSES names every tested pass, and --pass all stays the first four', () => {
  assert.deepEqual([...CORE_ENGINE_PASSES], ['marchVis', 'marchShade', 'taa', 'puffs'])
  assert.deepEqual([...ENGINE_PASSES].sort(), [...CORE_ENGINE_PASSES, ...Object.keys(PASS_ENTRIES)].sort())
  assert.equal(enginePassName('paged-cascade-mips'), 'pagedCascadeMips')
  assert.equal(enginePassName('march-vis'), 'marchVis')
  assert.equal(enginePassName('no-such'), 'no-such')
})

for (const [pass, entries] of Object.entries(PASS_ENTRIES)) {
  await test(`extractEnginePassShaders('${pass}') gives the page's own pipelines${hasNaga ? ', and naga compiles each' : ''}`, async () => {
    const pageBefore = globalThis.location
    const specs = await extractEnginePassShaders(pass)
    assert.equal(globalThis.location, pageBefore, 'the recording must not leave a page address behind')
    assert.deepEqual([...new Set(specs.map((s) => s.entryPoint))].sort(), [...entries].sort())
    assert.equal(new Set(specs.map((s) => s.label)).size, specs.length, 'labels are unique, so --pipeline can name each')
    const dir = mkdtempSync(join(tmpdir(), 'vw-isa-naga-'))
    try {
      for (const spec of specs) {
        assert.ok(['compute', 'fragment', 'vertex'].includes(spec.stage))
        assert.match(spec.wgsl, new RegExp(`fn\\s+${spec.entryPoint}\\s*\\(`), `${spec.label} must declare its entry point`)
        const undeclared = Object.keys(spec.overrides).filter((k) => !listDeclaredOverrides(spec.wgsl).has(k))
        assert.deepEqual(undeclared, [], `${spec.label} sets only constants its WGSL declares`)
        if (hasNaga) nagaCompile(spec, dir)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

await test('the new passes filter by pipeline and entry, layer overrides, and list what exists when nothing matches', async () => {
  const [compact] = await extractEnginePassShaders('gi', { pipeline: 'gi-demand-compact', overrides: { GI_DEMAND_BUDGET: 64 } })
  assert.equal(compact.overrides.GI_DEMAND_BUDGET, 64)
  assert.equal(compact.overrides.GI_DEMAND_CAP, 16384)
  assert.deepEqual((await extractEnginePassShaders('march-refl', { entryPoint: 'cs_refl_trace' })).map((s) => s.overrides.NIGHT), [0, 1])
  assert.ok((await extractEnginePassShaders('glow', { pipeline: 'glow last', f16: true }))[0].wgsl.startsWith('enable f16;'))
  assert.ok(!(await extractEnginePassShaders('glow', { pipeline: 'glow last', f16: false }))[0].wgsl.startsWith('enable f16;'))
  await assert.rejects(extractEnginePassShaders('gtao', { pipeline: 'nope' }), (e) => e.exitCode === 2 && /No gtao pipeline matches --pipeline 'nope'.*gtao-horizon-vis \(gtaoMain\)/.test(e.message))
  const seen = []
  const report = await inspectEnginePass('froxel-fog', { entryPoint: 'cs_inject', inspectWgsl: fakeInspector(seen) })
  assert.deepEqual([report.pass, report.label, seen.length], ['froxelFog', 'froxel-inject', 1])
})

const VIS_WGSL = 'override MIRRORS: bool = false;\noverride TRIES: u32 = 4u;\n@compute @workgroup_size(8) fn cs_edges() { if (MIRRORS) { let n = TRIES; } }'
const SHADE_WGSL = 'override NIGHT: bool = false;\noverride FLAGS: u32;\n@vertex fn vs() -> @builtin(position) vec4f { return vec4f(); }\n// @fragment fn old() {}\n@fragment fn fs() -> @location(0) vec4f { return vec4f(f32(FLAGS)); }'
const capture = () => ({
  view: 'clay-calm', upgradesPending: 0,
  passes: [
    { label: 'march-vis', pipelines: [
      { label: 'march-vis-edges', stages: [{ stage: 'compute', entryPoint: 'cs_edges', code: VIS_WGSL, constants: { MIRRORS: 1, TRIES: 8 } }] },
    ] },
    { label: 'march-vis-again', pipelines: [
      { label: 'march-vis-edges', stage: 'compute', entryPoint: 'cs_edges', wgsl: VIS_WGSL, constants: { TRIES: 8, MIRRORS: 1 } },
    ] },
    // frame-lab's own summary with the source beside it: one map of constants for both stages.
    { label: 'march-shade', pipelines: [
      { label: 'march-shade', shaders: ['march-shade'], entries: ['vs', 'fs'], code: SHADE_WGSL, constants: { NIGHT: 0, FLAGS: 8949 } },
      { label: 'march-shade far', shaders: ['march-shade'], entries: ['vs', 'fs'], code: SHADE_WGSL, constants: { NIGHT: 0, FLAGS: 9205 } },
    ] },
    { label: 'empty', pipelines: [] },
  ],
})

await test('extractFrameCapturePipelines: every stored shape, the constants of the draw, one spec for a pipeline two passes share', async () => {
  const specs = await extractFrameCapturePipelines(capture())
  assert.deepEqual(specs.map((s) => [s.label, s.stage, s.entryPoint, s.overrides, s.framePasses]), [
    ['march-vis-edges', 'compute', 'cs_edges', { MIRRORS: 1, TRIES: 8 }, ['march-vis', 'march-vis-again']],
    ['march-shade', 'fragment', 'fs', { NIGHT: 0, FLAGS: 8949 }, ['march-shade']],
    ['march-shade far', 'fragment', 'fs', { NIGHT: 0, FLAGS: 9205 }, ['march-shade']],
  ])
  assert.match(specs[0].wgslHash, /^[0-9a-f]{16}$/)
  // bench and ablate keep the capture under `frame`.
  assert.equal((await extractFrameCapturePipelines({ frame: capture(), rows: [] })).length, 3)
  assert.deepEqual((await extractFrameCapturePipelines(capture(), { pipeline: 'shade' })).map((s) => s.overrides.FLAGS), [8949, 9205])
  assert.deepEqual((await extractFrameCapturePipelines(capture(), { entryPoint: 'vs' })).map((s) => s.stage), ['vertex', 'vertex'])
  assert.deepEqual((await extractFrameCapturePipelines(capture(), { stage: 'vertex', pipeline: 'far' })).map((s) => s.entryPoint), ['vs'])
  // A CLI constant reaches only the pipelines that declare it.
  const layered = await extractFrameCapturePipelines(capture(), { overrides: { TRIES: 2 } })
  assert.deepEqual([layered[0].overrides, layered[1].overrides], [{ MIRRORS: 1, TRIES: 2 }, { NIGHT: 0, FLAGS: 8949 }])
})

await test('extractFrameCapturePipelines: pipelines that share a label are numbered, and a stage gets only its own constants', async () => {
  const twins = { passes: [{ label: 'p', pipelines: [1, 2].map((TRIES) => ({ label: 'vis', entryPoint: 'cs_edges', code: VIS_WGSL, constants: { TRIES } })) }] }
  assert.deepEqual((await extractFrameCapturePipelines(twins)).map((s) => s.label), ['vis #1', 'vis #2'])
  assert.deepEqual((await extractFrameCapturePipelines(twins, { pipeline: '#2' })).map((s) => s.overrides), [{ TRIES: 2 }])

  const split = { passes: [{ label: 'p', pipelines: [{ label: 'two modules', constants: { WIDE: 1, FLAGS: 5 }, stages: [
    { stage: 'vertex', entryPoint: 'vx', code: 'override WIDE: bool;\n@vertex fn vx() -> @builtin(position) vec4f { return vec4f(); }' },
    { stage: 'fragment', entryPoint: 'fs', code: SHADE_WGSL },
  ] }] }] }
  assert.deepEqual((await extractFrameCapturePipelines(split))[0].overrides, { FLAGS: 5 })
  assert.deepEqual((await extractFrameCapturePipelines(split, { entryPoint: 'vx' }))[0].overrides, { WIDE: 1 })
})

await test('extractFrameCapturePipelines: what it cannot use is a usage error that says what to do', async () => {
  const fails = (json, pattern, opts) => assert.rejects(extractFrameCapturePipelines(json, opts), (e) => {
    assert.equal(e.exitCode, 2)
    assert.match(e.message, pattern)
    return true
  })
  for (const json of [null, [], {}, { frame: {} }, { passes: 3 }]) await fails(json, /expected JSON from frame-lab\.mjs/)
  await fails({ passes: [] }, /No pipelines in/)
  await fails({ passes: [{ label: 'a', pipelines: [] }] }, /none of its 1 passes/)
  await fails(capture(), /matches --pipeline 'nope'\. Captured: march-vis-edges \(cs_edges\)/, { pipeline: 'nope' })
  await fails(capture(), /Undeclared WGSL override.*NOPE/, { overrides: { NOPE: 1 } })
  const one = (more) => ({ passes: [{ label: 'p', pipelines: [{ label: 'x', entryPoint: 'cs_edges', code: VIS_WGSL, ...more }] }] })
  await fails(one({ constants: { GONE: 1 } }), /declares no override 'GONE'/)
  await fails(one({ constants: { TRIES: null } }), /'TRIES' is not a finite number/)
  await fails(one({ entryPoint: 'cs_gone' }), /no entry point 'cs_gone'/)
})

/** What frame-lab saves without source: names, entry points and one map of constants for all stages. */
const TILED_SHADE = 'march night occ gtao cluster gi restir split-refl (rg11b10ufloat) tile:ground'
const SHADE_CONSTANTS = {
  MIRRORS: 1, SPLIT_REFL: 1, INLINE_REFL: 1, SUN_SHADOW_TRACE: 0, FOGGY: 0, NIGHT: 1, UNDERWATER: 0, LOCAL_OCCLUDE: 1, USE_GTAO: 1,
  USE_CLUSTER_LIGHTS: 1, USE_GI: 1, USE_RESTIR: 1, AUTOTILE: 1, TERRACE_SUN: 1, FAST_SHADE: 0, CLASS: 2, CLASS_EXACT: 1, CLASS_CHECK_DISCARD: 0,
}
const pipe = (label, shader, entries, constants = {}) => ({ label, shaders: shader ? [shader] : [], entries, constants })
const bareCapture = (more = []) => ({ view: 'clay-wide', upgradesPending: 0, passes: [
  { label: 'march-shade', dispatches: 0, draws: 1, pipelines: [pipe(TILED_SHADE, 'march-shade', ['vsTile', 'fs'], { UNDECLARED_BUCKET: 1, ...SHADE_CONSTANTS })] },
  { label: 'march-vis-edges', dispatches: 1, draws: 0, pipelines: [pipe('march-vis-edges far warp', 'march-vis', ['cs_vis_edges'], { MIRRORS: 1, FAR_MODEL: 1, WARP_LATER: 1 })] },
  ...more,
] })

await test('a capture without source gets this checkout\'s real marchShade, with exactly the constants of the draw', async () => {
  const [spec, ...rest] = await extractFrameCapturePipelines(bareCapture(), { pipeline: 'tile:ground' })
  const [real] = await extractEnginePassShaders('marchShade', { pipeline: 'night' })
  assert.equal(rest.length, 0)
  assert.equal(spec.wgsl, real.wgsl)
  assert.deepEqual([spec.label, spec.stage, spec.entryPoint, spec.enginePass, spec.framePasses], [TILED_SHADE, 'fragment', 'fs', 'marchShade', ['march-shade']])
  // No default of the --pass variant gets in, and a constant this source does not declare is named.
  assert.deepEqual(spec.overrides, SHADE_CONSTANTS)
  assert.deepEqual(spec.ignoredConstants, ['UNDECLARED_BUCKET'])
  assert.equal(listDeclaredOverrides(real.wgsl).has('UNDECLARED_BUCKET'), false)
  const made = materializeOverrides(spec.wgsl, spec.overrides)
  for (const line of ['const NIGHT: bool = true;', 'const USE_GI: bool = true;', 'const FAST_SHADE: bool = false;']) assert.ok(made.includes(line), line)
  if (hasNaga) {
    const dir = mkdtempSync(join(tmpdir(), 'vw-isa-naga-'))
    try { nagaCompile(spec, dir) } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  // The frame pass's label finds a pipeline whose own label does not say march-shade, and names it without `shaders` too.
  const unnamed = bareCapture()
  delete unnamed.passes[0].pipelines[0].shaders
  const [byPass] = await extractFrameCapturePipelines(unnamed, { pipeline: 'march-shade' })
  assert.deepEqual([byPass.label, byPass.enginePass], [TILED_SHADE, 'marchShade'])
  // Nor is it taken for the pipeline of another pass whose label does contain it.
  const wide = bareCapture([{ label: 'march-refl-classify', pipelines: [pipe('march-shade-tile-spans', 'march-refl', ['cs_shade_tile_spans'])] }])
  assert.deepEqual((await extractFrameCapturePipelines(wide, { pipeline: 'march-shade' })).map((s) => s.label), [TILED_SHADE])
  assert.deepEqual((await extractFrameCapturePipelines(wide, { pipeline: 'march-shade-tile' })).map((s) => s.enginePass), ['marchRefl'])
  assert.deepEqual((await extractFrameCapturePipelines(bareCapture(), { entryPoint: 'vsTile' })).map((s) => s.stage), ['vertex'])
})

await test('a capture without source: each engine pass is found by its labels, and the right module of several', async () => {
  const cases = [
    ['march-vis-edges', pipe('march-vis-edges far warp', 'march-vis', ['cs_vis_edges'], { MIRRORS: 1 }), 'marchVis'],
    ['march-refl-trace', pipe('march-refl-trace night', 'march-refl', ['cs_refl_trace'], { NIGHT: 1 }), 'marchRefl'],
    // Named like the shading pass, made by the reflection one.
    ['march-refl-classify', pipe('march-shade-tile-spans', 'march-refl', ['cs_shade_tile_spans']), 'marchRefl'],
    ['march-env-probe-trace', pipe('march-env-probe', 'march-refl', ['cs_env_probe'], { NIGHT: 0 }), 'marchRefl'],
    ['taa-accumulate', pipe('taa-accumulate', 'taa-accumulate', ['cs_accumulate'], { DENSE_HISTORY: 1 }), 'taa'],
    ['paged-cascade-mips-write-L1', pipe('paged-cascade-mips-write', 'paged-cascade-mips', ['cs_write_mip_slots']), 'pagedCascadeMips'],
    ['far', pipe('far fsVel shown', 'far shown', ['vsShown', 'fsVel']), 'far'],
    ['far depth', pipe('far depth', 'far depth', ['vs', 'fs']), 'far'],
    ['far cull', pipe('far cull blocks', 'far cull blocks', ['blocks']), 'far'],
    ['hiz-pyramid-spd', pipe('hiz-spd-tail-pipe', 'hiz-spd-tail', ['cs_hiz_spd_tail']), 'far'],
    ['gi-trace', pipe('gi-trace', 'gi-trace', ['cs_trace_gi']), 'gi'],
    ['gtao-horizon', pipe('gtao-horizon-vis', 'gtao-horizon-vis', ['gtaoMain']), 'gtao'],
    ['post-contact-shadows', pipe('contact-shadow-pipe', 'contact-shadow', ['vs_contact', 'fs_contact_shadow']), 'gtao'],
    ['froxel-inject', pipe('froxel-inject', undefined, ['cs_inject']), 'froxelFog'],
    ['glow-composite', pipe('glow last rcas', 'glow', ['vs', 'last'], { RCAS: 1 }), 'glow'],
    ['puffs', pipe('puffs-react', undefined, ['vs', 'fs_react']), 'puffs'],
  ]
  const specs = await extractFrameCapturePipelines({ passes: cases.map(([label, p]) => ({ label, pipelines: [p] })) })
  assert.deepEqual(specs.map((s) => [s.label, s.enginePass]), cases.map(([, p, pass]) => [p.label, pass]))
  specs.forEach((s, i) => assert.deepEqual([s.overrides, s.ignoredConstants], [cases[i][1].constants, []], s.label))
  const depth = specs.find((s) => s.label === 'far depth')
  assert.equal(depth.wgsl, (await extractEnginePassShaders('far', { pipeline: 'far depth' }))[0].wgsl)
})

await test('a capture without source: every pipeline of every engine pass is found from its own label alone', async () => {
  let count = 0
  for (const pass of ENGINE_PASSES) {
    const specs = await extractEnginePassShaders(pass, pass === 'puffs' ? { pipeline: 'all' } : {})
    for (const s of specs) {
      const [got] = await extractFrameCapturePipelines({ passes: [{ label: 'x', pipelines: [pipe(s.label, undefined, [s.entryPoint], s.overrides)] }] })
      assert.deepEqual([got.enginePass, got.entryPoint, got.overrides, got.ignoredConstants], [pass, s.entryPoint, s.overrides, []], s.label)
      assert.equal(got.wgsl === s.wgsl, true, `${s.label} gets its own source`)
      count++
    }
  }
  assert.ok(count >= 108, `${count} pipelines`)
})

await test('a capture without source: a pipeline that no engine pass makes is a usage error, and a filter leaves it out', async () => {
  const none = bareCapture([
    { label: 'gi-vox-c0', pipelines: [pipe('gi-world-voxelize', 'gi-world-voxelize', ['cs_voxelize_world'])] },
    { label: 'vol-clouds-occupancy', pipelines: [pipe('', 'vol-clouds-occupancy', ['cs_cloud_occupancy'])] },
    // An entry point several of the pass's modules have, with nothing to say which.
    { label: 'glow-x', pipelines: [pipe('unknown', undefined, ['vs'])] },
  ])
  const fails = (opts, ...patterns) => assert.rejects(extractFrameCapturePipelines(none, opts), (e) => {
    assert.equal(e.exitCode, 2)
    for (const p of patterns) assert.match(e.message, p)
    return true
  })
  await fails({}, /for 3 of 5 matched pipelines/, /gi has no 'cs_voxelize_world' in gi-world-voxelize: gi-world-voxelize \(cs_voxelize_world\)/,
    /no engine pass here has such a label: vol-clouds-occupancy:cs_cloud_occupancy/, /glow has several shaders with 'vs': unknown \(vs\)/,
    /Capture again.*keep pipelines that have one with --pipeline\. Frame passes with source: march-shade, march-vis-edges$/)
  await fails({ pipeline: 'voxelize' }, /for 1 of 1 matched/)
  assert.equal((await extractFrameCapturePipelines(none, { pipeline: 'march' })).length, 2)
})

await test('inspectFromFrame on a capture without source: report, JSON and matrix say where the source is from', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-bare-'))
  try {
    const file = join(dir, 'frame.json')
    writeFileSync(file, JSON.stringify(bareCapture()))
    const seen = []
    const all = await inspectFromFrame(file, { inspectWgsl: fakeInspector(seen) })
    assert.deepEqual(seen.map((c) => [c.entryPoint, c.overrides.NIGHT]), [['fs', 1], ['cs_vis_edges', undefined]])
    assert.deepEqual(all.pipelines.map((p) => [p.enginePass, p.ignoredConstants]), [['marchShade', ['UNDECLARED_BUCKET']], ['marchVis', []]])
    assert.match(formatReport(all), /Source: this checkout's marchShade, marchVis, as the capture has none for 2 of 2 pipelines\n +Ignored captured constants that this source does not declare: UNDECLARED_BUCKET$/)
    const m = await inspectFromFrame(file, { pipeline: 'march-shade', matrix: [{ name: 'live' }, { name: 'day', constants: { NIGHT: 0 } }], inspectWgsl: fakeInspector(seen) })
    assert.deepEqual(m.variants.map((v) => v.overrides.NIGHT), [1, 0])
    assert.match(formatReport(m), /Ignored captured constants .*UNDECLARED_BUCKET$/)
    await assert.rejects(inspectFromFrame(file, { pipeline: 'march-shade', overrides: { UNDECLARED_BUCKET: 1 }, inspectWgsl: fakeInspector([]) }), (e) => e.exitCode === 2 && /Undeclared.*UNDECLARED_BUCKET/.test(e.message))
    // A capture with its own source has nothing to explain.
    writeFileSync(file, JSON.stringify(capture()))
    assert.doesNotMatch(formatReport(await inspectFromFrame(file, { inspectWgsl: fakeInspector([]) })), /this checkout/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('inspectFromFrame: exact constants reach the inspector, CLI edits go over them, and a matrix takes one pipeline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-frame-'))
  try {
    const file = join(dir, 'raw-frame-shade.json')
    writeFileSync(file, JSON.stringify({ frame: capture(), rows: [] }))
    let seen = []
    const all = await inspectFromFrame(file, { inspectWgsl: fakeInspector(seen) })
    assert.deepEqual(seen.map((c) => [c.sourceLabel, c.stage, c.entryPoint, c.overrides]), [
      ['frame/march-vis-edges', 'compute', 'cs_edges', { MIRRORS: 1, TRIES: 8 }],
      ['frame/march-shade', 'fragment', 'fs', { NIGHT: 0, FLAGS: 8949 }],
      ['frame/march-shade far', 'fragment', 'fs', { NIGHT: 0, FLAGS: 9205 }],
    ])
    assert.deepEqual([all.mode, all.frame.file, all.pipelines.length], ['from-frame', file, 3])
    assert.deepEqual(all.pipelines[0].framePasses, ['march-vis', 'march-vis-again'])
    assert.match(formatReport(all), /march-shade far +fragment regs=35/)

    seen = []
    const edited = await inspectFromFrame(file, { pipeline: 'far', overrides: { FLAGS: 8737 }, replace: [['vec4f(f32(FLAGS))', 'vec4f()']], inspectWgsl: fakeInspector(seen) })
    assert.deepEqual([seen.length, seen[0].overrides.FLAGS, seen[0].replace.length], [1, 8737, 1])
    assert.equal(edited.label, 'march-shade far')

    // 'march-shade' starts another label too: the exact one is meant. The baseline keeps the constants of the draw.
    seen = []
    const matrix = [{ name: 'live' }, { name: 'night', constants: { NIGHT: 1 } }]
    const m = await inspectFromFrame(file, { pipeline: 'march-shade', matrix, inspectWgsl: fakeInspector(seen) })
    assert.deepEqual(m.variants.map((v) => v.overrides), [{ NIGHT: 0, FLAGS: 8949 }, { NIGHT: 1, FLAGS: 8949 }])
    assert.match(seen[1].wgsl, /const NIGHT: bool = true;\nconst FLAGS: u32 = 8949u;/)
    assert.equal(m.frame.pipelines.length, 1)
    assert.equal(m.variants[1].deltas.registers, 1)
    assert.match(formatReport(m), /ISA matrix \(.*raw-frame-shade\.json march-shade\)/)
    await assert.rejects(inspectFromFrame(file, { matrix, inspectWgsl: fakeInspector([]) }), (e) => e.exitCode === 2 && /needs one pipeline, and 3 match/.test(e.message))

    // --replace edits the one pipeline: another that only matched the filter need not have the text.
    const other = capture()
    other.passes[2].pipelines[1].code = SHADE_WGSL.replace('f32(FLAGS)', '1.0')
    writeFileSync(file, JSON.stringify(other))
    seen = []
    const replaced = { pipeline: 'march-shade', matrix, inspectWgsl: fakeInspector(seen) }
    await inspectFromFrame(file, { ...replaced, replace: [['f32(FLAGS)', '2.0']] })
    assert.deepEqual(seen.map((c) => c.wgsl.includes('vec4f(2.0)')), [true, true])
    await assert.rejects(inspectFromFrame(file, { ...replaced, replace: [['NOPE', 'x']] }), (e) => e.exitCode === 2 && /Missing WGSL text/.test(e.message))
    assert.equal(seen.length, 2, 'text that is missing there is refused before anything is inspected')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('--analyze-ir: every mode attaches irAnalysis, prints it, and does not take missing IR for no spills', async () => {
  const opts = parseCli(['--wgsl', 'x.wgsl', '--analyze-ir'])
  assert.deepEqual([opts.analyzeIr, opts.dumpIr], [true, true])
  assert.equal(parseCli(['--from-frame', 'f.json']).fromFrame, 'f.json')
  assert.throws(() => parseCli(['--from-frame', '--json']), (e) => e.exitCode === 2)

  const specs = await extractFrameCapturePipelines(capture(), { pipeline: 'edges' })
  const seen = []
  const m = await inspectMatrix({ specs }, [{ name: 'a' }, { name: 'b' }], { analyzeIr: true, inspectWgsl: fakeInspector(seen) })
  assert.equal(seen[0].dumpIr, true, 'the analysis needs the IR, asked for or not')
  const { irAnalysis } = m.variants[0].executables[0]
  assert.deepEqual([irAnalysis.available, irAnalysis.spills.total, irAnalysis.totalInstructions, irAnalysis.maxRegister], [true, 2, 4, 9])
  assert.deepEqual(irAnalysis.wgslRisk.entryPoints, ['cs_edges'])
  assert.match(formatReport(m), /b: IR \[Main\]: 2 local-memory ops of 4 \(50%\)/)

  const pass = await inspectEnginePass('pagedCascadeMips', { analyzeIr: true, inspectWgsl: fakeInspector([]) })
  assert.equal(pass.pipelines.every((p) => p.executables[0].irAnalysis.spills.stores === 1), true)
  assert.match(formatReport(pass), /paged-cascade-mips-write: IR \[Main\]/)

  const single = await inspectEnginePass('gtao', { pipeline: 'gtao-horizon-vis', analyzeIr: true, inspectWgsl: fakeInspector([]) })
  assert.match(formatReport(single), /SASS: 4 instructions[\s\S]*hot block block 0 @0x0000[\s\S]*WGSL \(estimate\)/)

  // Without --entry the WGSL side counts from the entry point that was compiled, not from all of them.
  const compiled = await inspectMatrix({ specs: [{ label: 'two', stage: 'fragment', overrides: { FLAGS: 1 }, wgsl: SHADE_WGSL }] }, [{ name: 'a' }], {
    analyzeIr: true, inspectWgsl: async (w, o) => ({ ...await fakeInspector([])(w, o), entryPoint: 'fs' }),
  })
  assert.deepEqual(compiled.variants[0].executables[0].irAnalysis.wgslRisk.entryPoints, ['fs'])

  const none = await inspectEnginePass('gtao', { pipeline: 'gtao-horizon-vis', analyzeIr: true, inspectWgsl: fakeInspector([], { ir: null }) })
  assert.equal(none.executables[0].irAnalysis.available, false)
  assert.equal(none.executables[0].irAnalysis.spills, undefined)
  assert.match(formatReport(none), /not available, the driver returned no text/)

  const plain = await inspectEnginePass('gtao', { pipeline: 'gtao-horizon-vis', inspectWgsl: fakeInspector([]) })
  assert.equal('irAnalysis' in plain.executables[0], false)

  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-ir-'))
  try {
    const [a, b] = ['a.wgsl', 'b.wgsl'].map((n) => { const f = join(dir, n); writeFileSync(f, VIS_WGSL); return f })
    const diff = await inspectDiff(a, b, { analyzeIr: true, inspectWgsl: fakeInspector([]) })
    assert.equal(diff.after.executables[0].irAnalysis.spills.loads, 1)
    assert.match(formatDiff(diff), /before: IR \[Main\]: 2 local-memory ops[\s\S]*after: IR/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('CLI --from-frame exits with code 2 on a bad file, a capture without source, or a second mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-frame-cli-'))
  try {
    const at = (name, text) => { const f = join(dir, name); writeFileSync(f, text); return f }
    const good = at('good.json', JSON.stringify(capture()))
    const two = at('two.json', JSON.stringify([{ name: 'a' }, { name: 'b' }]))
    for (const [args, pattern] of [
      [['--from-frame'], /Missing file path for --from-frame/],
      [['--from-frame', join(dir, 'gone.json')], /Cannot read frame capture .*no such file/],
      [['--from-frame', dir], /it is a directory/],
      [['--from-frame', at('bad.json', '{')], /is not valid JSON/],
      [['--from-frame', at('empty.json', '{"passes":[]}')], /No pipelines in/],
      [['--from-frame', at('bare.json', '{"passes":[{"label":"p","pipelines":[{"label":"x","entries":["cs"],"constants":{}}]}]}')], /No WGSL source in/],
      [['--from-frame', good, '--pass', 'taa'], /cannot be combined/],
      [['--from-frame', good, '--const', 'NOPE=1'], /Undeclared WGSL override/],
      [['--from-frame', good, '--replace', 'NOPE=1'], /Missing WGSL text/],
      [['--from-frame', good, '--matrix', two], /needs one pipeline, and 3 match/],
      [['--list-devices', '--analyze-ir'], /--analyze-ir cannot be combined/],
    ]) {
      const res = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15_000 })
      assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`)
      assert.match(res.stderr, pattern)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Dawn's Tint beside naga (#2883) ──────────────────────────────────────────

/** Writes a Node script that can be run as a tool of that name. */
function fakeTool(path, body) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!${process.execPath}\nconst fs = require('node:fs')\nconst argv = process.argv.slice(2)\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

/** A module of `blocks` blocks in one function, one variable, one name: 3 + 2 * blocks + 1 instructions. */
function functionSpirv(blocks) {
  const words = [0x07230203, 0x00010300, 0, 100, 0, ...spvInst(5, 9, ...encodeSpvStr('main')), ...spvInst(59, 20, 40, 2), ...spvInst(54, 1, 9, 0, 2)]
  for (let i = 0; i < blocks; i++) words.push(...spvInst(248, 10 + i), ...spvInst(253))
  return new Uint8Array(new Uint32Array([...words, ...spvInst(56)]).buffer)
}

/**
 * Stands in for the `tint` CLI with the flags that Dawn's src/tint/cmd/tint/main.cc takes: an unknown one, or a second
 * input, fails as it does there. Every run is appended to `log`.
 */
function fakeTint(dir, { blocks = 3, path = join(dir, 'tools', 'tint') } = {}) {
  const log = join(dir, 'tint.log')
  fakeTool(path, `
    const takes = { '--format': 1, '--entry-point': 1, '--overrides': 1, '-o': 1, '--validate': 0 }
    const flags = {}, files = []
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] in takes) flags[argv[i]] = takes[argv[i]] ? argv[++i] : true
      else if (argv[i].startsWith('-')) { console.error('unknown flag: ' + argv[i]); process.exit(1) }
      else files.push(argv[i])
    }
    if (files.length !== 1) { console.error('More than one input file specified'); process.exit(1) }
    const wgsl = fs.readFileSync(files[0], 'utf8')
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ flags, wgsl }) + '\\n')
    if (wgsl.includes('BROKEN')) { console.error("shader.wgsl:1:1 error: unresolved value 'BROKEN'"); process.exit(1) }
    if (wgsl.includes('WARNS')) console.error('shader.wgsl:1:1 warning: odd\\nsecond line' + (wgsl.includes('LOUDLY') ? '!'.repeat(9000) : ''))
    if (!wgsl.includes('SILENT')) fs.writeFileSync(flags['-o'], Buffer.from('${Buffer.from(functionSpirv(blocks)).toString('base64')}', 'base64'))
  `)
  const runs = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
  return { path, runs }
}

function fakeNaga(dir, { blocks = 2 } = {}) {
  return fakeTool(join(dir, 'tools', 'naga'), `
    if (argv[0] === '--version') { console.log('99.0.0'); process.exit(0) }
    fs.writeFileSync(argv.at(-1), Buffer.from('${Buffer.from(functionSpirv(blocks)).toString('base64')}', 'base64'))
  `)
}

/** Stands in for the native Vulkan tool, where ensureBinary would have built it: no GPU is asked. */
function fakeVulkan(dir) {
  const cacheDir = join(dir, 'vk-cache')
  const path = fakeTool(binaryPathFor(SOURCE_PATH, cacheDir), `
    fs.writeFileSync(${JSON.stringify(join(dir, 'vulkan-was-asked'))}, argv.join(' '))
    console.log(JSON.stringify({ device: 'fake', vendorId: 0x10de, driver: 'test', stage: 'compute', entryPoint: argv[argv.indexOf('--entry') + 1], reflectedBindings: 0,
      executables: [{ name: 'CS', stages: 'compute', subgroupSize: 32, statistics: { 'Register Count': 16, 'Binary Size': 256 } }] }))
  `)
  return { path, cacheDir, asked: () => existsSync(join(dir, 'vulkan-was-asked')) }
}

const inTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-tint-'))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** Runs the CLI where the only compilers to be found are the given ones. */
function runCli(dir, args, { tint, naga, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 60_000,
    env: { HOME: join(dir, 'home'), PATH: join(dir, 'nothing-here'), VW_PERF_CACHE_DIR: join(dir, 'vk-cache'), ...(tint ? { TINT_BIN: tint } : {}), ...(naga ? { NAGA_BIN: naga } : {}), ...env },
  })
}

const TINT_WGSL = 'override FAST: bool = false;\noverride STEPS: u32 = 4u;\n@compute @workgroup_size(8) fn cs_main() { if (FAST) { let n = STEPS; } }\n@fragment fn fs_main() -> @location(0) vec4f { return vec4f(); }\n'

await test('findTint looks in TINT_BIN, ~/.local/bin, ~/.cargo/bin and PATH in that order, and takes only what can be run', () => inTempDir((dir) => {
  const home = join(dir, 'home')
  const env = { PATH: `${join(dir, 'a')}:${join(dir, 'b')}` }
  assert.equal(findTint({ env, home }), null)
  assert.equal(findTint({ env: {}, home }), null)
  mkdirSync(join(dir, 'a', 'tint'), { recursive: true })
  const onPath = fakeTool(join(dir, 'b', 'tint'), '')
  assert.equal(findTint({ env, home }), onPath, 'a folder of that name is not the tool')
  const cargo = fakeTool(join(home, '.cargo', 'bin', 'tint'), '')
  assert.equal(findTint({ env, home }), cargo)
  const local = fakeTool(join(home, '.local', 'bin', 'tint'), '')
  assert.equal(findTint({ env, home }), local)
  chmodSync(local, 0o644)
  assert.equal(findTint({ env, home }), cargo)
  assert.equal(findTint({ env: { ...env, TINT_BIN: onPath }, home }), onPath)
  assert.equal(findTint({ env: { ...env, TINT_BIN: join(dir, 'gone') }, home }), null, 'a wrong TINT_BIN is not replaced by another build')
}))

await test('compileWgslWithTint passes the CLI flags of Dawn, with overrides in the source or as --overrides', () => inTempDir((dir) => {
  const { path: tintBin, runs } = fakeTint(dir)
  const overrides = { FAST: true, STEPS: 9 }
  const built = compileWgslWithTint(TINT_WGSL, { tintBin, entryPoint: 'cs_main', overrides })
  assert.equal(built.compiler, 'tint')
  assert.ok(built.compileMs > 0)
  assert.equal(spirvStats(built.spirv).blocks, 3)
  compileWgslWithTint(TINT_WGSL, { tintBin, stage: 'fragment', overrides, nativeOverrides: true, validate: true })
  const [constant, native] = runs()
  assert.deepEqual({ ...constant.flags, '-o': null }, { '--format': 'spirv', '--entry-point': 'cs_main', '-o': null })
  assert.match(constant.wgsl, /const FAST: bool = true;\nconst STEPS: u32 = 9u;/)
  assert.deepEqual({ ...native.flags, '-o': null }, { '--format': 'spirv', '--entry-point': 'fs_main', '--overrides': 'FAST=1,STEPS=9', '--validate': true, '-o': null })
  assert.equal(native.wgsl, TINT_WGSL)

  const usage = (pattern) => (e) => e.exitCode === 2 && pattern.test(e.message)
  assert.throws(() => compileWgslWithTint(TINT_WGSL, { tintBin }), usage(/2 entry points \(cs_main, fs_main\).*--entry/))
  for (const nativeOverrides of [false, true]) {
    assert.throws(() => compileWgslWithTint(TINT_WGSL, { tintBin, entryPoint: 'cs_main', overrides: { NOPE: 1 }, nativeOverrides }), usage(/Undeclared WGSL override\(s\): NOPE/))
  }
  assert.equal(runs().length, 2, 'nothing wrong with the call reaches the compiler')
  assert.throws(() => compileWgslWithTint(`${TINT_WGSL}// BROKEN`, { tintBin, entryPoint: 'cs_main', sourceLabel: 'a.wgsl' }), /tint WGSL->SPIR-V compilation failed for a\.wgsl \(exit 1\):\n.*unresolved value 'BROKEN'/)
  assert.throws(() => compileWgslWithTint(`${TINT_WGSL}// SILENT`, { tintBin, entryPoint: 'cs_main' }), /wrote no SPIR-V/)
}))

await test('CLI --compiler tint and auto record the compiler that ran, and auto falls back to naga', () => inTempDir((dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, TINT_WGSL)
  const { path: tint, runs } = fakeTint(dir)
  const naga = fakeNaga(dir)
  fakeVulkan(dir)
  const target = ['--wgsl', wgsl, '--entry', 'cs_main', '--const', 'STEPS=6']
  const json = (args, tools) => {
    const res = runCli(dir, [...target, ...args, '--json'], tools)
    assert.equal(res.status, 0, res.stderr)
    return JSON.parse(res.stdout)
  }

  const byTint = json(['--compiler', 'tint'], { tint, naga })
  assert.equal(byTint.compiler, 'tint')
  assert.match(byTint.compilerVersion, /^sha256:[0-9a-f]{12}$/)
  assert.equal(byTint.compilerRequested, undefined)
  assert.equal(byTint.timingMs.nagaMs, 0)
  assert.ok(byTint.timingMs.tintMs > 0)
  assert.match(runs()[0].wgsl, /const STEPS: u32 = 6u;/)

  const auto = json(['--compiler=auto'], { tint, naga })
  assert.deepEqual([auto.compiler, auto.compilerRequested], ['tint', 'auto'])
  const fellBack = json(['--compiler', 'auto'], { naga })
  assert.deepEqual([fellBack.compiler, fellBack.compilerVersion, fellBack.compilerRequested], ['naga', '99.0.0', 'auto'])
  const plain = json([], { tint, naga })
  assert.deepEqual([plain.compiler, plain.compilerRequested, 'tintMs' in plain.timingMs], ['naga', undefined, false], 'naga stays the default')
  assert.equal(runs().length, 2)

  const text = (args, tools) => runCli(dir, [...target, ...args], tools).stdout
  assert.match(text(['--compiler', 'tint'], { tint, naga }), /on fake \(test\) via tint sha256:[\s\S]*\(tint [\d.]+ ms, vk/)
  assert.match(text(['--compiler', 'auto'], { naga }), /via naga 99\.0\.0 \(auto: no tint found\)/)
  const diff = runCli(dir, ['--diff', wgsl, wgsl, '--entry', 'cs_main', '--compiler', 'tint', '--json'], { tint })
  assert.equal(JSON.parse(diff.stdout).compiler, 'tint', diff.stderr)
}))

await test('a report of several pipelines, or of a matrix, names its compiler and adds up its times', () => inTempDir(async (dir) => {
  const { path: tintPath } = fakeTint(dir)
  const opts = { compiler: 'tint', tintPath, binaryPath: fakeVulkan(dir).path }
  const pass = await inspectEnginePass('gtao', opts)
  assert.equal(pass.compiler, 'tint')
  assert.ok(pass.pipelines.length > 1 && pass.pipelines.every((p) => p.compiler === 'tint'))
  assert.ok(Math.abs(pass.timingMs.tintMs - pass.pipelines.reduce((n, p) => n + p.timingMs.tintMs, 0)) < 0.2)
  assert.match(formatReport(pass), /^gtao on fake \(test\) via tint sha256:/)
  const matrix = await inspectMatrix({ wgsl: TINT_WGSL }, [{ name: 'a' }, { name: 'b', constants: { FAST: 1 } }], { ...opts, entryPoint: 'cs_main' })
  assert.equal(matrix.compiler, 'tint')
  assert.ok(matrix.timingMs.tintMs > 0)
  assert.match(formatMatrixReport(matrix), /via tint/)
}))

await test('CLI exits with code 2 for a missing or unknown compiler, before Vulkan is asked', () => inTempDir((dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, TINT_WGSL)
  const { path: tint } = fakeTint(dir)
  const naga = fakeNaga(dir)
  const vulkan = fakeVulkan(dir)
  const target = ['--wgsl', wgsl, '--entry', 'cs_main']
  for (const [args, tools, pattern] of [
    [[...target, '--compiler', 'tint'], { naga }, /Could not find Dawn's 'tint' CLI[\s\S]*TINT_BIN=\/path\/to\/tint.*tint_cmd_tint_cmd/],
    [[...target, '--compiler', 'tint'], { naga, tint: join(dir, 'gone') }, /TINT_BIN=.*gone is not a file that can be run/],
    [[...target, '--compiler', 'bogus'], { naga, tint }, /Unknown --compiler 'bogus'\. Expected one of: naga, tint, auto/],
    [[...target, '--compiler'], { naga, tint }, /Unknown --compiler ''/],
    [[...target, '--compiler', 'naga'], { tint }, /Could not find 'naga' CLI/],
    [[...target, '--compiler', 'auto'], {}, /Could not find 'naga' CLI/],
    [['--spv', 'a.spv', '--compiler', 'tint'], { tint }, /--compiler cannot be combined with --spv/],
    [['--wgsl', wgsl, '--compiler', 'tint'], { tint }, /2 entry points/],
    [[...target, '--compare-compilers'], { naga }, /needs naga and tint; missing: tint\./],
    [[...target, '--compare-compilers'], { tint }, /needs naga and tint; missing: naga\./],
    [[...target, '--compare-compilers'], {}, /missing: naga, tint\./],
    [[...target, '--compare-compilers', '--compiler', 'tint'], { naga, tint }, /which runs both/],
    [[...target, '--compare-compilers', '--analyze-ir'], { naga, tint }, /asks no GPU/],
    [['--diff', wgsl, wgsl, '--compare-compilers'], { naga, tint }, /--compare-compilers needs --wgsl/],
    [['--compare-compilers'], { naga, tint }, /--compare-compilers needs --wgsl/],
    [['--wgsl', join(dir, 'gone.wgsl'), '--compare-compilers'], { naga, tint }, /Cannot find WGSL file/],
  ]) {
    const res = runCli(dir, args, tools)
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.status} ${res.stderr}`)
    assert.match(res.stderr, pattern)
  }
  assert.equal(vulkan.asked(), false)
  assert.throws(() => resolveCompiler('dawn'), (e) => e.exitCode === 2)
}))

const ICD = '/usr/share/vulkan/icd.d'
const INTEL = `${ICD}/intel_icd.json`, NVIDIA = `${ICD}/nvidia_icd.json`

await test('isNonNvidiaVulkanEnv takes only manifests known not to be NVIDIA\'s', () => {
  const list = (...paths) => paths.join(delimiter)
  for (const name of ['intel_icd.json', 'intel_hasvk_icd.json', 'intel_icd.x86_64.json', 'intel_hasvk_icd.i686.json', 'lvp_icd.json', 'lvp_icd.x86_64.json', 'lavapipe_icd.json', 'vk_swiftshader_icd.json', 'swiftshader.json', 'Intel_ICD.JSON']) {
    assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: `${ICD}/${name}` }), true, name)
    assert.equal(isNonNvidiaVulkanEnv({ VK_ICD_FILENAMES: `${ICD}/${name}` }), true, name)
  }
  for (const bad of ['', ' ', delimiter, NVIDIA, 'nvidia_icd.json', ICD, `${ICD}/`, '/opt/intel', `${ICD}/intel_icd`, `${ICD}/intel_icd.json.bak`, `${ICD}/intelligent.json`, `${ICD}/radeon_icd.x86_64.json`, '/opt/nvidia/intel_icd.json', list(INTEL, NVIDIA), list(NVIDIA, INTEL), list(INTEL, ICD), '/tmp/intel_icd.json/', 'C:\\vk\\intel_icd.json\\', '\\vk\\intel_icd.json\\']) {
    assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: bad }), false, JSON.stringify(bad))
    assert.equal(isNonNvidiaVulkanEnv({ VK_ICD_FILENAMES: bad }), false, JSON.stringify(bad))
  }
  assert.equal(isNonNvidiaVulkanEnv({}), false)
  assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: list('', ` ${INTEL} `, `${ICD}/lvp_icd.x86_64.json`, '') }), true)
  // The loader reads VK_ICD_FILENAMES only without VK_DRIVER_FILES.
  assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: NVIDIA, VK_ICD_FILENAMES: INTEL }), false)
  assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: INTEL, VK_ICD_FILENAMES: NVIDIA }), true)
  assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: '', VK_ICD_FILENAMES: INTEL }), true)
  for (const [added, safe] of [['', true], [`${ICD}/lvp_icd.json`, true], [NVIDIA, false], [ICD, false], [list(INTEL, NVIDIA), false], ['/tmp/intel_icd.json/', false], ['C:\\vk\\intel_icd.json\\', false]]) {
    assert.equal(isNonNvidiaVulkanEnv({ VK_DRIVER_FILES: INTEL, VK_ADD_DRIVER_FILES: added }), safe, added)
  }
  assert.equal(isNonNvidiaVulkanEnv({ VK_ADD_DRIVER_FILES: INTEL }), false, 'an added driver leaves the others in')
})

const refused = (e) => e.exitCode === 2 && /^refusing .* inside a heavy\.ts cpu slot \(VW_HEAVY_CLASS=cpu\): submit via "node engine\/heavy\.ts gpu -- \.\.\." or pin VK_DRIVER_FILES/.test(e.message)

await test('assertVulkanSlot refuses a CPU slot of the heavy queue, unless another driver is pinned', () => {
  assert.throws(() => assertVulkanSlot('a probe', { env: { VW_HEAVY_CLASS: 'cpu' } }), (e) => refused(e) && e.message.startsWith('refusing a probe inside'))
  assert.throws(() => assertVulkanSlot(undefined, { env: { VW_HEAVY_CLASS: 'cpu', VK_DRIVER_FILES: NVIDIA } }), refused)
  assertVulkanSlot('a probe', { env: {} })
  assertVulkanSlot('a probe', { env: { VW_HEAVY_CLASS: 'gpu' } })
  assertVulkanSlot('a probe', { env: { VW_HEAVY_CLASS: 'cpu', VK_DRIVER_FILES: INTEL } })
})

await test('in a CPU slot the CLI exits with code 2 before a compiler or Vulkan runs, and still does what asks no GPU', () => inTempDir((dir) => {
  const wgsl = join(dir, 'a.wgsl'), spv = join(dir, 'a.spv'), matrix = join(dir, 'm.json')
  writeFileSync(wgsl, TINT_WGSL)
  writeFileSync(spv, buildSyntheticSpirv())
  writeFileSync(matrix, JSON.stringify([{ name: 'a' }, { name: 'b', constants: { FAST: 1 } }]))
  const capture = join(dir, 'frame.json')
  writeFileSync(capture, JSON.stringify({ frame: { passes: [{ label: 'p', pipelines: [{ label: 'p', stages: [{ stage: 'compute', entryPoint: 'cs_main', code: TINT_WGSL, constants: {} }] }] }] } }))
  const vulkan = fakeVulkan(dir)
  const ran = join(dir, 'a-tool-ran')
  const spy = (name) => fakeTool(join(dir, 'nothing-here', name), `fs.appendFileSync(${JSON.stringify(ran)}, ${JSON.stringify(`${name}\n`)})`)
  const spies = { naga: spy('naga'), tint: spy('tint') }
  spy('spirv-val')
  const cpu = { VW_HEAVY_CLASS: 'cpu' }
  const target = ['--wgsl', wgsl, '--entry', 'cs_main']
  for (const args of [
    ['--list-devices'], target, [...target, '--compiler', 'naga'], [...target, '--compiler', 'tint'], [...target, '--matrix', matrix], ['--ablate-fns', '--pass', 'marchVis', '--entry', 'cs_vis_flat'],
    ['--from-frame', capture], ['--pass', 'marchVis'], ['--spv', spv], ['--diff', wgsl, wgsl, '--entry', 'cs_main'], ['--diff', spv, spv], ['--vxshader', join(ENGINE_ROOT, 'shader', 'examples', 'blur.vxshader')],
  ]) {
    const res = runCli(dir, args, { ...spies, env: cpu })
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.status} ${res.stderr}`)
    assert.match(res.stderr, /shader-isa: refusing .* inside a heavy\.ts cpu slot .*heavy\.ts gpu.*VK_DRIVER_FILES/, args.join(' '))
    assert.doesNotMatch(res.stderr, /compiling it and/)
  }
  assert.equal(existsSync(ran), false, 'no compiler or validator ran')
  assert.equal(vulkan.asked(), false)

  assert.equal(runCli(dir, ['--help'], { env: cpu }).status, 0)
  const dumped = runCli(dir, ['--pass', 'puffs', '--dump-wgsl', join(dir, 'dump')], { env: cpu })
  assert.equal(dumped.status, 0, dumped.stderr)
  assert.ok(existsSync(join(dir, 'dump', 'manifest.json')))
  const tools = { naga: fakeNaga(dir), tint: fakeTint(dir).path }
  const compared = runCli(dir, [...target, '--compare-compilers'], { ...tools, env: cpu })
  assert.equal(compared.status, 0, compared.stderr)
  assert.equal(vulkan.asked(), false)

  const pinned = runCli(dir, [...target, '--json'], { ...tools, env: { ...cpu, VK_DRIVER_FILES: INTEL } })
  assert.equal(pinned.status, 0, pinned.stderr)
  assert.equal(JSON.parse(pinned.stdout).device, 'fake')
  assert.equal(vulkan.asked(), true)
}))

await test('in a CPU slot the library refuses the native tool by default or by path, lets a stand-in and reflection through, and launches with the environment it judged', () => inTempDir(async (dir) => {
  const cacheDir = join(dir, 'vk-cache')
  const native = fakeTool(binaryPathFor(SOURCE_PATH, cacheDir), 'console.log(JSON.stringify({ args: argv, drivers: process.env.VK_DRIVER_FILES ?? null }))')
  const standIn = fakeVulkan(join(dir, 'other')).path
  const nagaPath = fakeNaga(dir)
  const spv = join(dir, 'a.spv')
  writeFileSync(spv, buildSyntheticSpirv())
  const names = ['VW_HEAVY_CLASS', 'VW_PERF_CACHE_DIR', 'VK_DRIVER_FILES', 'VK_ICD_FILENAMES', 'VK_ADD_DRIVER_FILES']
  const before = names.map((name) => process.env[name])
  for (const name of names) delete process.env[name]
  try {
    process.env.VW_HEAVY_CLASS = 'cpu'
    process.env.VW_PERF_CACHE_DIR = cacheDir
    const link = join(dir, 'link')
    symlinkSync(native, link)
    for (const binaryPath of [undefined, native, link]) {
      // The process is in the slot, whatever the environment for the tool says or leaves out.
      for (const env of [undefined, {}, { VW_HEAVY_CLASS: 'gpu' }, { VK_DRIVER_FILES: NVIDIA }]) {
        assert.throws(() => listDevices({ binaryPath, env }), refused)
        assert.throws(() => inspectSpirv(spv, { binaryPath, env }), refused)
        assert.throws(() => inspectWgsl(TINT_WGSL, { binaryPath, env, nagaPath, entryPoint: 'cs_main' }), refused)
      }
      await assert.rejects(inspectWgslAsync(TINT_WGSL, { binaryPath, nagaPath, entryPoint: 'cs_main' }), refused)
    }
    assert.equal(inspectWgsl(TINT_WGSL, { binaryPath: standIn, nagaPath, entryPoint: 'cs_main' }).device, 'fake')
    assert.equal(reflectSpirv(spv).args[0], '--reflect-only')
    const env = { ...process.env, VK_DRIVER_FILES: INTEL }
    assert.equal(listDevices({ env }).drivers, INTEL)
    // Judged once, launched with the same: this one names NVIDIA's driver from the second read on.
    const drifting = () => {
      let reads = 0
      return Object.defineProperty({ PATH: process.env.PATH }, 'VK_DRIVER_FILES', { enumerable: true, get: () => (reads++ ? NVIDIA : INTEL) })
    }
    assert.equal(listDevices({ env: drifting() }).drivers, INTEL)
    const report = `console.log(JSON.stringify({ device: process.env.VK_DRIVER_FILES, vendorId: 0, driver: 'test', stage: 'compute', entryPoint: 'cs_main', executables: [] }))`
    fakeTool(native, report)
    assert.equal(inspectSpirv(spv, { env: drifting() }).device, INTEL)
    assert.equal(inspectWgsl(TINT_WGSL, { env: drifting(), nagaPath, entryPoint: 'cs_main' }).device, INTEL)
    assert.equal((await inspectWgslAsync(TINT_WGSL, { env: drifting(), nagaPath, entryPoint: 'cs_main' })).device, INTEL)
    // A process outside the slot may still judge an environment that is in it.
    delete process.env.VW_HEAVY_CLASS
    assert.throws(() => listDevices({ env: { VW_HEAVY_CLASS: 'cpu' } }), refused)
  } finally {
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i] })
  }
}))

await test('--compare-compilers reports what naga and tint make of the same shaders, with no GPU', () => inTempDir(async (dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, TINT_WGSL)
  const { path: tint, runs } = fakeTint(dir, { blocks: 3 })
  const naga = fakeNaga(dir, { blocks: 2 })
  const vulkan = fakeVulkan(dir)
  const res = runCli(dir, ['--wgsl', wgsl, '--entry', 'cs_main', '--const', 'STEPS=7', '--compare-compilers', '--json'], { naga, tint })
  assert.equal(res.status, 0, res.stderr)
  const report = JSON.parse(res.stdout)
  assert.equal(report.mode, 'compare-compilers')
  assert.equal(report.compilers.naga.version, '99.0.0')
  assert.match(report.compilers.tint.version, /^sha256:/)
  const [p] = report.pipelines
  assert.deepEqual([p.stage, p.entryPoint, p.overrides], ['compute', 'cs_main', { STEPS: 7 }])
  assert.deepEqual(p.deltas.blocks, { naga: 2, tint: 3, delta: 1, pct: 50 })
  assert.deepEqual(p.deltas.variables, { naga: 1, tint: 1, delta: 0, pct: 0 })
  assert.deepEqual(p.deltas.bodyInstructions, { naga: 6, tint: 8, delta: 2, pct: 33.33 })
  assert.deepEqual(p.deltas.binaryBytes, { naga: functionSpirv(2).length, tint: functionSpirv(3).length, delta: 12, pct: p.deltas.binaryBytes.pct })
  assert.match(runs()[0].wgsl, /const STEPS: u32 = 7u;/)
  assert.equal(vulkan.asked(), false)

  const taa = await compareCompilers({ pass: 'taa', tintPath: tint, nagaPath: naga })
  assert.ok(taa.pipelines.length > 1)
  assert.equal(taa.totals.blocks.tint, taa.pipelines.length * 3)
  assert.match(formatReport(taa), /SPIR-V of naga 99\.0\.0 -> tint sha256:[\s\S]*taa-resolve[\s\S]*2 -> 3 \(\+50%\)[\s\S]*total/)
}))

await test('spirvStats counts instructions, functions, blocks and variables, and refuses what is not SPIR-V', () => {
  const stats = spirvStats(functionSpirv(4))
  assert.deepEqual(stats, { spirvVersion: '1.3', binaryBytes: functionSpirv(4).length, instructions: 12, bodyInstructions: 10, functions: 1, blocks: 4, variables: 1, debugInstructions: 1 })
  assert.throws(() => spirvStats(new Uint8Array(24)), /not a valid SPIR-V binary/)
  assert.throws(() => spirvStats(functionSpirv(4).slice(0, -12)), /bad instruction length/)
})

await test('extracted pipelines carry the warm phase the page registers them with, and what they fix besides the shader', async () => {
  const glow = Object.fromEntries((await extractEnginePassShaders('glow')).map((s) => [s.label, s]))
  assert.equal(glow['glow last'].warmPhase, 'boot')
  assert.equal(glow['glow last rain'].warmPhase, 'first5m')
  assert.equal(glow['glow lastLook'].warmPhase, 'idle')
  const fog = Object.fromEntries((await extractEnginePassShaders('froxelFog')).map((s) => [s.label, s]))
  const [a, b] = [fog['froxel-composite-rgba16float'], fog['froxel-composite-rg11b10ufloat']]
  assert.equal(a.wgsl, b.wgsl)
  assert.notEqual(a.state, b.state, 'they draw to different formats')
})

await test('overrides are found wherever WGSL allows them, never in comments, and an @id number names one', () => {
  const read = (wgsl) => parseOverrideDecls(wgsl).map((d) => [d.name, d.id, d.type, d.default])
  const wgsl = 'override A: bool = true; override B: u32 = 1u;\n@id( 7 ) override C: u32 = 2u;'
  assert.deepEqual(read(wgsl), [['A', null, 'bool', 'true'], ['B', null, 'u32', '1u'], ['C', 7, 'u32', '2u']])
  assert.equal(materializeOverrides(wgsl), 'const A: bool = true; const B: u32 = 1u;\nconst C: u32 = 2u;')
  assert.equal(materializeOverrides(wgsl, { A: false, B: 5, 7: 9 }), 'const A: bool = false; const B: u32 = 5u;\nconst C: u32 = 9u;')
  assert.equal(materializeOverrides(wgsl, { C: 9 }), materializeOverrides(wgsl, { 7: 9 }))
  assert.deepEqual([...listDeclaredOverrides(wgsl)], ['A', 'B', 'C', '7'])

  const comments = [
    '/* override X: bool = false; */ // override Y: u32 = 1u;', '/* outer /* inner */', 'override Z: bool = false; */',
    '@id(0x8,)', 'override /* its name */ D /* and type */ : f32', '  = 2.0 /* ; */ ; // kept', 'override E: i32;const overrides = 1; fn/**/myoverride() {}',
  ].join('\n')
  assert.deepEqual(read(comments), [['D', 8, 'f32', '2.0'], ['E', null, 'i32', null]])
  assert.equal(materializeOverrides(comments, { E: 3 }), [
    ...comments.split('\n').slice(0, 3), 'const D: f32 = 2.0; // kept', 'const E: i32 = 3i;const overrides = 1; fn/**/myoverride() {}',
  ].join('\n'))

  const usage = (pattern) => (e) => e.exitCode === 2 && pattern.test(e.message)
  assert.throws(() => materializeOverrides(comments, { X: true, E: 1 }), usage(/Undeclared WGSL override\(s\): X\. Declared overrides: D, E$/))
  assert.throws(() => materializeOverrides(wgsl, { 8: 1 }), usage(/Undeclared WGSL override\(s\): 8/))
  assert.throws(() => materializeOverrides(wgsl, { C: 1, 7: 2 }), usage(/'C' is given twice/))
  assert.deepEqual(parseOverrideAssignment('7=9'), ['7', 9])
  for (const bad of ['07=1', '65536=1', '7a=1']) assert.throws(() => parseOverrideAssignment(bad), usage(/expected identifier or @id number/))
})

await test('an @id number reaches the shader through a matrix, a frame capture and Tint, over the same override by name', () => inTempDir(async (dir) => {
  const wgsl = '@id(7) override N: u32 = 1u; @compute @workgroup_size(N) fn cs() {}'
  const seen = []
  const matrix = await inspectMatrix({ wgsl }, [{ name: 'a' }, { name: 'b', constants: { 7: 4 } }], { isFile: false, entryPoint: 'cs', overrides: { N: 2 }, inspectWgsl: fakeInspector(seen) })
  assert.deepEqual(matrix.variants.map((v) => v.overrides), [{ N: 2 }, { N: 4 }])
  const frame = { passes: [{ label: 'p', pipelines: [{ label: 'q', stage: 'compute', entryPoint: 'cs', code: wgsl, constants: { 7: 3 } }] }] }
  assert.deepEqual((await extractFrameCapturePipelines({ frame })).map((s) => s.overrides), [{ N: 3 }])
  assert.deepEqual((await extractFrameCapturePipelines({ frame }, { overrides: { N: 5 } })).map((s) => s.overrides), [{ N: 5 }])
  const { path: tintBin, runs } = fakeTint(dir)
  compileWgslWithTint(wgsl, { tintBin, overrides: { 7: 6 }, nativeOverrides: true })
  assert.equal(runs()[0].flags['--overrides'], 'N=6')
}))

await test('--out never replaces an input file, however either path is written', () => inTempDir((dir) => {
  const naga = fakeNaga(dir)
  const { path: tint, runs } = fakeTint(dir)
  const vulkan = fakeVulkan(dir)
  const wgsl = join(dir, 'copy.wgsl'), link = join(dir, 'link.wgsl'), hard = join(dir, 'hard.wgsl')
  writeFileSync(wgsl, TINT_WGSL)
  symlinkSync(wgsl, link)
  linkSync(wgsl, hard)
  const matrix = join(dir, 'm.json')
  writeFileSync(matrix, '[{"name":"a"}]')
  const lib = join(dir, 'lib.vxshader'), main = join(dir, 'main.vxshader')
  writeFileSync(lib, 'shader lib {}')
  writeFileSync(main, 'import lib from "./lib.vxshader"\n')
  const compare = ['--entry', 'cs_main', '--compare-compilers', '--out']
  for (const args of [
    ['--wgsl', wgsl, ...compare, wgsl], ['--wgsl', wgsl, ...compare, `${dir}/absent/../copy.wgsl`], ['--wgsl', wgsl, ...compare, link], ['--wgsl', link, ...compare, wgsl],
    ['--wgsl', wgsl, ...compare, hard], ['--wgsl', wgsl, '--entry', 'cs_main', '--out', wgsl], ['--diff', hard, wgsl, '--entry', 'cs_main', '--out', wgsl],
    ['--wgsl', wgsl, '--entry', 'cs_main', '--matrix', matrix, '--out', matrix], ['--from-frame', matrix, '--out', matrix], ['--spv', wgsl, '--out', wgsl],
    ['--wgsl', wgsl, '--entry', 'cs_main', '--layout', matrix, '--out', matrix], ['--vxshader', main, '--out', lib],
    // The input is read with its `..` resolved, though no folder `absent` is there, and --out is a link to it.
    ['--wgsl', `${dir}/absent/../copy.wgsl`, ...compare, hard], ['--wgsl', `${dir}/absent/../copy.wgsl`, ...compare, link],
    ['--vxshader', `${dir}/absent/../main.vxshader`, '--out', lib],
  ]) {
    const res = runCli(dir, args, { naga, tint })
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.status} ${res.stderr}`)
    assert.match(res.stderr, /--out would overwrite an input file/)
    assert.equal(res.stdout, '')
  }
  assert.deepEqual([wgsl, matrix, lib].map((f) => readFileSync(f, 'utf8')), [TINT_WGSL, '[{"name":"a"}]', 'shader lib {}'])
  assert.equal(existsSync(join(dir, 'absent')), false)
  assert.deepEqual([runs().length, vulkan.asked()], [0, false], 'refused before any work')

  const saved = runCli(dir, ['--wgsl', wgsl, ...compare, `${dir}/absent/../new/out.json`], { naga, tint })
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal(JSON.parse(readFileSync(join(dir, 'new', 'out.json'), 'utf8')).mode, 'compare-compilers')

  // The path was free at the start, and became a link to the input while the command ran.
  const late = join(dir, 'late.json')
  assert.equal(validateOutPath(late, [wgsl]), late)
  symlinkSync(wgsl, late)
  assert.throws(() => writeOutPayload(late, 'x', [wgsl]), (e) => e.exitCode === 2 && /would overwrite/.test(e.message))
  assert.equal(readFileSync(wgsl, 'utf8'), TINT_WGSL)
}))

await test('--entry must be in the module, and of the --stage that is asked for', () => inTempDir(async (dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, '@compute @workgroup_size(1) fn cs() {}\n// @fragment fn cs_old() {}\n')
  const naga = fakeNaga(dir)
  const { path: tint, runs } = fakeTint(dir)
  const vulkan = fakeVulkan(dir)
  for (const mode of [['--wgsl', wgsl, '--compare-compilers'], ['--wgsl', wgsl, '--compiler', 'tint'], ['--wgsl', wgsl], ['--diff', wgsl, wgsl]]) {
    for (const [args, pattern] of [
      [['--entry', 'cs', '--stage', 'fragment'], /entry point 'cs' is a compute shader, not fragment/],
      [['--entry', 'cs_old'], /has no entry point 'cs_old'\. It has: cs \(compute\)/],
    ]) {
      const res = runCli(dir, [...mode, ...args], { naga, tint })
      assert.equal(res.status, 2, `${[...mode, ...args].join(' ')}: ${res.status} ${res.stderr}`)
      assert.match(res.stderr, pattern)
      assert.equal(res.stdout, '')
    }
  }
  assert.deepEqual([runs().length, vulkan.asked()], [0, false])
  const right = runCli(dir, ['--wgsl', wgsl, '--compare-compilers', '--entry', 'cs', '--stage', 'compute', '--json'], { naga, tint })
  assert.equal(JSON.parse(right.stdout).pipelines[0].stage, 'compute', right.stderr)
  const variants = [{ name: 'a' }, { name: 'renamed', replace: [['fn cs(', 'fn other(']] }]
  const seen = []
  await assert.rejects(inspectMatrix({ wgsl }, variants, { isFile: true, entryPoint: 'cs', inspectWgsl: fakeInspector(seen) }), (e) => e.exitCode === 2 && /'renamed'.*no entry point 'cs'/.test(e.message))
  assert.equal(seen.length, 0, 'no variant runs when one cannot')
}))

await test('warnings of a compiler that succeeds stay in the reports, cut where they are very long', () => inTempDir(async (dir) => {
  const { path: tintPath } = fakeTint(dir)
  const nagaPath = fakeNaga(dir)
  const binaryPath = fakeVulkan(dir).path
  const warned = `${TINT_WGSL}// WARNS`, loud = `${TINT_WGSL}// WARNS LOUDLY`
  const opts = { isFile: false, entryPoint: 'cs_main', compiler: 'tint', tintPath, nagaPath, binaryPath }
  const quiet = await inspectWgsl(TINT_WGSL, opts)
  assert.equal('compilerDiagnostics' in quiet, false)
  assert.doesNotMatch(formatReport(quiet), /warnings/)
  const one = await inspectWgsl(warned, opts)
  assert.equal(one.compilerDiagnostics, 'shader.wgsl:1:1 warning: odd\nsecond line')
  assert.match(formatReport(one), /compiler warnings: shader\.wgsl:1:1 warning: odd \(2 lines, --json has them\)/)
  const long = (await inspectWgsl(loud, opts)).compilerDiagnostics
  assert.ok(long.length < 4100 && /\n\.\.\. \(\d+ more characters\)$/.test(long), `${long.length} characters`)

  const matrix = await inspectMatrix({ wgsl: TINT_WGSL }, [{ name: 'a' }, { name: 'b', wgsl: warned }], opts)
  assert.deepEqual(matrix.variants.map((v) => v.compilerDiagnostics !== undefined), [false, true])
  assert.match(formatReport(matrix), /\n  b: compiler warnings: /)
  assert.match(formatDiff(diffIsa(quiet, one)), /\n  after: compiler warnings: /)
  const compared = await compareCompilers({ specs: [{ label: 's', entryPoint: 'cs_main', wgsl: warned }], tintPath, nagaPath })
  assert.equal(compared.pipelines[0].tint.compilerDiagnostics, one.compilerDiagnostics)
  assert.equal('compilerDiagnostics' in compared.pipelines[0].naga, false)
  assert.match(formatReport(compared), /\n  s: tint warnings: shader\.wgsl:1:1/)
}))

// ── Binary size, dumps, ablation, tiled shading and parallel compiles (#3004) ─

const usage = (pattern) => (e) => e.exitCode === 2 && pattern.test(e.message)
const DEAD = '// fn ghost() -> f32 { return 1.0; }'
const ABLATE_WGSL = `
struct Hit { at: vec3f, n: u32 }
@group(0) @binding(0) var<storage, read_write> buf: array<vec4f>;
override GAIN: f32 = 2.0;
${DEAD}
fn leaf(x: f32) -> f32 { return sin(x) * GAIN; }
fn trace(
  p: vec3f, /* a } in a comment { */
) -> Hit {
  var h: Hit;
  h.at = p * leaf(p.x); // }
  h.n = 3u;
  return h;
}
fn turn(v: vec3f) -> mat3x3<f32> { return mat3x3<f32>(v, v.yzx, v.zxy); }
@must_use fn tint(v: vec3f) -> vec4<f32> {
  if (v.x > 0.5) { return vec4<f32>(v, 1.0); }
  return vec4<f32>(turn(v) * v, 0.0);
}
fn store(i: u32, v: vec4f) {
  buf[i] = v;
}
fn unused() -> f32 { return leaf(1.0); }
@compute @workgroup_size(8)
fn cs_main(@builtin(global_invocation_id) id: vec3u) {
  let h = trace(vec3f(id));
  store(id.x, tint(h.at) + f32(h.n));
}
@compute @workgroup_size(8) fn cs_other() { store(0u, vec4f()); }
`

await test('the summaries show the binary size in KiB, and n/a where the driver gives none', async () => {
  const pass = await inspectEnginePass('marchRefl', { inspectWgsl: fakeInspector([]) })
  for (const p of pass.pipelines) p.primary.binarySizeBytes = 191488
  pass.pipelines[1].primary.binarySizeBytes = null
  const rows = formatReport(pass).split('\n').slice(1)
  assert.match(rows[0], /regs=33 +lmem=0B +instr=~4 \(est\) +bin=187\.0KiB +occ<=100%/)
  assert.match(rows[1], / bin=n\/a /)
  const one = await inspectEnginePass('marchRefl', { pipeline: 'march-refl-denoise', inspectWgsl: fakeInspector([]) })
  one.primary.binarySizeBytes = 4096
  assert.match(formatReport(one), /binarySize=4096B \(4\.0KiB\) {2}subgroup/)
  one.primary.binarySizeBytes = null
  assert.match(formatReport(one), /binarySize=n\/a {2}subgroup/)
})

await test('parseWgslFunctions reads names, return types, bodies and calls, and nothing in comments', () => {
  const functions = parseWgslFunctions(ABLATE_WGSL)
  assert.deepEqual(functions.map((f) => [f.name, f.returns, f.lines, f.calls]), [
    ['leaf', 'f32', 1, []], ['trace', 'Hit', 4, ['leaf']], ['turn', 'mat3x3<f32>', 1, []], ['tint', 'vec4<f32>', 2, ['turn']], ['store', null, 1, []],
    ['unused', 'f32', 1, ['leaf']], ['cs_main', null, 2, ['trace', 'store', 'tint']], ['cs_other', null, 1, ['store']],
  ])
  assert.deepEqual([...reachableFunctions(functions, 'cs_main')].sort(), ['cs_main', 'leaf', 'store', 'tint', 'trace', 'turn'])
  assert.deepEqual([...reachableFunctions(functions, 'cs_other')].sort(), ['cs_other', 'store'])
  assert.deepEqual([...reachableFunctions(parseWgslFunctions('fn a() { b(); }\nfn b() { a(); }'), 'a')].sort(), ['a', 'b'], 'a cycle ends')
  assert.equal(parseWgslFunctions('@fragment fn fs() -> @location(0) @interpolate(flat, either) u32 { return 1u; }')[0].returns, 'u32')
  const returns = (type) => parseWgslFunctions(`@fragment fn fs(@location(u32(1)) a: f32) -> ${type} { return x; }`)[0].returns
  assert.equal(returns('@location(u32(0)) vec4f'), 'vec4f')
  assert.equal(returns('@location(max(0, (1 + 2))) @interpolate(flat) @invariant vec2<u32>'), 'vec2<u32>')
  assert.equal(returns('@builtin ( position )\n  vec4<f32>'), 'vec4<f32>')
  assert.throws(() => parseWgslFunctions('fn broken() { if (true) {'), usage(/'broken' has no end/))
})

await test(`a stub returns a zero of any type, or does nothing${hasNaga ? ', and naga compiles each' : ''}`, () => inTempDir((dir) => {
  const functions = parseWgslFunctions(ABLATE_WGSL)
  const stub = (name) => stubWgslFunction(ABLATE_WGSL, functions.find((f) => f.name === name))
  assert.ok(stub('leaf').includes('fn leaf(x: f32) -> f32 { var _ablate_r: f32; return _ablate_r; }\nfn trace('))
  assert.ok(stub('trace').includes(') -> Hit { var _ablate_r: Hit; return _ablate_r; }\nfn turn('))
  const taken = 'struct _ablate_r2 { v: f32 }\nfn f(_ablate_r: f32) -> _ablate_r2 { return _ablate_r2(_ablate_r); }\n@compute @workgroup_size(1) fn cs_main() { _ = f(1.0).v; }'
  const free = stubWgslFunction(taken, parseWgslFunctions(taken)[0])
  assert.ok(free.includes('{ var _ablate_r3: _ablate_r2; return _ablate_r3; }'), free)
  if (hasNaga) nagaCompile({ label: 'taken', wgsl: free, overrides: {}, entryPoint: 'cs_main' }, dir)
  assert.ok(stub('store').includes('fn store(i: u32, v: vec4f) {}\nfn unused('))
  if (!hasNaga) return
  for (const name of ['leaf', 'trace', 'turn', 'tint', 'store']) nagaCompile({ label: name, wgsl: stub(name), overrides: {}, entryPoint: 'cs_main' }, dir)
}))

await test(`stubWgslFunctions stubs multiple bodies in descending offset order without shifting${hasNaga ? ', and naga compiles the result' : ''}`, () => inTempDir((dir) => {
  const functions = parseWgslFunctions(ABLATE_WGSL)
  const byName = new Map(functions.map((f) => [f.name, f]))
  const leaf = byName.get('leaf'), trace = byName.get('trace'), turn = byName.get('turn'), store = byName.get('store')
  assert.ok(leaf.bodyStart < trace.bodyStart && trace.bodyStart < turn.bodyStart && turn.bodyStart < store.bodyStart)

  // Forward, reverse, and duplicated descriptor orders must produce identical WGSL with zero offset corruption.
  const fwd = stubWgslFunctions(ABLATE_WGSL, [leaf, trace])
  const rev = stubWgslFunctions(ABLATE_WGSL, [trace, leaf])
  const dup = stubWgslFunctions(ABLATE_WGSL, [trace, leaf, trace])
  assert.equal(rev, fwd)
  assert.equal(dup, fwd)
  assert.ok(fwd.includes('fn leaf(x: f32) -> f32 { var _ablate_r: f32; return _ablate_r; }\nfn trace('))
  assert.ok(fwd.includes(') -> Hit { var _ablate_r: Hit; return _ablate_r; }\nfn turn('))
  assert.ok(fwd.includes('fn turn(v: vec3f) -> mat3x3<f32> { return mat3x3<f32>(v, v.yzx, v.zxy); }'), 'unselected functions stay intact')

  const triple = stubWgslFunctions(ABLATE_WGSL, [store, leaf, turn])
  assert.ok(triple.includes('fn leaf(x: f32) -> f32 { var _ablate_r: f32; return _ablate_r; }'))
  assert.ok(triple.includes('fn turn(v: vec3f) -> mat3x3<f32> { var _ablate_r: mat3x3<f32>; return _ablate_r; }'))
  assert.ok(triple.includes('fn store(i: u32, v: vec4f) {}\nfn unused('))
  assert.ok(triple.includes('h.at = p * leaf(p.x);'), 'trace body stays intact')

  // Defense in depth: overlapping body spans throw exitCode 2.
  assert.throws(
    () => stubWgslFunctions(ABLATE_WGSL, [
      { name: 'outer', returns: null, bodyStart: 10, bodyEnd: 40 },
      { name: 'inner', returns: null, bodyStart: 20, bodyEnd: 30 },
    ]),
    usage(/overlapping WGSL function bodies/),
  )

  if (hasNaga) {
    nagaCompile({ label: 'leaf+trace', wgsl: fwd, overrides: {}, entryPoint: 'cs_main' }, dir)
    nagaCompile({ label: 'store+leaf+turn', wgsl: triple, overrides: {}, entryPoint: 'cs_main' }, dir)
  }
}))

await test('ablateFunctions supports +-joined multi-function groups, reverse order, deduplication, validation and rendering', () => inTempDir(async (dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, ABLATE_WGSL)
  const seen = []
  // Models overlapping register peaks: stubbing leaf or turn alone stays at 72 regs, stubbing both drops to 64 regs / 0B lmem.
  const sizesBySet = {
    '': [72, 64, 10240],
    leaf: [72, 64, 9216],
    turn: [72, 64, 9600],
    'leaf+turn': [64, 0, 8400],
    'leaf+trace': [68, 32, 7800],
  }
  const multiInspector = async (src, o) => {
    seen.push({ ...o, wgsl: src })
    const stubbed = parseWgslFunctions(src)
      .filter((f) => /_ablate_r/.test(src.slice(f.bodyStart, f.bodyEnd)) || (f.name === 'store' && f.lines === 0))
      .map((f) => f.name)
      .sort()
    const key = stubbed.join('+')
    if (stubbed.includes('tint')) throw new Error('naga failed:\n  error: no tint in group')
    const hit = sizesBySet[key]
    assert.ok(hit, `unexpected stubbed set '${key}'`)
    const [registers, localMemoryBytes, binarySizeBytes] = hit
    const primary = { registers, localMemoryBytes, binarySizeBytes }
    return { device: 'fake', vendorId: 0x10de, driver: 'test', stage: 'compute', entryPoint: o.entryPoint, primary, executables: [primary], timingMs: { nagaMs: 1, vulkanMs: 2, totalMs: 3 } }
  }

  // Includes single fn, reverse-offset group (trace+leaf), duplicate-member group (leaf+turn+leaf),
  // duplicate group set in flipped order (turn+leaf), self-duplicate (leaf+leaf), and a failing group (leaf+tint).
  const report = await ablateFunctions({
    wgsl,
    entryPoint: 'cs_main',
    functions: ['leaf', 'turn', 'leaf+turn+leaf', 'turn+leaf', 'trace+leaf', 'leaf+leaf', 'leaf+tint'],
    jobs: 3,
    inspectWgsl: multiInspector,
  })
  assert.equal(report.mode, 'ablate-fns')
  assert.equal(seen.length, 6, 'base + 5 unique variants (turn+leaf and leaf+leaf deduplicated)')
  assert.deepEqual(
    report.functions.map((f) => f.name),
    ['leaf+turn', 'trace+leaf', 'leaf', 'turn', 'leaf+tint'],
    'ranked by dLmem, then dRegs, then dBin, with errors last',
  )

  // Group entries include members[] and summed line counts; single entries omit members for backwards compatibility.
  const byRow = Object.fromEntries(report.functions.map((f) => [f.name, f]))
  assert.deepEqual(byRow['leaf+turn'], {
    name: 'leaf+turn',
    members: ['leaf', 'turn'],
    lines: 2,
    registers: 64,
    localMemoryBytes: 0,
    binarySizeBytes: 8400,
    delta: { registers: -8, localMemoryBytes: -64, binarySizeBytes: -1840, binarySizeKB: -1.8 },
  })
  assert.deepEqual(byRow['trace+leaf'], {
    name: 'trace+leaf',
    members: ['trace', 'leaf'],
    lines: 5,
    registers: 68,
    localMemoryBytes: 32,
    binarySizeBytes: 7800,
    delta: { registers: -4, localMemoryBytes: -32, binarySizeBytes: -2440, binarySizeKB: -2.38 },
  })
  assert.equal('members' in byRow.leaf, false, 'single-function JSON row stays backwards-compatible')
  assert.equal('members' in byRow.turn, false, 'single-function JSON row stays backwards-compatible')
  assert.deepEqual(byRow['leaf+tint'], {
    name: 'leaf+tint',
    members: ['leaf', 'tint'],
    lines: 3,
    registers: null,
    localMemoryBytes: null,
    binarySizeBytes: null,
    delta: null,
    error: 'naga failed:\n  error: no tint in group',
  })

  // Table rendering shows group names, summed lines, deltas, and errors cleanly.
  const text = formatReport(report)
  assert.match(text, /5 variants \(single functions and \+ groups\), each stubbed in turn/)
  assert.match(text, /Top spill \/ VGPR movers\n.*dLmem.*\n +leaf\+turn +2 +-64B +-8 +-1\.8KiB\n +trace\+leaf +5 +-32B +-4 +-2\.4KiB/)
  assert.match(text, /Top binary size movers\n.*\n +trace\+leaf +5 +-32B +-4 +-2\.4KiB\n +leaf\+turn/)
  assert.match(text, /Did not compile \(1\):\n +leaf\+tint: naga failed: error: no tint in group/)

  // Validation rejects empty segments, unknown members, entry point, and unreachable members before compiling anything.
  const none = { wgsl, entryPoint: 'cs_main', inspectWgsl: () => assert.fail('nothing may be compiled') }
  for (const [badFns, pattern] of [
    [['leaf+'], /Invalid function name '' \(in 'leaf\+'\)/],
    [['+leaf'], /Invalid function name '' \(in '\+leaf'\)/],
    [['leaf++turn'], /Invalid function name '' \(in 'leaf\+\+turn'\)/],
    [['leaf+1bad'], /Invalid function name '1bad' \(in 'leaf\+1bad'\)/],
    [['leaf+ghost'], /has no function 'ghost'\. 'cs_main' reaches: leaf, store, tint, trace, turn/],
    [['leaf+cs_main'], /--ablate-fns cannot stub 'cs_main': it is the entry point/],
    [['cs_main+leaf'], /--ablate-fns cannot stub 'cs_main': it is the entry point/],
    [['leaf+unused'], /Entry point 'cs_main' does not call 'unused'/],
  ]) {
    await assert.rejects(ablateFunctions({ ...none, functions: badFns }), usage(pattern))
  }
}))

/** Answers with sizes by which function is stubbed; `tint` does not compile. */
function ablationInspector(seen = []) {
  const sizes = { '': [80, 64, 10240], leaf: [80, 64, 9216], trace: [72, 0, 9000], turn: [64, 64, 10240], store: [80, 64, 1024] }
  return async (wgsl, o) => {
    seen.push({ ...o, wgsl })
    const stubbed = parseWgslFunctions(wgsl).filter((f) => /_ablate_r/.test(wgsl.slice(f.bodyStart, f.bodyEnd)) || (f.name === 'store' && f.lines === 0))
    assert.ok(stubbed.length <= 1, 'one function at a time')
    const name = stubbed[0]?.name ?? ''
    if (name === 'tint') throw new Error('naga failed:\n  error: no tint')
    const [registers, localMemoryBytes, binarySizeBytes] = sizes[name]
    const primary = { registers, localMemoryBytes, binarySizeBytes }
    return { device: 'fake', vendorId: 0x10de, driver: 'test', stage: 'compute', entryPoint: o.entryPoint, primary, executables: [primary], timingMs: { nagaMs: 1, vulkanMs: 2, totalMs: 3 } }
  }
}

await test('ablateFunctions ranks what the entry point reaches, and goes on past a variant that does not compile', () => inTempDir(async (dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, ABLATE_WGSL)
  const seen = []
  const report = await ablateFunctions({ wgsl, entryPoint: 'cs_main', overrides: { GAIN: 5 }, jobs: 3, inspectWgsl: ablationInspector(seen) })
  assert.equal(report.mode, 'ablate-fns')
  assert.deepEqual(report.base, { registers: 80, localMemoryBytes: 64, binarySizeBytes: 10240, binarySizeKB: 10 })
  assert.deepEqual(report.functions.map((f) => f.name), ['trace', 'turn', 'store', 'leaf', 'tint'], 'local memory, then registers, then size; errors last')
  assert.deepEqual(report.functions[0], {
    name: 'trace', lines: 4, registers: 72, localMemoryBytes: 0, binarySizeBytes: 9000,
    delta: { registers: -8, localMemoryBytes: -64, binarySizeBytes: -1240, binarySizeKB: -1.21 },
  })
  assert.deepEqual([report.functions[4].delta, report.functions[4].error], [null, 'naga failed:\n  error: no tint'])
  assert.deepEqual([report.jobs, report.timingMs.totalMs, seen.length], [3, 15, 6])
  assert.ok(seen.every((s) => s.entryPoint === 'cs_main' && s.wgsl.includes('const GAIN: f32 = 5.0;')))

  const text = formatReport(report)
  assert.match(text, /base: regs=80 {2}lmem=64B {2}bin=10\.0KiB/)
  assert.match(text, /Top spill \/ VGPR movers\n.*dLmem.*\n +trace +4 +-64B +-8 +-1\.2KiB\n +turn/)
  assert.match(text, /Top binary size movers\n.*\n +store +1 +0B +0 +-9\.0KiB\n +trace/)
  assert.match(text, /Did not compile \(1\):\n +tint: naga failed: error: no tint/)

  const common = { wgsl, entryPoint: 'cs_main', inspectWgsl: ablationInspector() }
  assert.deepEqual((await ablateFunctions({ ...common, minLines: 2 })).functions.map((f) => f.name), ['trace', 'tint'])
  assert.deepEqual((await ablateFunctions({ ...common, functions: ['leaf', 'turn', 'leaf'] })).functions.map((f) => f.name), ['turn', 'leaf'])
  await assert.rejects(ablateFunctions({ ...common, inspectWgsl: async () => { throw new Error('no base') } }), /no base/)

  const none = { ...common, inspectWgsl: () => assert.fail('nothing may be compiled') }
  await assert.rejects(ablateFunctions({ ...none, functions: ['leaf', 'ghost'] }), usage(/has no function 'ghost'\. 'cs_main' reaches: leaf, store, tint, trace, turn/))
  await assert.rejects(ablateFunctions({ ...none, functions: ['cs_main'] }), usage(/it is the entry point/))
  await assert.rejects(ablateFunctions({ ...none, functions: ['unused'] }), usage(/does not call 'unused'/))
  await assert.rejects(ablateFunctions({ ...none, minLines: 99 }), usage(/calls no function of 99 or more lines/))
  await assert.rejects(ablateFunctions({ ...none, entryPoint: undefined }), usage(/2 entry points \(cs_main, cs_other\).*--entry/))
  await assert.rejects(ablateFunctions({ pass: 'marchRefl', inspectWgsl: none.inspectWgsl }), usage(/needs one pipeline, and \d+ match: march-refl-classify/))
  await assert.rejects(ablateFunctions({ pass: 'all' }), usage(/--pass all/))
}))

await test('--dump-wgsl saves the WGSL that would be compiled, and a manifest, with no compiler and no GPU', () => inTempDir(async (dir) => {
  const wgsl = join(dir, 'my shader.wgsl')
  writeFileSync(wgsl, ABLATE_WGSL)
  const vulkan = fakeVulkan(dir)
  const out = join(dir, 'new', 'dump'), saved = join(dir, 'm.json')
  const res = runCli(dir, ['--wgsl', wgsl, '--entry', 'cs_main', '--const', 'GAIN=7', '--replace', 'sin(=cos(', '--dump-wgsl', out, '--out', saved, '--json'])
  assert.equal(res.status, 0, res.stderr)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  assert.deepEqual([JSON.parse(res.stdout), JSON.parse(readFileSync(saved, 'utf8'))], [manifest, manifest])
  const text = readFileSync(join(out, 'my-shader.wgsl'), 'utf8')
  assert.match(text, /const GAIN: f32 = 7\.0;[\s\S]*return cos\(x\)/)
  assert.deepEqual(manifest.pipelines, [{
    label: wgsl, stage: 'compute', entryPoint: 'cs_main', overrides: { GAIN: 7 }, file: 'my-shader.wgsl', lines: ABLATE_WGSL.split('\n').length - 1, bytes: Buffer.byteLength(text),
  }])
  assert.match(runCli(dir, ['--wgsl', wgsl, `--dump-wgsl=${out}`]).stdout, /^WGSL of 1 pipeline in .*dump[\s\S]*my-shader\.wgsl +\?:\? /)
  assert.equal(vulkan.asked(), false)

  const refl = await dumpWgsl(join(dir, 'refl'), { pass: 'marchRefl', overrides: {} })
  const specs = await extractEnginePassShaders('marchRefl')
  assert.deepEqual(refl.pipelines.map((p) => [p.label, p.stage, p.entryPoint, p.overrides]), specs.map((s) => [s.label, s.stage, s.entryPoint, s.overrides]))
  assert.equal(readFileSync(join(dir, 'refl', 'march-refl-trace-night.wgsl'), 'utf8'), materializeOverrides(specs[3].wgsl, specs[3].overrides))
  const alike = await dumpWgsl(join(dir, 'alike'), { specs: ['a b', 'a/b', 'A-B'].map((label) => ({ label, wgsl: ABLATE_WGSL, entryPoint: 'cs_main' })) })
  assert.deepEqual(alike.pipelines.map((p) => p.file), ['a-b.wgsl', 'a-b-2.wgsl', 'A-B-3.wgsl'])
}))

await test('dumpWgsl protects its own source files, also through links and before the files are there', () => inTempDir(async (dir) => {
  const saved = (name, text) => { const path = join(dir, name); writeFileSync(path, text); return path }
  // Called as a library, with no `inputs`: the target itself says what is read.
  const wgsl = saved('foo.wgsl', ABLATE_WGSL)
  const vxshader = saved('blur.wgsl', readFileSync(join(ENGINE_ROOT, 'shader', 'examples', 'blur.vxshader'), 'utf8'))
  const frame = JSON.stringify({ passes: [{ label: 'p', pipelines: [{ label: 'cap', stage: 'compute', entryPoint: 'cs_main', code: ABLATE_WGSL }] }] })
  const fromFrame = saved('cap.wgsl', frame)
  const refused = usage(/would overwrite an input file/)
  await assert.rejects(dumpWgsl(dir, { wgsl, overrides: { GAIN: 2 } }), refused)
  await assert.rejects(dumpWgsl(dir, { vxshader }), refused)
  await assert.rejects(dumpWgsl(dir, { fromFrame }), refused)
  const kept = saved('manifest.json', 'mine')
  await assert.rejects(dumpWgsl(dir, { specs: [{ label: 'x', wgsl: ABLATE_WGSL, entryPoint: 'cs_main' }], inputs: [kept] }), refused)
  assert.deepEqual([wgsl, fromFrame, kept].map((f) => readFileSync(f, 'utf8')), [ABLATE_WGSL, frame, 'mine'])

  const real = join(dir, 'real'), link = join(dir, 'link')
  mkdirSync(real)
  symlinkSync(real, link)
  const specs = [{ label: 'a b', wgsl: ABLATE_WGSL, entryPoint: 'cs_main' }]
  const both = usage(/would both write/)
  await assert.rejects(dumpWgsl(link, { specs, out: join(real, 'a-b.wgsl') }), both)
  await assert.rejects(dumpWgsl(real, { specs, out: join(link, 'manifest.json') }), both)
  await assert.rejects(dumpWgsl(join(link, 'new', 'deep'), { specs, out: join(real, 'new', 'deep', 'a-b.wgsl') }), both)
  // --out is a link to a file that the dump is about to make, or one of two links that go round.
  symlinkSync(join('real', 'a-b.wgsl'), join(dir, 'late.json'))
  await assert.rejects(dumpWgsl(real, { specs, out: join(dir, 'late.json') }), both)
  // `..` after a link leaves the folder the link leads to: turn/../a-b.wgsl is real/a-b.wgsl, not a-b.wgsl beside `turn`.
  const turned = join(dir, 'turned')
  mkdirSync(join(turned, 'real', 'sub'), { recursive: true })
  symlinkSync(join('real', 'sub'), join(turned, 'turn'))
  symlinkSync('turn/../a-b.wgsl', join(turned, 'out.json'))
  symlinkSync(`${turned}/turn/.././a-b.wgsl`, join(turned, 'out-abs.json'))
  symlinkSync('out.json', join(turned, 'out-twice.json'))
  for (const name of ['out.json', 'out-abs.json', 'out-twice.json']) {
    await assert.rejects(dumpWgsl(join(turned, 'real'), { specs, out: join(turned, name) }), both, name)
  }
  assert.deepEqual(readdirSync(join(turned, 'real')), ['sub'])
  // The file that only looks like the target is free.
  await dumpWgsl(turned, { specs, out: join(turned, 'out.json') })
  writeFileSync(join(turned, 'out.json'), 'json')
  assert.deepEqual([readFileSync(join(turned, 'real', 'a-b.wgsl'), 'utf8'), readFileSync(join(turned, 'a-b.wgsl'), 'utf8') === 'json'], ['json', false])
  symlinkSync(join(dir, 'round-2'), join(dir, 'round-1'))
  symlinkSync(join(dir, 'round-1'), join(dir, 'round-2'))
  await assert.rejects(dumpWgsl(real, { specs, out: join(dir, 'round-1') }), /ELOOP/)
  assert.deepEqual(readdirSync(real), [], 'refused before any write')
  assert.equal((await dumpWgsl(link, { specs, out: join(real, 'manifest-2.json') })).pipelines.length, 1)
  assert.ok(existsSync(join(real, 'a-b.wgsl')))

  const res = runCli(dir, ['--wgsl', wgsl, '--dump-wgsl', join(link, 'cli'), '--out', join(real, 'cli', 'foo.wgsl')])
  assert.equal(res.status, 2, res.stderr)
  assert.match(res.stderr, /would both write/)
}))

await test('--dump-wgsl refuses a bad folder and never writes over an input', () => inTempDir((dir) => {
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, ABLATE_WGSL)
  const target = ['--wgsl', wgsl]
  for (const [args, pattern] of [
    [[...target, '--dump-wgsl'], /Missing folder path/], [[...target, '--dump-wgsl', '--json'], /Missing folder path/], [[...target, '--dump-wgsl='], /Missing folder path/],
    [[...target, '--dump-wgsl', wgsl], /is not a directory/], [[...target, '--dump-wgsl', join(wgsl, 'x')], /Cannot create/],
    [[...target, '--dump-wgsl', dir], /would overwrite an input file/],
    [[...target, '--dump-wgsl', join(dir, 'd'), '--out', join(dir, 'd', 'manifest.json')], /would both write/],
    [[...target, '--dump-wgsl', join(dir, 'd'), '--const', 'NOPE=1'], /Undeclared WGSL override/],
    [['--dump-wgsl', dir], /--dump-wgsl needs one of/], [['--list-devices', '--dump-wgsl', dir], /--dump-wgsl needs one of/], [['--spv', wgsl, '--dump-wgsl', dir], /--dump-wgsl needs one of/],
    [[...target, '--dump-wgsl', dir, '--ablate-fns'], /compiles nothing/], [[...target, '--dump-wgsl', dir, '--jobs', '2'], /compiles nothing/],
  ]) {
    const res = runCli(dir, args)
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.status} ${res.stderr}`)
    assert.match(res.stderr, pattern)
  }
  assert.equal(readFileSync(wgsl, 'utf8'), ABLATE_WGSL)
  assert.equal(existsSync(join(dir, 'd')), false)
}))

await test('--ablate-fns, --min-lines and --jobs are parsed with exit code 2 for what they cannot take', () => inTempDir((dir) => {
  assert.deepEqual([parseCli(['--ablate-fns']).functions, parseCli(['--ablate-fns', '--json']).json], [[], true])
  assert.deepEqual(parseCli(['--ablate-fns', 'a, b', '--jobs=4']).functions, ['a', 'b'])
  assert.deepEqual(parseCli(['--ablate-fns', 'a, b+c, d + e + d']).functions, ['a', 'b+c', 'd+e'])
  assert.deepEqual(parseAblateEntry('fnA + fnB + fnA'), { name: 'fnA+fnB', members: ['fnA', 'fnB'] })
  assert.deepEqual([parseCli(['--ablate-fns=a']).functions, parseCli(['--jobs', '16']).jobs, parseCli(['--min-lines', '5']).minLines], [['a'], 16, 5])
  for (const bad of ['0', '17', '-1', '1.5', 'x', '', undefined]) assert.throws(() => parseCli(['--jobs', ...(bad === undefined ? [] : [bad])]), usage(/Invalid --jobs/))
  assert.equal(parseJobs(1), 1)
  for (const bad of ['a,,b', '1a', '', 'fnA+', '+fnA', 'fnA++fnB', '+', 'fnA+1b', 'fnA,fnB+']) {
    assert.throws(() => parseCli([`--ablate-fns=${bad}`]), usage(/Invalid function name/))
  }
  assert.throws(() => parseCli(['--min-lines', '0']), usage(/Invalid --min-lines/))
  const wgsl = join(dir, 'a.wgsl')
  writeFileSync(wgsl, ABLATE_WGSL)
  const vulkan = fakeVulkan(dir)
  const naga = fakeNaga(dir)
  for (const [args, pattern] of [
    [['--spv', wgsl, '--ablate-fns'], /--ablate-fns needs one of/], [['--diff', wgsl, wgsl, '--ablate-fns'], /--ablate-fns needs one of/],
    [['--wgsl', wgsl, '--entry', 'cs_main', '--ablate-fns', 'ghost'], /has no function 'ghost'/], [['--pass', 'all', '--ablate-fns'], /cannot be combined with --pass all/],
    [['--pass', 'marchShadeTiled', '--pipeline', 'day', '--ablate-fns'], /needs one pipeline, and 6 match/],
    [['--wgsl', wgsl, '--min-lines', '3'], /--min-lines needs --ablate-fns/], [['--wgsl', wgsl, '--ablate-fns', '--analyze-ir'], /statistics only/],
    [['--list-devices', '--jobs', '2'], /--jobs cannot be combined/], [['--diff', wgsl, wgsl, '--jobs', '2'], /--jobs cannot be combined/],
  ]) {
    const res = runCli(dir, args, { naga })
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.status} ${res.stderr}`)
    assert.match(res.stderr, pattern)
  }
  assert.equal(vulkan.asked(), false)
  const ran = runCli(dir, ['--wgsl', wgsl, '--entry', 'cs_main', '--ablate-fns', 'leaf,trace,trace+leaf', '--jobs', '2', '--json'], { naga })
  assert.equal(ran.status, 0, ran.stderr)
  const parsedRan = JSON.parse(ran.stdout)
  assert.deepEqual(parsedRan.functions.map((f) => f.delta.binarySizeBytes), [0, 0, 0])
  const groupRow = parsedRan.functions.find((f) => f.name === 'trace+leaf')
  assert.deepEqual(groupRow.members, ['trace', 'leaf'])
  assert.equal(groupRow.lines, 5)
  assert.equal('members' in parsedRan.functions.find((f) => f.name === 'leaf'), false)
}))

await test('marchShadeTiled gives the six buckets by day and by night, with the constants of pipelines.ts', async () => {
  const { shadeVariant, tiledShadeDesc } = await import('../page/march/pipelines.ts')
  const { SHADE_TILE_BUCKET_NAMES } = await import('../page/march-shade/tile-lists.ts')
  const { MarchState } = await import('../page/march/state.ts')
  assert.deepEqual([[...ON_DEMAND_ENGINE_PASSES], enginePassName('march-shade-tiled'), ENGINE_PASSES.includes('marchShadeTiled')], [['marchShadeTiled'], 'marchShadeTiled', false])

  const st = Object.assign(new MarchState(), {
    format: 'rgba16float', hasCompute: true, inlineRefl: true, maps: true, canGroundTrails: true, autotileOn: true, brickSurfaceEnabled: true,
    groundTrailsEnabled: true, foliageShadeEnabled: true, upperWindowEnabled: true, layeredAsphaltEnabled: true,
  })
  const lit = { mirrors: true, useGtao: true, useGi: true, useSplitRefl: true }
  const variants = { day: shadeVariant(st, lit), night: shadeVariant(st, { ...lit, night: true, occ: true, useCluster: true, useRestir: true }) }
  const expected = Object.entries(variants).flatMap(([time, variant]) => SHADE_TILE_BUCKET_NAMES.map((bucket, i) => [`marchShadeTiled:${time}:${bucket}`, tiledShadeDesc(st, null, variant, i)]))
  assert.equal(expected.length, 12)

  const specs = await extractEnginePassShaders('march-shade-tiled')
  assert.deepEqual(specs.map((s) => [s.label, s.stage, s.entryPoint, s.overrides]), expected.map(([label, d]) => [label, 'fragment', 'fs', d.fragment.constants]))
  const vertex = await extractEnginePassShaders('marchShadeTiled', { entryPoint: 'vsTile' })
  assert.deepEqual(vertex.map((s) => [s.label, s.stage, s.entryPoint, s.overrides]), expected.map(([label, d]) => [`${label}:vsTile`, 'vertex', 'vsTile', d.vertex.constants]))
  const [monolith] = await extractEnginePassShaders('marchShade', { pipeline: 'day' })
  for (const s of [...specs, ...vertex]) {
    assert.equal(s.wgsl === monolith.wgsl, true, 'the module of the whole-screen pipelines')
    materializeOverrides(s.wgsl, s.overrides)
  }

  const labels = async (pipeline) => (await extractEnginePassShaders('marchShadeTiled', { pipeline })).map((s) => s.label.replace('marchShadeTiled:', ''))
  assert.equal((await labels('day')).length, 6)
  assert.deepEqual(await labels('wall'), ['day:wall', 'night:wall'])
  assert.deepEqual([await labels('night:surveyed'), await labels('marchShadeTiled:day:sky')], [['night:surveyed'], ['day:sky']])
  assert.equal((await extractEnginePassShaders('marchShadeTiled', { pipeline: 'day:sky', overrides: { FOGGY: 1 } }))[0].overrides.FOGGY, 1)
  await assert.rejects(extractEnginePassShaders('marchShadeTiled', { pipeline: 'glass' }), usage(/Valid: day, night, fallback, sky, ground, wall, soft, surveyed/))
  await assert.rejects(extractEnginePassShaders('marchShadeTiled', { entryPoint: 'vs' }), usage(/Valid entries: fs, vsTile/))
})

await test('mapPool keeps the order, never runs more than it may, and throws the first failure once the rest are done', async () => {
  let running = 0, most = 0
  const wait = (ms) => new Promise((done) => { setTimeout(done, ms) })
  const work = async (n) => { most = Math.max(most, ++running); await wait(n); running--; return n * 2 }
  assert.deepEqual(await mapPool([12, 1, 8, 2, 5], 3, work), [24, 2, 16, 4, 10])
  assert.equal(most, 3)
  most = 0
  assert.deepEqual(await mapPool([3, 1], 1, work), [6, 2])
  assert.equal(most, 1)
  assert.deepEqual(await mapPool([], 4, work), [])
  const started = []
  await assert.rejects(mapPool([0, 1, 2, 3, 4], 2, async (n) => { started.push(n); await wait(n ? 1 : 10); throw new Error(`failed ${n}`) }), /failed 0/)
  assert.deepEqual(started, [0, 1], 'nothing new starts after a failure')
})

await test('compiles that run side by side keep to their own files, and give what one at a time gives', () => inTempDir(async (dir) => {
  const nagaPath = fakeTool(join(dir, 'tools', 'slow-naga'), `
    if (argv[0] === '--version') { console.log('99.0.0'); process.exit(0) }
    const [from, to] = argv.slice(-2)
    const wgsl = fs.readFileSync(from, 'utf8')
    if (wgsl.includes('BROKEN')) { console.error('broken'); process.exit(1) }
    setTimeout(() => { fs.writeFileSync(to, fs.readFileSync(from, 'utf8')); console.error(from) }, 60)
  `)
  // Reads the constant out of what the compiler left in the same folder.
  const binaryPath = fakeTool(join(dir, 'tools', 'vk'), `
    const steps = Number(/STEPS: u32 = (\\d+)u/.exec(fs.readFileSync(argv[argv.indexOf('--spv') + 1], 'utf8'))[1])
    console.log(JSON.stringify({ device: 'fake', vendorId: 0x10de, driver: 'test', stage: 'compute', entryPoint: 'cs_main', executables: [{ name: 'CS', subgroupSize: 32, statistics: { 'Register Count': steps, 'Binary Size': 256 } }] }))
  `)
  const opts = { nagaPath, binaryPath, entryPoint: 'cs_main', isFile: false }
  const variants = Array.from({ length: 8 }, (_, i) => ({ name: `v${i}`, constants: { STEPS: 10 + i } }))
  const strip = (report) => report.variants.map((v) => [v.name, v.registers, v.deltas?.registers ?? null])
  const many = await inspectMatrix({ wgsl: TINT_WGSL }, variants, { ...opts, jobs: 8 })
  assert.deepEqual(many.variants.map((v) => v.registers), [10, 11, 12, 13, 14, 15, 16, 17])
  const folders = many.variants.map((v) => dirname(v.compilerDiagnostics))
  assert.equal(new Set(folders).size, 8, 'a folder for each')
  assert.ok(folders.every((f) => !existsSync(f)), 'and none is left')
  assert.deepEqual(strip(await inspectMatrix({ wgsl: TINT_WGSL }, variants, { ...opts, jobs: 1 })), strip(many))

  const drop = ({ timingMs: _t, compilerDiagnostics: _d, ...r }) => r
  assert.deepEqual(drop(await inspectWgslAsync(TINT_WGSL, opts)), drop(inspectWgsl(TINT_WGSL, opts)))
  for (const bad of [{ wgsl: `${TINT_WGSL}// BROKEN`, more: {}, pattern: /compilation failed for <inline-wgsl> \(exit 1\):\nbroken/ }, { wgsl: TINT_WGSL, more: { binaryPath: join(dir, 'gone') }, pattern: /Failed to execute vk-shader-isa at .*ENOENT/ }]) {
    assert.throws(() => inspectWgsl(bad.wgsl, { ...opts, ...bad.more }), bad.pattern)
    await assert.rejects(inspectWgslAsync(bad.wgsl, { ...opts, ...bad.more }), bad.pattern)
  }
  const slow = fakeTool(join(dir, 'tools', 'stuck'), 'setTimeout(() => {}, 20000)')
  await assert.rejects(inspectWgslAsync(TINT_WGSL, { ...opts, binaryPath: slow, timeoutMs: 300 }), /Failed to execute vk-shader-isa at .*(timed out|ETIMEDOUT)/)
}))

await test('a tool that cannot be started at all leaves no temporary folder behind', () => inTempDir(async (dir) => {
  const nagaPath = fakeNaga(dir)
  const binaryPath = fakeVulkan(dir).path
  const temp = join(dir, 'temp')
  mkdirSync(temp)
  const before = process.env.TMPDIR
  process.env.TMPDIR = temp
  try {
    const opts = { nagaPath, binaryPath, entryPoint: 'cs_main', isFile: false }
    await inspectWgslAsync(TINT_WGSL, opts)
    for (const [more, pattern] of [
      [{ timeoutMs: -1 }, /timeout/], // Node refuses the call.
      [{ device: 'x'.repeat(1 << 20) }, /Failed to execute vk-shader-isa at .*E2BIG/], // The system refuses the arguments.
      [{ nagaPath: join(dir, 'gone') }, /Failed to run naga/],
    ]) {
      assert.throws(() => inspectWgsl(TINT_WGSL, { ...opts, ...more }), pattern)
      assert.deepEqual(readdirSync(temp), [], 'blocking')
      await assert.rejects(inspectWgslAsync(TINT_WGSL, { ...opts, ...more }), pattern)
      assert.deepEqual(readdirSync(temp), [], 'side by side')
    }
    await assert.rejects(inspectMatrix({ wgsl: TINT_WGSL }, [{ name: 'a' }, { name: 'b', constants: { FAST: 1 } }, { name: 'c' }], { ...opts, timeoutMs: -1, jobs: 3 }), /timeout/)
    assert.deepEqual(readdirSync(temp), [])
  } finally {
    if (before === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = before
  }
}))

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

// #2855: a spill here costs every reflective or every output pixel, and small edits bring one back without a word.
await test('live GPU: no marchRefl or taa pipeline spills to local memory on NVIDIA', async () => {
  if (!hasHw || !listDevices({ binaryPath: nativeBin }).devices[0]?.name?.includes('NVIDIA')) return 'skip'
  for (const pass of ['marchRefl', 'taa']) {
    const { pipelines } = await inspectEnginePass(pass, { binaryPath: nativeBin })
    const spilled = pipelines.filter((p) => p.primary.localMemoryBytes !== 0).map((p) => `${p.label} ${p.primary.localMemoryBytes} B`)
    assert.deepEqual(spilled, [], pass)
  }
})

// The same without a GPU, for what the driver was seen to need: one inlined copy of each walk, and the fit's statistics as one number.
await test('the reflection trace marches in one place, its rain is asked of the sky in one loop, and taa keeps its fit packed', async () => {
  const wgsl = (await extractEnginePassShaders('marchRefl')).find((s) => s.wgsl.includes('fn cs_refl_trace('))?.wgsl
  assert.ok(wgsl, 'no reflection shader')
  const calls = (name) => wgsl.split(`${name}(`).length - 1 - (wgsl.split(`fn ${name}(`).length - 1)
  assert.equal(calls('reflMarch'), 1)
  assert.equal(calls('verticalSkyColumn'), 2, 'one walk in rainSkyVisibility, one in rainWets')
  const taa = (await extractEnginePassShaders('taa')).find((s) => s.wgsl.includes('fn cs_accumulate('))?.wgsl
  assert.ok(taa, 'no taa-accumulate shader')
  assert.match(taa, /let code = u32\(cur\.fitCode\);/)
})

await test('live GPU: --ablate-fns finds the function that spills, and --jobs changes no number', async () => {
  if (!hasHw) return 'skip'
  const dir = mkdtempSync(join(tmpdir(), 'vw-isa-ablate-'))
  try {
    const wgsl = join(dir, 'a.wgsl')
    writeFileSync(wgsl, `
@group(0) @binding(0) var<storage, read_write> buf: array<vec4f>;
fn cheap(v: vec4f) -> vec4f { return v * 2.0; }
fn spills(at: u32) -> vec4f {
  var arr: array<vec4f, 64>;
  for (var i = 0u; i < 64u; i++) { arr[i] = buf[at + i] * f32(i + 1u); }
  var acc = vec4f(0.0);
  for (var j = 0u; j < 64u; j++) { acc += arr[(at + j) & 63u]; }
  return acc;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) { buf[id.x] = cheap(vec4f(id.xyzx)) + spills(id.x); }
`)
    const four = await ablateFunctions({ wgsl, jobs: 4, binaryPath: nativeBin })
    assert.ok(four.base.localMemoryBytes >= 1024)
    assert.equal(four.functions[0].name, 'spills')
    assert.equal(four.functions[0].localMemoryBytes, 0)
    assert.ok(four.functions[0].delta.binarySizeBytes < 0)
    const one = await ablateFunctions({ wgsl, jobs: 1, binaryPath: nativeBin })
    assert.deepEqual([one.base, one.functions], [four.base, four.functions])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

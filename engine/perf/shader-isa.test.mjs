#!/usr/bin/env node
// Unit + live RTX 4090 Vulkan hardware smoke tests for engine/perf/shader-isa.mjs (#2862).
// Run: node engine/perf/shader-isa.test.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  diffIsa,
  ensureBinary,
  estimateOccupancyPct,
  findNaga,
  formatDiff,
  formatReport,
  inspectEnginePass,
  inspectVxShader,
  inspectWgsl,
  listDevices,
  materializeOverrides,
  normalizeExecutable,
  parseSpirvReflection,
  parseVkShaderIsaOutput,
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

// ── Synthetic SPIR-V builder for pure unit tests ─────────────────────────────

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
  // Compute + Fragment reflection fixture with:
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

console.log('=== Unit tests (pure JS, no GPU required) ===')

await test('parseSpirvReflection extracts entry points, descriptor sets, push constants, and frag depth', () => {
  const spv = buildSyntheticSpirv()
  const ref = parseSpirvReflection(spv)
  assert.equal(ref.version, '1.5')
  assert.equal(ref.entryPoints.length, 1)
  assert.equal(ref.entryPoints[0].stage, 'fragment')
  assert.equal(ref.entryPoints[0].name, 'fs_main')
  assert.equal(ref.hasPushConstants, true)
  assert.equal(ref.writesFragDepth, true)
  assert.deepEqual(ref.inputs, [{ id: 50, location: 0 }])
  assert.deepEqual(ref.outputs, [{ id: 51, location: 0 }])
  assert.deepEqual(ref.bindings, [
    { set: 0, binding: 0, descriptorType: 'uniformBuffer', count: 1 },
    { set: 0, binding: 1, descriptorType: 'storageBuffer', count: 1 },
    { set: 1, binding: 0, descriptorType: 'sampler', count: 1 },
    { set: 1, binding: 1, descriptorType: 'sampledImage', count: 1 },
    { set: 1, binding: 2, descriptorType: 'storageImage', count: 1 },
  ])
})

await test('parseSpirvReflection rejects bad magic and invalid sizes', () => {
  assert.throws(() => parseSpirvReflection(new Uint8Array(8)), /Invalid SPIR-V buffer size/)
  assert.throws(() => parseSpirvReflection(new Uint8Array(24)), /Invalid SPIR-V magic/)
})

await test('materializeOverrides converts WGSL override declarations cleanly', () => {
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
})

await test('normalizeExecutable & parseVkShaderIsaOutput normalize NVIDIA local-memory quirk and occupancy', () => {
  const sampleJson = JSON.stringify({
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
        'Local Memory Size': 68719477136, // 0x10_0000_0190 => 400B spill in low 32 bits
      },
    }],
  })
  const parsed = parseVkShaderIsaOutput(sampleJson)
  assert.equal(parsed.primary.registers, 64)
  assert.equal(parsed.primary.localMemoryBytes, 400)
  assert.equal(parsed.primary.spillBytes, 400)
  assert.equal(parsed.primary.instructionCount, 256)
  assert.equal(parsed.primary.occupancyPct, null)
  assert.equal(parsed.primary.estimatedOccupancyPct, 66.7)
  assert.equal(parsed.primary.statistics['Local Memory Size'], 68719477136)

  assert.equal(estimateOccupancyPct({ registers: 16, subgroupSize: 32, vendorId: 0x10de }), 100)
  assert.equal(estimateOccupancyPct({ registers: 40, subgroupSize: 32, vendorId: 0x10de }), 100)
  assert.equal(estimateOccupancyPct({ registers: 48, subgroupSize: 32, vendorId: 0x10de }), 83.3)
  assert.equal(estimateOccupancyPct({ registers: 80, subgroupSize: 32, vendorId: 0x10de }), 50)
  assert.equal(estimateOccupancyPct({ registers: 168, subgroupSize: 32, vendorId: 0x10de }), 25)
  assert.throws(() => parseVkShaderIsaOutput('not-json'), /Failed to parse vk-shader-isa JSON/)
})

await test('diffIsa computes register, spill, instruction, and raw statistic deltas accurately', () => {
  const before = {
    source: 'before.wgsl',
    device: 'NVIDIA GeForce RTX 4090',
    driver: 'NVIDIA 620.85.02',
    stage: 'compute',
    entryPoint: 'main',
    primary: normalizeExecutable({
      name: 'CS',
      stages: 'compute',
      subgroupSize: 32,
      registers: 32,
      localMemoryBytes: 0,
      spillBytes: 0,
      binarySizeBytes: 1024,
      instructionCount: 64,
      statistics: { 'Register Count': 32, 'Binary Size': 1024 },
    }, 0x10de),
  }
  const after = {
    source: 'after.wgsl',
    device: 'NVIDIA GeForce RTX 4090',
    driver: 'NVIDIA 620.85.02',
    stage: 'compute',
    entryPoint: 'main',
    primary: normalizeExecutable({
      name: 'CS',
      stages: 'compute',
      subgroupSize: 32,
      registers: 64,
      localMemoryBytes: 256,
      spillBytes: 256,
      binarySizeBytes: 2048,
      instructionCount: 128,
      statistics: { 'Register Count': 64, 'Binary Size': 2048 },
    }, 0x10de),
  }

  const diff = diffIsa(before, after)
  assert.equal(diff.regressed, true)
  assert.equal(diff.improved, false)
  assert.equal(diff.deltas.registers.delta, 32)
  assert.equal(diff.deltas.registers.pct, 100)
  assert.equal(diff.deltas.spillBytes.delta, 256)
  assert.equal(diff.deltas.instructionCount.delta, 64)
  assert.equal(diff.statisticsDeltas['Register Count'].delta, 32)
  const text = formatDiff(diff)
  assert.match(text, /REGRESSED/)
  assert.match(text, /32 -> 64 \(\+32, \+100%\)/)

  const reverse = diffIsa(after, before)
  assert.equal(reverse.regressed, false)
  assert.equal(reverse.improved, true)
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

let hasHw = false
let hwSkipReason = ''
try {
  findNaga()
  ensureBinary()
  const devs = listDevices()
  if (devs.devices?.some((d) => d.pipelineExecutableProperties)) {
    hasHw = true
  } else {
    hwSkipReason = 'no Vulkan device with VK_KHR_pipeline_executable_properties'
  }
} catch (err) {
  hwSkipReason = err.message.split('\n')[0]
}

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

await test('live GPU: inspect compute, fragment, and vertex WGSL in <1s each', () => {
  if (!hasHw) return 'skip'
  const c = inspectWgsl(LIGHT_COMPUTE_WGSL)
  assert.equal(c.stage, 'compute')
  assert.equal(c.entryPoint, 'main')
  assert.ok(c.primary.registers > 0, `expected registers > 0, got ${c.primary.registers}`)
  assert.ok(c.primary.instructionCount > 0, `expected instructionCount > 0, got ${c.primary.instructionCount}`)
  assert.ok(c.timingMs.totalMs < 1000, `expected <1000ms for compute shader, took ${c.timingMs.totalMs}ms`)
  assert.match(formatReport(c), /registers=/)

  const f = inspectWgsl(FRAGMENT_WGSL)
  assert.equal(f.stage, 'fragment')
  assert.equal(f.entryPoint, 'fs_main')
  assert.equal(f.reflectedBindings, 3)
  assert.ok(f.primary.registers > 0)
  assert.ok(f.timingMs.totalMs < 1000, `expected <1000ms for fragment shader, took ${f.timingMs.totalMs}ms`)

  const v = inspectWgsl(VERTEX_WGSL)
  assert.equal(v.stage, 'vertex')
  assert.equal(v.entryPoint, 'vs_main')
  assert.ok(v.primary.registers > 0)
  assert.ok(v.timingMs.totalMs < 1000, `expected <1000ms for vertex shader, took ${v.timingMs.totalMs}ms`)
})

await test('live GPU: --diff detects increased register pressure and local-memory spill', () => {
  if (!hasHw) return 'skip'
  const light = inspectWgsl(LIGHT_COMPUTE_WGSL)
  const heavy = inspectWgsl(HEAVY_COMPUTE_WGSL)
  const spill = inspectWgsl(SPILL_COMPUTE_WGSL)

  const regDiff = diffIsa(light, heavy)
  assert.ok(
    regDiff.deltas.registers.delta > 0,
    `expected heavy shader registers (${heavy.primary.registers}) > light (${light.primary.registers})`,
  )
  assert.ok(
    regDiff.deltas.instructionCount.delta > 0,
    `expected heavy shader instructions (${heavy.primary.instructionCount}) > light (${light.primary.instructionCount})`,
  )
  assert.equal(regDiff.regressed, true)

  const spillDiff = diffIsa(light, spill)
  assert.ok(
    spillDiff.deltas.localMemoryBytes.delta > 0,
    `expected spilling shader localMemoryBytes (${spill.primary.localMemoryBytes}) > light (${light.primary.localMemoryBytes})`,
  )
  assert.equal(spillDiff.regressed, true)
})

await test('live GPU: inspect real .vxshader examples (blur + bundled wet-surface)', async () => {
  if (!hasHw) return 'skip'
  const blur = await inspectVxShader(join(ENGINE_ROOT, 'shader', 'examples', 'blur.vxshader'))
  assert.equal(blur.vxShader.name, 'blur')
  assert.ok(blur.primary.registers > 0)
  assert.ok(blur.timingMs.totalMs < 1000, `expected <1000ms for blur.vxshader, took ${blur.timingMs.totalMs}ms`)

  const wet = await inspectVxShader(join(ENGINE_ROOT, 'shader', 'examples', 'wet-surface.vxshader'))
  assert.equal(wet.vxShader.name, 'wet_surface')
  assert.ok(wet.primary.instructionCount > blur.primary.instructionCount)
  assert.ok(wet.timingMs.totalMs < 1000, `expected <1000ms for wet-surface.vxshader, took ${wet.timingMs.totalMs}ms`)
})

await test('live GPU: inspect real Voxelwright engine shaders (puffs, taa-prepare, marchVis)', async () => {
  if (!hasHw) return 'skip'
  const puffsRes = await inspectEnginePass('puffs', { pipeline: 'puffs' })
  assert.equal(puffsRes.stage, 'fragment')
  assert.ok(puffsRes.primary.registers >= 16)
  assert.ok(puffsRes.primary.instructionCount > 100)
  assert.ok(puffsRes.timingMs.totalMs < 1000, `expected <1000ms for puffs, took ${puffsRes.timingMs.totalMs}ms`)

  const taaPrep = await inspectEnginePass('taa', { pipeline: 'taa-prepare' })
  assert.equal(taaPrep.stage, 'compute')
  assert.ok(taaPrep.primary.registers >= 16)
  assert.ok(taaPrep.timingMs.totalMs < 1000, `expected <1000ms for taa-prepare, took ${taaPrep.timingMs.totalMs}ms`)

  const vis = await inspectEnginePass('marchVis')
  assert.equal(vis.stage, 'compute')
  assert.equal(vis.entryPoint, 'cs_vis')
  assert.ok(vis.reflectedBindings >= 10)
  assert.ok(vis.primary.registers >= 64)
  assert.ok(vis.primary.instructionCount > 1000)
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
    assert.equal(parsed.regressed, true)
    assert.ok(parsed.deltas.registers.delta > 0)
    assert.ok(parsed.deltas.instructionCount.delta > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('build cache stays outside repository working tree', () => {
  if (!hasHw) return 'skip'
  const bin = ensureBinary()
  assert.ok(existsSync(bin))
  assert.ok(!bin.startsWith(ENGINE_ROOT), `compiled binary must live in cache dir, not repo: ${bin}`)
})

console.log(`\nshader-isa.test.mjs: ${passed} passed, ${skipped} skipped, ${failed} failed`)
if (failed > 0) process.exit(1)

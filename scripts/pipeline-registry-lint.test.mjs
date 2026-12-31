// Unit & negative tests for scripts/pipeline-registry-lint.ts (#1610).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lintSource, lintWorkspace } from './pipeline-registry-lint.ts'

test('workspace passes pipeline-registry-lint in < 2500 ms of its own CPU time with 0 violations', () => {
  // The bound is on this thread's CPU time, the least of three runs: local runs allow 2500 ms to survive multi-agent contention while still catching O(n^2) regressions, and CI allows 5000 ms.
  const ceilingMs = process.env.CI === 'true' ? 5000 : 2500
  let res, ms = Infinity
  for (let run = 0; run < 3 && ms >= ceilingMs; run++) {
    const from = process.threadCpuUsage()
    res = lintWorkspace()
    const used = process.threadCpuUsage(from)
    ms = Math.min(ms, (used.user + used.system) / 1000)
  }
  assert.equal(res.violations.length, 0, JSON.stringify(res.violations, null, 2))
  assert.ok(res.parsedFiles >= 50, `expected >= 50 shader/pipeline files parsed, got ${res.parsedFiles}`)
  assert.ok(ms < ceilingMs, `expected lintWorkspace() < ${ceilingMs} ms of CPU, took ${ms.toFixed(1)} ms`)
})

test('checks kit sources once even when the generated browser package is present', t => {
  const root = mkdtempSync(join(tmpdir(), 'registry-kit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['engine/kit/browser/page', 'kits/characters']) {
    mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, dir, 'pipeline-registry.js'), 'device.createRenderPipeline(desc)')
  }
  const result = lintWorkspace(root)
  assert.equal(result.scannedFiles, 1)
  assert.equal(result.violations.length, 1)
})

test('bans raw device.createRenderPipeline* and device.createComputePipeline* outside registry', () => {
  const src = `
    export async function bad(device: GPUDevice, desc: GPURenderPipelineDescriptor, cdesc: GPUComputePipelineDescriptor) {
      const a = await device.createRenderPipelineAsync(desc)
      const b = device.createComputePipeline(cdesc)
      const c = await device['createComputePipelineAsync'](cdesc)
      return [a, b, c]
    }
  `
  const violations = lintSource('engine/page/bad-pass.ts', src)
  assert.equal(violations.length, 3)
  assert.ok(violations.every((v) => v.rule === 'no-raw-pipeline-create'))
})

test('allows raw calls inside engine/page/pipeline-registry.ts itself', () => {
  const src = `
    export function wrap(device: GPUDevice, d: GPURenderPipelineDescriptor) {
      return device.createRenderPipelineAsync(d)
    }
  `
  const violations = lintSource('engine/page/pipeline-registry.ts', src)
  assert.equal(violations.length, 0)
})

test('allows typeof feature checks without false positives', () => {
  const src = `
    export const hasCompute = (device: GPUDevice) => typeof device.createComputePipelineAsync === 'function'
  `
  const violations = lintSource('engine/page/check.ts', src)
  assert.equal(violations.length, 0)
})

test('requires valid warmPhase literal on every registry pipeline creation call', () => {
  const missingMeta = `
    import { createRenderPipelineAsync } from './pipeline-registry.ts'
    export const p = (d: GPUDevice, desc: GPURenderPipelineDescriptor) => createRenderPipelineAsync(d, desc)
  `
  assert.equal(lintSource('engine/page/a.ts', missingMeta)[0]?.rule, 'require-warm-phase')

  const invalidPhase = `
    import { createComputePipelineAsync } from './pipeline-registry.ts'
    export const p = (d: GPUDevice, desc: GPUComputePipelineDescriptor) =>
      createComputePipelineAsync(d, desc, { warmPhase: 'whenever' as any })
  `
  assert.equal(lintSource('engine/page/b.ts', invalidPhase)[0]?.rule, 'require-warm-phase')

  const valid = `
    import { createRenderPipelineAsync, createComputePipelineAsync } from './pipeline-registry.ts'
    const meta = { warmPhase: 'studio' as const }
    export const p1 = (d: GPUDevice, desc: GPURenderPipelineDescriptor) =>
      createRenderPipelineAsync(d, desc, { warmPhase: 'first5m', minTier: 'med' })
    export const p2 = (d: GPUDevice, desc: GPUComputePipelineDescriptor) =>
      createComputePipelineAsync(d, desc, { ...meta, shaderId: 'preview' })
  `
  assert.equal(lintSource('engine/page/c.ts', valid).length, 0)
})

test('flags non-deterministic WGSL string interpolations (random, clock, URL, runtime numeric params)', () => {
  const randWgsl = `
    const WGSL = /* wgsl */ \`@compute @workgroup_size(8) fn main() { let x = \${Math.random()}; }\`
  `
  assert.equal(lintSource('engine/page/rand.ts', randWgsl)[0]?.rule, 'deterministic-wgsl')

  const urlWgsl = `
    const DEPTH_BIAS = Number(new URLSearchParams(location.search).get('bias') ?? 1)
    const WGSL = /* wgsl */ \`@fragment fn fs() -> @location(0) vec4f { return vec4f(\${DEPTH_BIAS}); }\`
  `
  assert.equal(lintSource('engine/page/url.ts', urlWgsl)[0]?.rule, 'deterministic-wgsl')

  const paramWgsl = `
    export function makeShader(steps: number) {
      return /* wgsl */ \`@compute @workgroup_size(8) fn cs() { for (var i = 0u; i < \${steps}u; i++) {} }\`
    }
  `
  assert.equal(lintSource('engine/page/param.ts', paramWgsl)[0]?.rule, 'deterministic-wgsl')

  const staticConstWgsl = `
    const MAX_STEPS = 64
    export function makeShader(useF16: boolean) {
      return /* wgsl */ \`\${useF16 ? 'enable f16;' : ''} @compute @workgroup_size(8) fn cs() { for (var i = 0u; i < \${MAX_STEPS}u; i++) {} }\`
    }
  `
  assert.equal(lintSource('engine/page/good.ts', staticConstWgsl).length, 0)

  // M5 negative cases: property reads, option-derived consts, and imported URL-derived constants.
  const propReadWgsl = `
    export function makeShade(deps: { THROUGH: number }) {
      return /* wgsl */ \`@fragment fn fs() -> @location(0) vec4f { let f = smoothstep(\${deps.THROUGH}, 4.0, 2.0); return vec4f(f); }\`
    }
  `
  assert.equal(lintSource('engine/page/prop.ts', propReadWgsl)[0]?.rule, 'deterministic-wgsl')

  const optDerivedWgsl = `
    export function makeSun(options: { maxSteps?: number }) {
      const maxSteps = options.maxSteps ?? 768
      return /* wgsl */ \`@compute @workgroup_size(8) fn cs() { for (var i = 0u; i < \${maxSteps}u; i++) {} }\`
    }
  `
  assert.equal(lintSource('engine/page/opt.ts', optDerivedWgsl)[0]?.rule, 'deterministic-wgsl')

  const importedNonDetWgsl = `
    import { TRIES } from './march.ts'
    export const SRC = /* wgsl */ \`@compute @workgroup_size(8) fn cs() { for (var i = 0u; i < \${TRIES}u; i++) {} }\`
  `
  const extExports = new Map([['engine/page/march.ts', new Set(['TRIES'])]])
  assert.equal(
    lintSource('engine/page/imp.ts', importedNonDetWgsl, { externalNonDetExports: extExports })[0]?.rule,
    'deterministic-wgsl',
  )
})

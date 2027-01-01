// Unit & negative tests for scripts/pipeline-registry-lint.ts (#1610).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lintSource, lintWorkspace } from './pipeline-registry-lint.ts'

// CPU time of this thread, not wall time, and the least of three runs. A run takes about 0.4 s of it on a desktop.
// Local runs allow 2500 ms for a workstation shared with other agents. CI allows 8000 ms: GitHub's runners share their
// vCPUs, and one charged 5147 ms to an unrelated pull request (#3243) under the earlier 5000 ms limit. Both limits
// are there to catch a linter whose cost starts to grow with the square of the source, not a slow machine.
const ceilingMs = process.env.CI === 'true' ? 8000 : 2500

test(`workspace passes pipeline-registry-lint within its CPU budget (${ceilingMs} ms here) with 0 violations`, () => {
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

/** The rules a source breaks, as `line rule`, in the order they are reported. */
const flagged = (src, opts) => lintSource('engine/page/x.ts', src, opts).map((v) => `${v.line} ${v.rule}`)

test('names that are not reads of a value are not flagged inside an interpolation', () => {
  const wgsl = (expr) => `const SEED = Math.random()
const steps = options.steps ?? 768
const f = (size: number) => /* wgsl */ \`@compute @workgroup_size(8) fn cs() { \${${expr}} }\``

  for (const name of ['SEED', 'steps', 'size']) {
    for (const quiet of [
      `LIB.${name}`, // property access
      `pick({ ${name}: 'a' })`, // object key
      `LIST.map((${name}) => 'a').join('')`, // parameter declaration
      `LIST.map((${name}) => wrap(${name})).join('')`, // shadowed by an arrow's parameter
      `LIST.map((${name}) => OTHER.map((o) => wrap(o, ${name}))).join('')`, // shadowed one function further out
    ]) assert.deepEqual(flagged(wgsl(quiet)), [], quiet)

    for (const loud of [
      name,
      `wrap(${name})`,
      `${name}.toString()`, // the object of a property access
      `pick({ key: ${name} })`, // the value beside an object key
      `pick({ ${name}: ${name} })`,
      `LIST.map((o) => wrap(o, ${name})).join('')`,
      `LIST.map((${name}) => wrap(${name})).join(wrap(${name}))`, // read again outside the arrow that shadows it
    ]) assert.deepEqual(flagged(wgsl(loud)), ['3 deterministic-wgsl'], loud)
  }
})

test('only const declarations are static analysis facts for warmPhase', () => {
  const src = (kind) => `import { createRenderPipelineAsync } from './pipeline-registry.ts'
${kind} meta = { warmPhase: 'boot' }
createRenderPipelineAsync(d, desc, meta)`
  assert.deepEqual(flagged(src('const')), [])
  assert.deepEqual(flagged(src('let')), ['3 require-warm-phase'])
})

test('requires warmPhase on a registry function imported under another name', () => {
  const src = (args) => `import { createRenderPipelineAsync as mk } from './pipeline-registry.ts'
export const p = (d, desc) => mk(${args})`
  assert.deepEqual(flagged(src('d, desc')), ['2 require-warm-phase'])
  assert.deepEqual(flagged(src("d, desc, { shaderId: 'sky' }")), ['2 require-warm-phase'])
  assert.deepEqual(flagged(src("d, desc, { warmPhase: 'boot' }")), [])
})

test('finds a registry function imported by an escaped name', () => {
  const src = (args) => `import { createRender\\u0050ipelineAsync as mk } from './pipeline-registry.ts'
mk(${args})
const s = \`hello \${1}\``
  assert.deepEqual(flagged(src('d, desc')), ['2 require-warm-phase'])
  assert.deepEqual(flagged(src("d, desc, { warmPhase: 'boot' }")), [])
})

test('finds a raw pipeline call by an escaped name in a file with WGSL', () => {
  const src = (call) => `const SRC = \`var<uniform> size: vec2f; \${BODY}\`
${call}(desc)`
  for (const call of [
    'device.createRender\\u0050ipelineAsync',
    'device.createRender\\u{50}ipelineAsync',
    "device['createRender\\u0050ipelineAsync']",
    "device['createRender\\x50ipelineAsync']",
    "device['createRender\\120ipelineAsync']", // octal
    "device['createRender\\PipelineAsync']", // a backslash that changes nothing
    "device['createRender\\\nPipelineAsync']", // a string continued on the next line
    "device['createRender\\\r\nPipelineAsync']",
  ]) assert.deepEqual(flagged(src(call)), ['2 no-raw-pipeline-create'], call)
})

test('parses only files that can break a rule', t => {
  const root = mkdtempSync(join(tmpdir(), 'registry-skip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'engine/page'), { recursive: true })
  const write = (name, src) => writeFileSync(join(root, 'engine/page', name), src)

  write('stats.ts', `import { pipelineStats, type WarmPhase } from './pipeline-registry.ts'
export const line = (phase: WarmPhase) => \`\${phase}: \${pipelineStats().length}\``)
  write('fixed.ts', 'export const SRC = /* wgsl */ `@compute @workgroup_size(8) fn cs() {}`')
  write('quoted.ts', "export const note = '/* wgsl */ ${Math.random()}'")
  assert.deepEqual(lintWorkspace(root), { scannedFiles: 3, parsedFiles: 0, violations: [] })

  // Each of these has just enough to break one rule.
  write('tagged.ts', 'export const SRC = /* wgsl */ `let x = ${Math.random()};`')
  write('upper.ts', 'export const SRC = /* WGSL */ `let x = ${Math.random()};`')
  write('marked.ts', 'export const SRC = `@fragment fn fs() { let x = ${Math.random()}; }`')
  write('storage.ts', 'export const SRC = `var<storage, read> a: array<u32>; const x = ${Math.random()};`')
  write('raw.ts', 'device.createComputePipeline(desc)')
  const { parsedFiles, violations } = lintWorkspace(root)
  assert.equal(parsedFiles, 5)
  assert.deepEqual(violations.map((v) => `${v.file.split('/').pop()} ${v.rule}`), [
    'marked.ts deterministic-wgsl',
    'raw.ts no-raw-pipeline-create',
    'storage.ts deterministic-wgsl',
    'tagged.ts deterministic-wgsl',
    'upper.ts deterministic-wgsl',
  ])
})

test('follows a run-to-run constant from the file that exports it', t => {
  const root = mkdtempSync(join(tmpdir(), 'registry-export-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'engine/page'), { recursive: true })
  writeFileSync(join(root, 'engine/page/seed.ts'), `// export const QUIET = Math.random()
export const FIXED = 4

  export const SEED = Math.random()
export const DEBUG = new URLSearchParams(location.search).get('debug') === '1'
`)
  writeFileSync(join(root, 'engine/page/use.ts'), `import { QUIET, FIXED, SEED as s, DEBUG } from './seed.ts'
export const SRC = [
  /* wgsl */ \`let a = \${QUIET};\`,
  /* wgsl */ \`let a = \${FIXED};\`,
  /* wgsl */ \`let a = \${s};\`,
  /* wgsl */ \`let a = \${DEBUG};\`,
]`)
  assert.deepEqual(lintWorkspace(root).violations.map((v) => [v.line, v.detail]), [
    [5, 'Runtime/URL-derived constant "s" interpolated into WGSL'],
  ])
})

test('comments in front of an initializer, a template or an interpolation are not read as code', () => {
  assert.deepEqual(flagged(`const STEPS = /* was Math.random() */ 64
const SIZE = // crypto, Date.now()
  8
const SRC = /* wgsl */ \`@compute @workgroup_size(\${SIZE}) fn cs() { for (var i = 0u; i < \${STEPS}u; i++) {} }\`
const SRC2 = /* wgsl */ \`let n = \${/* not Math.random() */ STEPS}u;\``), [])

  // The comment names WGSL, but the template is plain text.
  assert.deepEqual(flagged("const label = /* @vertex */ `run ${Math.random()}`\nconst next = // @compute\n  `at ${Date.now()}`"), [])

  // The same names outside the comment are still caught.
  assert.deepEqual(flagged("const STEPS = /* fixed */ Math.random()\nconst SRC = /* wgsl */ `let n = ${/* fixed */ STEPS};`"), ['2 deterministic-wgsl'])
})

test('one file that breaks every rule reports each place, in source order', () => {
  // Recorded from the linter before #3004 made it faster: the same lines, rules and words must come out.
  const src = `import { createRenderPipelineAsync as mk, createComputePipelineAsync } from './pipeline-registry.ts'
import { TRIES } from './march.ts'
const SEED = Date.now()
const FLAG = location.search === '?a'
const maxSteps = options.maxSteps ?? 768
const N = 4
const boot = { warmPhase: 'boot' }
export function make(device: GPUDevice, count: number, late: any) {
  mk(device, desc)
  mk(device, { code: /* wgsl */ \`let a = \${count}u; let b = \${N}u;\` }, { shaderId: 'a' })
  createComputePipelineAsync(device, desc, { ...boot })
  createComputePipelineAsync(device, desc, { warmPhase: late })
  createComputePipelineAsync(device, desc, { warmPhase: late ? 'boot' : 'soon' })
  device.createRenderPipeline(desc)
  device['createComputePipelineAsync'](desc)
  const inner = (size = 3) => \`@compute @workgroup_size(\${size}) fn cs() {
    \${TRIES} \${SEED} \${maxSteps} \${FLAG ? 'a' : 'b'} \${FLAG}
    \${[1].map((count) => count)} \${\`var<storage, read> n: array<u32, \${count}>;\`}
    if (x < \${late.limit}) {} if (x < \${late.limit.toFixed(2)}) {} \${performance.now()}
  }\`
  return inner
}`
  const externalNonDetExports = new Map([['engine/page/march.ts', new Set(['TRIES'])]])
  assert.deepEqual(lintSource('engine/page/x.ts', src, { externalNonDetExports }).map((v) => [v.line, v.rule, v.detail]), [
    [9, 'require-warm-phase', 'mk(...) is missing its 3rd argument with warmPhase'],
    [10, 'require-warm-phase', 'mk(...) metadata argument does not declare warmPhase'],
    [10, 'deterministic-wgsl', 'Runtime numeric parameter "count" interpolated into WGSL ("${count}")'],
    [12, 'require-warm-phase', 'createComputePipelineAsync(...) has non-literal or invalid warmPhase (dynamic)'],
    [13, 'require-warm-phase', 'createComputePipelineAsync(...) has non-literal or invalid warmPhase (boot|soon)'],
    [14, 'no-raw-pipeline-create', 'Raw device.createRenderPipeline(...) call outside engine/page/pipeline-registry.ts'],
    [15, 'no-raw-pipeline-create', 'Raw device[\'createComputePipelineAsync\'](...) call outside engine/page/pipeline-registry.ts'],
    [17, 'deterministic-wgsl', 'Runtime/URL-derived constant "TRIES" interpolated into WGSL'],
    [17, 'deterministic-wgsl', 'Runtime/URL-derived constant "SEED" interpolated into WGSL'],
    [17, 'deterministic-wgsl', 'Runtime-derived numeric constant "maxSteps" interpolated into WGSL ("${maxSteps}")'],
    [17, 'deterministic-wgsl', 'Runtime/URL-derived constant "FLAG" interpolated into WGSL'],
    [18, 'deterministic-wgsl', 'Runtime numeric parameter "count" interpolated into WGSL ("${`var<storage, read> n: array<u32, ${count}>;`}")'],
    [19, 'deterministic-wgsl', 'Runtime property "${late.limit}" interpolated into numeric WGSL context'],
    [19, 'deterministic-wgsl', 'Runtime property "${late.limit.toFixed(2)}" interpolated into numeric WGSL context'],
    [19, 'deterministic-wgsl', 'Non-deterministic runtime expression "${performance.now()}" interpolated into WGSL'],
    [18, 'deterministic-wgsl', 'Runtime numeric parameter "count" interpolated into WGSL ("${count}")'],
  ])
})

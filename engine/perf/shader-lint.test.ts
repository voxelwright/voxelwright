// Offline only (zero GPU/Chrome). Runs under both `node engine/perf/shader-lint.test.ts --unit`
// and `node --test engine/perf/shader-lint.test.ts`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  computeWgslStructLayout,
  formatMarkdownReport,
  lintWgsl,
  resolveCompilerBinaries,
  runShaderLint,
  UsageError,
} from './shader-lint.ts'

const CLI = fileURLToPath(new URL('./shader-lint.ts', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'perf-shader-lint-'))
after(() => rmSync(dir, { recursive: true, force: true }))

function saveFile(name: string, content: string): string {
  const full = join(dir, name)
  writeFileSync(full, content)
  return full
}

function runCli(args: readonly string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: env ?? process.env,
    timeout: 60_000,
  })
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ── Rule 1: struct-abi & computeWgslStructLayout ─────────────────────────────

test('computeWgslStructLayout computes exact WGSL offsets, alignments, strides, matrices, atomics, and nested structs', () => {
  const wgsl = `
const COUNT: u32 = 4u;
alias Vec3 = vec3<f32>;

struct Outer {
  head: vec3f,
  tail: f32,
  inner: Inner,
  xform: mat4x4f,
  normalMat: mat3x3f,
  arr: array<vec4f, COUNT>,
}

struct Inner {
  a: vec3f,
  b: vec2f,
}

struct CounterBuf {
  total: atomic<u32>,
  flag: u32,
  @align(16) tagged: vec2f,
  items: array<u32>,
}

@group(0) @binding(0) var<uniform> u_outer: Outer;
@group(0) @binding(1) var<storage, read_write> s_cnt: CounterBuf;
`
  const layouts = computeWgslStructLayout(wgsl)

  const inner = layouts.Inner
  assert.ok(inner)
  assert.equal(inner.align, 16)
  assert.equal(inner.size, 32)
  assert.deepEqual(inner.addressSpaces, ['uniform'])
  assert.equal(inner.fields[0].offset, 0)
  assert.equal(inner.fields[0].size, 12)
  assert.equal(inner.fields[0].align, 16)
  // `b: vec2f` aligns to 8 -> offset 16 (4 B implicit padding after vec3f).
  assert.equal(inner.fields[1].offset, 16)
  assert.equal(inner.fields[1].size, 8)
  assert.equal(inner.fields[1].paddingBefore, 4)

  const outer = layouts.Outer
  assert.ok(outer)
  assert.equal(outer.align, 16)
  const fieldOffsets = Object.fromEntries(outer.fields.map((f) => [f.name, f.offset]))
  assert.deepEqual(fieldOffsets, {
    head: 0,
    tail: 12,
    inner: 16,
    xform: 48,
    normalMat: 112,
    arr: 160,
  })
  assert.equal(outer.fields.find((f) => f.name === 'xform')?.size, 64)
  assert.equal(outer.fields.find((f) => f.name === 'normalMat')?.size, 48)
  assert.equal(outer.fields.find((f) => f.name === 'arr')?.size, 64)
  assert.equal(outer.size, 224)

  const cnt = layouts.CounterBuf
  assert.ok(cnt)
  assert.equal(cnt.runtimeSized, true)
  assert.equal(cnt.size, null)
  assert.deepEqual(cnt.addressSpaces, ['storage'])
  assert.equal(cnt.fields[0].offset, 0)
  assert.equal(cnt.fields[0].size, 4)
  assert.equal(cnt.fields[2].offset, 16)
  assert.equal(cnt.fields[2].explicitAlign, 16)
  assert.equal(cnt.fields[3].offset, 24)
  assert.equal(cnt.fields[3].runtimeSized, true)
})

test('struct-abi distinguishes tight vec3f+f32 packing from implicit vec3 padding and uniform array stride errors', () => {
  const clean = `
struct Tight {
  pos: vec3f,
  radius: f32,
  dir: vec3f,
  flags: u32,
  weights: array<vec4f, 4>,
}
@group(0) @binding(0) var<uniform> u: Tight;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.pos, u.radius); }
`
  const cleanRes = lintWgsl(clean, { rules: ['struct-abi'] })
  assert.equal(cleanRes.findings.length, 0)

  const hazardous = `
struct BadUniform {
  pos: vec3f,
  uv: vec2f,
  scalars: array<f32, 4>,
  flag: f32,
  color: vec4f,
}
@group(0) @binding(0) var<uniform> u: BadUniform;
@fragment fn fs() -> @location(0) vec4f { return u.color; }
`
  const hazRes = lintWgsl(hazardous, { rules: ['struct-abi'] })
  const codes = hazRes.findings.map((f) => f.code)
  assert.ok(codes.includes('uniform-vec3-padding'), `expected uniform-vec3-padding, got ${codes.join(', ')}`)
  assert.ok(codes.includes('uniform-array-stride'), `expected uniform-array-stride, got ${codes.join(', ')}`)
  assert.equal(hazRes.findings.find((f) => f.code === 'uniform-array-stride')?.severity, 'error')
  assert.equal(hazRes.status, 'FAIL')
})

test('struct-abi verifies explicit CPU<->GPU ABI parity maps and reports mismatches', () => {
  const wgsl = `
struct CameraU {
  eye: vec3f,
  tanHalf: f32,
  proj: mat4x4f,
}
@group(0) @binding(0) var<uniform> cam: CameraU;
@fragment fn fs() -> @location(0) vec4f { return vec4f(cam.eye, cam.tanHalf); }
`
  const okRes = lintWgsl(wgsl, {
    rules: ['struct-abi'],
    abiMap: { CameraU: { byteSize: 80, align: 16, fields: { eye: 0, tanHalf: 12, proj: { offset: 16, size: 64 } } } },
  })
  assert.equal(okRes.findings.length, 0)

  const badRes = lintWgsl(wgsl, {
    rules: ['struct-abi'],
    abiMap: { CameraU: { byteSize: 76, fields: { tanHalf: 16, proj: 20 } } },
  })
  const mismatches = badRes.findings.filter((f) => f.code === 'struct-size-mismatch')
  assert.equal(mismatches.length, 3)
  assert.equal(badRes.status, 'FAIL')
})

// ── Rule 2: spill-hazard ─────────────────────────────────────────────────────

test('spill-hazard catches dynamic local/private array indexing, ignores constant indices, and honors suppressions', () => {
  const dynamicFn = `
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  var buf: array<vec4f, 8>;
  let i = u32(p.x) & 7u;
  let v = buf[i];
  return v;
}
`
  const dynRes = lintWgsl(dynamicFn, { rules: ['spill-hazard'] })
  assert.ok(dynRes.findings.some((f) => f.code === 'spill-dynamic-index'))

  const dynamicPrivate = `
var<private> scratch: array<f32, 8>;
@compute @workgroup_size(64)
fn cs(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x & 7u;
  scratch[idx] = 1.0;
}
`
  const privRes = lintWgsl(dynamicPrivate, { rules: ['spill-hazard'] })
  assert.ok(privRes.findings.some((f) => f.code === 'spill-dynamic-index'))

  // Constant index into small array: completely clean.
  const constSmall = `
const IDX: u32 = 2u;
@fragment fn fs() -> @location(0) vec4f {
  var buf: array<vec4f, 3>;
  let v = buf[2u] + buf[IDX];
  return v;
}
`
  const constSmallRes = lintWgsl(constSmall, { rules: ['spill-hazard'] })
  assert.equal(constSmallRes.findings.length, 0)

  // Constant index into large (>= 64 B) array: NO dynamic-index finding, only large-local-array warning.
  const constLarge = `
@fragment fn fs() -> @location(0) vec4f {
  var buf: array<vec4f, 8>;
  let v = buf[2u];
  return v;
}
`
  const constLargeRes = lintWgsl(constLarge, { rules: ['spill-hazard'] })
  assert.equal(constLargeRes.findings.filter((f) => f.code === 'spill-dynamic-index').length, 0)
  assert.equal(constLargeRes.findings.filter((f) => f.code === 'spill-large-local-array').length, 1)

  // Inline and preceding-line suppressions both work cleanly.
  const suppressed = `
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  // shader-lint: allow(spill-hazard): bounded LUT verified on hardware
  var buf: array<vec4f, 8>;
  let i = u32(p.x) & 7u;
  let v = buf[i];
  return v;
}
`
  const supRes = lintWgsl(suppressed, { rules: ['spill-hazard'] })
  assert.equal(supRes.findings.length, 0)
  assert.equal(supRes.suppressedCount, 1)
})

// ── Rule 3: nan-hazard ───────────────────────────────────────────────────────

test('nan-hazard catches unguarded normalize/pow/inverseSqrt/sqrt/acos/div and ignores guarded/constant calls', () => {
  const unsafeWgsl = `
fn bad(v: vec3f, x: f32, d: f32, ndv: f32) -> vec4f {
  let n = normalize(v);
  let p = pow(x, 2.2);
  let inv = inverseSqrt(d);
  let sq = sqrt(x);
  let ang = acos(ndv);
  let ratio = x / d;
  return vec4f(n * p * inv + vec3f(sq + ang + ratio), 1.0);
}
`
  const badRes = lintWgsl(unsafeWgsl, { rules: ['nan-hazard'] })
  const codes = new Set(badRes.findings.map((f) => f.code))
  assert.ok(codes.has('nan-normalize'))
  assert.ok(codes.has('nan-pow'))
  assert.ok(codes.has('nan-inverse-sqrt'))
  assert.ok(codes.has('nan-sqrt'))
  assert.ok(codes.has('nan-trig-domain'))
  assert.ok(codes.has('nan-zero-div'))

  const safeWgsl = `
fn good(x: f32, d: f32, ndv: f32, m: f32, gx: f32) -> vec4f {
  let n0 = normalize(vec3f(1.0, 0.0, 0.0));
  let n1 = normalize(vec3f(-gx, 1.0, 0.0));
  let p0 = pow(2.0, x);
  let p1 = pow(max(x, 0.0), 2.2);
  let inv0 = inverseSqrt(max(d, 1e-6));
  let inv1 = inverseSqrt(1.0 + m * m);
  let sq0 = sqrt(max(x, 0.0));
  let sq1 = sqrt(abs(x) / 2.0);
  let ang = acos(clamp(ndv, -1.0, 1.0));
  let ratio = x / max(d, 1e-5);
  var guarded = 0.0;
  if (d > 1e-4) {
    guarded = x / d;
  }
  return vec4f((n0 + n1) * (p0 + p1) * (inv0 + inv1), sq0 + sq1 + ang + ratio + guarded);
}
`
  const safeRes = lintWgsl(safeWgsl, { rules: ['nan-hazard'] })
  assert.deepEqual(safeRes.findings, [], `unexpected findings: ${safeRes.findings.map((f) => `${f.code}:${f.message}`).join('; ')}`)

  const suppressed = `
fn suppressed(v: vec3f, x: f32) -> vec3f {
  // shader-lint: allow(nan-hazard): caller guarantees unit-length normal
  let n = normalize(v);
  let p = pow(x, 2.2); // shader-lint: allow(nan-hazard): x is nonnegative linear albedo
  return n * p;
}
`
  const supRes = lintWgsl(suppressed, { rules: ['nan-hazard'] })
  assert.equal(supRes.findings.length, 0)
  assert.equal(supRes.suppressedCount, 2)
})

// ── Rule 4: complexity ───────────────────────────────────────────────────────

test('complexity flags override-count, function-length, and nesting-depth violations cleanly', () => {
  const wgsl = `
override A: bool = false;
override B: bool = true;
override C: bool = false;
override D: u32 = 4u;

@fragment fn bloated() -> @location(0) vec4f {
  var x = 0.0;
  if (A) {
    if (B) {
      if (C) {
        if (D > 0u) {
          x += 1.0;
        }
      }
    }
  }
  x += 1.0;
  x += 1.0;
  x += 1.0;
  return vec4f(x);
}
`
  const res = lintWgsl(wgsl, {
    rules: ['complexity'],
    thresholds: { maxOverrides: 3, maxFnLines: 10, maxNesting: 3 },
  })
  assert.equal(res.complexity.overrides, 4)
  assert.equal(res.complexity.booleanOverrides, 3)
  assert.equal(res.complexity.booleanCombinations, 8)
  assert.equal(res.complexity.maxNestingDepth, 4)
  assert.ok(res.complexity.maxFnLines > 10)
  const codes = new Set(res.findings.map((f) => f.code))
  assert.ok(codes.has('complexity-overrides'))
  assert.ok(codes.has('complexity-fn-lines'))
  assert.ok(codes.has('complexity-nesting'))
})

// ── Rule 5: compiler-validate ────────────────────────────────────────────────

test('compiler-validate runs naga on valid/invalid WGSL and exits 2 when an explicitly requested compiler is absent', () => {
  const validWgsl = `
override GAIN: f32 = 1.0;
@fragment fn fs() -> @location(0) vec4f { return vec4f(GAIN, 0.0, 0.0, 1.0); }
`
  const okRes = lintWgsl(validWgsl, { rules: ['compiler-validate'], compilers: ['naga'] })
  assert.equal(okRes.findings.length, 0)
  assert.equal(okRes.validation.length, 1)
  assert.equal(okRes.validation[0].compiler, 'naga')
  assert.equal(okRes.validation[0].ok, true)

  const brokenWgsl = `
@fragment fn fs() -> @location(0) vec4f { return undeclared_symbol; }
`
  const errRes = lintWgsl(brokenWgsl, { rules: ['compiler-validate'], compilers: ['naga'] })
  assert.equal(errRes.status, 'FAIL')
  assert.ok(errRes.findings.some((f) => f.code === 'compiler-naga-error'))

  // Explicitly requesting a missing compiler throws UsageError (exit code 2).
  assert.throws(
    () => resolveCompilerBinaries(['tint'], { tint: join(dir, 'does-not-exist-tint') }),
    (err: unknown) => err instanceof UsageError && err.exitCode === 2,
  )

  const wgslPath = saveFile('valid.wgsl', validWgsl)
  const missingTint = runCli(['--wgsl', wgslPath, '--compilers', 'tint'], {
    ...process.env,
    PATH: '',
    TINT_BIN: '',
  })
  assert.equal(missingTint.status, 2)
})

// ── Real engine smoke test (offline, 0 crashes across core and all 11 passes) ─

test('real engine smoke test: --pass core and --pass all lint all 108 pipelines offline with zero crashes', async () => {
  let coreOut = ''
  const coreRun = await runShaderLint(['--pass', 'core', '--json'], (text) => { coreOut = text })
  assert.equal(coreRun.exitCode, 0)
  assert.ok(coreRun.report)
  assert.equal(coreRun.report.totals.errors, 0)
  assert.ok(coreRun.report.totalPipelines >= 20)
  const parsedCore: unknown = JSON.parse(coreOut)
  assert.ok(isObject(parsedCore))

  let allOut = ''
  const allRun = await runShaderLint(['--pass', 'all', '--md'], (text) => { allOut = text })
  assert.equal(allRun.exitCode, 0)
  assert.ok(allRun.report)
  assert.equal(allRun.report.totals.errors, 0)
  assert.equal(allRun.report.totalPipelines, 108)
  assert.equal(allRun.report.totalShaders, 46)
  assert.match(allOut, /\| Pass \/ Shader \| Struct ABI \| Spill Hazards \| NaN Hazards \| Complexity \| Validate \| Status \|/)
  assert.match(allOut, /\| marchVis\/march-vis \|/)
  assert.match(allOut, /\| marchShade\/march-shade \|/)
  assert.match(allOut, /\| pagedCascadeMips\/paged-cascade-mips \|/)
})

test('real .vxshader compilation & linting works offline', async () => {
  let out = ''
  const run = await runShaderLint(['--vxshader', 'engine/shader/examples/blur.vxshader', '--validate', '--json'], (text) => {
    out = text
  })
  assert.equal(run.exitCode, 0)
  assert.ok(run.report)
  assert.equal(run.report.totalShaders, 1)
  assert.equal(run.report.totals.errors, 0)
  assert.ok(out.includes('blur.vxshader'))
})

// ── CLI contract: --help, --json, --md, --out, --strict, --baseline, exit 2 ──

test('CLI contract: --help, --json, --md, --out stdout-before-write, --strict, --baseline, and invalid inputs', async () => {
  const helpRes = runCli(['--help'])
  assert.equal(helpRes.status, 0)
  assert.match(helpRes.stdout, /Usage: node engine\/perf\/shader-lint\.ts/)

  const warnWgsl = saveFile('warn.wgsl', `
@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f {
  return vec4f(normalize(v), 1.0);
}
`)
  const cleanWgsl = saveFile('clean.wgsl', `
@fragment fn fs() -> @location(0) vec4f {
  return vec4f(normalize(vec3f(1.0, 0.0, 0.0)), 1.0);
}
`)

  // Non-strict passes on warnings; --strict exits 1 on warnings, 0 on clean.
  assert.equal(runCli(['--wgsl', warnWgsl]).status, 0)
  assert.equal(runCli(['--wgsl', warnWgsl, '--strict']).status, 1)
  assert.equal(runCli(['--wgsl', cleanWgsl, '--strict']).status, 0)

  // --out contract: stdout MUST finish before the file is written.
  const outJson = join(dir, 'report.json')
  let printed = ''
  const runOut = await runShaderLint(['--wgsl', warnWgsl, '--json', '--out', outJson], async (text) => {
    await Promise.resolve()
    assert.equal(existsSync(outJson), false, 'stdout must complete before --out is written')
    printed = text
  })
  assert.equal(runOut.exitCode, 0)
  assert.equal(existsSync(outJson), true)
  const fileData: unknown = JSON.parse(readFileSync(outJson, 'utf8'))
  const stdoutData: unknown = JSON.parse(printed)
  assert.deepEqual(fileData, stdoutData)

  // --md formatting check.
  assert.ok(runOut.report)
  const md = formatMarkdownReport(runOut.report)
  assert.match(md, /\| Pass \/ Shader \| Struct ABI \| Spill Hazards \| NaN Hazards \| Complexity \| Validate \| Status \|/)
  assert.match(md, /nan-hazard\/nan-normalize/)

  // --baseline: baselined warnings pass --strict, new warnings fail --strict.
  const baselinedPass = runCli(['--wgsl', warnWgsl, '--baseline', outJson, '--strict'])
  assert.equal(baselinedPass.status, 0)

  const warnWgsl2 = saveFile('warn2.wgsl', `
@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f {
  let a = normalize(v);
  let b = pow(v.x, 2.2);
  return vec4f(a * b, 1.0);
}
`)
  const baselinedFail = runCli(['--wgsl', warnWgsl2, '--baseline', outJson, '--strict'])
  assert.equal(baselinedFail.status, 1)

  // Invalid flags, missing paths, and bad --out paths exit 2.
  assert.equal(runCli([]).status, 2)
  assert.equal(runCli(['--no-such-flag']).status, 2)
  assert.equal(runCli(['--wgsl', join(dir, 'missing.wgsl')]).status, 2)
  assert.equal(runCli(['--pass', 'nonexistent-pass']).status, 2)
  assert.equal(runCli(['--wgsl', cleanWgsl, '--rules', 'bogus-rule']).status, 2)
  assert.equal(runCli(['--wgsl', cleanWgsl, '--out', dir]).status, 2)
  assert.equal(runCli(['--wgsl', cleanWgsl, '--out', `${join(dir, 'nested')}/`]).status, 2)
  assert.equal(runCli(['--wgsl', cleanWgsl, '--out', cleanWgsl]).status, 2)
  assert.equal(runCli(['--wgsl', cleanWgsl, '--max-nesting', '0']).status, 2)
})

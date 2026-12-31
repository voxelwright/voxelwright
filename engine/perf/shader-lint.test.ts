// Offline only (zero GPU/Chrome). Runs under both `node engine/perf/shader-lint.test.ts --unit`
// and `node --test engine/perf/shader-lint.test.ts`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildCountBaseline,
  computeWgslStructLayout,
  formatMarkdownReport,
  lintWgsl,
  resolveCompilerBinaries,
  runShaderLint,
  UsageError,
} from './shader-lint.ts'

const CLI = fileURLToPath(new URL('./shader-lint.ts', import.meta.url))
// Absolute, because the check runner starts this file in engine/ and people start it at the repo root.
const shaderFile = (name: string): string => fileURLToPath(new URL(`../shader/${name}`, import.meta.url))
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
  const run = await runShaderLint(['--vxshader', shaderFile('examples/blur.vxshader'), '--validate', '--json'], (text) => {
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

// ── Review regressions (PR #2954 blockers, suggestions, and nit) ─────────────

test('regression 1: --out refuses to overwrite discovered .vxshader entries and imported .vxshader modules', () => {
  const fibresPath = shaderFile('character/fibres.vxshader')
  const fibresBefore = readFileSync(fibresPath, 'utf8')
  const importedConflict = runCli([
    '--vxshader', shaderFile('character/surface.vxshader'),
    '--out', fibresPath,
  ])
  assert.equal(importedConflict.status, 2)
  assert.match(importedConflict.stderr, /overwrite input file/)
  assert.equal(readFileSync(fibresPath, 'utf8'), fibresBefore)

  const blurPath = shaderFile('examples/blur.vxshader')
  const blurBefore = readFileSync(blurPath, 'utf8')
  const discoveredConflict = runCli(['--vxshader', '--out', blurPath])
  assert.equal(discoveredConflict.status, 2)
  assert.match(discoveredConflict.stderr, /overwrite input file/)
  assert.equal(readFileSync(blurPath, 'utf8'), blurBefore)
})

test('regression 2: baseline fingerprint distinguishes changed ABI mismatch offsets on unchanged source lines', () => {
  const abiPath = saveFile('abi-shift.json', JSON.stringify({ S: { fields: { b: 4 } } }))
  const wgslPath = saveFile('abi-shift.wgsl', `
struct S {
  a: vec2f,
  b: f32,
}
@group(0) @binding(0) var<uniform> u: S;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.b); }
`)
  const baselinePath = join(dir, 'abi-shift-baseline.json')
  // Initial mismatch: S.b is at offset 8 B, expected 4 B.
  const first = runCli(['--wgsl', wgslPath, '--rules', 'struct-abi', '--abi-map', abiPath, '--out', baselinePath])
  assert.equal(first.status, 1)

  // Same `b: f32,` snippet line, now shifted to offset 12 B (still expected 4 B) -> MUST be reported as a NEW finding.
  writeFileSync(wgslPath, `
struct S {
  a: vec3f,
  b: f32,
}
@group(0) @binding(0) var<uniform> u: S;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.b); }
`)
  const second = runCli(['--wgsl', wgslPath, '--rules', 'struct-abi', '--abi-map', abiPath, '--baseline', baselinePath, '--json'])
  assert.equal(second.status, 1)
  const parsed: unknown = JSON.parse(second.stdout)
  assert.ok(isObject(parsed) && isObject(parsed.baseline) && Array.isArray(parsed.baseline.newFindings))
  assert.equal(parsed.baseline.newFindings.length, 1)
})

test('regression 3: inline allow comments do not leak to next line and accept trailing whitespace', () => {
  const wgsl = [
    '',
    'fn f(x: f32, y: f32, z: f32) -> f32 {',
    '  let a = sqrt(x); // shader-lint: allow(nan-hazard): x is pre-clamped',
    '  let b = sqrt(y);',
    '  let c = sqrt(z); // shader-lint: allow(nan-hazard)' + '   ',
    '  return a + b + c;',
    '}',
    '',
  ].join('\n')
  const res = lintWgsl(wgsl, { rules: ['nan-hazard'] })
  assert.equal(res.findings.length, 1, 'inline allow on `a` must not leak onto `b`, while `c` with trailing whitespace is suppressed')
  assert.equal(res.findings[0].line, 4)
  assert.equal(res.suppressedCount, 2)
})

test('regression 4: scalar component aliases, shift const expressions, and explicit unresolved-type errors', () => {
  const aliased = `
alias Scalar = f32;
const N = 1u << 3u;
struct S {
  a: vec3<Scalar>,
  b: Scalar,
  arr: array<vec4<Scalar>, N>,
}
@group(0) @binding(0) var<uniform> u: S;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.a, u.b); }
`
  const layouts = computeWgslStructLayout(aliased)
  assert.equal(layouts.S.unresolved, false)
  assert.equal(layouts.S.fields[0].offset, 0)
  assert.equal(layouts.S.fields[0].size, 12)
  assert.equal(layouts.S.fields[1].offset, 12)
  assert.equal(layouts.S.fields[2].offset, 16)
  assert.equal(layouts.S.fields[2].arrayLength, 8)
  assert.equal(layouts.S.fields[2].size, 128)
  assert.equal(layouts.S.size, 144)
  assert.equal(lintWgsl(aliased, { rules: ['struct-abi'] }).findings.length, 0)

  // Unresolved types must NEVER silently fall back to 4 bytes.
  const unresolvedWgsl = `
struct Broken {
  mystery: MissingType,
  tail: f32,
}
@group(0) @binding(0) var<uniform> u: Broken;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.tail); }
`
  const brokenLayouts = computeWgslStructLayout(unresolvedWgsl)
  assert.equal(brokenLayouts.Broken.unresolved, true)
  assert.equal(brokenLayouts.Broken.size, null)
  assert.equal(brokenLayouts.Broken.fields[0].unresolved, true)
  assert.equal(brokenLayouts.Broken.fields[0].size, null)
  assert.equal(brokenLayouts.Broken.fields[1].offset, null)
  const brokenLint = lintWgsl(unresolvedWgsl, { rules: ['struct-abi'] })
  assert.equal(brokenLint.status, 'FAIL')
  assert.ok(brokenLint.findings.some((f) => f.code === 'unresolved-struct-type'))
})

test('regression 5: uniform nested array strides and 16-byte uniform struct/array member alignment', () => {
  const nestedArr = `
struct NestedArr {
  grid: array<array<f32, 4>, 2>,
}
@group(0) @binding(0) var<uniform> u: NestedArr;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.grid[0][0]); }
`
  const nestedRes = lintWgsl(nestedArr, { rules: ['struct-abi'] })
  assert.equal(nestedRes.status, 'FAIL')
  assert.ok(nestedRes.findings.some((f) => f.code === 'uniform-array-stride'))

  const misalignedStructArr = `
struct Small16 { a: u32, b: u32, c: u32, d: u32 }
struct OuterArr {
  tag: u32,
  items: array<Small16, 2>,
}
struct OuterStruct {
  tag: u32,
  item: Small16,
}
@group(0) @binding(0) var<uniform> u0: OuterArr;
@group(0) @binding(1) var<uniform> u1: OuterStruct;
@fragment fn fs() -> @location(0) vec4f { return vec4f(f32(u0.items[0].a + u1.item.a)); }
`
  const misRes = lintWgsl(misalignedStructArr, { rules: ['struct-abi'] })
  assert.equal(misRes.status, 'FAIL')
  const alignErrors = misRes.findings.filter((f) => f.code === 'uniform-struct-alignment')
  assert.equal(alignErrors.length, 2)
})

test('regression 6: strict >0 vs >=0 guard modes and control-flow scope for early exits', () => {
  // x >= 0.0 guards sqrt(x) and pow(x, 2.0), but NOT pow(x, -1.0), inverseSqrt(x), or 1.0 / x.
  const nonNegOnly = `
fn f(x: f32) -> f32 {
  if (x >= 0.0) {
    let okSq = sqrt(x);
    let okPow = pow(x, 2.0);
    let badPow = pow(x, -1.0);
    let badInv = inverseSqrt(x);
    let badDiv = 1.0 / x;
    return okSq + okPow + badPow + badInv + badDiv;
  }
  return 0.0;
}
`
  const nonNegRes = lintWgsl(nonNegOnly, { rules: ['nan-hazard'] })
  const nonNegCodes = nonNegRes.findings.map((f) => f.code).sort()
  assert.deepEqual(nonNegCodes, ['nan-inverse-sqrt', 'nan-pow', 'nan-zero-div'])

  // `if (x > 0.0) { return 0.0; }` leaves x <= 0.0 afterwards, so sqrt(x) MUST still be flagged!
  const invertedExit = `
fn inverted(x: f32) -> f32 {
  if (x > 0.0) { return 0.0; }
  return sqrt(x);
}
`
  const invRes = lintWgsl(invertedExit, { rules: ['nan-hazard'] })
  assert.deepEqual(invRes.findings.map((f) => f.code), ['nan-sqrt'])

  // Conversely, `if (x <= 0.0) { return 0.0; }` proves x > 0.0 afterwards -> inverseSqrt(x) & 1.0 / x are safe.
  const validExit = `
fn guarded(x: f32) -> f32 {
  if (x <= 0.0) { return 0.0; }
  return inverseSqrt(x) + 1.0 / x;
}
`
  assert.equal(lintWgsl(validExit, { rules: ['nan-hazard'] }).findings.length, 0)
})

test('regression 7 & 8: unmatched ABI-map structs, independent byteSize/stride checks, and __proto__ rejection', () => {
  const wgsl = `
struct BoxU {
  bounds: vec4f,
}
@group(0) @binding(0) var<uniform> b: BoxU;
@fragment fn fs() -> @location(0) vec4f { return b.bounds; }
`
  // Conflicting byteSize (16) and stride (32): stride mismatch must still fail.
  const conflictRes = lintWgsl(wgsl, {
    rules: ['struct-abi'],
    abiMap: { BoxU: { byteSize: 16, stride: 32 }, GhostStruct: { byteSize: 16 } },
  })
  assert.equal(conflictRes.status, 'FAIL')
  assert.ok(conflictRes.findings.some((f) => f.code === 'struct-size-mismatch' && f.message.includes('stride')))
  assert.ok(conflictRes.findings.some((f) => f.code === 'struct-abi-unmatched' && f.message.includes('GhostStruct')))

  // Multi-target CLI also reports unmatched ABI map structs.
  const wgslPath = saveFile('box.wgsl', wgsl)
  const unmatchedAbi = saveFile('unmatched-abi.json', JSON.stringify({ BoxU: { byteSize: 16 }, MissingOne: { byteSize: 16 } }))
  const unmatchedCli = runCli(['--wgsl', wgslPath, '--rules', 'struct-abi', '--abi-map', unmatchedAbi, '--json'])
  assert.equal(unmatchedCli.status, 1)
  assert.match(unmatchedCli.stdout, /struct-abi-unmatched/)

  // Prototype-pollution keys like `__proto__` are rejected with exit 2 instead of silently vanishing.
  const protoStructAbi = saveFile('proto-struct-abi.json', '{"__proto__": {"byteSize": 16}}')
  assert.equal(runCli(['--wgsl', wgslPath, '--abi-map', protoStructAbi]).status, 2)
  const protoFieldAbi = saveFile('proto-field-abi.json', '{"BoxU": {"fields": {"__proto__": 0}}}')
  assert.equal(runCli(['--wgsl', wgslPath, '--abi-map', protoFieldAbi]).status, 2)
})

test('regression 9 & 10: scoped function consts, aliased local arrays, and per-site spill suppressions', () => {
  const wgsl = `
const N: u32 = 4u;
alias Buf = array<f32, 8>;

struct S {
  vals: array<vec4f, N>,
}
@group(0) @binding(0) var<uniform> u: S;

fn helper() -> f32 {
  const N: u32 = 99u;
  const i: u32 = 1u;
  return f32(N + i);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  var b: Buf;
  let i = u32(p.x) & 7u;
  let j = u32(p.y) & 7u;
  // shader-lint: allow(spill-hazard): first lookup only
  let x = b[i];
  let y = b[j];
  return vec4f(x + y + helper(), u.vals[0].x, 0.0, 1.0);
}
`
  // Module-scope `const N = 4u` must NOT be shadowed by `helper`'s local `const N = 99u`.
  const layouts = computeWgslStructLayout(wgsl)
  assert.equal(layouts.S.fields[0].arrayLength, 4)
  assert.equal(layouts.S.size, 64)

  // `helper`'s local `const i = 1u` must NOT leak into `fs`, `alias Buf` must be recognized,
  // and suppressing `b[i]` must NOT silence the unsuppressed `b[j]`!
  const spillRes = lintWgsl(wgsl, { rules: ['spill-hazard'] })
  assert.equal(spillRes.findings.length, 1)
  assert.equal(spillRes.findings[0].code, 'spill-dynamic-index')
  assert.match(spillRes.findings[0].snippet ?? '', /b\[j\]/)
  assert.equal(spillRes.suppressedCount, 1)
})

test('regression 11, 12 & 13: select nonzero requires both arms, same-line/@id overrides, and exact f16 gap advice', () => {
  // 11. `select` nonzero requires BOTH arms to be nonzero/guarded.
  const badSelect = `
fn f(ok: bool, v: vec3f) -> vec3f {
  let bad = normalize(select(vec3f(0.0), vec3f(1.0), ok));
  let good = normalize(select(vec3f(1.0, 0.0, 0.0), v, dot(v, v) > 1e-6));
  return bad + good;
}
`
  const selRes = lintWgsl(badSelect, { rules: ['nan-hazard'] })
  assert.equal(selRes.findings.length, 1)
  assert.equal(selRes.findings[0].code, 'nan-normalize')
  assert.match(selRes.findings[0].snippet ?? '', /bad = normalize/)

  // 12. Multiple overrides on one line + whitespace inside `@id( 2 )`.
  const ovWgsl = `
override A: bool = false; @id( 2 ) override B: bool = true;
@fragment fn fs() -> @location(0) vec4f { return vec4f(select(0.0, 1.0, A && B)); }
`
  const ovRes = lintWgsl(ovWgsl, { rules: ['complexity'], thresholds: { maxOverrides: 1 } })
  assert.equal(ovRes.complexity.overrides, 2)
  assert.equal(ovRes.complexity.booleanOverrides, 2)
  assert.equal(ovRes.complexity.booleanCombinations, 4)
  assert.ok(ovRes.findings.some((f) => f.code === 'complexity-overrides'))

  // 13. `vec3h` padding advice reports exact `2 B` gap (not hardcoded `4 B`).
  const f16Pad = `
enable f16;
struct HalfPad {
  a: vec3h,
  b: vec2h,
}
@group(0) @binding(0) var<storage, read> s: array<HalfPad>;
@fragment fn fs() -> @location(0) vec4f { return vec4f(f32(s[0].a.x)); }
`
  const f16Res = lintWgsl(f16Pad, { rules: ['struct-abi'] })
  const padFinding = f16Res.findings.find((f) => f.code === 'uniform-vec3-padding')
  assert.ok(padFinding)
  assert.match(padFinding.message, /pack a 2 B scalar tail/)
  assert.doesNotMatch(padFinding.message, /4 B/)
})

test('regression 14: unresolved @size/@align attributes fail explicitly instead of falling back', () => {
  const wgsl = `
struct CustomAttr {
  @size(max(16u, 32u)) a: f32,
  b: f32,
}
@group(0) @binding(0) var<uniform> u: CustomAttr;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.a, u.b, 0.0, 1.0); }
`
  const layouts = computeWgslStructLayout(wgsl)
  assert.equal(layouts.CustomAttr.unresolved, true)
  assert.equal(layouts.CustomAttr.size, null)
  assert.equal(layouts.CustomAttr.fields[0].unresolved, true)
  assert.equal(layouts.CustomAttr.fields[0].unresolvedAttr, '@size(max(16u, 32u))')
  assert.equal(layouts.CustomAttr.fields[1].offset, null)

  const res = lintWgsl(wgsl, { rules: ['struct-abi'] })
  assert.equal(res.status, 'FAIL')
  assert.ok(res.findings.some((f) => f.code === 'unresolved-layout-attr'))
})

test('regression 15: guard inference rejects unsafe compound expressions (a - b, x - 1.0, x - y, x * 2.0)', () => {
  const wgsl = `
fn unsafeCompound(a: vec3f, b: vec3f, x: f32, y: f32) -> vec4f {
  var out = vec3f(0.0);
  if (dot(a, a) > 0.0) {
    out = normalize(a - b);
  }
  var inv = 0.0;
  var p = 0.0;
  if (x > 0.0) {
    inv = inverseSqrt(x - 1.0);
    p = pow(x - y, -1.0);
  }
  var ang = 0.0;
  if (abs(x) <= 1.0) {
    ang = asin(x * 2.0);
  }
  return vec4f(out, inv + p + ang);
}
`
  const res = lintWgsl(wgsl, { rules: ['nan-hazard'] })
  const codes = res.findings.map((f) => f.code).sort()
  assert.deepEqual(codes, ['nan-inverse-sqrt', 'nan-normalize', 'nan-pow', 'nan-trig-domain'])

  // Guarded exact expression still passes cleanly.
  const safe = `
fn safeExact(a: vec3f, x: f32) -> vec4f {
  var out = vec3f(0.0);
  if (dot(a, a) > 0.0) {
    out = normalize(a);
  }
  var s = 0.0;
  if (x > 0.0) {
    s = inverseSqrt(x) + pow(x, -1.0);
  }
  var ang = 0.0;
  if (abs(x) <= 1.0) {
    ang = asin(x);
  }
  return vec4f(out, s + ang);
}
`
  assert.equal(lintWgsl(safe, { rules: ['nan-hazard'] }).findings.length, 0)
})

test('regression 16 & 17: inline shifts inside array<...> template args and private-array function-scoped consts', () => {
  const shiftStruct = `
struct ShiftArr {
  vals: array<vec4f, (1u << 3u)>,
  tail: f32,
}
@group(0) @binding(0) var<uniform> u: ShiftArr;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.vals[0].xyz, u.tail); }
`
  const layouts = computeWgslStructLayout(shiftStruct)
  assert.equal(layouts.ShiftArr.unresolved, false)
  assert.equal(layouts.ShiftArr.fields.length, 2)
  assert.equal(layouts.ShiftArr.fields[0].arrayLength, 8)
  assert.equal(layouts.ShiftArr.fields[0].size, 128)
  assert.equal(layouts.ShiftArr.fields[1].name, 'tail')
  assert.equal(layouts.ShiftArr.fields[1].offset, 128)
  assert.equal(layouts.ShiftArr.size, 144)

  // Private array indexed by:
  // - function-local `const k = 1u;` -> constant (NOT dynamic!)
  // - parameter `N: u32` shadowing module `const N = 2u;` -> dynamic (MUST flag!)
  const privScoped = `
const N: u32 = 2u;
var<private> scratch: array<f32, 4>;

fn safeLocalConst() -> f32 {
  const k: u32 = 1u;
  return scratch[k];
}

fn shadowedParam(N: u32) -> f32 {
  return scratch[N];
}
`
  const privRes = lintWgsl(privScoped, { rules: ['spill-hazard'] })
  assert.equal(privRes.findings.length, 1)
  assert.equal(privRes.findings[0].code, 'spill-dynamic-index')
  assert.match(privRes.findings[0].snippet ?? '', /scratch\[N\]/)
})

test('regression 18: nested template closers (>>) with trailing commas parse cleanly without swallowing fields', () => {
  const wgsl = `
struct StorageVec3 {
  count: u32,
  items: array<vec3<f32>>,
}

struct StorageAtomic {
  head: u32,
  counters: array<atomic<u32>>,
}

struct StorageNested {
  tag: u32,
  rows: array<array<f32, 4>>,
}

@group(0) @binding(0) var<storage, read> s0: StorageVec3;
@group(0) @binding(1) var<storage, read_write> s1: StorageAtomic;
@group(0) @binding(2) var<storage, read> s2: StorageNested;

fn localNested(i: u32) -> f32 {
  var buf: array<vec3<f32>, 4>;
  return buf[i].x;
}
`
  const layouts = computeWgslStructLayout(wgsl)

  assert.equal(layouts.StorageVec3.unresolved, false)
  assert.equal(layouts.StorageVec3.runtimeSized, true)
  assert.equal(layouts.StorageVec3.fields.length, 2)
  assert.equal(layouts.StorageVec3.fields[1].name, 'items')
  assert.equal(layouts.StorageVec3.fields[1].offset, 16)
  assert.equal(layouts.StorageVec3.fields[1].arrayStride, 16)
  assert.equal(layouts.StorageVec3.fields[1].runtimeSized, true)

  assert.equal(layouts.StorageAtomic.unresolved, false)
  assert.equal(layouts.StorageAtomic.runtimeSized, true)
  assert.equal(layouts.StorageAtomic.fields.length, 2)
  assert.equal(layouts.StorageAtomic.fields[1].name, 'counters')
  assert.equal(layouts.StorageAtomic.fields[1].offset, 4)
  assert.equal(layouts.StorageAtomic.fields[1].arrayStride, 4)
  assert.equal(layouts.StorageAtomic.fields[1].runtimeSized, true)

  assert.equal(layouts.StorageNested.unresolved, false)
  assert.equal(layouts.StorageNested.runtimeSized, true)
  assert.equal(layouts.StorageNested.fields.length, 2)
  assert.equal(layouts.StorageNested.fields[1].name, 'rows')
  assert.equal(layouts.StorageNested.fields[1].offset, 4)
  assert.equal(layouts.StorageNested.fields[1].arrayStride, 16)
  assert.equal(layouts.StorageNested.fields[1].runtimeSized, true)

  const abiRes = lintWgsl(wgsl, { rules: ['struct-abi'] })
  assert.equal(abiRes.findings.length, 0)

  const spillRes = lintWgsl(wgsl, { rules: ['spill-hazard'] })
  assert.equal(spillRes.findings.length, 1)
  assert.equal(spillRes.findings[0].code, 'spill-dynamic-index')
})

// ── Count baseline & --update-baseline gating (#2883) ────────────────────────

test('count baseline: --update-baseline writes schemaVersion 1 counts, gates regressions, and enforces zero-tolerance on struct-abi & spill-hazard', async () => {
  const baselinePath = join(dir, 'counts-baseline.json')
  const baseWgsl = saveFile('count-base.wgsl', `
@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f {
  return vec4f(normalize(v), 1.0);
}
`)

  // 1. --update-baseline creates a compact schemaVersion 1 count baseline (stdout before write).
  let stdoutSeen = ''
  const genRun = await runShaderLint(
    ['--wgsl', baseWgsl, '--update-baseline', baselinePath, '--strict'],
    async (text) => {
      await Promise.resolve()
      assert.equal(existsSync(baselinePath), false, 'stdout must complete before --update-baseline writes')
      stdoutSeen = text
    },
  )
  assert.equal(genRun.exitCode, 0)
  assert.ok(stdoutSeen.includes('PASS (strict)'))
  assert.equal(existsSync(baselinePath), true)
  const written: unknown = JSON.parse(readFileSync(baselinePath, 'utf8'))
  assert.ok(isObject(written) && written.schemaVersion === 1 && isObject(written.shaders) && isObject(written.totals))
  assert.equal(written.totals['struct-abi'], 0)
  assert.equal(written.totals['spill-hazard'], 0)
  assert.equal(written.totals['nan-hazard'], 1)
  assert.equal(written.totals.complexity, 0)

  // Also works via `--baseline <file> --update-baseline`.
  const viaPair = runCli(['--wgsl', baseWgsl, '--baseline', baselinePath, '--update-baseline', '--strict'])
  assert.equal(viaPair.status, 0)

  // 2. Matching counts pass --strict; fewer findings pass --strict and report resolved count.
  const sameRun = runCli(['--wgsl', baseWgsl, '--baseline', baselinePath, '--strict', '--json'])
  assert.equal(sameRun.status, 0)
  const sameJson: unknown = JSON.parse(sameRun.stdout)
  assert.ok(isObject(sameJson) && isObject(sameJson.baseline))
  assert.equal(sameJson.baseline.format, 'counts')
  assert.equal(sameJson.baseline.resolvedCount, 0)
  assert.equal(sameJson.baseline.unchangedCount, 1)

  writeFileSync(baseWgsl, `
@fragment fn fs() -> @location(0) vec4f {
  return vec4f(normalize(vec3f(1.0, 0.0, 0.0)), 1.0);
}
`)
  const improvedRun = runCli(['--wgsl', baseWgsl, '--baseline', baselinePath, '--strict', '--json'])
  assert.equal(improvedRun.status, 0)
  const improvedJson: unknown = JSON.parse(improvedRun.stdout)
  assert.ok(isObject(improvedJson) && isObject(improvedJson.baseline))
  assert.equal(improvedJson.baseline.resolvedCount, 1)
  assert.equal(improvedJson.baseline.unchangedCount, 0)

  // 3. +1 nan-hazard over baseline fails --strict with explicit regression metadata.
  writeFileSync(baseWgsl, `
@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f {
  let a = normalize(v);
  let b = pow(v.x, 2.2);
  return vec4f(a * b, 1.0);
}
`)
  const nanRegress = runCli(['--wgsl', baseWgsl, '--baseline', baselinePath, '--strict', '--json'])
  assert.equal(nanRegress.status, 1)
  const nanJson: unknown = JSON.parse(nanRegress.stdout)
  assert.ok(isObject(nanJson) && isObject(nanJson.baseline) && Array.isArray(nanJson.baseline.regressions))
  assert.equal(nanJson.baseline.regressions.length, 1)
  assert.equal(nanJson.baseline.regressions[0].rule, 'nan-hazard')
  assert.equal(nanJson.baseline.regressions[0].delta, 1)

  // 4. Zero-tolerance rules (struct-abi & spill-hazard) ALWAYS fail --strict even if baseline JSON tampers their counts > 0.
  const tamperedPath = saveFile('tampered-baseline.json', JSON.stringify({
    schemaVersion: 1,
    shaders: {
      [baseWgsl]: { 'struct-abi': 5, 'spill-hazard': 5, 'nan-hazard': 10, complexity: 10 },
    },
  }))
  writeFileSync(baseWgsl, `
struct PaddedU {
  a: vec3f,
  b: vec2f,
}
@group(0) @binding(0) var<uniform> u: PaddedU;
@fragment fn fs() -> @location(0) vec4f { return vec4f(u.a, u.b.x); }
`)
  const structFail = runCli(['--wgsl', baseWgsl, '--baseline', tamperedPath, '--strict'])
  assert.equal(structFail.status, 1)
  assert.match(structFail.stdout, /Baseline Regressions/)

  // --update-baseline --strict refuses to bless a struct-abi or spill-hazard finding.
  const refusePath = join(dir, 'refused-baseline.json')
  const refuseRun = runCli(['--wgsl', baseWgsl, '--update-baseline', refusePath, '--strict'])
  assert.equal(refuseRun.status, 1)
  assert.equal(existsSync(refusePath), false)

  writeFileSync(baseWgsl, `
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  var buf: array<f32, 4>;
  let i = u32(p.x) & 3u;
  return vec4f(buf[i]);
}
`)
  const spillFail = runCli(['--wgsl', baseWgsl, '--baseline', tamperedPath, '--strict'])
  assert.equal(spillFail.status, 1)

  // 5. Errors (e.g. naga compile error) fail even without --strict.
  writeFileSync(baseWgsl, `
@fragment fn fs() -> @location(0) vec4f { return does_not_exist; }
`)
  const errFail = runCli(['--wgsl', baseWgsl, '--validate', '--baseline', baselinePath])
  assert.equal(errFail.status, 1)

  // 6. New shader absent from baseline: passes when clean, fails --strict when warned.
  const newClean = saveFile('new-clean.wgsl', `@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }\n`)
  const newWarn = saveFile('new-warn.wgsl', `@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f { return vec4f(normalize(v), 1.0); }\n`)
  assert.equal(runCli(['--wgsl', newClean, '--baseline', baselinePath, '--strict']).status, 0)
  assert.equal(runCli(['--wgsl', newWarn, '--baseline', baselinePath, '--strict']).status, 1)

  // 7. Usage errors (exit 2) for invalid --update-baseline combinations & malformed count baselines.
  assert.equal(runCli(['--wgsl', newClean, '--update-baseline']).status, 2)
  assert.equal(runCli(['--wgsl', newClean, '--baseline', baselinePath, '--update-baseline', tamperedPath]).status, 2)
  assert.equal(runCli(['--wgsl', newClean, '--out', baselinePath, '--update-baseline', baselinePath]).status, 2)
  const protoBaseline = saveFile('proto-baseline.json', '{"schemaVersion":1,"shaders":{"__proto__":{"nan-hazard":0,"complexity":0}}}')
  assert.equal(runCli(['--wgsl', newClean, '--baseline', protoBaseline]).status, 2)
  const badBaseline = saveFile('bad-baseline.json', '{"schemaVersion":1,"shaders":{"foo":{"nan-hazard":-1,"complexity":0}}}')
  assert.equal(runCli(['--wgsl', newClean, '--baseline', badBaseline]).status, 2)
})

test('committed shader-lint-baseline.json stays clean (zero struct-abi & spill-hazard) and passes --all --validate --strict', async () => {
  const repoBaselinePath = fileURLToPath(new URL('./shader-lint-baseline.json', import.meta.url))
  const parsed: unknown = JSON.parse(readFileSync(repoBaselinePath, 'utf8'))
  assert.ok(isObject(parsed) && parsed.schemaVersion === 1 && isObject(parsed.totals) && isObject(parsed.shaders))
  assert.equal(parsed.totals['struct-abi'], 0)
  assert.equal(parsed.totals['spill-hazard'], 0)

  const run = await runShaderLint(
    ['--all', '--validate', '--baseline', repoBaselinePath, '--strict', '--json'],
    () => {},
  )
  assert.equal(run.exitCode, 0)
  assert.ok(run.report)
  assert.equal(run.report.totals.errors, 0)
  assert.equal(run.report.totals.byRule['struct-abi'], 0)
  assert.equal(run.report.totals.byRule['spill-hazard'], 0)
  assert.equal(run.report.passed, true)
  const rebuilt = buildCountBaseline(run.report.shaders)
  assert.equal(rebuilt.totals['struct-abi'], 0)
  assert.equal(rebuilt.totals['spill-hazard'], 0)
})

test('review regressions: --out/--update-baseline symlink & hard-link alias rejection and repeated --wgsl baseline deduplication', () => {
  const wgslPath = saveFile('dup-target.wgsl', `
@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f {
  return vec4f(normalize(v), 1.0);
}
`)
  const spillWgsl = saveFile('alias-spill.wgsl', `
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  var buf: array<f32, 4>;
  let i = u32(p.x) & 3u;
  return vec4f(buf[i]);
}
`)

  // 1. Symlink, symlinked parent dir, dangling symlink, and hard-link aliases between --out and --update-baseline must exit 2
  //    without overwriting the existing baseline file on a failed --strict run.
  const realDir = join(dir, 'alias-real')
  mkdirSync(realDir, { recursive: true })
  const baseFile = join(realDir, 'baseline.json')
  const sentinel = '{"schemaVersion":1,"shaders":{}}\n'
  writeFileSync(baseFile, sentinel)

  const symFile = join(dir, 'baseline-sym.json')
  symlinkSync(baseFile, symFile)
  const hardFile = join(dir, 'baseline-hard.json')
  linkSync(baseFile, hardFile)
  const symDir = join(dir, 'alias-dir-sym')
  symlinkSync(realDir, symDir)
  const viaSymDir = join(symDir, 'new-baseline.json')
  const viaRealDir = join(realDir, 'new-baseline.json')
  const danglingSym = join(dir, 'dangling-sym.json')
  symlinkSync(viaRealDir, danglingSym)

  for (const [outArg, updateArg] of [
    [symFile, baseFile],
    [hardFile, baseFile],
    [viaSymDir, viaRealDir],
    [danglingSym, viaRealDir],
  ] as const) {
    const res = runCli(['--wgsl', spillWgsl, '--out', outArg, '--update-baseline', updateArg, '--strict'])
    assert.equal(res.status, 2, `expected exit 2 for alias pair (${outArg}, ${updateArg}), got ${res.status}`)
    assert.match(res.stderr, /cannot point to the same file/)
  }
  assert.equal(readFileSync(baseFile, 'utf8'), sentinel, 'failed alias checks must leave existing baseline untouched')

  // 2. Repeated --wgsl inputs deduplicate cleanly and keep baseline totals strictly equal to the sum of shaders.
  const dupBase = join(dir, 'dup-baseline.json')
  const dupRun = runCli(['--wgsl', wgslPath, '--wgsl', wgslPath, '--update-baseline', dupBase, '--strict'])
  assert.equal(dupRun.status, 0)
  const parsed: unknown = JSON.parse(readFileSync(dupBase, 'utf8'))
  assert.ok(isObject(parsed) && isObject(parsed.totals) && isObject(parsed.shaders))
  assert.equal(Object.keys(parsed.shaders).length, 1)
  assert.equal(parsed.totals['nan-hazard'], 1)

  // Direct buildCountBaseline call with duplicate shader keys also keeps totals === sum(shaders).
  const r = lintWgsl(`@fragment fn fs(@location(0) v: vec3f) -> @location(0) vec4f { return vec4f(normalize(v), 1.0); }\n`, {
    shader: 'dup.wgsl',
  })
  const built = buildCountBaseline([r, r])
  assert.equal(Object.keys(built.shaders).length, 1)
  assert.equal(built.totals['nan-hazard'], 1)
})

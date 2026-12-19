// Env-probe rolling schedule and tiered cubemap sizing (#584): driving never forces a 6-face warmup,
// rolling faces wrap modulo 6, cuts and sun/weather changes still warm all 6, and 64/128/256 size right.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  createEnvProbePlanState,
  ENV_PROBE_FACES,
  ENV_PROBE_MIPS,
  ENV_PROBE_MOVE_THRESHOLD,
  ENV_PROBE_SIZE,
  ENV_PROBE_VRAM_BYTES,
  envProbeBytesForSize,
  envProbeMipsForSize,
  envProbeSizeForTier,
  planEnvProbe,
} from '../page/env-probe.ts'
import { reflCode } from '../page/march-trace/refl.ts'
import { GLOBALS, AIR, GLASS, LIGHT, NOISE } from '../page/march/wgsl-lib.ts'
import { LANDMARK_LIGHT } from '../page/march/materials.ts'
import { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES } from '../page/march/config.ts'

const input = (over = {}) => ({
  worldPos: [0, 0, 0],
  anchor: [0, 0, 0],
  fineScale: 1,
  cameraCut: false,
  sunDir: [0.3, 0.8, 0.2],
  day: 1,
  fog: 0,
  rain: 0,
  cloud: 0.2,
  ...over,
})

for (const fpf of [1, 2]) {
  test(`driving 50 m over 20 frames never warms (facesPerFrame=${fpf})`, () => {
    const st = createEnvProbePlanState()
    const first = planEnvProbe(st, input(), fpf)
    assert.equal(first.isWarmup, true)
    assert.equal(first.faceCount, 6)
    // 50 m = 500 fine cells; 25 cells (2.5 m) a frame, well past the old 30-cell move threshold over a few frames.
    const step = 500 / 20
    assert.ok(step * 2 > ENV_PROBE_MOVE_THRESHOLD)
    for (let f = 1; f <= 20; f++) {
      const x = f * step
      const p = planEnvProbe(st, input({ worldPos: [x, 12, 0.5 * x] }), fpf)
      assert.equal(p.isWarmup, false, `frame ${f} warmed`)
      assert.equal(p.faceCount, fpf, `frame ${f} traced ${p.faceCount} faces`)
      assert.notEqual(p.faceCount, 6)
      // The origin follows the probe every frame.
      assert.deepEqual(p.originAnchorRel, [x, 12, 0.5 * x])
    }
    assert.equal(st.warmups, 1)
  })
}

test('rolling faces wrap modulo 6 (1 and 2 faces a frame)', () => {
  const one = createEnvProbePlanState()
  planEnvProbe(one, input(), 1)
  const starts1 = Array.from({ length: 8 }, () => planEnvProbe(one, input(), 1).faceStart)
  assert.deepEqual(starts1, [0, 1, 2, 3, 4, 5, 0, 1])

  const two = createEnvProbePlanState()
  planEnvProbe(two, input(), 2)
  const starts2 = Array.from({ length: 4 }, () => planEnvProbe(two, input(), 2).faceStart)
  assert.deepEqual(starts2, [0, 2, 4, 0])

  // A 2-face slice starting at face 5 covers faces 5 and 0, then continues at 1.
  const odd = createEnvProbePlanState()
  planEnvProbe(odd, input(), 1)
  for (let i = 0; i < 5; i++) planEnvProbe(odd, input(), 1)
  assert.equal(odd.nextFace, 5)
  const wrap = planEnvProbe(odd, input(), 2)
  assert.deepEqual([wrap.faceStart, wrap.faceCount], [5, 2])
  const faces = Array.from({ length: wrap.faceCount }, (_, z) => (wrap.faceStart + z) % ENV_PROBE_FACES)
  assert.deepEqual(faces, [5, 0])
  assert.equal(odd.nextFace, 1)
})

test('facesPerFrame clamps to 1..6', () => {
  for (const [ask, want] of [[0, 1], [-3, 1], [NaN, 1], [2.7, 2], [9, 6]]) {
    const st = createEnvProbePlanState()
    planEnvProbe(st, input(), ask)
    assert.equal(planEnvProbe(st, input(), ask).faceCount, want, `ask ${ask}`)
  }
})

test('camera cuts and sun/weather changes still warm all 6 faces', () => {
  const st = createEnvProbePlanState()
  planEnvProbe(st, input(), 2)
  planEnvProbe(st, input(), 2)
  const cut = planEnvProbe(st, input({ cameraCut: true }), 2)
  assert.deepEqual([cut.isWarmup, cut.faceStart, cut.faceCount], [true, 0, 6])
  assert.equal(planEnvProbe(st, input(), 2).isWarmup, false)
  for (const change of [{ sunDir: [0.3, 0.6, 0.5] }, { day: 0.5 }, { fog: 0.4 }, { rain: 0.5 }, { cloud: 0.9 }]) {
    const s = createEnvProbePlanState()
    planEnvProbe(s, input(), 1)
    planEnvProbe(s, input(), 1)
    const p = planEnvProbe(s, input(change), 1)
    assert.deepEqual([p.isWarmup, p.faceCount], [true, 6], JSON.stringify(change))
  }
})

test('tiered sizes, mips and VRAM bytes', () => {
  assert.equal(envProbeSizeForTier('phone'), 64)
  assert.equal(envProbeSizeForTier('tablet'), 128)
  assert.equal(envProbeSizeForTier('xr'), 128)
  assert.equal(envProbeSizeForTier('desktop'), 256)
  assert.equal(envProbeSizeForTier('ultra'), 256)
  assert.equal(envProbeMipsForSize(64), 5)
  assert.equal(envProbeMipsForSize(128), 6)
  assert.equal(envProbeMipsForSize(256), 7)
  // Legacy exports are unchanged (scratch texture removed in #1182: 1 compute pass, 0 copies).
  assert.equal(ENV_PROBE_SIZE, 64)
  assert.equal(ENV_PROBE_MIPS, 5)
  assert.equal(ENV_PROBE_VRAM_BYTES, 261888)
  // rgba16float (8 B/texel) x 6 faces, mip chain down to 4 px, zero scratch texture.
  const chain = (s, n) => { let t = 0; for (let i = 0; i < n; i++, s >>= 1) t += s * s * 6 * 8; return t }
  assert.equal(envProbeBytesForSize(64), 261888)
  assert.equal(envProbeBytesForSize(64), chain(64, 5))
  assert.equal(envProbeBytesForSize(128), chain(128, 6))
  assert.equal(envProbeBytesForSize(256), chain(256, 7))
  assert.equal(envProbeBytesForSize(256), 4194048)
})

function extractWgslFn(wgsl, fnName) {
  const start = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(start >= 0, `expected WGSL function fn ${fnName}(`)
  const openBrace = wgsl.indexOf('{', start)
  assert.ok(openBrace >= 0, `expected opening brace for ${fnName}`)
  let depth = 0
  for (let i = openBrace; i < wgsl.length; i++) {
    const ch = wgsl[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return wgsl.slice(start, i + 1)
    }
  }
  assert.fail(`unbalanced braces in WGSL function ${fnName}`)
}

function assertBalancedBraces(text, label) {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    assert.ok(depth >= 0, `${label}: stray closing brace at char ${i}`)
  }
  assert.equal(depth, 0, `${label}: unbalanced braces (final depth ${depth})`)
}

test('reflLitHit & cs_env_probe night near-field spill, HDR headroom & bind-group safety (#2095)', () => {
  const mockWorld = {
    options: { grid: [8, 4, 8], fine: 0, bricks: false, fineSun: false, surveyedWalls: true },
  }
  const wgsl = reflCode(mockWorld, {
    GLOBALS,
    LIGHT,
    GLASS,
    AIR,
    NOISE,
    LANDMARK_LIGHT,
    sunlitText: () => 'fn sunlit(p: vec3f, n: vec3f, L: u32) -> f32 { return 1.0; }',
    PANE_LIGHT,
    LIT_LETTERS,
    EDITS,
    TRIES,
  }, false)

  assertBalancedBraces(wgsl, 'reflCode WGSL')

  const litHitFn = extractWgslFn(wgsl, 'reflLitHit')
  const envProbeFn = extractWgslFn(wgsl, 'cs_env_probe')
  const reflTraceFn = extractWgslFn(wgsl, 'cs_refl_trace')
  for (const [name, body] of [['reflLitHit', litHitFn], ['cs_env_probe', envProbeFn], ['cs_refl_trace', reflTraceFn]]) {
    assert.doesNotMatch(body, /\b(?:let|var)\s+(?:patch|half|far|filter|sample|cast|pass|from)\s*[:=]/, `${name}: no reserved WGSL identifiers`)
  }

  // Distance-capped (< 320 cells = 32 m) near-field night neon & wet-street spill in reflLitHit.
  assert.match(litHitFn, /hit\.t\s*<\s*320\.0/, 'reflLitHit caps near-field night spill at hit.t < 320.0')
  assert.match(litHitFn, /neonLight\s*\(/, 'reflLitHit evaluates Globals-bound neonLight blade wash')
  assert.match(litHitFn, /streetSpill|wetSpecGlint/, 'reflLitHit evaluates near-field wet-street night spill')

  // Lifted night neon sign & streetlamp HDR headroom for envProbeTex car clearcoat reflections.
  assert.doesNotMatch(litHitFn, /if\s*\(isSign\)\s*\{[^}]*\*\s*3\.2\s*\*\s*dark/, 'isSign night HDR lifted above legacy 3.2')
  assert.doesNotMatch(litHitFn, /stuff\s*==\s*15u\s*&&\s*!isSign\)\s*\{\s*col\s*\+=\s*vec3f\(1\.0,\s*0\.85,\s*0\.60\)\s*\*\s*10\.5\s*\*\s*dark/, 'streetlamp night HDR lifted above legacy 10.5')
  assert.match(envProbeFn, /vec3f\(\s*48\.0\s*\)/, 'cs_env_probe lifts envProbeOut HDR ceiling from 24.0 to 48.0')

  // Bind-group validation guard: envProbeLayout1 only binds group 1 bindings 1, 14, 15 (no binding 16 localLights).
  const stripComments = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(stripComments(litHitFn), /\blocalLights\b|\bevalLocalLights\b|\bwetLampHeads\b/, 'reflLitHit must not statically reference localLights (missing from envProbeLayout1)')
  assert.doesNotMatch(stripComments(envProbeFn), /\blocalLights\b|\bevalLocalLights\b|\bwetLampHeads\b/, 'cs_env_probe must not statically reference localLights (missing from envProbeLayout1)')

  // cs_refl_trace DOES bind localLights at @group(1) @binding(16) and evaluates distance-capped local light spill.
  assert.match(wgsl, /fn\s+evalLocalLights\s*\(/, 'reflCode includes shared evalLocalLights helper')
  assert.match(reflTraceFn, /hitR\.t\s*<\s*320\.0/, 'cs_refl_trace caps local-light spill at hitR.t < 320.0')
  assert.match(reflTraceFn, /evalLocalLights\s*\(/, 'cs_refl_trace evaluates near-field localLights spill')
})

test('froxel-fog cs_inject boosts crimson taillight/brake & twin headlight scattering in rain & kind==3 drift smoke (#2095)', () => {
  const src = readFileSync(new URL('../page/froxel-fog.ts', import.meta.url), 'utf8')
  const injectStart = src.indexOf('const INJECT_WGSL =')
  const integrateStart = src.indexOf('const INTEGRATE_WGSL =')
  assert.ok(injectStart >= 0 && integrateStart > injectStart, 'found INJECT_WGSL block in froxel-fog.ts')
  const injectBlock = src.slice(injectStart, integrateStart)

  // Strip JS template interpolations (${...}) before checking WGSL brace balance.
  const wgslOnly = injectBlock.replace(/\$\{[^}]+\}/g, '0')
  const csInjectFn = extractWgslFn(wgslOnly, 'cs_inject')
  assertBalancedBraces(csInjectFn, 'froxel-fog cs_inject WGSL')

  // Kind 3 drift-smoke tracking & isotropic internal glow.
  assert.match(csInjectFn, /var\s+driftSmokeMask\s*=/, 'tracks driftSmokeMask for kind == 3 drift-smoke wakes')
  assert.match(csInjectFn, /w\.extra\.x\s*>=\s*2\.5[\s\S]*?driftSmokeMask\s*=/, 'accumulates driftSmokeMask inside kind == 3 wake branch')

  // Crimson taillight/brake & twin headlight classification inside rain curtains and drift-smoke wakes.
  assert.match(csInjectFn, /let\s+isCrimson\s*=/, 'classifies saturated crimson taillight/brake lights')
  assert.match(csInjectFn, /let\s+isHeadlight\s*=/, 'classifies focused twin headlights')
  assert.match(csInjectFn, /let\s+rainMist\s*=/, 'computes rain-curtain / rain-mist scattering factor from coastalAtmo.x')
  assert.match(csInjectFn, /crimsonMedium[\s\S]*?driftSmokeMask[\s\S]*?rainMist/, 'boosts crimson taillights/brakes inside drift smoke and rain')
  assert.match(csInjectFn, /headMedium[\s\S]*?rainMist/, 'boosts twin headlights inside rain curtains')

  // Chromaticity lock + uniform-RGB soft-shoulder prevents washing out crimson to white/pink, gated by darkness & zero-safe (#2095 review).
  assert.match(csInjectFn, /let\s+nightScale\s*=\s*clamp\(\s*nightVolWeight/, 'gates crimson/headlight medium boost by nightScale')
  assert.match(csInjectFn, /crimsonMedium\s*=\s*isCrimson\s*\*\s*nightScale/, 'daylight (nightScale=0) adds zero crimson amplification')
  assert.match(csInjectFn, /chromaLock\s*=\s*isCrimson\s*\*\s*nightScale/, 'daylight (nightScale=0) applies zero crimson chroma suppression')
  assert.match(csInjectFn, /if\s*\(\s*crPeak\s*>\s*1\.6\s*\)\s*\{[\s\S]*?\/\s*crPeak/, 'guards crPeak division behind if (crPeak > 1.6) rather than eager select')
  assert.doesNotMatch(csInjectFn, /select\([^;]*\/\s*crPeak/, 'must not divide by crPeak inside eager select()')
  assert.match(csInjectFn, /crimsonLightAccum/, 'separates crimson taillight accumulation for chromaticity-preserving soft-shoulder')
  assert.match(csInjectFn, /rawCrimsonScatter\s*\*\s*crScale/, 'soft-shoulders crimson peak uniformly across RGB to avoid white/pink washout')

  // Near-field chase-cam smoke coverage: ambientNearDist fades ambient fog while SF froxel nearDist covers 4-6 m behind chase camera (#2095 review).
  assert.match(csInjectFn, /let\s+ambNear\s*=\s*u\.timing\.z/, 'cs_inject reads ambientNearDist from u.timing.z')
  const sfFroxelSrc = readFileSync(new URL('../../games/voxels-world/places/sf/main/frame-froxel.ts', import.meta.url), 'utf8')
  assert.match(sfFroxelSrc, /const\s+nearDist\s*=\s*(?:2[0-9]|3[0-5])\b/, 'SF frame-froxel nearDist starts <= 35 cells so 4-6 m chase-cam smoke is inside the froxel volume')
  assert.match(sfFroxelSrc, /froxelUpdateParamsScratch\.ambientNearDist\s*=\s*ambientNearDist/, 'SF frame-froxel passes ambientNearDist so atmospheric fog stays clear of the hero car')
})

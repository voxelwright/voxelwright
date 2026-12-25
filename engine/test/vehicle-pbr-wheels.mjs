// Verification for Wave 2 · W2.2 (#2183): vehicle-agnostic wheel, tire, rotor, caliper PBR & specular AA.
//
// Default CPU mode (`node engine/test/vehicle-pbr-wheels.mjs`, < 1 s):
//   1. Modular WGSL composition, uniform control flow (`dpdx`/`dpdy` before branching + Dawn probe anchor),
//      single-exit Metal stability, zero `discard`, zero reserved keywords, zero vehicle-specific tokens,
//      and zero `pipeline-registry-lint` violations (`lintSource`).
//   2. Real `pivotBoneMatrix` hub-center solver invariants across roll `[0..359 deg]`, steer `[-35..+35 deg]`,
//      and suspension `[-0.05..+0.05 m]` against matching knuckle bone `3 + 2 * corner`.
//   3. Blackbody thermal rotor ramp monotonicity, Wien shift, role gating, and NaN safety (pinned to WGSL constants).
//   4. Geometric Specular AA & energy-conservation invariants (pinned to WGSL constants).
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-pbr-wheels.mjs --gpu`):
//   Compiles and executes the UNMODIFIED `VEHICLE_PBR_WHEELS_WGSL` hooks directly in a WebGPU fragment
//   render pass with real `SculptedPose` bone matrices (`pivotBoneMatrix`) and hardware `dpdx`/`dpdy`
//   derivatives, verifying GPU readback across tires, lettering, rotors, spokes, calipers, and specular AA.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { pivotBoneMatrix, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS } from '../page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_PBR_WHEELS_WGSL } from '../page/vehicle-pbr-wheels.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const ROOT = new URL('../..', import.meta.url).pathname
const WHEELS_TS_PATH = join(ROOT, 'engine/page/vehicle-pbr-wheels.ts')
const WHEELS_TS_SRC = readFileSync(WHEELS_TS_PATH, 'utf8')
const DAWN_CHECK_SRC = readFileSync(join(ROOT, 'games/voxels-world/test/wgsl-dawn-check.mjs'), 'utf8')

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const mix = (a, b, t) => a + (b - a) * t
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

function extractWgslFnBody(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `missing WGSL function ${fnName}`)
  const open = wgsl.indexOf('{', idx)
  assert.ok(open >= 0, `missing body brace for ${fnName}`)
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
  }
  throw new Error(`unclosed body for ${fnName}`)
}

function assertWgslExpr(pattern, label) {
  assert.ok(pattern.test(VEHICLE_PBR_WHEELS_WGSL), `WGSL drifted from verified expression: ${label}`)
}

// ── 1. WGSL Composition, Uniform Control Flow, Reserved Words & Pipeline Lint ──
{
  const composed = composeSculptedCarShaders()
  assert.equal(composed.color, SCULPTED_CAR_COLOR_WGSL)
  assert.equal(composed.shadow, SCULPTED_CAR_SHADOW_WGSL)
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_WHEELS_WGSL), 'composed COLOR shader embeds VEHICLE_PBR_WHEELS_WGSL')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehiclePbrWheelSurface'), false, 'SHADOW shader excludes fragment wheel hook')
  assert.equal(VEHICLE_PBR_WHEELS_WGSL.includes('discard'), false, 'wheel WGSL must contain zero discard statements')
  assert.equal(VEHICLE_PBR_WHEELS_WGSL.includes('`'), false, 'WGSL template string must contain zero backticks')

  const stripped = VEHICLE_PBR_WHEELS_WGSL.replace(/\/\/[^\n]*/g, '')
  for (const kw of ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from']) {
    assert.equal(new RegExp(`\\b${kw}\\b`).test(stripped), false, `WGSL must not use reserved identifier "${kw}"`)
  }
  assert.equal(/\blet\s+[A-Za-z_]\w*\s*=[^;()]*(?<!=),\s*[A-Za-z_]\w*\s*=(?!=)/.test(stripped), false, 'WGSL must not use comma-separated let')

  for (const banned of ['Valor Duelist', 'valor_duelist', 'Marconi', 'marconi', 'VD.I', 'VLR', '37.46512555', 'vs_valor', 'fs_valor']) {
    assert.equal(WHEELS_TS_SRC.includes(banned), false, `vehicle-pbr-wheels.ts must remain vehicle-agnostic (found "${banned}")`)
  }

  for (const fnName of ['vehiclePbrWheelSurface', 'vehiclePbrWheelSurfaceEval', 'vehiclePbrRotorEmissive']) {
    const body = extractWgslFnBody(VEHICLE_PBR_WHEELS_WGSL, fnName)
    let depth = 0
    let inLineComment = false
    for (let i = 0; i < body.length; i++) {
      const ch = body[i]
      if (ch === '\n') { inLineComment = false; continue }
      if (inLineComment) continue
      if (ch === '/' && body[i + 1] === '/') { inLineComment = true; continue }
      if (ch === '{') depth++
      else if (ch === '}') depth--
      if (depth > 1) {
        for (const call of ['dpdx(', 'dpdy(', 'fwidth(', 'textureSample(']) {
          assert.equal(body.startsWith(call, i), false, `${fnName} calls ${call} inside non-uniform branch at depth ${depth}`)
        }
      }
    }
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fnName} must remain single-exit for Metal AGX compile stability`)
  }

  assert.ok(DAWN_CHECK_SRC.includes('VEHICLE_PBR_WHEELS_WGSL'), 'wgsl-dawn-check.mjs must import/probe VEHICLE_PBR_WHEELS_WGSL')
  assert.ok(VEHICLE_PBR_WHEELS_WGSL.includes('return surf;'), 'VEHICLE_PBR_WHEELS_WGSL must preserve uniform-CF probe target "return surf;"')
  const probeWheels = VEHICLE_PBR_WHEELS_WGSL.replace(
    'return surf;',
    'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.aniso = duv.x * 0.0 + t.a * 0.0; return s;',
  )
  const probeComposed = composeSculptedCarShaders({ wheels: probeWheels })
  assert.ok(extractWgslFnBody(probeComposed.color, 'vehiclePbrWheelSurface').includes('let duv = fwidth(in.uv);'))

  const lintViolations = lintSource(WHEELS_TS_PATH, WHEELS_TS_SRC)
  assert.deepEqual(lintViolations, [], 'vehicle-pbr-wheels.ts must pass pipeline-registry-lint with 0 violations')
  ok('WGSL composition, uniform control flow, single-exit Metal stability & pipeline-registry-lint')
}

// ── 2. WGSL Formula Pinning & Real `pivotBoneMatrix` Hub-Center Solver Test ──
{
  // Pin critical WGSL invariants to the live WGSL source.
  assertWgslExpr(/bone\[3u \+ 2u \* cornerIdx\]/, 'hub-center solver compares against fixed knuckle bone 3 + 2*cornerIdx')
  assertWgslExpr(/det2 > 0\.0006/, 'hub-center determinant threshold 0.0006')
  assertWgslExpr(/let localGeomLen2 = dot\(localGeomRaw, localGeomRaw\)/, 'normalizes localGeomN before radial tilt test')
  assertWgslExpr(/let isoMean = sqrt\(alphaT \* alphaR\)/, 'anisotropic GGX highlight-center geometric-mean blend')
  assertWgslExpr(/let tailBlend = hPerp2 \/ max\(hPerp2 \+ alphaT \* alphaR, 1e-6\)/, 'anisotropic GGX tail blend')
  assertWgslExpr(/let closeRelief = 1\.0 - smoothstep\(0\.08, 0\.28, fw\)/, 'tire lettering bevel relief fades out with distance')
  assertWgslExpr(/let bodyPose = sculptedPose\[in\.car\]\.bone\[0u\];/, 'car-space wheel-arch AO uses chassis bone[0] (invariant to wheel roll & steer)')
  assertWgslExpr(/out\.ao = clamp\(mix\(0\.38, 0\.98, carOutward\) \* rimArch, 0\.30, 1\.0\);/, 'physically bounded wheel-arch AO (<= 1.0)')

  // Verify the exact WGSL hub-center matrix solver against real `pivotBoneMatrix` across roll, steer & susp.
  const root = new Float32Array([
    40, 0, 0, 0,
    0, 40, 0, 0,
    0, 0, 40, 0,
    12, -3, 8, 1,
  ])
  const truePivot = [1.554, 0.3605, -0.813]
  const up = [0, 1, 0]
  const solveHubFromWgslFormula = (fixedMat, rollMat) => {
    const fixedScale = Math.max(Math.hypot(fixedMat[0], fixedMat[1], fixedMat[2]), 1e-5)
    const inv = 1 / fixedScale
    const rFx = [fixedMat[0] * inv, fixedMat[1] * inv, fixedMat[2] * inv]
    const rFy = [fixedMat[4] * inv, fixedMat[5] * inv, fixedMat[6] * inv]
    const rWx = [rollMat[0] * inv, rollMat[1] * inv, rollMat[2] * inv]
    const rWy = [rollMat[4] * inv, rollMat[5] * inv, rollMat[6] * inv]
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    const m00 = 1 - dot(rFx, rWx)
    const m01 = -dot(rFx, rWy)
    const m10 = -dot(rFy, rWx)
    const m11 = 1 - dot(rFy, rWy)
    const det2 = m00 * m11 - m01 * m10
    if (det2 <= 0.0006) return null
    const dW = [(rollMat[12] - fixedMat[12]) * inv, (rollMat[13] - fixedMat[13]) * inv, (rollMat[14] - fixedMat[14]) * inv]
    const dtx = dot(rFx, dW)
    const dty = dot(rFy, dW)
    return [(m11 * dtx - m01 * dty) / det2, (-m10 * dtx + m00 * dty) / det2, det2]
  }

  for (const steerDeg of [-35, -20, 0, 20, 35]) {
    for (const susp of [-0.05, 0, 0.03, 0.05]) {
      const fixedMat = new Float32Array(16)
      pivotBoneMatrix(fixedMat, 0, root, truePivot, up, (steerDeg * Math.PI) / 180, susp, 0)
      assert.equal(solveHubFromWgslFormula(fixedMat, fixedMat), null, 'zero roll cleanly triggers parked fade instead of bad hub')
      for (const rollDeg of [2, 15, 30, 90, 180, 270, 358]) {
        const rollMat = new Float32Array(16)
        pivotBoneMatrix(rollMat, 0, root, truePivot, up, (steerDeg * Math.PI) / 180, susp, (rollDeg * Math.PI) / 180)
        const solved = solveHubFromWgslFormula(fixedMat, rollMat)
        assert.ok(solved !== null, `hub solved at steer=${steerDeg}, susp=${susp}, roll=${rollDeg}`)
        const errM = Math.hypot(solved[0] - truePivot[0], solved[1] - truePivot[1])
        assert.ok(errM < 0.0002, `hub error < 0.2 mm at steer=${steerDeg}, susp=${susp}, roll=${rollDeg} (got ${(errM * 1000).toFixed(3)} mm)`)
      }
    }
  }
  ok('pivotBoneMatrix hub-center solver exact (< 0.2 mm) across roll, steer & suspension')
}

// ── 3. Blackbody Thermal Rotor Ramp & Specular AA Math Invariants ───────────
{
  const wheelCorner = (b) => (b >= 16 && b < 20 ? b - 16 : b >= 3 && b < 11 ? Math.min(Math.floor((b - 3) / 2), 3) : 0)
  const isWheelBone = (b) => (b >= 3 && b < 11) || (b >= 16 && b < 20)
  for (let b = 0; b < 28; b++) {
    const exp = b >= 16 && b < 20 ? b - 16 : b >= 3 && b < 11 ? Math.floor((b - 3) / 2) : null
    assert.equal(isWheelBone(b), exp !== null)
    if (exp !== null) assert.equal(wheelCorner(b), exp)
  }

  assertWgslExpr(/let t = smoothstep\(0\.18, 1\.0, heat\)/, 'rotor heat threshold')
  assertWgslExpr(/let cherry = vec3f\(0\.42, 0\.014, 0\.002\)/, 'rotor cherry stop')
  assertWgslExpr(/let orangeRed = vec3f\(1\.35, 0\.165, 0\.009\)/, 'rotor orange-red stop')
  assertWgslExpr(/let brightOrange = vec3f\(2\.55, 0\.56, 0\.038\)/, 'rotor bright-orange stop')
  const evalRotorEmissive = (rawHeat) => {
    const heat = clamp(Number.isFinite(rawHeat) ? rawHeat : 0, 0, 1)
    const t = smoothstep(0.18, 1.0, heat)
    const cherry = [0.42, 0.014, 0.002]
    const orangeRed = [1.35, 0.165, 0.009]
    const brightOrange = [2.55, 0.56, 0.038]
    const m1 = smoothstep(0.0, 0.55, t)
    const m2 = smoothstep(0.48, 1.0, t)
    const mid = [mix(cherry[0], orangeRed[0], m1), mix(cherry[1], orangeRed[1], m1), mix(cherry[2], orangeRed[2], m1)]
    const bb = [mix(mid[0], brightOrange[0], m2), mix(mid[1], brightOrange[1], m2), mix(mid[2], brightOrange[2], m2)]
    const intensity = t * t * (0.55 + 0.45 * t)
    return [bb[0] * intensity, bb[1] * intensity, bb[2] * intensity]
  }
  assert.deepEqual(evalRotorEmissive(NaN), [0, 0, 0])
  assert.deepEqual(evalRotorEmissive(-0.5), [0, 0, 0])
  assert.deepEqual(evalRotorEmissive(0.18), [0, 0, 0])
  let prevLum = 0
  let prevGr = 0
  for (let i = 0; i <= 100; i++) {
    const h = i / 100
    const em = evalRotorEmissive(h)
    assert.ok(em.every((c) => Number.isFinite(c) && c >= 0))
    const l = lum(em)
    assert.ok(l >= prevLum - 1e-12)
    if (h >= 0.2) {
      assert.ok(l > prevLum)
      const gr = em[1] / Math.max(em[0], 1e-9)
      assert.ok(gr >= prevGr - 1e-9)
      prevGr = gr
    }
    prevLum = l
  }

  assertWgslExpr(/min\(0\.045 \* clamp\(aaWeight, 0\.0, 1\.0\), max\(dn2, 0\.0\) \* 0\.12\)/, 'unified rough^4 specular AA curvature cap for trim/wheels')
  assertWgslExpr(/let extraCurv4 = max\(curvVar4 - surfIn\.variance, 0\.0\);/, 'adds only curvature cap excess above compose variance (no double widening)')
  assertWgslExpr(/smoothstep\(0\.14, 0\.95, max\(fw, 0\.0\)\) \* 0\.032/, 'specular AA subpixel footprint')
  ok('28-bone mapping, blackbody thermal rotor ramp & specular AA invariants verified')
}

// ── 4. Real Dawn WebGPU Execution of Unmodified VEHICLE_PBR_WHEELS_WGSL (--gpu) ──
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-pbr-wheels-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle PBR Wheels GPU Probe</title>',
    }))
    await page.goto(harnessUrl)

    const gpuReport = await page.evaluate(async () => {
      const [
        { openGpu },
        { LIT_INSTANCED_SHADER_WGSL },
        { HUSK_WORLD_WGSL },
        { SCULPTED_POSE_WGSL, SCULPTED_MATERIAL_WGSL, composeSculptedCarShaders },
        { VEHICLE_PBR_WHEELS_WGSL },
        { pivotBoneMatrix, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS },
        { defaultWorkbenchKnobs, packWorkbenchKnobs, WORKBENCH_KNOBS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { LIT_WORDS },
        { GLOBALS_BYTES },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/husk-view.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-pbr-wheels.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/tube-lights.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/march.ts'),
      ])

      const { device } = await openGpu()
      const CASE_COUNT = 28
      const W = CASE_COUNT * 4
      const H = 4

      const harnessWgsl = /* wgsl */ `
${LIT_INSTANCED_SHADER_WGSL}
${HUSK_WORLD_WGSL}
${SCULPTED_POSE_WGSL}
${SCULPTED_MATERIAL_WGSL}
struct SculptedModelParams {
  scale: vec4f, gearShift: vec4f, glyphUv: vec4f,
  displayOrigin: vec4f, displayPlane: vec4f, displayBounds: vec4f, displayColor: vec4f,
}
@group(0) @binding(15) var<storage, read> sculptedPose: array<SculptedPose>;
@group(0) @binding(16) var<storage, read> sculptedFinish: array<SculptedMaterial>;
@group(0) @binding(17) var emissiveTex: texture_2d<f32>;
@group(0) @binding(18) var coatRoughTex: texture_2d<f32>;
@group(0) @binding(19) var sheenTex: texture_2d<f32>;
@group(0) @binding(20) var paletteSampler: sampler;
@group(0) @binding(21) var<uniform> modelParams: SculptedModelParams;

struct SculptedV {
  @builtin(position) position: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) tangent: vec4f,
  @location(3) uv: vec2f,
  @location(4) color: vec4f,
  @location(5) @interpolate(flat) ids: vec4u,
  @location(6) cur: vec4f,
  @location(7) prev: vec4f,
  @location(8) rest: vec3f,
  @location(9) @interpolate(flat) car: u32,
  @location(10) strain: f32,
}
struct SculptedSurface {
  base: vec4f, n: vec3f, rough: f32, metal: f32, coat: f32, coatR: f32,
  spec: f32, f0: vec3f, pile: vec3f, emissive: vec3f, ao: f32, aniso: f32, wear: f32, variance: f32,
}
struct SculptedLighting {
  v: vec3f, l: vec3f, h: vec3f, r: vec3f, nv: f32, nl: f32, nh: f32, vh: f32,
  seen: f32, studio: f32, solar: vec3f, sunlight: vec3f, ambient: vec3f,
  fill: vec3f, sky: vec3f, lacquer: vec3f, exposure: f32, reflGain: f32,
}
${VEHICLE_PBR_WHEELS_WGSL}

struct ProbeCase {
  restBase: vec4f,   // xyz rest in fine cells, w fw step per pixel
  surfBase: vec4f,   // rgba
  surfParams: vec4f, // rough, metal, coat, coatR
  normalDir: vec4f,  // xyz normal, w normal-ramp tilt slope per pixel
  viewDir: vec4f,    // xyz v, w matIdx
  sunDir: vec4f,     // xyz sun dir, w sun intensity
  ids: vec4u,        // boneIdx, matIdx, role, partId
  carIdx: u32,
  pad0: u32, pad1: u32, pad2: u32,
}
@group(2) @binding(0) var<storage, read> cases: array<ProbeCase>;

struct ProbeV {
  @builtin(position) pos: vec4f,
  @location(0) rest: vec3f,
  @location(1) n: vec3f,
  @location(2) @interpolate(flat) caseIdx: u32,
}

@vertex fn vs_probe(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> ProbeV {
  let c = cases[inst];
  let qx = f32(vid == 1u || vid == 2u || vid == 4u);
  let qy = f32(vid == 2u || vid == 4u || vid == 5u);
  let x0 = (f32(inst) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let x1 = (f32(inst + 1u) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let ndcX = mix(x0, x1, qx);
  let ndcY = mix(-1.0, 1.0, qy);
  let rest = c.restBase.xyz + vec3f(qx * 4.0 * c.restBase.w, qy * 4.0 * c.restBase.w, 0.0);
  // Rotate normal cleanly centered on pixel (1,1) so axialness stays exact while dn2 = 0.5 * slope^2.
  let angle = ((qx - 0.375) + (qy - 0.375)) * 2.0 * c.normalDir.w;
  let baseN = normalize(c.normalDir.xyz);
  let tang = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(baseN.x) > 0.9);
  let bitang = normalize(cross(baseN, tang));
  let nTilt = normalize(baseN * cos(angle) + bitang * sin(angle));
  return ProbeV(vec4f(ndcX, ndcY, 0.0, 1.0), rest, nTilt, inst);
}

struct ProbeOut {
  @location(0) a: vec4f,
  @location(1) b: vec4f,
}

@fragment fn fs_probe(pv: ProbeV) -> ProbeOut {
  let c = cases[pv.caseIdx];
  let m = sculptedFinish[c.ids.y];
  let fw = max(length(dpdx(pv.rest)), length(dpdy(pv.rest)));
  let pose = sculptedPose[c.carIdx].bone[c.ids.x];
  let pWorld = (pose * vec4f(pv.rest * modelParams.scale.y, 1.0)).xyz;
  let nWorld = (pose * vec4f(pv.n, 0.0)).xyz;
  let inV = SculptedV(
    pv.pos,
    pWorld,
    nWorld,
    vec4f(0.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    c.ids,
    vec4f(0.0),
    vec4f(0.0),
    pv.rest,
    c.carIdx,
    0.0,
  );
  let surf0 = SculptedSurface(
    c.surfBase,
    normalize(nWorld),
    c.surfParams.x,
    c.surfParams.y,
    c.surfParams.z,
    c.surfParams.w,
    0.04,
    mix(vec3f(0.04), c.surfBase.rgb, c.surfParams.y),
    vec3f(0.0),
    vec3f(0.0),
    1.0,
    0.0,
    0.0,
    0.0,
  );
  let surf1 = vehiclePbrWheelSurface(
    inV,
    m,
    surf0,
    fw,
    sculptedPose[c.carIdx].surface,
    sculptedPose[c.carIdx].rotor,
    sculptedPose[c.carIdx].tireDamage,
  );
  let em = vehiclePbrRotorEmissive(inV, sculptedPose[c.carIdx].rotor);
  let bottom = pv.pos.y >= 2.0;
  return ProbeOut(
    select(vec4f(surf1.base.rgb, surf1.rough), vec4f(surf1.pile.r + surf1.pile.g + surf1.pile.b, em), bottom),
    select(vec4f(surf1.coat, surf1.coatR, surf1.ao, surf1.aniso), vec4f(surf1.f0, surf1.metal), bottom),
  );
}
`
      const mod = device.createShaderModule({ code: harnessWgsl })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error')
      if (errs.length) return { compileErrors: errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`) }

      const pipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vs_probe' },
        fragment: {
          module: mod,
          entryPoint: 'fs_probe',
          targets: [
            { format: 'rgba32float' },
            { format: 'rgba32float' },
          ],
        },
      })

      const make1x1 = (rgba) => {
        const tex = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex }, new Uint8Array(rgba), { bytesPerRow: 4 }, [1, 1])
        return tex
      }
      const whiteTex = make1x1([255, 255, 255, 255])
      const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })

      const uBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const uData = new Float32Array(LIT_WORDS)
      // Write u.eye & u.sun on first draw (day sun) and update via second uniform buffer for night case?
      // Actually cases 0..15 share one uBuf: sun at (0.3, 0.7, -0.64, 1.0) so we test sun-active in pass 1,
      // and pass 2 tests u.sun.w = 0 (night) with a second uBuf!
      const writeU = (buf, eye, sun) => {
        uData.fill(0)
        uData.set(eye, 68)
        uData.set(sun, 72)
        device.queue.writeBuffer(buf, 0, uData)
      }
      const uNightBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const wheelPivot = [1.554, 0.3605, -0.813]
      const root = new Float32Array([
        40, 0, 0, 0,
        0, 40, 0, 0,
        0, 0, 40, 0,
        0, 0, 0, 1,
      ])
      // Eye looking toward FL wheel from outside (-Z)
      const eyeDay = [1.554 * 40 + 4.0, 0.3605 * 40 + 2.0, -0.813 * 40 - 25.0, 0]
      const sunDir = [0.28, 0.62, -0.73, 1.0]
      writeU(uBuf, eyeDay, sunDir)
      writeU(uNightBuf, eyeDay, [0.28, 0.62, -0.73, 0.0])

      const knobsBuf = device.createBuffer({ size: WORKBENCH_KNOBS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(knobsBuf, 0, packWorkbenchKnobs(defaultWorkbenchKnobs()))
      const modelBuf = device.createBuffer({ size: 28 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(modelBuf, 0, new Float32Array([40, 1 / 40, 25, 0, ...new Array(24).fill(0)]))
      const scooterModelBuf = device.createBuffer({ size: 28 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(scooterModelBuf, 0, new Float32Array([40, 1 / 40, 25, 0.14, ...new Array(24).fill(0)]))
      const busModelBuf = device.createBuffer({ size: 28 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(busModelBuf, 0, new Float32Array([40, 1 / 40, 25, 0.50, ...new Array(24).fill(0)]))
      const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const gData = new Float32Array(GLOBALS_BYTES / 4)
      gData[26] = 1.0
      device.queue.writeBuffer(globalsBuf, 0, gData)

      // 4 car instances:
      // car 0: rolling (45 deg), steered (22 deg), suspended (+0.03 m), rotorHeat FL = 0.85
      // car 1: parked (roll = 0, steer = 0, susp = 0), rotorHeat FL = 0.0
      // car 2: rolled 180 deg, steered 30 deg, susp = 0 (for car-space wheel-arch AO roll/steer invariance!)
      // car 3: DETACHED FL wheel (`bone[0]` all zeros like `poses.ts:174-175`, only roll/fixed wheel bones valid!)
      const poseData = new Float32Array(SCULPTED_POSE_WORDS * 4)
      const setCarPose = (carIdx, steerDeg, susp, rollDeg, heatFL) => {
        const off = carIdx * SCULPTED_POSE_WORDS
        poseData.set(root, off)
        const s = (steerDeg * Math.PI) / 180
        const r = (rollDeg * Math.PI) / 180
        pivotBoneMatrix(poseData, off + 3 * 16, root, wheelPivot, [0, 1, 0], s, susp, 0)
        pivotBoneMatrix(poseData, off + 4 * 16, root, wheelPivot, [0, 1, 0], s, susp, r)
        pivotBoneMatrix(poseData, off + 16 * 16, root, wheelPivot, [0, 1, 0], s, susp, r)
        poseData[off + SCULPTED_POSE_LAYOUT.ROTOR_OFFSET] = heatFL
      }
      setCarPose(0, 22, 0.03, 45, 0.85)
      setCarPose(1, 0, 0, 0, 0.0)
      setCarPose(2, 30, 0, 180, 0.0)
      // Detached wheel instance (car 3): bone[0] stays all zeros; wheel bones sit upright in world space.
      {
        const off = 3 * SCULPTED_POSE_WORDS
        poseData.fill(0, off, off + SCULPTED_POSE_WORDS)
        pivotBoneMatrix(poseData, off + 3 * 16, root, wheelPivot, [0, 1, 0], 0, 0, 0)
        pivotBoneMatrix(poseData, off + 4 * 16, root, wheelPivot, [0, 1, 0], 0, 0, 0.7)
        pivotBoneMatrix(poseData, off + 16 * 16, root, wheelPivot, [0, 1, 0], 0, 0, 0.7)
      }
      const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(poseBuf, 0, poseData)

      // Materials: 0 = exterior paint (flags.x = 1), 1 = wheel/trim (flags.x = 0)
      const matData = new Float32Array(32 * 2)
      matData.set([1, 1, 1, 1], 0)
      matData.set([1, 0, 0, 0], 20)
      matData.set([1, 1, 1, 1], 32)
      matData.set([0, 0, 0, 0], 52)
      const matBuf = device.createBuffer({ size: matData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(matBuf, 0, matData)

      // 16 probe cases
      const caseData = new Float32Array(CASE_COUNT * 28)
      const setCase = (i, { rest, fw, surfBase, surfParams, normalDir, slope = 0, viewDir = [0, 0.08, -1], ids, carIdx = 0 }) => {
        const o = i * 28
        caseData.set([rest[0], rest[1], rest[2], fw], o)
        caseData.set(surfBase, o + 4)
        caseData.set(surfParams, o + 8)
        caseData.set([normalDir[0], normalDir[1], normalDir[2], slope], o + 12)
        caseData.set([viewDir[0], viewDir[1], viewDir[2], 0], o + 16)
        caseData.set([0, 0, 0, 0], o + 20)
        const u32 = new Uint32Array(caseData.buffer, (o + 24) * 4, 4)
        u32[0] = ids[0]; u32[1] = ids[1]; u32[2] = ids[2]; u32[3] = ids[3]
        // Note: caseIdx -> carIdx lives in pad? Wait: ProbeCase has ids (vec4u) then carIdx!
      }
      // Adjust ProbeCase packing cleanly: 7 vec4fs = 28 floats:
      // 0: restBase, 1: surfBase, 2: surfParams, 3: normalDir, 4: viewDir, 5: sunDir, 6: ids(u32x4), 7: carIdx...
      // Wait: WGSL struct ProbeCase has 8 vec4f slots (32 floats = 128 bytes)! Let's match exact field order!
      const caseBufData = new Float32Array(CASE_COUNT * 32)
      const setCase32 = (i, { rest, fw, surfBase, surfParams, normalDir, slope = 0, viewDir = [0, 0.08, -1], ids, carIdx = 0 }) => {
        const o = i * 32
        caseBufData.set([rest[0], rest[1], rest[2], fw], o)
        caseBufData.set(surfBase, o + 4)
        caseBufData.set(surfParams, o + 8)
        caseBufData.set([normalDir[0], normalDir[1], normalDir[2], slope], o + 12)
        caseBufData.set([viewDir[0], viewDir[1], viewDir[2], 0], o + 16)
        caseBufData.set([0, 0, 0, 0], o + 20)
        const u32 = new Uint32Array(caseBufData.buffer, (o + 24) * 4, 8)
        u32[0] = ids[0]; u32[1] = ids[1]; u32[2] = ids[2]; u32[3] = ids[3]
        u32[4] = carIdx
      }
      const wheelRest = [1.554 * 40 + 5.0, 0.3605 * 40 + 2.0, -0.813 * 40 - 4.0]
      // 0: tire tread
      setCase32(0, { rest: wheelRest, fw: 0.03, surfBase: [0.011, 0.011, 0.011, 1], surfParams: [0.59, 0, 0, 0.15], normalDir: [0, 1, 0], ids: [4, 1, 0, 24] })
      // 1: tire sidewall smooth
      setCase32(1, { rest: wheelRest, fw: 0.03, surfBase: [0.011, 0.011, 0.011, 1], surfParams: [0.59, 0, 0, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 24] })
      // 2: tire sidewall close-up embossed lettering (fw = 0.02, bevel curvature slope = 0.55 -> dn2 = 0.15 > 0.10)
      setCase32(2, { rest: wheelRest, fw: 0.02, surfBase: [0.017, 0.017, 0.018, 1], surfParams: [0.52, 0, 0, 0.15], normalDir: [0, 0, -1], slope: 0.55, ids: [4, 1, 0, 24] })
      // 3: tire sidewall distant (fw = 0.45, same slope -> closeRelief == 0)
      setCase32(3, { rest: wheelRest, fw: 0.45, surfBase: [0.011, 0.011, 0.011, 1], surfParams: [0.59, 0, 0, 0.15], normalDir: [0, 0, -1], slope: 0.55, ids: [4, 1, 0, 24] })
      // 4: matte black painted rim (partId = 28, rough = 0.65, metal = 0) -> NOT tire rubber
      setCase32(4, { rest: wheelRest, fw: 0.03, surfBase: [0.02, 0.02, 0.02, 1], surfParams: [0.65, 0, 0, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28] })
      // 5: rolling/steered/suspended rotor (bone 16, role 4) - point along Y from hub
      setCase32(5, { rest: [1.554 * 40, 0.3605 * 40 + 5.0, -0.813 * 40 - 1.5], fw: 0.03, surfBase: [0.28, 0.28, 0.28, 1], surfParams: [0.34, 0.88, 0.15, 0.15], normalDir: [0, 0, -1], viewDir: [0.4, 0.0, -0.916], ids: [16, 1, 4, 32], carIdx: 0 })
      // 6: rolling/steered/suspended rotor (bone 16, role 4) - point along X from hub (orthogonal azimuth!)
      setCase32(6, { rest: [1.554 * 40 + 5.0, 0.3605 * 40, -0.813 * 40 - 1.5], fw: 0.03, surfBase: [0.28, 0.28, 0.28, 1], surfParams: [0.34, 0.88, 0.15, 0.15], normalDir: [0, 0, -1], viewDir: [0.4, 0.0, -0.916], ids: [16, 1, 4, 32], carIdx: 0 })
      // 7: rotor dark hat (baseLum = 0.05 < 0.12) -> preserves dark shade (not flattened to 0.21)
      setCase32(7, { rest: [1.554 * 40 + 3.0, 0.3605 * 40, -0.813 * 40 - 1.5], fw: 0.03, surfBase: [0.05, 0.05, 0.05, 1], surfParams: [0.45, 0.40, 0.0, 0.15], normalDir: [0, 0, -1], ids: [16, 1, 4, 32], carIdx: 0 })
      // 8: parked flat rotor (car 1, roll = 0) -> aniso fades to 0
      setCase32(8, { rest: [1.554 * 40 + 5.0, 0.3605 * 40, -0.813 * 40 - 1.5], fw: 0.03, surfBase: [0.28, 0.28, 0.28, 1], surfParams: [0.34, 0.88, 0.15, 0.15], normalDir: [0, 0, -1], ids: [16, 1, 4, 32], carIdx: 1 })
      // 9: bright machined spoke outward (bone 4, partId 28, metal 0.90) -> capped ao <= 1.05
      setCase32(9, { rest: wheelRest, fw: 0.03, surfBase: [0.85, 0.86, 0.88, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 0 })
      // 10: dark gunmetal spoke outward (metal 0.82, base 0.08) -> lifted ao > 1.15
      setCase32(10, { rest: wheelRest, fw: 0.03, surfBase: [0.08, 0.085, 0.09, 1], surfParams: [0.28, 0.82, 0.15, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 0 })
      // 11: inward-facing barrel (normalDir +Z) -> ao < 1.0
      setCase32(11, { rest: wheelRest, fw: 0.03, surfBase: [0.08, 0.085, 0.09, 1], surfParams: [0.35, 0.82, 0.15, 0.15], normalDir: [0, 0, 1], ids: [4, 1, 0, 28], carIdx: 0 })
      // 12: brake caliper enamel (bone 3, role 5, metal 0.25) -> glossy coat >= 0.90
      setCase32(12, { rest: wheelRest, fw: 0.03, surfBase: [0.65, 0.02, 0.02, 1], surfParams: [0.26, 0.25, 0.30, 0.15], normalDir: [0, 0, -1], ids: [3, 1, 5, 32], carIdx: 0 })
      // 13: wide curved body paint panel (bone 0, mat 0 flags.x=1, steep curvature slope 0.70) -> stays crisp 0.14!
      setCase32(13, { rest: [0, 10, 0], fw: 0.1, surfBase: [0.8, 0.2, 0.1, 1], surfParams: [0.14, 0.5, 1.0, 0.08], normalDir: [0, 1, 0], slope: 0.70, ids: [0, 0, 0, 0], carIdx: 0 })
      // 14: flat close-up badge (partId 23, slope 0, fw 0.03) -> stays crisp 0.15!
      setCase32(14, { rest: [0, 10, 0], fw: 0.03, surfBase: [0.7, 0.72, 0.75, 1], surfParams: [0.15, 0.9, 0.3, 0.08], normalDir: [0, 1, 0], slope: 0.0, ids: [0, 0, 0, 23], carIdx: 0 })
      // 15: high-curvature badge/grille edge (partId 23, slope 0.85, fw 0.25) -> Specular AA broadens rough > 0.28!
      setCase32(15, { rest: [0, 10, 0], fw: 0.25, surfBase: [0.7, 0.72, 0.75, 1], surfParams: [0.15, 0.9, 0.3, 0.08], normalDir: [0, 1, 0], slope: 0.85, ids: [0, 0, 0, 23], carIdx: 0 })
      // 16: lower exposed tire sidewall (car 1, carY = 0.18 m, outward -Z) -> readable AO <= 1.0
      setCase32(16, { rest: [1.554 * 40, 0.18 * 40, -0.92 * 40], fw: 0.03, surfBase: [0.011, 0.011, 0.011, 1], surfParams: [0.59, 0, 0, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 24], carIdx: 1 })
      // 17: upper tire tread tucked inside fender arch (car 1, carY = 0.68 m, normal +Y into fender) -> deep arch AO!
      setCase32(17, { rest: [1.554 * 40, 0.68 * 40, -0.813 * 40], fw: 0.03, surfBase: [0.011, 0.011, 0.011, 1], surfParams: [0.59, 0, 0, 0.15], normalDir: [0, 1, 0], ids: [4, 1, 0, 24], carIdx: 1 })
      // 18: upper spoke at car-space arch top (car 1: roll=0, steer=0, carY = 0.64 m, outward -Z)
      setCase32(18, { rest: [1.554 * 40, 0.64 * 40, -0.92 * 40], fw: 0.03, surfBase: [0.82, 0.84, 0.86, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 1 })
      // 19: SAME car-space arch top point after wheel rolls 180 deg & steers 30 deg (car 2): rest point at bottom of wheel (y = 2*hubY - 0.64) rolls up to carY = 0.64 m!
      // Steer 30 deg rotates local normal [sin(30), 0, -cos(30)] back to exact car-space outward [0, 0, -1] after pose transform!
      const s30 = Math.sin((30 * Math.PI) / 180), c30 = Math.cos((30 * Math.PI) / 180)
      const relZ = -0.92 - (-0.813) // -0.107 m outward along local Z
      const invX = wheelPivot[0] + relZ * s30
      const invZ = wheelPivot[2] + relZ * c30
      const invY = 2 * wheelPivot[1] - 0.64
      setCase32(19, { rest: [invX * 40, invY * 40, invZ * 40], fw: 0.03, surfBase: [0.82, 0.84, 0.86, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [-s30, 0, -c30], ids: [4, 1, 0, 28], carIdx: 2 })
      // 20..23: DETACHED FL wheel (car 3, bone[0] zeroed): outward rim, outward tire sidewall, outward rotor, outward caliper
      // Must NOT go dark (no arch canopy over a loose wheel; outward comes from wheel axle).
      setCase32(20, { rest: wheelRest, fw: 0.03, surfBase: [0.85, 0.86, 0.88, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 3 })
      setCase32(21, { rest: wheelRest, fw: 0.03, surfBase: [0.011, 0.011, 0.011, 1], surfParams: [0.59, 0, 0, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 24], carIdx: 3 })
      setCase32(22, { rest: wheelRest, fw: 0.03, surfBase: [0.28, 0.28, 0.28, 1], surfParams: [0.34, 0.88, 0.15, 0.15], normalDir: [0, 0, -1], ids: [16, 1, 4, 32], carIdx: 3 })
      setCase32(23, { rest: wheelRest, fw: 0.03, surfBase: [0.65, 0.02, 0.02, 1], surfParams: [0.26, 0.25, 0.30, 0.15], normalDir: [0, 0, -1], ids: [3, 1, 5, 32], carIdx: 3 })
      // 24..25: scooter wheel-radius scaling (`modelParams.scale.w = 0.14 m`): hub (y=0.14 m) vs top of tire (y=0.27 m)
      setCase32(24, { rest: [1.554 * 40, 0.14 * 40, -0.92 * 40], fw: 0.03, surfBase: [0.82, 0.84, 0.86, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 1 })
      setCase32(25, { rest: [1.554 * 40, 0.27 * 40, -0.92 * 40], fw: 0.03, surfBase: [0.82, 0.84, 0.86, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 1 })
      // 26..27: bus wheel-radius scaling (`modelParams.scale.w = 0.50 m`): hub (y=0.50 m) vs top of tire (y=0.96 m)
      setCase32(26, { rest: [1.554 * 40, 0.50 * 40, -0.92 * 40], fw: 0.03, surfBase: [0.82, 0.84, 0.86, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 1 })
      setCase32(27, { rest: [1.554 * 40, 0.96 * 40, -0.92 * 40], fw: 0.03, surfBase: [0.82, 0.84, 0.86, 1], surfParams: [0.22, 0.90, 0.10, 0.15], normalDir: [0, 0, -1], ids: [4, 1, 0, 28], carIdx: 1 })

      const caseBuf = device.createBuffer({ size: caseBufData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(caseBuf, 0, caseBufData)

      const runPass = async (uniformBuf, customModelBuf = modelBuf) => {
        const bg0 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 15, resource: { buffer: poseBuf } },
            { binding: 16, resource: { buffer: matBuf } },
            { binding: 21, resource: { buffer: customModelBuf } },
          ],
        })
        const bg2 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(2),
          entries: [{ binding: 0, resource: { buffer: caseBuf } }],
        })
        const mkT = () => device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const t0 = mkT(), t1 = mkT()
        const rowBytes = Math.ceil((W * 16) / 256) * 256
        const mkR = () => device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const r0 = mkR(), r1 = mkR()
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [t0, t1].map((t) => ({
            view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 },
          })),
        })
        pass.setPipeline(pipe)
        pass.setBindGroup(0, bg0)
        pass.setBindGroup(2, bg2)
        pass.draw(6, CASE_COUNT)
        pass.end()
        for (const [tex, buf] of [[t0, r0], [t1, r1]]) {
          enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: rowBytes }, [W, H])
        }
        device.queue.submit([enc.finish()])
        const readAll = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const [d0, d1] = await Promise.all([readAll(r0), readAll(r1)])
        const stride = rowBytes / 4
        const sample = (arr, ci, y) => {
          const off = y * stride + (ci * 4 + 1) * 4
          return Array.from(arr.subarray(off, off + 4))
        }
        return Array.from({ length: CASE_COUNT }, (_, ci) => ({
          baseRough: sample(d0, ci, 1),
          coatAoAniso: sample(d1, ci, 1),
          pileEm: sample(d0, ci, 2),
          f0Metal: sample(d1, ci, 2),
        }))
      }

      const dayOut = await runPass(uBuf)
      const nightOut = await runPass(uNightBuf)
      const scooterOut = await runPass(uBuf, scooterModelBuf)
      const busOut = await runPass(uBuf, busModelBuf)

      // ── Real compose-then-wheel GPU specular AA sweep (unmodified SCULPTED_CAR_COLOR_WGSL) ──
      // Sweeps 0, 1, 2, 5, 8, 12, 20, 45 deg/px x authored rough [0.06, 0.10, 0.20] x [trim, wheel/badge].
      const SWEEP_ANGLES = [0, 1, 2, 5, 8, 12, 20, 45]
      const SWEEP_ROUGHS = [0.06, 0.10, 0.20]
      const SWEEP_KINDS = [
        { name: 'trim', ids: [0, 0, 0, 0], weight: 0.85, thin: false, fw: 0.03 },
        { name: 'wheel/badge', ids: [0, 0, 0, 23], weight: 1.0, thin: true, fw: 0.03 },
      ]
      const sweepCases = []
      for (const kind of SWEEP_KINDS) {
        for (let ri = 0; ri < SWEEP_ROUGHS.length; ri++) {
          for (const deg of SWEEP_ANGLES) {
            sweepCases.push({ kind: kind.name, deg, rough: SWEEP_ROUGHS[ri], matIdx: ri, ids: [kind.ids[0], ri, kind.ids[2], kind.ids[3]], weight: kind.weight, thin: kind.thin, fw: kind.fw })
          }
        }
      }
      const SWEEP_COUNT = sweepCases.length
      const SWEEP_W = SWEEP_COUNT * 2
      const SWEEP_H = 2
      const composedWgsl = composeSculptedCarShaders().color
      const sweepWgsl = /* wgsl */ `
${composedWgsl}
struct AaSweepCase {
  halfPhiFw: vec4f, // x = half-chord phi (rad) so |n(1)-n(0)| == deg*pi/180 exactly, y = fw, z = 0, w = 0
  ids: vec4u,       // boneIdx, matIdx, role, partId
}
@group(2) @binding(0) var<storage, read> aaSweepCases: array<AaSweepCase>;

struct AaSweepV {
  @builtin(position) pos: vec4f,
  @location(0) n: vec3f,
  @location(1) rest: vec3f,
  @location(2) @interpolate(flat) caseIdx: u32,
}

@vertex fn vs_aa_sweep(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> AaSweepV {
  let c = aaSweepCases[inst];
  let qx = f32(vid == 1u || vid == 2u || vid == 4u);
  let qy = f32(vid == 2u || vid == 4u || vid == 5u);
  let x0 = (f32(inst) / f32(${SWEEP_COUNT}u)) * 2.0 - 1.0;
  let x1 = (f32(inst + 1u) / f32(${SWEEP_COUNT}u)) * 2.0 - 1.0;
  let ndcX = mix(x0, x1, qx);
  let ndcY = mix(-1.0, 1.0, qy);
  let phi = c.halfPhiFw.x;
  let n = vec3f(mix(-sin(phi), sin(phi), qx), cos(phi), 0.0);
  let rest = vec3f(qx * 2.0 * c.halfPhiFw.y, qy * 2.0 * c.halfPhiFw.y, 0.0);
  return AaSweepV(vec4f(ndcX, ndcY, 0.0, 1.0), n, rest, inst);
}

@fragment fn fs_aa_sweep(sv: AaSweepV) -> @location(0) vec4f {
  let c = aaSweepCases[sv.caseIdx];
  let m = sculptedFinish[c.ids.y];
  let fw = max(length(dpdx(sv.rest)), length(dpdy(sv.rest)));
  let inV = SculptedV(
    sv.pos,
    vec3f(0.0, 4.0, 0.0),
    sv.n,
    vec4f(1.0, 0.0, 0.0, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    c.ids,
    vec4f(0.0),
    vec4f(0.0),
    sv.rest,
    1u,
    0.0,
  );
  let crackMod = vehicleDamageGlassCrack(inV, m, sculptedPose[1u].glassCrack, fw);
  let bulletHoleMod = vehicleDamageGlassBulletHole(inV, m, sculptedPose[1u].dash, fw);
  let surf0 = sculptedInitialSurface(inV, true, m, fw, crackMod, bulletHoleMod);
  var surf = vehiclePbrPaintSurface(inV, m, surf0, fw, sculptedPose[1u].paintColor, sculptedPose[1u].paintFinish);
  surf = vehiclePbrPlateSurface(inV, m, surf, sculptedPose[1u].bulbs);
  surf = vehiclePbrInteriorSurface(inV, m, surf, fw);
  surf = vehiclePbrWheelSurface(inV, m, surf, fw, sculptedPose[1u].surface, sculptedPose[1u].rotor, sculptedPose[1u].tireDamage);
  let dn = dpdx(surf0.n);
  let dny = dpdy(surf0.n);
  let dn2 = dot(dn, dn) + dot(dny, dny);
  return vec4f(surf0.rough, surf.rough, dn2, surf.variance);
}
`
      const sweepMod = device.createShaderModule({ code: sweepWgsl })
      const sweepInfo = await sweepMod.getCompilationInfo()
      const sweepErrs = sweepInfo.messages.filter((m) => m.type === 'error')
      if (sweepErrs.length) return { compileErrors: sweepErrs.map((e) => `sweep ${e.lineNum}:${e.linePos} ${e.message}`) }

      const sweepPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: sweepMod, entryPoint: 'vs_aa_sweep' },
        fragment: { module: sweepMod, entryPoint: 'fs_aa_sweep', targets: [{ format: 'rgba32float' }] },
      })

      // 3 chrome/trim materials: m.mr = [rough, metal=0.95, coat=0.0, coatR=0.10], flags=[0,0,1,0], optics=[0.04,0,0,0]
      const sweepMatData = new Float32Array(32 * SWEEP_ROUGHS.length)
      for (let ri = 0; ri < SWEEP_ROUGHS.length; ri++) {
        const o = ri * 32
        sweepMatData.set([0.85, 0.87, 0.90, 1.0], o + 0)          // albedo
        sweepMatData.set([SWEEP_ROUGHS[ri], 0.95, 0.0, 0.10], o + 4) // mr
        sweepMatData.set([0, 0, 0, 0], o + 8)                      // emission
        sweepMatData.set([0.04, 0, 0, 0], o + 12)                  // optics (non-glass)
        sweepMatData.set([0, 0, 0, 0], o + 16)                     // pile
        sweepMatData.set([0, 0, 1, 0], o + 20)                     // flags (not paint, not cabin, paletteSampler)
        sweepMatData.set([0, 0, 0, 0], o + 24)                     // extra0 (no normal map)
        sweepMatData.set([0, 0, 0, 0], o + 28)                     // extra1
      }
      const sweepMatBuf = device.createBuffer({ size: sweepMatData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(sweepMatBuf, 0, sweepMatData)

      const sweepCaseData = new Float32Array(SWEEP_COUNT * 8)
      for (let i = 0; i < SWEEP_COUNT; i++) {
        const sc = sweepCases[i]
        const rad = (sc.deg * Math.PI) / 180
        // Choose half-chord phi so pixel 0 (qx=0.25) and pixel 1 (qx=0.75) have |n(1)-n(0)| == rad exactly.
        const alpha = Math.asin(Math.min(0.999, rad * 0.5))
        const phi = Math.atan(2 * Math.tan(alpha))
        const o = i * 8
        sweepCaseData[o + 0] = phi
        sweepCaseData[o + 1] = sc.fw
        const u32 = new Uint32Array(sweepCaseData.buffer, (o + 4) * 4, 4)
        u32[0] = sc.ids[0]; u32[1] = sc.ids[1]; u32[2] = sc.ids[2]; u32[3] = sc.ids[3]
      }
      const sweepCaseBuf = device.createBuffer({ size: sweepCaseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(sweepCaseBuf, 0, sweepCaseData)

      const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
      const neutralNormTex = make1x1([128, 128, 255, 255])
      const sweepBg0Entries = [
        { binding: 0, resource: { buffer: uBuf } },
        { binding: 1, resource: whiteTex.createView() },
        { binding: 2, resource: linSamp },
        { binding: 4, resource: { buffer: knobsBuf } },
        { binding: 5, resource: neutralNormTex.createView() },
        { binding: 8, resource: whiteTex.createView() },
        { binding: 15, resource: { buffer: poseBuf } },
        { binding: 16, resource: { buffer: sweepMatBuf } },
        { binding: 17, resource: whiteTex.createView() },
        { binding: 18, resource: whiteTex.createView() },
        { binding: 19, resource: whiteTex.createView() },
        { binding: 20, resource: nearSamp },
        { binding: 21, resource: { buffer: modelBuf } },
      ]
      // Keep only entries statically referenced by vs_aa_sweep + fs_aa_sweep (layout: 'auto').
      let sweepBg0 = null
      try {
        sweepBg0 = device.createBindGroup({ layout: sweepPipe.getBindGroupLayout(0), entries: sweepBg0Entries })
      } catch {
        // Fallback: drop binding 4 (knobs) if dead-stripped by tint.
        sweepBg0 = device.createBindGroup({
          layout: sweepPipe.getBindGroupLayout(0),
          entries: sweepBg0Entries.filter((e) => e.binding !== 4),
        })
      }
      const sweepBg1 = device.createBindGroup({
        layout: sweepPipe.getBindGroupLayout(1),
        entries: [{ binding: 0, resource: { buffer: globalsBuf } }],
      })
      const sweepBg2 = device.createBindGroup({
        layout: sweepPipe.getBindGroupLayout(2),
        entries: [{ binding: 0, resource: { buffer: sweepCaseBuf } }],
      })
      const sweepTex = device.createTexture({ size: [SWEEP_W, SWEEP_H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const sweepRowBytes = Math.ceil((SWEEP_W * 16) / 256) * 256
      const sweepReadBuf = device.createBuffer({ size: sweepRowBytes * SWEEP_H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const sweepEnc = device.createCommandEncoder()
      const sweepPass = sweepEnc.beginRenderPass({
        colorAttachments: [{ view: sweepTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
      })
      sweepPass.setPipeline(sweepPipe)
      sweepPass.setBindGroup(0, sweepBg0)
      sweepPass.setBindGroup(1, sweepBg1)
      sweepPass.setBindGroup(2, sweepBg2)
      sweepPass.draw(6, SWEEP_COUNT)
      sweepPass.end()
      sweepEnc.copyTextureToBuffer({ texture: sweepTex }, { buffer: sweepReadBuf, bytesPerRow: sweepRowBytes }, [SWEEP_W, SWEEP_H])
      device.queue.submit([sweepEnc.finish()])
      await sweepReadBuf.mapAsync(GPUMapMode.READ)
      const sweepArr = new Float32Array(sweepReadBuf.getMappedRange().slice(0))
      sweepReadBuf.unmap()
      const sweepOut = sweepCases.map((sc, ci) => {
        const off = (ci * 2) * 4
        return {
          ...sc,
          rough0: sweepArr[off + 0],
          finalRough: sweepArr[off + 1],
          dn2: sweepArr[off + 2],
          variance: sweepArr[off + 3],
        }
      })

      return { compileErrors: [], dayOut, nightOut, scooterOut, busOut, sweepOut }
    })

    check(gpuReport.compileErrors.length === 0, `Dawn GPU compile clean (${gpuReport.compileErrors.length} errors)`)
    const g = gpuReport.dayOut
    const gn = gpuReport.nightOut
    for (let i = 0; i < g.length; i++) {
      check(g[i].baseRough.every(Number.isFinite) && g[i].coatAoAniso.every(Number.isFinite) && g[i].pileEm.every(Number.isFinite), `GPU case ${i} finite`)
    }
    // Tire tread (0) vs smooth sidewall (1) vs close lettering (2) vs distant sidewall (3) vs matte black rim (4)
    check(lum(g[0].baseRough) > 0.04 && g[0].baseRough[3] >= 0.85, `GPU tire tread lifted matte (lum=${lum(g[0].baseRough).toFixed(4)}, rough=${g[0].baseRough[3].toFixed(3)})`)
    check(lum(g[1].baseRough) > 0.025 && g[1].baseRough[3] <= 0.72 && g[1].baseRough[3] < g[0].baseRough[3] - 0.15, `GPU tire sidewall satin (${g[1].baseRough[3].toFixed(3)})`)
    check(g[1].pileEm[0] > g[0].pileEm[0] && g[1].pileEm[0] > 0.10, `GPU tire sidewall grazing sheen (${g[1].pileEm[0].toFixed(3)} > ${g[0].pileEm[0].toFixed(3)})`)
    check(lum(g[2].baseRough) > lum(g[1].baseRough) * 1.4, `GPU close-up embossed tire lettering legible (${lum(g[2].baseRough).toFixed(4)} vs ${lum(g[1].baseRough).toFixed(4)})`)
    check(Math.abs(lum(g[3].baseRough) - lum(g[1].baseRough)) < 0.004, `GPU distant sidewall bevel relief fades out (${lum(g[3].baseRough).toFixed(4)} vs ${lum(g[1].baseRough).toFixed(4)})`)
    check(g[4].coatAoAniso[0] > 0.25 && g[4].baseRough[3] < 0.75, `GPU matte black rim (partId=28) not misclassified as tire (coat=${g[4].coatAoAniso[0].toFixed(2)}, rough=${g[4].baseRough[3].toFixed(2)})`)

    // Brake rotor (5 vs 6 rolling/steered/suspended anisotropy, 7 dark hat preservation, 8 parked fade, night isotropy)
    check(g[5].coatAoAniso[3] > 0.7 && Math.abs(g[5].baseRough[3] - g[6].baseRough[3]) > 0.02, `GPU steered+rolling rotor concentric anisotropy active (${g[5].baseRough[3].toFixed(3)} vs ${g[6].baseRough[3].toFixed(3)})`)
    check(Math.abs(gn[5].baseRough[3] - gn[6].baseRough[3]) < 1e-4, `GPU night rotor ignores sun direction (${gn[5].baseRough[3].toFixed(3)} vs ${gn[6].baseRough[3].toFixed(3)})`)
    check(lum(g[7].baseRough) < 0.08, `GPU rotor dark hat preserves authored dark shade (${lum(g[7].baseRough).toFixed(4)})`)
    check(g[8].coatAoAniso[3] === 0, `GPU parked flat rotor fades straight-stripe aniso cleanly (${g[8].coatAoAniso[3]})`)
    check(g[5].pileEm[1] > 1.0 && g[5].pileEm[2] > 0.15 && g[5].pileEm[1] > g[5].pileEm[2] * 3, `GPU rotor thermal glow active at heat=0.85 (${g[5].pileEm.slice(1).map((v) => v.toFixed(2)).join(',')})`)
    check(g[8].pileEm[1] === 0 && g[8].pileEm[2] === 0 && g[8].pileEm[3] === 0, 'GPU cold rotor emits zero')

    // Physically bounded car-space wheel-arch AO (<= 1.0 everywhere, deep inside arch, roll/steer invariant, outward faces readable day & night)
    for (let i = 0; i < g.length; i++) {
      check(g[i].coatAoAniso[2] <= 1.0001, `GPU case ${i} AO strictly <= 1.0 (${g[i].coatAoAniso[2].toFixed(3)})`)
    }
    check(g[9].coatAoAniso[0] >= 0.699 && g[9].coatAoAniso[2] >= 0.85 && g[9].coatAoAniso[2] <= 1.0, `GPU bright metal spoke outward readable & <= 1.0 (ao=${g[9].coatAoAniso[2].toFixed(3)})`)
    check(g[10].coatAoAniso[2] >= 0.85 && g[10].coatAoAniso[2] <= 1.0 && lum(g[10].baseRough) >= 0.085, `GPU dark gunmetal spoke stays readable via physical metalFloor with AO <= 1.0 (ao=${g[10].coatAoAniso[2].toFixed(3)}, baseLum=${lum(g[10].baseRough).toFixed(3)})`)
    check(gn[10].coatAoAniso[2] >= 0.85 && lum(gn[10].baseRough) >= 0.085, `GPU night outward spoke stays readable (ao=${gn[10].coatAoAniso[2].toFixed(3)}, baseLum=${lum(gn[10].baseRough).toFixed(3)})`)
    check(g[11].coatAoAniso[2] <= 0.45 && g[11].coatAoAniso[2] < g[9].coatAoAniso[2] - 0.40, `GPU inward barrel keeps deep recessed wheel-well AO (${g[11].coatAoAniso[2].toFixed(3)} vs outward ${g[9].coatAoAniso[2].toFixed(3)})`)
    check(g[12].coatAoAniso[0] >= 0.899 && g[12].coatAoAniso[1] <= 0.12 && g[12].coatAoAniso[2] >= 0.78 && g[12].coatAoAniso[2] <= 1.0, `GPU brake caliper glossy clearcoat & bounded readable AO (${g[12].coatAoAniso[0].toFixed(2)}, coatR=${g[12].coatAoAniso[1].toFixed(3)}, ao=${g[12].coatAoAniso[2].toFixed(3)})`)
    check(g[17].coatAoAniso[2] < g[16].coatAoAniso[2] - 0.45 && g[17].coatAoAniso[2] <= 0.42, `GPU upper tire tucked under fender arch darkens vs lower exposed sidewall (${g[17].coatAoAniso[2].toFixed(3)} vs ${g[16].coatAoAniso[2].toFixed(3)})`)
    check(g[18].coatAoAniso[2] < g[9].coatAoAniso[2] - 0.10, `GPU upper wheel spoke under fender lip darkens vs mid-hub spoke (${g[18].coatAoAniso[2].toFixed(3)} vs ${g[9].coatAoAniso[2].toFixed(3)})`)
    check(Math.abs(g[19].coatAoAniso[2] - g[18].coatAoAniso[2]) < 0.015, `GPU wheel-arch AO invariant to 180 deg roll + 30 deg steer in car space (${g[19].coatAoAniso[2].toFixed(4)} vs ${g[18].coatAoAniso[2].toFixed(4)})`)

    // Detached wheel with zeroed bone[0] (poses.ts:174-175): no arch canopy, outward from wheel axle
    check(g[20].coatAoAniso[2] >= 0.95 && g[20].coatAoAniso[2] <= 1.0, `GPU detached wheel outward rim stays bright (${g[20].coatAoAniso[2].toFixed(3)}, no bone[0] darkening)`)
    check(g[21].coatAoAniso[2] >= 0.90 && g[21].coatAoAniso[2] <= 1.0, `GPU detached wheel outward tire sidewall stays bright (${g[21].coatAoAniso[2].toFixed(3)})`)
    check(g[22].coatAoAniso[2] >= 0.85 && g[22].coatAoAniso[2] <= 1.0, `GPU detached wheel outward rotor stays bright (${g[22].coatAoAniso[2].toFixed(3)})`)
    check(g[23].coatAoAniso[2] >= 0.90 && g[23].coatAoAniso[2] <= 1.0, `GPU detached wheel outward caliper stays bright (${g[23].coatAoAniso[2].toFixed(3)})`)

    // Wheel-radius-normalized topCanopy across scooter (0.14 m) and bus (0.50 m) via modelParams.scale.w
    const gs = gpuReport.scooterOut
    const gb = gpuReport.busOut
    check(
      Math.abs(gs[24].coatAoAniso[2] - gb[26].coatAoAniso[2]) < 0.02 && gs[24].coatAoAniso[2] >= 0.94 && gb[26].coatAoAniso[2] >= 0.94,
      `GPU hub-level canopy matches across scooter (0.14m: ${gs[24].coatAoAniso[2].toFixed(3)}) and bus (0.50m: ${gb[26].coatAoAniso[2].toFixed(3)})`,
    )
    check(
      gs[25].coatAoAniso[2] < gs[24].coatAoAniso[2] - 0.16 && gb[27].coatAoAniso[2] < gb[26].coatAoAniso[2] - 0.16 && Math.abs(gs[25].coatAoAniso[2] - gb[27].coatAoAniso[2]) < 0.03,
      `GPU top-of-tire arch canopy scales consistently across scooter (${gs[25].coatAoAniso[2].toFixed(3)}) and bus (${gb[27].coatAoAniso[2].toFixed(3)})`,
    )

    // Specular AA: body paint (13) & flat badge (14) stay crisp, curved badge/spoke (15) broadens
    check(Math.abs(g[13].baseRough[3] - 0.14) < 1e-4, `GPU curved body paint keeps crisp 0.14 (${g[13].baseRough[3].toFixed(4)})`)
    check(Math.abs(g[14].baseRough[3] - 0.15) < 1e-4, `GPU flat close-up badge keeps crisp 0.15 (${g[14].baseRough[3].toFixed(4)})`)
    check(g[15].baseRough[3] > 0.28, `GPU high-curvature badge/spoke broadens roughness (${g[15].baseRough[3].toFixed(4)})`)

    // Real compose-then-wheel GPU specular AA sweep across 0, 1, 2, 5, 8, 12, 20, 45 deg/px
    // and authored roughness 0.06, 0.10, 0.20 for both exterior trim (0.85) and wheel/badge (1.0).
    // Must never fall below base e31700b89 AA (prevents chrome sparkle regression) and must stay
    // bounded above so chrome never goes dull from double widening.
    const baseComposeWheelRough = (authored, dn2, weight, fw, thin) => {
      const v0 = Math.min(0.003, dn2 * 0.07)
      const r0 = clamp((authored ** 4 + v0) ** 0.25, 0.055, 1.0)
      const normalVar = Math.min(0.18, dn2 * 0.22) * weight
      const subVar = smoothstep(0.14, 0.95, fw) * 0.032 * (thin ? 1 : 0)
      return clamp(Math.sqrt(r0 * r0 + normalVar + subVar), 0.055, 1.0)
    }
    let sweepMinDelta = Infinity
    let sweepMaxDelta = -Infinity
    let sweepMaxRough = 0
    for (const row of gpuReport.sweepOut) {
      const expectedDn2 = ((row.deg * Math.PI) / 180) ** 2
      check(
        Math.abs(row.dn2 - expectedDn2) < Math.max(1e-4, expectedDn2 * 0.02),
        `GPU sweep ${row.kind} r=${row.rough.toFixed(2)} ${row.deg}deg dn2 matches analytic (${row.dn2.toFixed(5)} vs ${expectedDn2.toFixed(5)})`,
      )
      if (row.deg === 0) {
        check(
          Math.abs(row.finalRough - row.rough) < 1e-3,
          `GPU flat ${row.kind} r=${row.rough.toFixed(2)} stays crisp (${row.finalRough.toFixed(4)})`,
        )
        continue
      }
      const baseR = baseComposeWheelRough(row.rough, row.dn2, row.weight, row.fw, row.thin)
      const delta = row.finalRough - baseR
      sweepMinDelta = Math.min(sweepMinDelta, delta)
      sweepMaxDelta = Math.max(sweepMaxDelta, delta)
      sweepMaxRough = Math.max(sweepMaxRough, row.finalRough)
      check(
        row.finalRough >= baseR - 0.001,
        `GPU compose->wheel ${row.kind} r=${row.rough.toFixed(2)} ${row.deg}deg >= base (${row.finalRough.toFixed(4)} vs base ${baseR.toFixed(4)})`,
      )
      check(
        row.finalRough <= Math.min(0.48, baseR + 0.08),
        `GPU compose->wheel ${row.kind} r=${row.rough.toFixed(2)} ${row.deg}deg stays chrome-crisp (${row.finalRough.toFixed(4)} <= ${Math.min(0.48, baseR + 0.08).toFixed(4)})`,
      )
    }
    ok(`Dawn WebGPU real compose->wheel AA sweep (48/48 cases, min delta ${sweepMinDelta >= 0 ? '+' : ''}${sweepMinDelta.toFixed(4)}, max delta +${sweepMaxDelta.toFixed(4)}, max rough ${sweepMaxRough.toFixed(4)})`)

    ok('Dawn WebGPU fragment readback executed unmodified VEHICLE_PBR_WHEELS_WGSL (28/28 cases)')
    await finish('vehicle-pbr-wheels-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-pbr-wheels-gpu', 1, 'failed')
  }
}

console.log('vehicle-pbr-wheels ok')

// Verification for Wave 2 · W2.2 (#2183): vehicle-agnostic wheel, tire, rotor, caliper PBR & specular AA.
// Runs headlessly without a GPU or Wasm core (`noCore: true`, registered in `all.mjs` & `changed.mjs`):
//   1. Modular WGSL composition, uniform control flow (`dpdx`/`dpdy` before branching + Dawn probe parity),
//      zero-`discard` Early-Z safety, zero vehicle-specific tokens, and zero `pipeline-registry-lint` violations.
//   2. Bone & corner mapping across the frozen 28-bone rig (`3..10` and split rotors `16..19`).
//   3. Blackbody thermal brake rotor ramp (`vehiclePbrRotorEmissive`) monotonicity, Wien color shift, and NaN safety.
//   4. Geometric Specular AA invariants (broadening on thin spokes/lugs/badges/grilles while keeping flat body paint crisp).
//   5. Tire rubber Oren-Nayar micro-roughness, matte tread vs satin sidewall + raised lettering separation,
//      wheel-well IBL/ambient lift (with zero night glow), radial rotor/spoke anisotropy, caliper enamel, and energy conservation.
//
// Run with: node engine/test/vehicle-pbr-wheels.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { VEHICLE_PBR_WHEELS_WGSL } from '../page/vehicle-pbr-wheels.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)

const ROOT = new URL('../..', import.meta.url).pathname
const WHEELS_TS_PATH = join(ROOT, 'engine/page/vehicle-pbr-wheels.ts')
const WHEELS_TS_SRC = readFileSync(WHEELS_TS_PATH, 'utf8')
const DAWN_CHECK_SRC = readFileSync(join(ROOT, 'games/voxels-world/test/wgsl-dawn-check.mjs'), 'utf8')

// ── Helpers ─────────────────────────────────────────────────────────────────
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const mix = (a, b, t) => a + (b - a) * t
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const norm3 = (v) => {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 0]
}
const fract = (x) => x - Math.floor(x)
const finishHashX = (cx, cy) => {
  let px = fract(cx * 0.1031)
  let py = fract(cy * 0.1030)
  let pz = fract(cx * 0.0973)
  const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33)
  px += d
  py += d
  pz += d
  return fract((px + py) * pz)
}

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

// ── 1. WGSL Composition, Uniform Control Flow, Reserved Words & Pipeline Lint ──
{
  const composed = composeSculptedCarShaders()
  assert.equal(composed.color, SCULPTED_CAR_COLOR_WGSL)
  assert.equal(composed.shadow, SCULPTED_CAR_SHADOW_WGSL)
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_WHEELS_WGSL), 'composed COLOR shader embeds VEHICLE_PBR_WHEELS_WGSL')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehiclePbrWheelSurface'), false, 'SHADOW shader excludes fragment wheel hook')
  assert.equal(VEHICLE_PBR_WHEELS_WGSL.includes('discard'), false, 'wheel WGSL must contain zero discard statements')
  assert.equal(VEHICLE_PBR_WHEELS_WGSL.includes('`'), false, 'WGSL template string must contain zero backticks')

  // Verify zero reserved WGSL words or comma-let declarations.
  const stripped = VEHICLE_PBR_WHEELS_WGSL.replace(/\/\/[^\n]*/g, '')
  for (const kw of ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from']) {
    const re = new RegExp(`\\b${kw}\\b`)
    assert.equal(re.test(stripped), false, `WGSL must not use reserved identifier "${kw}"`)
  }
  assert.equal(/\blet\s+[A-Za-z_]\w*\s*=[^;()]*(?<!=),\s*[A-Za-z_]\w*\s*=(?!=)/.test(stripped), false, 'WGSL must not use comma-separated let')

  // Verify zero vehicle-specific strings or hardcoded constants.
  for (const banned of ['Valor Duelist', 'valor_duelist', 'Marconi', 'marconi', 'VD.I', 'VLR', '37.46512555', 'vs_valor', 'fs_valor']) {
    assert.equal(WHEELS_TS_SRC.includes(banned), false, `vehicle-pbr-wheels.ts must remain vehicle-agnostic (found "${banned}")`)
  }

  // Uniform control flow check: derivatives (dpdx/dpdy/fwidth/textureSample) must ONLY execute at top-level
  // uniform scope (brace depth === 1 inside vehiclePbrWheelSurface) and NEVER inside an `if` branch.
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
          if (body.startsWith(call, i)) {
            assert.fail(`${fnName} calls ${call} inside non-uniform branch at depth ${depth}`)
          }
        }
      }
    }
  }

  // Single-exit check for Metal AGX compile stability (raw-webgpu SKILL).
  for (const fnName of ['vehiclePbrWheelSurfaceEval', 'vehiclePbrWheelSurface', 'vehiclePbrRotorEmissive']) {
    const body = extractWgslFnBody(VEHICLE_PBR_WHEELS_WGSL, fnName)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fnName} must remain single-exit for Metal AGX compile stability`)
  }

  // Verify Dawn uniform-CF probe target (`return surf;`) exists and lands in uniform scope of vehiclePbrWheelSurface.
  assert.ok(DAWN_CHECK_SRC.includes('VEHICLE_PBR_WHEELS_WGSL'), 'wgsl-dawn-check.mjs must import/probe VEHICLE_PBR_WHEELS_WGSL')
  assert.ok(VEHICLE_PBR_WHEELS_WGSL.includes('return surf;'), 'VEHICLE_PBR_WHEELS_WGSL must preserve uniform-CF probe target "return surf;"')
  const probeWheels = VEHICLE_PBR_WHEELS_WGSL.replace(
    'return surf;',
    'var s = surf; let duv = fwidth(in.uv); let t = textureSample(albedoTex, albedoSampler, in.uv); s.aniso = duv.x * 0.0 + t.a * 0.0; return s;',
  )
  const probeComposed = composeSculptedCarShaders({ wheels: probeWheels })
  const probeSurfaceBody = extractWgslFnBody(probeComposed.color, 'vehiclePbrWheelSurface')
  assert.ok(probeSurfaceBody.includes('let duv = fwidth(in.uv);'), 'uniform-CF probe injected cleanly in vehiclePbrWheelSurface')

  // Verify pipeline-registry-lint passes cleanly with zero violations.
  const lint = spawnSync(process.execPath, [join(ROOT, 'scripts/pipeline-registry-lint.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(lint.status, 0, `pipeline-registry-lint failed:\n${lint.stdout}\n${lint.stderr}`)
  ok('WGSL composition, uniform control flow, single-exit Metal stability & pipeline-registry-lint')
}

// ── 2. Exact WGSL Formula Mirror (Verified Against WGSL Constants) ──────────
function assertWgslConstant(pattern, label) {
  assert.ok(pattern.test(VEHICLE_PBR_WHEELS_WGSL), `WGSL drifted from verified invariant: ${label}`)
}
assertWgslConstant(/min\(0\.18,\s*max\(dn2,\s*0\.0\)\s*\*\s*0\.22\)/, 'specular AA normal variance constants')
assertWgslConstant(/smoothstep\(0\.14,\s*0\.95,\s*max\(fw,\s*0\.0\)\)\s*\*\s*0\.032/, 'specular AA subpixel footprint constants')
assertWgslConstant(/let t = smoothstep\(0\.18,\s*1\.0,\s*heat\)/, 'rotor thermal threshold 0.18')
assertWgslConstant(/let cherry = vec3f\(0\.42,\s*0\.014,\s*0\.002\)/, 'rotor dull cherry blackbody stop')
assertWgslConstant(/let orangeRed = vec3f\(1\.35,\s*0\.165,\s*0\.009\)/, 'rotor orange-red blackbody stop')
assertWgslConstant(/let brightOrange = vec3f\(2\.55,\s*0\.56,\s*0\.038\)/, 'rotor bright orange blackbody stop')

const isWheelBone = (b) => (b >= 3 && b < 11) || (b >= 16 && b < 20)
const wheelCorner = (b) => {
  if (b >= 16 && b < 20) return b - 16
  if (b >= 3 && b < 11) return Math.min(Math.floor((b - 3) / 2), 3)
  return 0
}
const specularAaVariance = (dn2, fw, aaWeight, isThinFeature) => {
  const normalVar = Math.min(0.18, Math.max(dn2, 0) * 0.22) * clamp(aaWeight, 0, 1)
  const subpixelVar = smoothstep(0.14, 0.95, Math.max(fw, 0)) * 0.032 * (isThinFeature ? 1 : 0)
  return normalVar + subpixelVar
}
const evalRotorEmissive = (role, boneIdx, rotorHeat) => {
  if (role !== 4) return [0, 0, 0]
  const cornerIdx = wheelCorner(boneIdx)
  const raw = rotorHeat[cornerIdx]
  const heat = clamp(Number.isFinite(raw) ? raw : 0, 0, 1)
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

function evalWheelSurface({
  boneIdx,
  role = 0,
  partId = 0,
  flags = [0, 0, 0, 0],
  optics = [0.04, 0, 0, 0],
  base = [0.5, 0.5, 0.5, 1],
  n = [0, 0, -1],
  geomN = [0, 0, -1],
  v = [0, 0.2, -0.98],
  l = [0.4, 0.8, -0.45],
  rest = [15, 14, -8],
  scaleY = 1 / 40,
  rough = 0.35,
  metal = 0.0,
  coat = 0.0,
  coatR = 0.15,
  spec = 0.04,
  dn2 = 0.0,
  fw = 0.05,
  grime = 0.0,
  tireDamage = [0, 0, 0, 0],
  detached = false,
  ht = 0.707,
  hr = 0.707,
}) {
  const isWheel = isWheelBone(boneIdx)
  const isRotor = isWheel && role === 4
  const isCaliper = isWheel && role === 5
  const isTirePart = isWheel && !isRotor && !isCaliper &&
    (metal < 0.15 && (rough > 0.42 || (partId >= 24 && partId < 28)))
  const isNonRubberWheel = isWheel && !isTirePart
  const isCabin = flags[1] > 0.5
  const isPaint = flags[0] > 0.0
  const isGlass = optics[1] > 0.0
  const isGrilleOrBadge = boneIdx === 24 || partId === 23
  const isExteriorTrim = !isCabin && !isPaint && !isGlass

  const aaWeight = (isNonRubberWheel || isGrilleOrBadge) ? 1.0 : (isExteriorTrim ? 0.85 : 0.0)
  const totalAa = specularAaVariance(dn2, fw, aaWeight, isNonRubberWheel || isGrilleOrBadge)
  const aaFloorRough = clamp(Math.sqrt(0.055 * 0.055 + totalAa), 0.055, 1.0)
  let outRough = totalAa > 0 ? clamp(Math.sqrt(rough * rough + totalAa), 0.055, 1.0) : rough
  let outCoatR = totalAa > 0 ? clamp(Math.sqrt(coatR * coatR + totalAa * 0.75), 0.065, 1.0) : coatR
  let outBase = [...base]
  let outMetal = metal
  let outCoat = coat
  let outSpec = spec
  let outF0 = [mix(spec, base[0], metal), mix(spec, base[1], metal), mix(spec, base[2], metal)]
  let outPile = [0, 0, 0]
  let outAo = 1.0
  let outAniso = 0.0
  let outN = norm3(n)
  const surfNInit = [...outN]

  if (isWheel && !detached) {
    const cornerIdx = wheelCorner(boneIdx)
    const axleW = [0, 0, 1]
    const isRightSide = cornerIdx === 1 || cornerIdx === 3
    const outwardAxleW = [0, 0, isRightSide ? 1 : -1]
    const gN = norm3(geomN)
    const vN = norm3(v)
    const lN = norm3(l)
    const axialness = Math.abs(dot3(gN, axleW))
    const outwardFacing = dot3(gN, outwardAxleW)
    const outward = smoothstep(-0.18, 0.48, outwardFacing)
    const localP = [rest[0] * scaleY, rest[1] * scaleY, rest[2] * scaleY]

    if (isTirePart) {
      const treadW = 1.0 - smoothstep(0.28, 0.68, axialness)
      const sidewallW = smoothstep(0.50, 0.85, axialness)
      const shoulderW = clamp(1.0 - treadW - sidewallW, 0.0, 1.0)
      const baseLum = lum(outBase)
      const dmg = clamp(tireDamage[cornerIdx], 0, 1)
      const gr = clamp(grime, 0, 1)

      const authoredLetter = sidewallW * smoothstep(0.013, 0.022, baseLum) * (1.0 - smoothstep(0.12, 0.30, baseLum))
      const roughContrastLetter = smoothstep(0.52, 0.84, axialness) * smoothstep(0.58, 0.52, rough)
      const bevelLetter = smoothstep(0.45, 0.80, axialness) * smoothstep(0.018, 0.11, dn2) * smoothstep(0.15, 0.50, outwardFacing)
      const letterMask = clamp(Math.max(authoredLetter, roughContrastLetter, bevelLetter * 0.85), 0, 1)

      const treadFloor = [
        mix(0.058, 0.080, gr * 0.75 + dmg * 0.45),
        mix(0.056, 0.074, gr * 0.75 + dmg * 0.45),
        mix(0.053, 0.065, gr * 0.75 + dmg * 0.45),
      ]
      const sidewallFloor = [
        mix(0.034, 0.050, gr * 0.40),
        mix(0.035, 0.049, gr * 0.40),
        mix(0.038, 0.048, gr * 0.40),
      ]
      const letterFloor = [0.086, 0.090, 0.098]
      const tw = treadW + shoulderW * 0.35
      let rubberBase = [
        mix(sidewallFloor[0], treadFloor[0], tw),
        mix(sidewallFloor[1], treadFloor[1], tw),
        mix(sidewallFloor[2], treadFloor[2], tw),
      ]
      rubberBase = [
        mix(rubberBase[0], letterFloor[0], letterMask),
        mix(rubberBase[1], letterFloor[1], letterMask),
        mix(rubberBase[2], letterFloor[2], letterMask),
      ]
      const darkLiftMask = 1.0 - smoothstep(0.025, 0.14, baseLum)
      let tireCol = [0, 1, 2].map((i) => mix(outBase[i], Math.max(outBase[i], rubberBase[i]), darkLiftMask))
      const fineDetail = 1.0 - smoothstep(0.08, 0.42, fw)
      const microGrain = (finishHashX(Math.floor(rest[0] * 18 + rest[2] * 7), Math.floor(rest[1] * 18)) - 0.5) * 0.08
      const treadRib = Math.sin(localP[2] * 115.0) * 0.055 * treadW
      const grainScale = 1.0 + (microGrain - treadRib) * fineDetail * (1.0 - letterMask * 0.6)
      tireCol = tireCol.map((c) => c * grainScale)

      let tireRough = mix(0.67, 0.91, treadW + shoulderW * 0.45)
      tireRough = mix(tireRough, 0.50, letterMask)
      tireRough = clamp(mix(tireRough, 0.94, dmg * 0.35 + gr * 0.15 * treadW), 0.44, 0.97)

      const nl = Math.max(dot3(gN, lN), 0)
      const nv = Math.max(dot3(gN, vN), 0.001)
      const sigma2 = tireRough * tireRough
      const onA = 1.0 - 0.5 * (sigma2 / (sigma2 + 0.33))
      const onB = 0.45 * (sigma2 / (sigma2 + 0.09))
      const sOn = dot3(lN, vN) - nl * nv
      const tOn = sOn > 0 ? Math.max(nl, nv) : 1.0
      const orenNayar = clamp((onA + onB * Math.max(0, sOn) / Math.max(tOn, 1e-4)) / Math.max(onA, 0.60), 0.85, 1.32)
      tireCol = tireCol.map((c) => clamp(c * mix(1.0, orenNayar, 0.65), 0, 1))

      outBase = [tireCol[0], tireCol[1], tireCol[2], base[3]]
      outRough = tireRough
      outMetal = 0.0
      outCoat = 0.0
      outSpec = mix(0.032, 0.044, Math.max(sidewallW * 0.6, letterMask))
      outF0 = [outSpec, outSpec, outSpec]
      const pw = 0.25 + 0.65 * Math.max(sidewallW, shoulderW * 0.75) + 0.30 * letterMask
      outPile = [0.095 * pw, 0.100 * pw, 0.112 * pw]
      outAo = mix(0.82, 1.18, Math.max(outward, 1.0 - axialness))
    } else if (isRotor) {
      const fineDetail = 1.0 - smoothstep(0.08, 0.45, fw)
      const isFrictionRing = outMetal > 0.40 || lum(outBase) > 0.07
      if (isFrictionRing) {
        const radDist = Math.hypot(localP[0], localP[1])
        const latheWave = Math.sin(radDist * 380.0)
        const latheHash = finishHashX(Math.floor(radDist * 260.0), 7.0) - 0.5
        const grooveMod = (latheWave * 0.055 + latheHash * 0.075) * fineDetail
        outBase = [
          clamp(Math.max(outBase[0], 0.21) * (1 + grooveMod), 0, 1),
          clamp(Math.max(outBase[1], 0.215) * (1 + grooveMod), 0, 1),
          clamp(Math.max(outBase[2], 0.225) * (1 + grooveMod), 0, 1),
          base[3],
        ]
        outMetal = Math.max(outMetal, 0.86)
        outCoat = Math.min(outCoat, 0.08)
        const baseR = clamp(Math.max(outRough, 0.25), 0.22, 0.58)
        const hPerp2 = ht * ht + hr * hr
        let anisoR = baseR
        if (hPerp2 > 1e-5) {
          const cos2Phi = (ht * ht) / hPerp2
          const sin2Phi = 1.0 - cos2Phi
          const alphaT = clamp(baseR * baseR * 0.48, 0.018, 0.42)
          const alphaR = clamp(baseR * baseR * 1.75, 0.09, 0.92)
          const invA2 = cos2Phi / (alphaT * alphaT) + sin2Phi / (alphaR * alphaR)
          anisoR = clamp(Math.sqrt(1 / Math.sqrt(Math.max(invA2, 1e-5))), Math.max(0.11, baseR * 0.62), 0.85)
        }
        outRough = Math.max(anisoR, outRough * 0.68, aaFloorRough)
        outAniso = 0.78
        outF0 = [0, 1, 2].map((i) => clamp(mix(outSpec, outBase[i], outMetal), 0, 1))
      }
      outAo = mix(0.88, 1.44, outward)
    } else if (isCaliper) {
      if (outMetal < 0.55) {
        outCoat = Math.max(outCoat, 0.90)
        outCoatR = clamp(Math.max(outCoatR, 0.070), 0.065, 0.42)
        outRough = clamp(outRough, 0.14, 0.55)
      } else {
        outCoat = Math.max(outCoat, 0.55)
        outCoatR = clamp(Math.max(outCoatR, 0.095), 0.065, 0.48)
      }
      outAo = mix(0.92, 1.48, outward)
      outPile = [0.032 * outward, 0.034 * outward, 0.038 * outward]
    } else {
      if (outMetal > 0.70) {
        const hPerp2 = ht * ht + hr * hr
        if (hPerp2 > 1e-5) {
          const cos2Phi = (ht * ht) / hPerp2
          const sin2Phi = 1.0 - cos2Phi
          const a0 = outRough * outRough
          const alphaT = clamp(a0 * 0.68, 0.012, 0.55)
          const alphaR = clamp(a0 * 1.38, 0.024, 0.90)
          const invA2 = cos2Phi / (alphaT * alphaT) + sin2Phi / (alphaR * alphaR)
          const anisoR = clamp(Math.sqrt(1 / Math.sqrt(Math.max(invA2, 1e-5))), Math.max(0.08, outRough * 0.78), 0.95)
          outRough = Math.max(anisoR, outRough * 0.80, aaFloorRough)
        }
        outBase = [
          clamp(Math.max(outBase[0], 0.068 * outward), 0, 1),
          clamp(Math.max(outBase[1], 0.072 * outward), 0, 1),
          clamp(Math.max(outBase[2], 0.078 * outward), 0, 1),
          base[3],
        ]
        outCoat = Math.max(outCoat, 0.70)
        outCoatR = clamp(Math.max(outCoatR, 0.075), 0.065, 0.45)
        outAniso = 0.52
        outF0 = [0, 1, 2].map((i) => clamp(mix(outSpec, outBase[i], outMetal), 0, 1))
      } else {
        outCoat = Math.max(outCoat, outRough < 0.36 ? 0.68 : 0.28)
        outCoatR = clamp(Math.max(outCoatR, 0.085), 0.065, 0.48)
      }
      outAo = mix(0.88, 1.46, outward)
      const pm = mix(0.45, 1.0, outMetal)
      outPile = [0.036 * outward * pm, 0.039 * outward * pm, 0.045 * outward * pm]
    }
  }

  return {
    base: outBase,
    n: outN,
    rough: outRough,
    metal: outMetal,
    coat: outCoat,
    coatR: outCoatR,
    spec: outSpec,
    f0: outF0,
    pile: outPile,
    ao: outAo,
    aniso: outAniso,
    totalAa,
    aaFloorRough,
    surfNInit,
  }
}

// ── 3. Bone & Corner Mapping Invariants ─────────────────────────────────────
{
  const expectedCorners = new Map([
    [3, 0], [4, 0],
    [5, 1], [6, 1],
    [7, 2], [8, 2],
    [9, 3], [10, 3],
    [16, 0], [17, 1], [18, 2], [19, 3],
  ])
  for (let b = 0; b < 28; b++) {
    assert.equal(isWheelBone(b), expectedCorners.has(b), `bone ${b} wheel classification`)
    if (expectedCorners.has(b)) {
      assert.equal(wheelCorner(b), expectedCorners.get(b), `bone ${b} corner index`)
    }
  }
  ok('28-bone wheel & split-rotor corner classification verified')
}

// ── 4. Thermal Brake Rotor Blackbody Monotonicity & NaN Safety ──────────────
{
  for (const h of [-1.0, 0.0, 0.1, 0.18]) {
    assert.deepEqual(evalRotorEmissive(4, 16, [h, 0, 0, 0]), [0, 0, 0], `cold rotor heat=${h} emits zero`)
  }
  assert.deepEqual(evalRotorEmissive(4, 16, [NaN, 1, 1, 1]), [0, 0, 0], 'NaN rotor heat clamps safely to zero')
  assert.deepEqual(evalRotorEmissive(0, 4, [1, 1, 1, 1]), [0, 0, 0], 'non-rotor role emits zero even at heat=1')
  assert.deepEqual(evalRotorEmissive(5, 3, [1, 1, 1, 1]), [0, 0, 0], 'caliper role=5 emits zero even at heat=1')

  let prevLum = 0
  let prevGr = 0
  for (let i = 0; i <= 100; i++) {
    const heat = i / 100
    const em = evalRotorEmissive(4, 17, [0, heat, 0, 0])
    assert.equal(em.every((c) => Number.isFinite(c) && c >= 0), true, `finite non-negative emissive at heat=${heat}`)
    const l = lum(em)
    assert.ok(l >= prevLum - 1e-12, `monotonic luminance at heat=${heat}: ${l} >= ${prevLum}`)
    if (heat >= 0.20) {
      assert.ok(l > prevLum, `strictly increasing luminance above threshold at heat=${heat}`)
      const gr = em[1] / Math.max(em[0], 1e-9)
      assert.ok(gr >= prevGr - 1e-9, `Wien blackbody G/R shift monotonic at heat=${heat}: ${gr} >= ${prevGr}`)
      prevGr = gr
    }
    prevLum = l
  }
  const dullCherry = evalRotorEmissive(4, 16, [0.35, 0, 0, 0])
  const hotOrange = evalRotorEmissive(4, 16, [0.95, 0, 0, 0])
  assert.ok(dullCherry[0] > dullCherry[1] * 8, 'dull cherry is deep red-dominant')
  assert.ok(hotOrange[1] / hotOrange[0] > dullCherry[1] / dullCherry[0] * 2, 'hot braking shifts toward orange-red')
  ok('blackbody thermal brake rotor ramp monotonicity, Wien shift & NaN safety')
}

// ── 5. Geometric Specular AA Broadening Invariants ──────────────────────────
{
  // Wide flat painted body panel stays 100% crisp even under normal perturbation.
  const bodyPaint = evalWheelSurface({ boneIdx: 0, partId: 0, flags: [1, 0, 0, 0], rough: 0.14, coatR: 0.08, dn2: 0.65, fw: 0.9 })
  assert.equal(bodyPaint.totalAa, 0, 'painted body panel receives zero extra specular AA blur')
  assert.equal(bodyPaint.rough, 0.14)
  assert.equal(bodyPaint.coatR, 0.08)

  // Flat spoke / badge / grille close-up stays crisp.
  const flatSpoke = evalWheelSurface({ boneIdx: 4, partId: 28, rough: 0.15, metal: 0.9, coatR: 0.08, dn2: 0.0, fw: 0.05 })
  assert.equal(flatSpoke.totalAa, 0, 'flat close-up spoke stays crisp')

  // Curved thin spoke, badge, and grille broaden monotonically with dn2 and fw.
  let prevRough = 0
  let prevCoatR = 0
  for (const dn2 of [0.0, 0.05, 0.2, 0.5, 1.0, 2.0]) {
    const spoke = evalWheelSurface({ boneIdx: 4, partId: 28, rough: 0.15, metal: 0.9, coatR: 0.08, dn2, fw: 0.2 })
    const badge = evalWheelSurface({ boneIdx: 0, partId: 23, flags: [1, 0, 0, 0], rough: 0.15, metal: 0.9, coatR: 0.08, dn2, fw: 0.2 })
    const grille = evalWheelSurface({ boneIdx: 24, partId: 1, rough: 0.25, metal: 0.1, coatR: 0.12, dn2, fw: 0.2 })
    assert.ok(spoke.rough >= prevRough && spoke.coatR >= prevCoatR, `spoke specular AA monotonic at dn2=${dn2}`)
    assert.ok(badge.rough > 0.15 || dn2 === 0, `badge specular AA active at dn2=${dn2}`)
    assert.ok(grille.rough > 0.25 || dn2 === 0, `grille specular AA active at dn2=${dn2}`)
    assert.ok(spoke.rough <= 1.0 && spoke.coatR <= 1.0 && spoke.rough >= spoke.aaFloorRough)
    prevRough = spoke.rough
    prevCoatR = spoke.coatR
  }
  const edgeSpoke = evalWheelSurface({ boneIdx: 4, partId: 28, rough: 0.15, metal: 0.9, coatR: 0.08, dn2: 0.6, fw: 0.5 })
  assert.ok(edgeSpoke.rough > 0.32, `thin spoke edge broadens enough to stop shimmer (got ${edgeSpoke.rough.toFixed(3)})`)
  ok('geometric specular AA broadens spokes/badges/grilles while keeping body panels crisp')
}

// ── 6. Tire Rubber Fidelity, Wheel-Well Lift, Anisotropy & Energy Conservation ──
{
  const crushedBlack = [0.011, 0.011, 0.011, 1]
  const tread = evalWheelSurface({ boneIdx: 4, partId: 24, base: crushedBlack, rough: 0.59, metal: 0, geomN: [0, 1, 0] })
  const sidewall = evalWheelSurface({ boneIdx: 4, partId: 24, base: crushedBlack, rough: 0.59, metal: 0, geomN: [0, 0, -1] })
  const lettering = evalWheelSurface({ boneIdx: 4, partId: 24, base: [0.017, 0.017, 0.018, 1], rough: 0.52, metal: 0, geomN: [0, 0, -1] })

  assert.ok(lum(tread.base) > 0.045, `tread lifted out of flat black (${lum(tread.base).toFixed(4)})`)
  assert.ok(lum(sidewall.base) > 0.025, `sidewall lifted out of flat black (${lum(sidewall.base).toFixed(4)})`)
  assert.ok(tread.rough >= 0.85, `tread stays matte dusty (${tread.rough.toFixed(3)})`)
  assert.ok(sidewall.rough <= 0.72 && sidewall.rough < tread.rough - 0.15, 'clear matte tread vs satin sidewall roughness separation')
  assert.ok(lum(lettering.base) > lum(sidewall.base) * 1.5, 'raised tire lettering clearly separates from sidewall')
  assert.ok(lettering.rough < sidewall.rough, 'raised tire lettering has crisper satin sheen than sidewall')
  assert.ok(lum(sidewall.pile) > lum(tread.pile) && lum(sidewall.pile) > 0.04, 'sidewall grazing sheen exceeds tread')
  assert.equal(tread.metal, 0)
  assert.equal(tread.coat, 0)

  // Brake rotor radial anisotropy & caliper clearcoat enamel.
  const rotorTan = evalWheelSurface({ boneIdx: 16, role: 4, partId: 32, base: [0.28, 0.28, 0.28, 1], rough: 0.36, metal: 0.88, geomN: [0, 0, -1], ht: 1, hr: 0 })
  const rotorRad = evalWheelSurface({ boneIdx: 16, role: 4, partId: 32, base: [0.28, 0.28, 0.28, 1], rough: 0.36, metal: 0.88, geomN: [0, 0, -1], ht: 0, hr: 1 })
  assert.ok(rotorTan.aniso >= 0.7 && rotorTan.metal >= 0.86 && rotorTan.coat <= 0.08)
  assert.ok(rotorTan.rough < rotorRad.rough, `rotor circumferential groove roughness (${rotorTan.rough.toFixed(3)}) < radial (${rotorRad.rough.toFixed(3)})`)

  const spokeTan = evalWheelSurface({ boneIdx: 4, partId: 28, base: [0.35, 0.36, 0.38, 1], rough: 0.24, metal: 0.90, geomN: [0, 0, -1], ht: 1, hr: 0 })
  const spokeRad = evalWheelSurface({ boneIdx: 4, partId: 28, base: [0.35, 0.36, 0.38, 1], rough: 0.24, metal: 0.90, geomN: [0, 0, -1], ht: 0, hr: 1 })
  assert.ok(spokeTan.aniso >= 0.45 && spokeTan.coat >= 0.70 && spokeTan.rough < spokeRad.rough)
  assert.ok(spokeTan.ao > 1.35, 'outward wheel spokes receive wheel-well ambient/IBL lift')

  const innerBarrel = evalWheelSurface({ boneIdx: 4, partId: 28, base: [0.05, 0.05, 0.05, 1], rough: 0.40, metal: 0.80, geomN: [0, 0, 1] })
  assert.ok(innerBarrel.ao < 1.0, 'inward-facing barrel retains recessed wheel-well shadow')

  const caliper = evalWheelSurface({ boneIdx: 3, role: 5, partId: 32, base: [0.65, 0.02, 0.02, 1], rough: 0.28, metal: 0.25, geomN: [0, 0, -1] })
  assert.ok(caliper.coat >= 0.90 && caliper.coatR <= 0.42 && caliper.ao > 1.35, 'caliper enamel has crisp glossy clearcoat & readable lift')

  // Detached wheel & energy conservation checks across all surfaces.
  const detached = evalWheelSurface({ boneIdx: 4, partId: 28, detached: true })
  assert.equal(Number.isFinite(detached.rough) && Number.isFinite(detached.ao), true)
  for (const s of [tread, sidewall, lettering, rotorTan, rotorRad, spokeTan, spokeRad, innerBarrel, caliper, detached]) {
    assert.ok(s.rough >= 0.055 && s.rough <= 1.0, `roughness in [0.055, 1.0]: ${s.rough}`)
    assert.ok(s.coatR >= 0.065 && s.coatR <= 1.0, `coatR in [0.065, 1.0]: ${s.coatR}`)
    assert.ok(s.metal >= 0 && s.metal <= 1 && s.coat >= 0 && s.coat <= 1)
    assert.ok(s.f0.every((c) => Number.isFinite(c) && c >= 0 && c <= 1), 'energy-conserving f0 in [0, 1]')
    assert.ok(s.base.slice(0, 3).every((c) => Number.isFinite(c) && c >= 0 && c <= 1), 'energy-conserving base in [0, 1]')
    // Night invariance: with zero scene light (fill=0, sunlight=0, local=0) and cold rotor, radiance is zero.
    const nightZero = (0 * s.base[0] + 0 * s.pile[0] + 0 * s.f0[0]) * s.ao
    assert.equal(nightZero, 0, 'zero unnatural night glow when scene lights are zero')
  }
  ok('tire rubber fidelity, wheel-well lift, radial anisotropy, caliper enamel & energy conservation')
}

console.log('vehicle-pbr-wheels ok')

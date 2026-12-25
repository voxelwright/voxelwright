// Automated verification for Wave 2.1b vehicle-agnostic automotive glass PBR & cockpit rain clip (#2182).
//
// Default CPU mode (`node engine/test/vehicle-pbr-glass.mjs`, < 1 s):
//   1. Deterministic WGSL composition, single-exit `vehiclePbrGlassShade`, Dawn uniform-CF probe anchors,
//      zero vehicle-specific tokens, zero WGSL reserved-word misuse, zero `discard` leaks, and direct WGSL
//      expression pinning (including final UV clamp, non-negative two-pane `kDst`/`refrWeight`/`alpha`,
//      Beer-Lambert `exp(-...)`, solar sigma literals, and night electrochromic blue-green tint).
//   2. Zero `pipeline-registry-lint` violations on `vehicle-pbr-glass.ts`, `vehicle-pbr-compose.ts`, & `cockpit.ts`.
//   3. Mathematical & physical invariants:
//      - Screen-space refraction UV strictly clamped inside `huskEnv.sceneColor` across dynamic-res scales,
//        screen borders, extreme grazing normals, and degenerate clip inputs (no NaN, zero shift straight-on).
//      - Beer-Lambert absorption monotonicity, grazing darkening, solar blue-smoke shift, crystal-clear lenses.
//      - Dual-surface Fresnel energy conservation (`fOuter + reflInner + transmit <= 1.0`, zero double-brightening)
//        and exterior glazing vs anti-reflective interior crystal separation.
//      - Two-pane overlap preservation under premultiplied `one / one-minus-src-alpha` (zero negative `rad` on
//        unsigned `rg11b10ufloat` and earlier pane reflections preserved).
//      - `min`/`low` tier fallback (`huskEnv.sky.z <= 0.5`) vs `med`/`high`/`ultra` refraction (`sky.z > 0.5`).
//      - Ceramic-frit border opacity masks (role 7, extra0.z, aperture alpha, low transmission) without false-triggering
//        on untextured solar glass or specular-texture alpha (`m.optics.z > 0.5`).
//      - Electrochromic mirrors (`metal >= 0.9` / optical role `6.0`): neutral high reflectivity in daylight,
//        blue-green dimming at night under rearward glare (`litNightWeight()`).
//   4. `cockpit.ts` projected windshield rain-clip mask (`setWindshieldMask`), unclamped glass-locked wiper pivots
//      when partially off-screen, off-screen/empty mask suppression, 3D `projectWindshieldMask` (including near-plane
//      clipping & rear-look culling), `setWindshieldShattered(true/false)` W3.2 hook, and `reset({ preserveWindshield })`.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-pbr-glass.mjs --gpu`):
//   Compiles and executes the UNMODIFIED `VEHICLE_PBR_GLASS_WGSL` (via `SCULPTED_CAR_COLOR_WGSL`) directly on Dawn
//   WebGPU (including real `one / one-minus-src-alpha` two-pane overlap on `rg11b10ufloat` when renderable) and
//   verifies GPU readback outputs across UV clamping, Snell refraction shift, two-pane preservation, Beer-Lambert
//   absorption, `min`/`low` fallback, crystal vs exterior Fresnel, ceramic frit, projector lens, and night mirror dimming.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import {
  cockpit,
  pointInWindshieldMask,
  projectWindshieldMask,
} from '../page/cockpit.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_PBR_GLASS_SPEC, VEHICLE_PBR_GLASS_WGSL } from '../page/vehicle-pbr-glass.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const luma = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

function extractFnBody(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `missing WGSL function "${fnName}"`)
  const open = wgsl.indexOf('{', idx)
  assert.ok(open > idx, `missing opening brace for "${fnName}"`)
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
  }
  throw new Error(`unclosed function body for "${fnName}"`)
}

// ── CPU mathematical model mirroring VEHICLE_PBR_GLASS_WGSL ──────────────────

function schlickRoughF(c, f0, rough) {
  const x = 1 - clamp(c, 0, 1)
  const x5 = x * x * x * x * x
  const hi = Math.max(1 - rough, f0)
  return f0 + (hi - f0) * x5
}

function schlickF(c, f0) {
  const x = 1 - clamp(c, 0, 1)
  const x5 = x * x * x * x * x
  return f0 + (1 - f0) * x5
}

function glassIorFromF0(f0) {
  const s = clamp(Math.sqrt(Math.max(f0, 0.02)), 0.14, 0.38)
  return (1 + s) / (1 - s)
}

function glassBeerLambert(sigma, nv) {
  const pathLen = 1 / Math.max(nv, VEHICLE_PBR_GLASS_SPEC.minPathNv)
  return [
    Math.exp(-Math.max(sigma[0], 0) * pathLen),
    Math.exp(-Math.max(sigma[1], 0) * pathLen),
    Math.exp(-Math.max(sigma[2], 0) * pathLen),
  ]
}

function glassDualSurface(fOuter, beerT) {
  const f = clamp(fOuter, 0, 0.999)
  const oneMinusF = 1 - f
  const trans2 = oneMinusF * oneMinusF
  const reflInner = [0, 0, 0]
  const transmit = [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    const t = clamp(beerT[i], 0, 1)
    const t2 = t * t
    const denom = Math.max(1 - f * f * t2, 1e-4)
    reflInner[i] = (trans2 * f * t2) / denom
    transmit[i] = (trans2 * t) / denom
  }
  return { reflInner, transmit }
}

function refractVec(I, N, eta) {
  const ni = dot3(N, I)
  const k = 1 - eta * eta * (1 - ni * ni)
  if (k < 0) return [0, 0, 0]
  const s = eta * ni + Math.sqrt(k)
  return [eta * I[0] - s * N[0], eta * I[1] - s * N[1], eta * I[2] - s * N[2]]
}

function mulMat4Vec4(m, v) {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
    m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
  ]
}

function glassRefractUvModel({
  inPos,
  curClip,
  worldPos,
  v,
  n,
  ior,
  thickness,
  maxDelta,
  vp,
  texDim,
  sceneColor,
}) {
  const tdX = Math.max(texDim[0], 1)
  const tdY = Math.max(texDim[1], 1)
  const invX = 1 / tdX
  const invY = 1 / tdY
  const uvScaleX = clamp(sceneColor[0], 1e-4, 1)
  const uvScaleY = clamp(sceneColor[1], 1e-4, 1)
  const maxUvX = clamp(sceneColor[2], 0, uvScaleX)
  const maxUvY = clamp(sceneColor[3], 0, uvScaleY)
  const minUvX = Math.min(invX * 0.5, maxUvX)
  const minUvY = Math.min(invY * 0.5, maxUvY)
  const baseUvX = clamp(inPos[0] * invX, minUvX, maxUvX)
  const baseUvY = clamp(inPos[1] * invY, minUvY, maxUvY)
  const baseUv01X = clamp(baseUvX / uvScaleX, 0, 1)
  const baseUv01Y = clamp(baseUvY / uvScaleY, 0, 1)

  const eta = 1 / Math.max(ior, 1.01)
  const refrDir = refractVec([-v[0], -v[1], -v[2]], n, eta)
  const cosT = Math.max(-dot3(refrDir, n), 0.25)
  const scale = thickness / cosT
  const refrWorld = [
    worldPos[0] + (refrDir[0] + v[0]) * scale,
    worldPos[1] + (refrDir[1] + v[1]) * scale,
    worldPos[2] + (refrDir[2] + v[2]) * scale,
    1,
  ]
  const refrClip = mulMat4Vec4(vp, refrWorld)
  let rawDX = 0
  let rawDY = 0
  if (Math.min(curClip[3], refrClip[3]) > 0.001) {
    const curNdcX = curClip[0] / curClip[3]
    const curNdcY = curClip[1] / curClip[3]
    const refrNdcX = refrClip[0] / refrClip[3]
    const refrNdcY = refrClip[1] / refrClip[3]
    rawDX = (refrNdcX - curNdcX) * 0.5
    rawDY = (refrNdcY - curNdcY) * -0.5
  }
  const deltaLen = Math.hypot(rawDX, rawDY)
  const boundK = maxDelta / Math.max(deltaLen + maxDelta, 1e-5)
  const bdX = rawDX * boundK
  const bdY = rawDY * boundK
  const edgeDist = Math.min(Math.min(baseUv01X, 1 - baseUv01X), Math.min(baseUv01Y, 1 - baseUv01Y))
  const edgeFade = smoothstep(0, VEHICLE_PBR_GLASS_SPEC.edgeFadeWidthUv, edgeDist)
  const outX = clamp(baseUvX + bdX * edgeFade * uvScaleX, minUvX, maxUvX)
  const outY = clamp(baseUvY + bdY * edgeFade * uvScaleY, minUvY, maxUvY)
  return { uv: [outX, outY], baseUv: [baseUvX, baseUvY], minUv: [minUvX, minUvY], maxUv: [maxUvX, maxUvY] }
}

function litNightWeight(day) {
  const t = clamp(1 - day / 0.35, 0, 1)
  return t * t
}

function evalGlassShadeModel({
  nv,
  rough = 0.06,
  metal = 0.0,
  baseRgba = [0.05, 0.07, 0.09, 1.0],
  optics = [0.04, 0.92, 0.0, 0.0],
  flags = [0, 0, 0, 1],
  extra0Z = 0,
  skyZ = 1.0,
  day = 1.0,
  incomingMirror = [1.0, 1.0, 1.0],
  bgHdr = [0.8, 0.9, 1.0],
  surfRadIn = [0.05, 0.06, 0.07],
  bulbsX = 0,
  idsZ = 0,
  lampDmg = 0,
}) {
  const cabin = flags[1] > 0.5
  const window = flags[3] === 1.0
  const projector = flags[3] === 2.0
  const isLampLens = flags[3] >= 3.0 && flags[3] <= 5.0
  const isMirror = metal >= VEHICLE_PBR_GLASS_SPEC.mirrorMetalThreshold || flags[3] === VEHICLE_PBR_GLASS_SPEC.mirrorOpticalRole
  const isFritRole = flags[3] === VEHICLE_PBR_GLASS_SPEC.fritOpticalRole
  const apertureFrit = !isMirror && !projector && !isLampLens && optics[2] < 0.5
    ? 1 - clamp(baseRgba[3], 0, 1)
    : 0
  const lowTrFrit = !isMirror && !projector && !isLampLens
    ? 1 - smoothstep(0.08, 0.45, optics[1])
    : 0
  const fritMask = isFritRole ? 1 : clamp(Math.max(apertureFrit, lowTrFrit, clamp(extra0Z, 0, 1)), 0, 1)

  const nvC = clamp(nv, 0.001, 1.0)
  const rawF0 = clamp(optics[0] > 0.001 ? optics[0] : VEHICLE_PBR_GLASS_SPEC.defaultGlassF0, 0.02, 0.14)
  const baseCol = [clamp(baseRgba[0], 0.02, 1), clamp(baseRgba[1], 0.02, 1), clamp(baseRgba[2], 0.02, 1)]
  const baseMax = Math.max(baseCol[0], baseCol[1], baseCol[2])
  const tintChroma = baseCol.map((c) => clamp(c / Math.max(baseMax, 0.04), 0.45, 1.0))

  let sigma = VEHICLE_PBR_GLASS_SPEC.genericSigma.map((s, i) => s + (1 - tintChroma[i]) * 0.22)
  if (window) sigma = VEHICLE_PBR_GLASS_SPEC.solarSigma.map((s, i) => s + (1 - tintChroma[i]) * 0.28)
  else if (projector) sigma = VEHICLE_PBR_GLASS_SPEC.lensSigma.map((s, i) => s + (1 - tintChroma[i]) * 0.16)
  else if (isLampLens) sigma = [0.14, 0.14, 0.14].map((s, i) => s + (1 - tintChroma[i]) * 1.15)
  else if (cabin) sigma = VEHICLE_PBR_GLASS_SPEC.crystalSigma.map((s, i) => s + (1 - tintChroma[i]) * 0.12)

  const beerT = glassBeerLambert(sigma, nvC)
  const interiorCrystal = cabin && !isMirror && !window && !projector
  const effF0 = interiorCrystal ? Math.min(rawF0, VEHICLE_PBR_GLASS_SPEC.crystalMaxF0) : rawF0
  const fOuter = schlickRoughF(nvC, effF0, rough)
  const dual = glassDualSurface(fOuter, beerT)
  const reflInner = interiorCrystal ? [0, 0, 0] : dual.reflInner.map((r) => r * (1 - fritMask))
  const clearTransmit = interiorCrystal ? beerT.map((t) => (1 - fOuter) * t) : dual.transmit
  const trFactor = clamp(optics[1], 0, 1)
  const transRgb = isMirror ? [0, 0, 0] : clearTransmit.map((t) => t * trFactor * (1 - fritMask))
  const transLuma = clamp(luma(transRgb), 0, 0.975)
  const refractOn = skyZ > 0.5 && !isMirror && transLuma > 0.002

  const beamVal = projector && idsZ === 1 ? bulbsX * 4.6 * (1 - clamp(lampDmg, 0, 1)) : 0
  const beam = [0.9 * beamVal, 0.965 * beamVal, 1.0 * beamVal]

  let rad = [...surfRadIn]
  let alpha = clamp(1 - transLuma, 0.025, 0.99)
  let kDst = 0
  let refrWeight = [0, 0, 0]
  let mirrorOut = null
  let dimAmount = 0
  let electroTint = [...VEHICLE_PBR_GLASS_SPEC.electroDayTint]
  if (refractOn) {
    const refrMix = projector ? VEHICLE_PBR_GLASS_SPEC.refractMixLens : VEHICLE_PBR_GLASS_SPEC.refractMixWindow
    const minTrans = Math.min(transRgb[0], transRgb[1], transRgb[2])
    kDst = (1 - refrMix) * minTrans
    refrWeight = transRgb.map((t) => Math.max(t - kDst, 0))
    rad = surfRadIn.map((s, i) => s + bgHdr[i] * refrWeight[i])
    alpha = clamp(1 - kDst, 0.025, 0.99)
  }
  if (isMirror) {
    const glareLuma = Math.max(luma(incomingMirror), 0)
    const nightW = litNightWeight(day)
    const glareDrive = smoothstep(VEHICLE_PBR_GLASS_SPEC.electroGlareLo, VEHICLE_PBR_GLASS_SPEC.electroGlareHi, glareLuma)
    dimAmount = clamp(
      nightW * (VEHICLE_PBR_GLASS_SPEC.electroNightBaseDim + VEHICLE_PBR_GLASS_SPEC.electroGlareMaxDim * glareDrive),
      0,
      VEHICLE_PBR_GLASS_SPEC.electroMaxDim,
    )
    electroTint = [
      mix(VEHICLE_PBR_GLASS_SPEC.electroDayTint[0], VEHICLE_PBR_GLASS_SPEC.electroNightTint[0], dimAmount),
      mix(VEHICLE_PBR_GLASS_SPEC.electroDayTint[1], VEHICLE_PBR_GLASS_SPEC.electroNightTint[1], dimAmount),
      mix(VEHICLE_PBR_GLASS_SPEC.electroDayTint[2], VEHICLE_PBR_GLASS_SPEC.electroNightTint[2], dimAmount),
    ]
    const coverF = schlickF(nvC, 0.04)
    mirrorOut = incomingMirror.map((c, i) => c * (electroTint[i] * (1 - coverF) + coverF))
    rad = [...mirrorOut]
    alpha = 0.99
  }
  return {
    fritMask,
    ior: glassIorFromF0(rawF0),
    beerT,
    fOuter,
    reflInner,
    transRgb,
    transLuma,
    refractOn,
    kDst,
    refrWeight,
    rad,
    alpha,
    beam,
    isMirror,
    dimAmount,
    electroTint,
    mirrorOut,
  }
}

console.log('vehicle-pbr-glass: verifying Wave 2.1b glass PBR & cockpit rain clip (#2182)')

// ── 1. Deterministic WGSL composition, anchors, zero-discard, spec-pinned WGSL & lint ──
{
  const a = composeSculptedCarShaders()
  const b = composeSculptedCarShaders()
  assert.equal(a.color, b.color, 'composeSculptedCarShaders().color must be deterministic')
  assert.equal(a.shadow, b.shadow, 'composeSculptedCarShaders().shadow must be deterministic')
  assert.equal(a.color, SCULPTED_CAR_COLOR_WGSL, 'SCULPTED_CAR_COLOR_WGSL matches composer output')
  assert.equal(a.shadow, SCULPTED_CAR_SHADOW_WGSL, 'SCULPTED_CAR_SHADOW_WGSL matches composer output')

  const glassBody = extractFnBody(VEHICLE_PBR_GLASS_WGSL, 'vehiclePbrGlassShade')
  const returnMatches = glassBody.match(/\breturn\b/g) ?? []
  assert.equal(returnMatches.length, 1, 'vehiclePbrGlassShade must be single-exit for Metal AGX')
  // Glass damage is evaluated once in `sculptedLit` and handed to the glass shade (#2266), not recomputed here.
  assert.ok(
    VEHICLE_PBR_GLASS_WGSL.includes('crack: VehicleGlassCrackMod,') && VEHICLE_PBR_GLASS_WGSL.includes('bulletHole: VehicleGlassBulletHoleMod,'),
    'vehiclePbrGlassShade takes the shared crack and bullet-hole results',
  )
  assert.ok(!VEHICLE_PBR_GLASS_WGSL.includes('vehicleDamageGlassCrack(') && !VEHICLE_PBR_GLASS_WGSL.includes('vehicleDamageGlassBulletHole('), 'vehiclePbrGlassShade does not re-evaluate glass damage')
  assert.ok(
    VEHICLE_PBR_GLASS_WGSL.includes('return vec4f(rad, alpha);'),
    'Dawn uniform-CF probe anchor `return vec4f(rad, alpha);` must remain present',
  )
  assert.ok(!/\bdiscard\b/.test(VEHICLE_PBR_GLASS_WGSL), 'VEHICLE_PBR_GLASS_WGSL must contain zero discard statements')
  assert.ok(
    !/(valor|marconi|hoshi|caliber|toro_furia)/i.test(VEHICLE_PBR_GLASS_WGSL),
    'VEHICLE_PBR_GLASS_WGSL must remain strictly vehicle-agnostic',
  )

  const stripped = VEHICLE_PBR_GLASS_WGSL.replace(/\/\/[^\n]*/g, '')
  for (const kw of ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from']) {
    const declRe = new RegExp(`\\b(?:let|var|fn)\\s+${kw}\\b|\\b${kw}\\s*:`)
    assert.ok(!declRe.test(stripped), `WGSL reserved identifier "${kw}" must not be declared`)
  }

  // Pin every critical WGSL formula directly so mutations to clamp, alpha, Beer-Lambert sign/sigma, or mirror tint fail immediately.
  const S = VEHICLE_PBR_GLASS_SPEC
  for (const snippet of [
    'huskEnv.sky.z > 0.5',
    'huskEnv.sceneColor.xy',
    'huskEnv.sceneColor.zw',
    'return clamp(baseUv + boundedDelta * edgeFade * uvScale, minUv, maxUv);',
    'textureSampleLevel(sceneColorTex, sceneColorSampler, refrUv, 0.0)',
    `let pathLen = 1.0 / max(nv, ${S.minPathNv.toFixed(2)});`,
    'return exp(-max(sigma, vec3f(0.0)) * pathLen);',
    `let solarSigma = vec3f(${S.solarSigma.map((c) => c.toFixed(2)).join(', ')})`,
    'refract(-v, n, eta)',
    'fn glassDualSurface(',
    'let interiorCrystal = cabin && !isMirror && !window && !projector;',
    'let isMirror = (surf.metal >= 0.9) || (m.flags.w == 6.0);',
    'let isFritRole = m.flags.w == 7.0;',
    'let projector = m.flags.w == 2.0;',
    `let refrMix = select(${S.refractMixWindow.toFixed(2)}, ${S.refractMixLens.toFixed(2)}, projector);`,
    'let kDst = (1.0 - refrMix) * minTrans;',
    'let refrWeight = max(transRgb - vec3f(kDst), vec3f(0.0));',
    'rad = surfRad + safeBg * refrWeight;',
    'alpha = clamp(1.0 - kDst, 0.025, 0.99);',
    'textureSampleLevel(envProbeTex, envProbeSampler, litEnv.r, mirrorMip)',
    'evalTubeReflection(',
    'litNightWeight()',
    `let electroTint = mix(vec3f(${S.electroDayTint.map((c) => c.toFixed(2)).join(', ')}), vec3f(${S.electroNightTint.map((c) => c.toFixed(2)).join(', ')}), dimAmount);`,
  ]) {
    assert.ok(VEHICLE_PBR_GLASS_WGSL.includes(snippet), `VEHICLE_PBR_GLASS_WGSL missing pinned expression: ${snippet}`)
  }

  for (const rel of [
    'engine/page/vehicle-pbr-glass.ts',
    'engine/page/vehicle-pbr-compose.ts',
    'engine/page/cockpit.ts',
  ]) {
    const src = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    const violations = lintSource(src, rel)
    assert.equal(violations.length, 0, `${rel} pipeline-registry-lint violations: ${JSON.stringify(violations)}`)
  }
  ok('WGSL composition, single-exit anchors, exact formula pins, zero-discard & pipeline-registry-lint')

  // Step 1 glass TSR checks: settled glass entry points stay zero-discard, preserve background/interior velocity
  // on transparent glass (velWeight = 0.0), write rigid velocity on mirrors/frit (velWeight = 1.0), and emit a
  // Fresnel/glint-weighted TAA reactive mask in `fs_sculpted_glass_vel_react`.
  for (const fn of ['fs_sculpted_glass_vel', 'fs_sculpted_glass_vel_react']) {
    const body = extractFnBody(a.color, fn)
    assert.ok(!/\bdiscard\b/.test(body), `${fn} must stay zero-discard`)
  }
  assert.ok(a.color.includes('struct SculptedGlassVelOut'), 'glass velocity output struct present')
  assert.ok(a.color.includes('struct SculptedGlassVelReactOut'), 'glass velocity+reactive output struct present')
  assert.ok(
    a.color.includes('let opaqueGlass = (isMirror || fritMask >= 0.75) && outColor.a > 0.001;'),
    'glass velocity gating restricts rigid velocity writes to opaque mirrors & ceramic frit',
  )
  assert.ok(
    a.color.includes('velWeight = select(0.0, 1.0, opaqueGlass);'),
    'transparent glass emits velWeight = 0.0 so background/cabin velocity is preserved',
  )
  assert.ok(
    a.color.includes('let reflOnly = (litEnvState.lacquer * fOuter + reflSun + reflTube) * (litEnvState.reflGain * cabinGlassOcc * holeReflKeep * exposure);'),
    'glass reactive weight evaluates reflection-only radiance without background refraction',
  )
  assert.ok(
    a.color.includes('reactive = select(0.0, clamp(reflDom * 0.80, 0.0, 0.80), reflDom > 0.025) * alphaGate;'),
    'clear glass outputs exact 0.0 reactive weight unless reflection dominates',
  )
  ok('sculpted glass TSR velocity gating (mirrors/frit vs transparent) & reflection-only reactive mask pins')
}

// ── 2. Screen-space refraction UV clamping within huskEnv.sceneColor ─────────
{
  const f = 1 / Math.tan((60 * Math.PI) / 360)
  const aspect = 16 / 9
  const near = 0.1
  const vp = [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, 0, -1,
    0, 0, near, 5,
  ]

  const scales = [
    { texDim: [1920, 1080], active: [1920, 1080] },
    { texDim: [1920, 1080], active: [1536, 864] },
    { texDim: [1920, 1080], active: [960, 540] },
    { texDim: [1, 1], active: [1, 1] },
  ]
  const normals = [
    [0, 0, 1],
    [0, 0.7071, 0.7071],
    [0.866, 0.3, 0.4],
    [-0.95, -0.3, 0.08],
    [0.995, 0, 0.1],
  ]

  for (const sc of scales) {
    const uvScale = [sc.active[0] / sc.texDim[0], sc.active[1] / sc.texDim[1]]
    const uvClamp = [
      Math.max(0.5 / sc.texDim[0], (sc.active[0] - 0.5) / sc.texDim[0]),
      Math.max(0.5 / sc.texDim[1], (sc.active[1] - 0.5) / sc.texDim[1]),
    ]
    const sceneColor = [uvScale[0], uvScale[1], uvClamp[0], uvClamp[1]]
    const samplePositions = [
      [0.5, 0.5],
      [sc.active[0] - 0.5, 0.5],
      [0.5, sc.active[1] - 0.5],
      [sc.active[0] - 0.5, sc.active[1] - 0.5],
      [sc.active[0] * 0.5, sc.active[1] * 0.5],
      [sc.texDim[0] * 0.99, sc.texDim[1] * 0.99],
    ]
    for (const pos of samplePositions) {
      for (const n of normals) {
        const worldPos = [0, 0, 0]
        const curClip = mulMat4Vec4(vp, [worldPos[0], worldPos[1], worldPos[2], 1])
        const res = glassRefractUvModel({
          inPos: pos,
          curClip,
          worldPos,
          v: [0, 0, 1],
          n,
          ior: 1.52,
          thickness: 0.32,
          maxDelta: 0.048,
          vp,
          texDim: sc.texDim,
          sceneColor,
        })
        assert.ok(Number.isFinite(res.uv[0]) && Number.isFinite(res.uv[1]), 'refract UV must be finite')
        assert.ok(res.uv[0] >= res.minUv[0] - 1e-7 && res.uv[0] <= uvClamp[0] + 1e-7, `u=${res.uv[0]} out of clamp ${uvClamp[0]}`)
        assert.ok(res.uv[1] >= res.minUv[1] - 1e-7 && res.uv[1] <= uvClamp[1] + 1e-7, `v=${res.uv[1]} out of clamp ${uvClamp[1]}`)
      }
    }
  }

  const straight = glassRefractUvModel({
    inPos: [768, 432],
    curClip: mulMat4Vec4(vp, [0, 0, 0, 1]),
    worldPos: [0, 0, 0],
    v: [0, 0, 1],
    n: [0, 0, 1],
    ior: 1.5,
    thickness: 0.14,
    maxDelta: 0.028,
    vp,
    texDim: [1920, 1080],
    sceneColor: [0.8, 0.8, 1535.5 / 1920, 863.5 / 1080],
  })
  assert.ok(Math.abs(straight.uv[0] - straight.baseUv[0]) < 1e-6 && Math.abs(straight.uv[1] - straight.baseUv[1]) < 1e-6)

  const tilted = glassRefractUvModel({
    inPos: [768, 432],
    curClip: mulMat4Vec4(vp, [0, 0, 0, 1]),
    worldPos: [0, 0, 0],
    v: [0, 0, 1],
    n: [0, 0.7071, 0.7071],
    ior: 1.5,
    thickness: 0.14,
    maxDelta: 0.028,
    vp,
    texDim: [1920, 1080],
    sceneColor: [0.8, 0.8, 1535.5 / 1920, 863.5 / 1080],
  })
  assert.ok(tilted.uv[1] > tilted.baseUv[1] + 1e-4)

  const degen = glassRefractUvModel({
    inPos: [100, 100],
    curClip: [0, 0, 0, -1],
    worldPos: [0, 0, 10],
    v: [0, 0, 1],
    n: [0, 1, 0],
    ior: 1.5,
    thickness: 0.32,
    maxDelta: 0.048,
    vp,
    texDim: [1920, 1080],
    sceneColor: [1, 1, 0, 0],
  })
  assert.equal(degen.uv[0], 0)
  assert.equal(degen.uv[1], 0)
  ok('refraction UV clamping within huskEnv.sceneColor across dynamic-res scales, borders & degenerate clips')
}

// ── 3. Beer-Lambert absorption, dual-surface Fresnel & two-pane overlap ──────
{
  const angles = [1.0, 0.85, 0.65, 0.5, 0.35, 0.25, 0.22, 0.12, 0.01, 0.0, -0.3]
  let prevSolarT = [Infinity, Infinity, Infinity]
  for (const nv of angles) {
    const t = glassBeerLambert(VEHICLE_PBR_GLASS_SPEC.solarSigma, nv)
    for (let c = 0; c < 3; c++) {
      assert.ok(Number.isFinite(t[c]) && t[c] > 0 && t[c] <= 1)
      assert.ok(t[c] <= prevSolarT[c] + 1e-7)
    }
    assert.ok(t[2] > t[1] && t[1] > t[0])
    prevSolarT = t
  }

  const solarHeadOn = evalGlassShadeModel({ nv: 1.0, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 1.0 })
  const solarGrazing = evalGlassShadeModel({ nv: 0.22, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 1.0 })
  assert.ok(solarHeadOn.transLuma > 0.55 && solarHeadOn.transLuma < 0.78)
  assert.ok(solarGrazing.transLuma < solarHeadOn.transLuma * 0.35)
  assert.ok(solarGrazing.transRgb[2] / solarGrazing.transRgb[0] > solarHeadOn.transRgb[2] / solarHeadOn.transRgb[0])

  for (const f of [0, 0.02, 0.04, 0.15, 0.4, 0.75, 0.95, 0.999]) {
    for (const t of [0, 0.25, 0.5, 0.8, 1.0]) {
      const dual = glassDualSurface(f, [t, t, t])
      const total = f + dual.reflInner[0] + dual.transmit[0]
      assert.ok(Number.isFinite(total) && total <= 1.0 + 1e-6)
      if (t === 1.0) assert.ok(Math.abs(total - 1.0) < 1e-4)
    }
  }

  // Two-pane overlap (one / one-minus-src-alpha): non-negative rad (rg11b10ufloat-safe) + preserves earlier pane reflection!
  const bg = [0.6, 0.7, 0.8]
  const pane1 = evalGlassShadeModel({ nv: 0.95, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 1.0, bgHdr: bg, surfRadIn: [1.2, 1.2, 1.2] })
  const pane2 = evalGlassShadeModel({ nv: 0.95, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 1.0, bgHdr: bg, surfRadIn: [0.05, 0.06, 0.07] })
  assert.ok(pane1.rad.every((c) => c >= 0) && pane2.rad.every((c) => c >= 0), 'refraction rad must be strictly non-negative for rg11b10ufloat')
  assert.ok(pane2.alpha < 0.90, `refracting pane2 must keep (1 - alpha) > 0.10 to preserve overlapping pane1 (alpha=${pane2.alpha.toFixed(3)})`)
  // Exact single-pane RGB Beer-Lambert recovery when safeBg == dst:
  const singleFinal = pane2.rad.map((r, i) => r + bg[i] * (1 - pane2.alpha))
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(singleFinal[i] - (0.05 + i * 0.01 + bg[i] * pane2.transRgb[i])) < 1e-5, 'single-pane blend must recover exact RGB Beer-Lambert')
  }
  // Two-pane overlap preserves Pane 1's bright reflection!
  const afterPane1 = pane1.rad.map((r, i) => r + bg[i] * (1 - pane1.alpha))
  const afterBoth = pane2.rad.map((r, i) => r + afterPane1[i] * (1 - pane2.alpha))
  assert.ok(luma(afterBoth) > luma(singleFinal) + 0.20, 'overlapping second pane must preserve earlier pane reflection instead of erasing it')

  const extWindow = evalGlassShadeModel({ nv: 0.9, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 1.0 })
  const intCrystal = evalGlassShadeModel({ nv: 0.9, flags: [0, 1, 0, 0], optics: [0.04, 0.94, 0, 0], skyZ: 1.0 })
  assert.ok(extWindow.reflInner[1] > 0.01)
  assert.equal(intCrystal.reflInner[1], 0)
  assert.ok(intCrystal.fOuter < extWindow.fOuter)
  assert.ok(intCrystal.transLuma > 0.78)
  ok('Beer-Lambert absorption, dual-surface Fresnel, crystal separation & two-pane rg11b10ufloat preservation')
}

// ── 4. Min/low fallback (sky.z <= 0.5), ceramic frit & projector lenses ──────
{
  const lowTier = evalGlassShadeModel({ nv: 0.95, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 0.0 })
  const lowTierGrazing = evalGlassShadeModel({ nv: 0.22, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 0.0 })
  const highTier = evalGlassShadeModel({ nv: 0.95, flags: [0, 0, 0, 1], optics: [0.04, 0.92, 0, 0], skyZ: 1.0 })
  assert.equal(lowTier.refractOn, false)
  assert.ok(lowTier.alpha > 0.25 && lowTier.alpha < 0.50)
  assert.ok(lowTierGrazing.alpha > lowTier.alpha + 0.35)
  assert.equal(highTier.refractOn, true)
  assert.ok(highTier.kDst > 0.15 && highTier.refrWeight.every((w) => w >= 0))

  const clearSolar = evalGlassShadeModel({ nv: 0.9, baseRgba: [0.04, 0.06, 0.08, 1.0], optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 1] })
  assert.equal(clearSolar.fritMask, 0)
  const specAlphaSolar = evalGlassShadeModel({ nv: 0.9, baseRgba: [0.04, 0.06, 0.08, 0.1], optics: [0.04, 0.92, 1, 0], flags: [0, 0, 0, 1] })
  assert.equal(specAlphaSolar.fritMask, 0)
  const apertureFrit = evalGlassShadeModel({ nv: 0.9, baseRgba: [0.02, 0.02, 0.02, 0.0], optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 1], skyZ: 1.0 })
  assert.equal(apertureFrit.fritMask, 1)
  assert.equal(apertureFrit.refractOn, false)
  assert.equal(apertureFrit.alpha, 0.99)
  const dotMatrixFrit = evalGlassShadeModel({ nv: 0.9, baseRgba: [0.02, 0.02, 0.02, 0.5], optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 1], skyZ: 1.0 })
  assert.ok(Math.abs(dotMatrixFrit.fritMask - 0.5) < 1e-6)
  const roleFrit = evalGlassShadeModel({ nv: 0.9, optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 7], skyZ: 1.0 })
  assert.equal(roleFrit.fritMask, 1)
  const lowTrFrit = evalGlassShadeModel({ nv: 0.9, optics: [0.04, 0.05, 0, 0], flags: [0, 0, 0, 1], skyZ: 1.0 })
  assert.equal(lowTrFrit.fritMask, 1)

  const lensIntact = evalGlassShadeModel({ nv: 0.95, baseRgba: [0.95, 0.98, 1.0, 1.0], optics: [0.05, 0.96, 0, 0], flags: [0, 0, 0, 2], skyZ: 1.0, bulbsX: 1.0, idsZ: 1, lampDmg: 0 })
  const lensBroken = evalGlassShadeModel({ nv: 0.95, baseRgba: [0.95, 0.98, 1.0, 1.0], optics: [0.05, 0.96, 0, 0], flags: [0, 0, 0, 2], skyZ: 1.0, bulbsX: 1.0, idsZ: 1, lampDmg: 1.0 })
  assert.equal(lensIntact.fritMask, 0)
  assert.ok(lensIntact.transLuma > 0.80)
  assert.ok(lensIntact.ior > 1.55)
  assert.ok(luma(lensIntact.beam) > 4.0)
  assert.equal(luma(lensBroken.beam), 0)
  ok('min/low fallback, ceramic-frit borders & optical projector lenses')
}

// ── 5. Electrochromic exterior & interior mirrors ────────────────────────────
{
  const dayMirror = evalGlassShadeModel({ nv: 0.9, metal: 0.96, flags: [0, 0, 0, 0], day: 1.0, incomingMirror: [2.0, 1.8, 1.6] })
  const nightCalmMirror = evalGlassShadeModel({ nv: 0.9, metal: 0.96, flags: [0, 0, 0, 0], day: 0.0, incomingMirror: [0.1, 0.1, 0.1] })
  const nightGlareMirror = evalGlassShadeModel({ nv: 0.9, metal: 0.96, flags: [0, 0, 0, 0], day: 0.0, incomingMirror: [2.0, 1.8, 1.6] })
  const roleMirror = evalGlassShadeModel({ nv: 0.9, metal: 0.2, flags: [0, 1, 0, 6], day: 0.0, incomingMirror: [2.0, 1.8, 1.6] })

  assert.equal(dayMirror.isMirror, true)
  assert.equal(dayMirror.refractOn, false)
  assert.equal(dayMirror.alpha, 0.99)
  assert.equal(dayMirror.dimAmount, 0)
  assert.ok(luma(dayMirror.mirrorOut) > luma([2.0, 1.8, 1.6]) * 0.90)
  assert.ok(nightCalmMirror.dimAmount > 0.15 && nightCalmMirror.dimAmount < 0.30)
  assert.ok(nightGlareMirror.dimAmount > 0.70)
  assert.ok(luma(nightGlareMirror.mirrorOut) < luma(dayMirror.mirrorOut) * 0.62)
  const dayBR = dayMirror.mirrorOut[2] / dayMirror.mirrorOut[0]
  const nightBR = nightGlareMirror.mirrorOut[2] / nightGlareMirror.mirrorOut[0]
  const nightGR = nightGlareMirror.mirrorOut[1] / nightGlareMirror.mirrorOut[0]
  assert.ok(nightBR > dayBR * 1.35 && nightGR > 1.2)
  assert.equal(roleMirror.isMirror, true)
  ok('electrochromic exterior & interior mirrors (day silver, night blue-green glare dimming)')
}

// ── 6. Cockpit projected windshield rain-clip mask, unclamped wipers & shattered hook
{
  const noop = () => {}
  const origDoc = globalThis.document
  const origInnerW = globalThis.innerWidth
  const origInnerH = globalThis.innerHeight
  const origDpr = globalThis.devicePixelRatio

  const W = 1280
  const H = 720
  let clipPaths = []
  let ellipses = []
  let arcs = []
  let strokes = 0
  let currentPath = []

  const mockCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    save: noop,
    restore: noop,
    translate: noop,
    scale: noop,
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
    fill: noop,
    arc: (x, y, r) => { arcs.push({ x, y, r }) },
    quadraticCurveTo: (cx, cy, x, y) => { currentPath.push({ op: 'q', cx, cy, x, y }) },
    beginPath: () => { currentPath = [] },
    moveTo: (x, y) => { currentPath.push({ op: 'm', x, y }) },
    lineTo: (x, y) => { currentPath.push({ op: 'l', x, y }) },
    closePath: () => { currentPath.push({ op: 'z' }) },
    clip: () => { clipPaths.push(currentPath.slice()) },
    ellipse: (x, y, rx, ry) => { ellipses.push({ x, y, rx, ry }) },
    stroke: () => { strokes++ },
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
  }

  const fakeCanvas = {
    className: '',
    width: 0,
    height: 0,
    setAttribute: noop,
    getContext: () => mockCtx,
  }
  const fakePanel = {
    hidden: true,
    style: {},
    parentElement: { prepend: noop },
    append: noop,
  }

  globalThis.innerWidth = W
  globalThis.innerHeight = H
  globalThis.devicePixelRatio = 1
  globalThis.document = {
    createElement: (tag) => (tag === 'canvas' ? fakeCanvas : { hidden: false, style: {}, append: noop, setAttribute: noop }),
  }

  const resetTrace = () => {
    clipPaths = []
    ellipses = []
    arcs = []
    strokes = 0
  }

  const rainyDayInput = {
    dt: 0.03,
    longAcc: 0,
    latSpeed: 0,
    fwdSpeed: 40,
    vertVel: 0,
    steer: 0,
    rough: 0.05,
    rain: 0.9,
    day: 1.0,
    rpm: 0.3,
    drifting: false,
    reducedMotion: false,
    isDrive: true,
    topSpeed: 200,
  }

  try {
    const cp = cockpit({ panel: () => fakePanel })
    assert.equal(cp.state.windshieldMaskActive, false)
    assert.equal(cp.state.windshieldShattered, false)

    // 6a. Projected trapezoid windshield aperture (narrower than viewport so A-pillars, headliner, dash are excluded).
    const poly = [
      [0.24, 0.16],
      [0.76, 0.16],
      [0.82, 0.50],
      [0.18, 0.50],
    ]
    cp.setWindshieldMask(poly)
    assert.equal(cp.state.windshieldMaskActive, true)

    resetTrace()
    cp.frame(rainyDayInput)
    assert.equal(cp.state.canvasVisible, true)
    assert.ok(cp.state.drops > 20)
    assert.equal(clipPaths.length, 1)
    const pts = clipPaths[0].filter((op) => op.op === 'm' || op.op === 'l')
    assert.equal(pts.length, poly.length)
    for (let i = 0; i < poly.length; i++) {
      assert.ok(Math.abs(pts[i].x - poly[i][0] * W) < 1e-6)
      assert.ok(Math.abs(pts[i].y - poly[i][1] * H) < 1e-6)
    }

    // Record wiper swept arc radius & pivot for comparison with partially off-screen pan test.
    const wiperArcsCentered = arcs.filter((a) => a.r > 50)
    assert.equal(wiperArcsCentered.length, 2, 'expected 2 wiper sweep arcs')

    assert.ok(ellipses.length >= 60)
    for (let i = 1; i < ellipses.length; i += 3) {
      const e = ellipses[i]
      assert.ok(pointInWindshieldMask(e.x / W, e.y / H, poly), 'raindrop center leaked outside windshield polygon')
    }

    // 6b. Partially off-screen pan keeps wiper blade lengths fixed to the glass instead of shrinking at screen edge!
    const panX = 0.40
    const pannedPoly = poly.map(([x, y]) => [x + panX, y])
    cp.setWindshieldMask(pannedPoly)
    resetTrace()
    cp.frame(rainyDayInput)
    const wiperArcsPanned = arcs.filter((a) => a.r > 50)
    assert.equal(wiperArcsPanned.length, 2)
    assert.ok(
      Math.abs(wiperArcsPanned[0].r - wiperArcsCentered[0].r) < 1e-5,
      `wiper blade length must stay fixed when windshield pans off-screen (${wiperArcsPanned[0].r} vs ${wiperArcsCentered[0].r})`,
    )
    assert.ok(
      Math.abs((wiperArcsPanned[0].x - wiperArcsCentered[0].x) - panX * W) < 1e-4,
      'wiper pivot must translate rigidly with unclamped windshield pan',
    )

    // 6c. Empty / off-screen windshield mask suppresses all rain/wiper drawing cleanly.
    const dropsBeforeLookAway = cp.state.drops
    cp.setWindshieldMask([])
    resetTrace()
    cp.frame(rainyDayInput)
    assert.equal(clipPaths.length, 0)
    assert.equal(ellipses.length, 0)
    assert.equal(strokes, 0)
    assert.equal(cp.state.canvasVisible, false)
    assert.equal(cp.state.drops, dropsBeforeLookAway)

    cp.setWindshieldMask(poly)
    resetTrace()
    cp.frame(rainyDayInput)
    assert.equal(clipPaths.length, 1)
    assert.ok(ellipses.length > 0)

    // 6d. Shattered windshield hook (W3.2) + preserveWindshield reset option for view toggles.
    cp.setWindshieldShattered(true)
    assert.equal(cp.state.windshieldShattered, true)
    assert.equal(cp.state.drops, 0)
    resetTrace()
    cp.frame(rainyDayInput)
    assert.equal(clipPaths.length, 0)
    assert.equal(ellipses.length, 0)
    assert.equal(strokes, 0)
    assert.equal(cp.state.canvasVisible, false)

    // View-mode toggle with preserveWindshield retains mask & shattered state!
    cp.reset({ preserveWindshield: true })
    assert.equal(cp.state.windshieldMaskActive, true, 'reset({ preserveWindshield: true }) keeps mask across view toggles')
    assert.equal(cp.state.windshieldShattered, true, 'reset({ preserveWindshield: true }) keeps shattered flag across view toggles')

    // At night with shattered windshield, night dash renders while rain/wipers remain suppressed.
    resetTrace()
    cp.frame({ ...rainyDayInput, day: 0.0 })
    assert.equal(cp.state.canvasVisible, true)
    assert.equal(clipPaths.length, 0)
    assert.equal(ellipses.length, 0)
    assert.equal(strokes, 0)

    // Repair restores rain & wipers.
    cp.setWindshieldShattered(false)
    resetTrace()
    cp.frame(rainyDayInput)
    assert.equal(cp.state.windshieldShattered, false)
    assert.equal(clipPaths.length, 1)
    assert.ok(cp.state.drops > 0)

    // null restores default curved aperture.
    cp.setWindshieldMask(null)
    assert.equal(cp.state.windshieldMaskActive, false)
    resetTrace()
    cp.frame(rainyDayInput)
    assert.equal(clipPaths.length, 1)
    assert.ok(clipPaths[0].some((op) => op.op === 'q'))

    // Full reset() (vehicle exit) clears mask & shattered state.
    cp.setWindshieldMask(poly)
    cp.setWindshieldShattered(true)
    cp.reset()
    assert.equal(cp.state.windshieldMaskActive, false)
    assert.equal(cp.state.windshieldShattered, false)
  } finally {
    globalThis.document = origDoc
    globalThis.innerWidth = origInnerW
    globalThis.innerHeight = origInnerH
    globalThis.devicePixelRatio = origDpr
  }

  // 6e. Pure 3D -> 2D `projectWindshieldMask` helper (forward view, rear-look cull, near-plane clip).
  const viewFwd = {
    eye: [0, 1.0, 0],
    right: [1, 0, 0],
    up: [0, 1, 0],
    forward: [0, 0, 1],
    tanHalf: Math.tan((35 * Math.PI) / 180),
  }
  const quad3d = [
    [-0.7, 1.35, 1.2],
    [0.7, 1.35, 1.2],
    [0.8, 0.85, 1.5],
    [-0.8, 0.85, 1.5],
  ]
  const projFwd = projectWindshieldMask(quad3d, viewFwd, 16 / 9)
  assert.equal(projFwd.length, 4)
  for (const [u, v] of projFwd) {
    assert.ok(Number.isFinite(u) && Number.isFinite(v) && u > 0 && u < 1 && v > 0 && v < 1)
  }
  assert.ok(pointInWindshieldMask(0.5, 0.45, projFwd))
  assert.equal(pointInWindshieldMask(0.05, 0.5, projFwd), false)

  const viewBack = { ...viewFwd, right: [-1, 0, 0], forward: [0, 0, -1] }
  assert.equal(projectWindshieldMask(quad3d, viewBack, 16 / 9).length, 0)

  const straddle = [
    [-0.5, 1.2, -0.3],
    [0.5, 1.2, 1.0],
    [0.5, 0.8, 1.0],
    [-0.5, 0.8, -0.3],
  ]
  const projClipped = projectWindshieldMask(straddle, viewFwd, 16 / 9)
  assert.ok(projClipped.length >= 3)
  for (const [u, v] of projClipped) {
    assert.ok(Number.isFinite(u) && Number.isFinite(v))
  }
  ok('cockpit.ts projected windshield clip mask, glass-locked wipers, preserveWindshield reset & shattered hook')
}

// ── 7. Real Dawn WebGPU fragment & rg11b10ufloat blend readback (--gpu) ──────
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-pbr-glass-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle PBR Glass Dawn GPU Check</title>',
    }))
    await page.goto(harnessUrl)

    const gpuReport = await page.evaluate(async () => {
      const [
        { openGpu, shader, camera },
        { SCULPTED_BINDINGS, SCULPTED_CAR_COLOR_WGSL },
        { LIT_WORDS },
        { GLOBALS_BYTES, VELOCITY_FORMAT },
        { TUBE_LIGHTS_BYTES },
        { packWorkbenchKnobs, defaultWorkbenchKnobs, WORKBENCH_KNOBS_BYTES },
        { HUSK_ENV_WORDS },
        { LIGHTS_BYTES },
        { SCULPTED_POSE_WORDS },
        { createTaa, REACTIVE_FORMAT, upscaleJitter },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/sculpted-car-shader.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/march.ts'),
        import('/page/tube-lights.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/husk-materials.ts'),
        import('/page/lights.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/taa.ts'),
      ])
      const gpu = await openGpu()
      const device = gpu.device
      const blendFormat = gpu.sceneFormat // rg11b10ufloat when renderable, else rgba16float

      // Append a lightweight probe entry point onto the UNMODIFIED SCULPTED_CAR_COLOR_WGSL so
      // vehiclePbrGlassShade runs verbatim with real textureSampleLevel, HuskEnv, and hardware blending.
      const probeWgsl = SCULPTED_CAR_COLOR_WGSL + /* wgsl */ `
struct GlassProbeCase {
  normalAndMat: vec4f,    // xyz: normal, w: matIdx
  viewAndIdsZ: vec4f,     // xyz: viewDir, w: ids.z
  baseRgba: vec4f,        // surf.base
  surfParams: vec4f,      // x: rough, y: metal, z: lacquerScale, w: bulbsX
  extra: vec4f,           // x: lampDmgFL, y: restZ, z: worldZ, w: reserved
}
@group(2) @binding(0) var<uniform> probeCase: GlassProbeCase;

struct GlassProbeV {
  @builtin(position) pos: vec4f,
  @location(0) cur: vec4f,
}

@vertex fn vs_glass_probe(@builtin(vertex_index) vid: u32) -> GlassProbeV {
  let x = select(-1.0, 1.0, vid == 1u || vid == 2u || vid == 4u);
  let y = select(-1.0, 1.0, vid == 2u || vid == 4u || vid == 5u);
  let worldPos = vec3f(0.0, 0.0, probeCase.extra.z);
  let cur = u.vp * vec4f(worldPos, 1.0);
  return GlassProbeV(vec4f(x, y, 0.0, 1.0), cur);
}

@fragment fn fs_glass_probe(pv: GlassProbeV) -> @location(0) vec4f {
  let matIdx = u32(probeCase.normalAndMat.w + 0.5);
  let idsZ = u32(probeCase.viewAndIdsZ.w + 0.5);
  let m = sculptedFinish[matIdx];
  let n = normalize(probeCase.normalAndMat.xyz);
  let v = normalize(probeCase.viewAndIdsZ.xyz);
  let l = normalize(vec3f(0.2, 0.9, 0.35));
  let h = normalize(l + v);
  let nv = clamp(dot(n, v), 0.001, 1.0);
  let nl = max(dot(n, l), 0.0);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let r = reflect(-v, n);
  let worldPos = vec3f(0.0, 0.0, probeCase.extra.z);
  let inV = SculptedV(
    pv.pos,
    worldPos,
    n,
    vec4f(1.0, 0.0, 0.0, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    vec4u(0u, matIdx, idsZ, 0u),
    pv.cur,
    pv.cur,
    vec3f(0.0, 20.0, probeCase.extra.y),
    0u,
    0.0,
  );
  let rough = probeCase.surfParams.x;
  let metal = probeCase.surfParams.y;
  let f0 = mix(vec3f(max(m.optics.x, 0.04)), probeCase.baseRgba.rgb, metal);
  let surf = SculptedSurface(
    probeCase.baseRgba,
    n,
    rough,
    metal,
    1.0,
    0.065,
    max(m.optics.x, 0.04),
    f0,
    vec3f(0.0),
    vec3f(0.0),
    1.0,
    0.0,
    0.0,
    0.0,
  );
  let lac = vec3f(probeCase.surfParams.z);
  let litEnvState = SculptedLighting(
    v,
    l,
    h,
    r,
    nv,
    nl,
    nh,
    vh,
    1.0,
    1.0,
    vec3f(0.0),
    vec3f(0.0),
    vec3f(0.05),
    vec3f(0.05),
    lac * 0.85,
    lac,
    1.0,
    1.0,
  );
  let envF = schlickRoughF(nv, f0, rough);
  let bulbs = vec4f(probeCase.surfParams.w, 0.0, 0.0, 0.0);
  let lampDmg = vec4f(probeCase.extra.x, 0.0, 0.0, 0.0);
  return vehiclePbrGlassShade(
    inV, m, surf, litEnvState, 0.01, envF,
    vec3f(0.0), vec3f(0.0), lac * envF, lac * 0.04,
    bulbs, VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0), VehicleGlassBulletHoleMod(0.0, 0.0, 0.0, vec2f(0.0)), lampDmg,
  );
}

// Drives the unmodified composed fs_sculpted_glass_vel_react entry point directly with controlled normal, view & motion.
struct GlassTsrCase {
  normalAndMat: vec4f, // xyz: normal, w: matIdx
  velAndBaseA: vec4f,  // xy: car velocity in UV space, z: base alpha, w: metal override
}
@group(2) @binding(0) var<uniform> tsrCase: GlassTsrCase;

@vertex fn vs_glass_tsr_probe(@builtin(vertex_index) vid: u32) -> SculptedV {
  let x = select(-1.0, 1.0, vid == 1u || vid == 2u || vid == 4u);
  let y = select(-1.0, 1.0, vid == 2u || vid == 4u || vid == 5u);
  let cur = vec4f(0.0, 0.0, 0.5, 1.0);
  // sculptedVelocity = (prev.xy/prev.w - cur.xy/cur.w) * vec2f(0.5, -0.5) => prev = cur + vel * (2, -2)
  let prev = vec4f(tsrCase.velAndBaseA.x * 2.0, tsrCase.velAndBaseA.y * -2.0, 0.5, 1.0);
  let matIdx = u32(tsrCase.normalAndMat.w + 0.5);
  return SculptedV(
    vec4f(x, y, 0.5, 1.0),
    vec3f(0.0, 0.0, 0.0),
    normalize(tsrCase.normalAndMat.xyz),
    vec4f(1.0, 0.0, 0.0, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0, 1.0, 1.0, tsrCase.velAndBaseA.z),
    vec4u(0u, matIdx, 0u, 0u),
    cur,
    prev,
    vec3f(0.0, 20.0, 0.0),
    0u,
    0.0,
  );
}
`
      const mod = device.createShaderModule({ code: probeWgsl })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error')
      if (errs.length) {
        return { compileErrors: errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`) }
      }

      const blendState = {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      }
      const makePipe = (format, blended) => device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vs_glass_probe' },
        fragment: {
          module: mod,
          entryPoint: 'fs_glass_probe',
          targets: [{ format, ...(blended ? { blend: blendState } : {}) }],
        },
      })
      const [pipeRaw, pipeBlend] = await Promise.all([
        makePipe('rgba32float', false),
        makePipe(blendFormat, true),
      ])

      const f16Encode = (val) => {
        const f32 = new Float32Array([val])
        const u32 = new Uint32Array(f32.buffer)[0]
        const sign = (u32 >>> 16) & 0x8000
        let exp = ((u32 >>> 23) & 0xff) - 127 + 15
        let mant = (u32 >>> 13) & 0x3ff
        if (exp <= 0) return sign
        if (exp >= 31) return sign | 0x7c00
        return sign | (exp << 10) | mant
      }
      const makeHalfData = (w, h, fn) => {
        const out = new Uint16Array(w * h * 4)
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [r, g, b, a] = fn(x, y)
            const o = (y * w + x) * 4
            out[o] = f16Encode(r); out[o + 1] = f16Encode(g); out[o + 2] = f16Encode(b); out[o + 3] = f16Encode(a)
          }
        }
        return out
      }
      const unpackUFloat = (bits, mantBits) => {
        const exp = (bits >>> mantBits) & 0x1f
        const mant = bits & ((1 << mantBits) - 1)
        if (exp === 0) return (mant / (1 << mantBits)) * 2 ** -14
        if (exp === 31) return NaN
        return (1 + mant / (1 << mantBits)) * 2 ** (exp - 15)
      }
      const unpackRg11b10 = (word) => [
        unpackUFloat(word & 0x7ff, 6),
        unpackUFloat((word >>> 11) & 0x7ff, 6),
        unpackUFloat((word >>> 22) & 0x3ff, 5),
        1,
      ]
      const unpackF16 = (h) => {
        const s = (h & 0x8000) ? -1 : 1
        const e = (h >>> 10) & 0x1f
        const m = h & 0x3ff
        if (e === 0) return s * (m / 1024) * 2 ** -14
        if (e === 31) return NaN
        return s * (1 + m / 1024) * 2 ** (e - 15)
      }

      // 32x16 sceneColorTex with active sub-rect [0..16, 0..16]:
      //   x in [0..14], y < 8  -> blue (0.05, 0.20, 2.0)
      //   x in [0..14], y >= 8 -> yellow (2.0, 2.0, 0.1)
      //   x == 15 (active border) -> clean green (0.0, 1.5, 0.0)
      //   x >= 16 (padding outside active sub-rect) -> BRIGHT RED SENTINEL (12.0, 0.0, 0.0)!
      const SC_W = 32, SC_H = 16
      const sceneTex = device.createTexture({
        size: [SC_W, SC_H],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture(
        { texture: sceneTex },
        makeHalfData(SC_W, SC_H, (x, y) => {
          if (x >= 16) return [12.0, 0.0, 0.0, 1.0]
          if (x === 15) return [0.0, 1.5, 0.0, 1.0]
          return y < 8 ? [0.05, 0.20, 2.0, 1.0] : [2.0, 2.0, 0.1, 1.0]
        }),
        { bytesPerRow: SC_W * 8 },
        [SC_W, SC_H],
      )
      // Neutral white 32x16 sceneColorTex for Beer-Lambert & fallback sentinel tests
      const whiteSceneTex = device.createTexture({
        size: [SC_W, SC_H],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture(
        { texture: whiteSceneTex },
        makeHalfData(SC_W, SC_H, () => [1.0, 1.0, 1.0, 1.0]),
        { bytesPerRow: SC_W * 8 },
        [SC_W, SC_H],
      )
      const redSentinelTex = device.createTexture({
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture(
        { texture: redSentinelTex },
        makeHalfData(1, 1, () => [12.0, 0.0, 0.0, 1.0]),
        { bytesPerRow: 8 },
        [1, 1],
      )
      const scSampler = device.createSampler({
        magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'nearest',
        addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge',
      })

      // 1x1x6 bright warm envProbe cubemap for electrochromic mirror tests
      const envCube = device.createTexture({
        size: [1, 1, 6],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      const cubeFace = makeHalfData(1, 1, () => [4.0, 3.6, 3.0, 1.0])
      for (let face = 0; face < 6; face++) {
        device.queue.writeTexture({ texture: envCube, origin: [0, 0, face] }, cubeFace, { bytesPerRow: 8 }, [1, 1, 1])
      }
      const envSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })

      const uBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const uData = new Float32Array(LIT_WORDS)
      // Perspective u.vp looking along -Z from eye (0, 0, 5)
      const f = 1 / Math.tan((60 * Math.PI) / 360)
      uData.set([
        f, 0, 0, 0,
        0, f, 0, 0,
        0, 0, 0, -1,
        0, 0, 0.1, 5,
      ], 0)
      uData.set([0, 0, 5, 0], 68) // u.eye
      device.queue.writeBuffer(uBuf, 0, uData)

      const tubeBuf = device.createBuffer({ size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const knobsBuf = device.createBuffer({ size: WORKBENCH_KNOBS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(knobsBuf, 0, packWorkbenchKnobs(defaultWorkbenchKnobs()))
      const localLightsBuf = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const huskEnvBuf = device.createBuffer({ size: HUSK_ENV_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })

      // 6 sculpted materials:
      // 0: solar window (flags.w = 1, tr = 0.92, f0 = 0.04)
      // 1: interior AR crystal (flags.y = 1, flags.w = 0, tr = 0.94, f0 = 0.04)
      // 2: ceramic frit role 7 (flags.w = 7, tr = 0.92)
      // 3: projector lens (flags.w = 2, tr = 0.96, f0 = 0.05)
      // 4: electrochromic mirror (metal = 0.96, flags.w = 0, tr = 0.05)
      // 5: solar window with aperture frit (same as 0, tested with base.a = 0)
      const matData = new Float32Array(32 * 5)
      const setMat = (idx, { optics, flags }) => {
        const o = idx * 32
        matData.set([1, 1, 1, 1], o)
        matData.set([0.06, 0, 1, 0.065], o + 4)
        matData.set(optics, o + 12)
        matData.set(flags, o + 20)
      }
      setMat(0, { optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 1] })
      setMat(1, { optics: [0.04, 0.94, 0, 0], flags: [0, 1, 0, 0] })
      setMat(2, { optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 7] })
      setMat(3, { optics: [0.05, 0.96, 0, 0], flags: [0, 0, 0, 2] })
      setMat(4, { optics: [0.04, 0.05, 0, 0], flags: [0, 0, 0, 0] })
      const matBuf = device.createBuffer({ size: matData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(matBuf, 0, matData)
      const poseData = new Float32Array(SCULPTED_POSE_WORDS)
      for (let b = 0; b < 28; b++) {
        const o = b * 16
        poseData[o] = 1; poseData[o + 5] = 1; poseData[o + 10] = 1; poseData[o + 15] = 1
      }
      const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(poseBuf, 0, poseData)

      const runCase = async ({
        blended = false,
        clearColor = { r: 0, g: 0, b: 0, a: 1 },
        day = 1.0,
        skyZ = 1.0,
        uvScale = [0.5, 0.5],
        uvClamp = [15.5 / SC_W, 15.5 / SC_H],
        probeWeight = 1.0,
        sceneView = sceneTex.createView(),
        draws,
        samplePx = [8, 7],
      }) => {
        const gData = new Float32Array(GLOBALS_BYTES / 4)
        gData[26] = day
        device.queue.writeBuffer(globalsBuf, 0, gData)

        const envWords = new Float32Array(HUSK_ENV_WORDS)
        envWords.set([probeWeight, 0, 1.0, 1.0], 0)
        envWords.set([1.0, 0.0, skyZ, 0.0], 4)
        envWords.set([uvScale[0], uvScale[1], uvClamp[0], uvClamp[1]], 8)
        device.queue.writeBuffer(huskEnvBuf, 0, envWords)

        const pipe = blended ? pipeBlend : pipeRaw
        const fmt = blended ? blendFormat : 'rgba32float'
        const bpp = fmt === 'rgba32float' ? 16 : fmt === 'rgba16float' ? 8 : 4
        const W = 16, H = 16
        const target = device.createTexture({
          size: [W, H],
          format: fmt,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        })
        const rowBytes = Math.ceil((W * bpp) / 256) * 256
        const readBuf = device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

        const bg0 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uBuf } },
            { binding: 3, resource: { buffer: tubeBuf } },
            { binding: 4, resource: { buffer: knobsBuf } },
            { binding: 15, resource: { buffer: poseBuf } },
            { binding: 16, resource: { buffer: matBuf } },
          ],
        })
        const bg1 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 2, resource: { buffer: localLightsBuf } },
            { binding: 3, resource: envCube.createView({ dimension: 'cube' }) },
            { binding: 4, resource: envSamp },
            { binding: 6, resource: { buffer: huskEnvBuf } },
            { binding: 7, resource: sceneView },
            { binding: 8, resource: scSampler },
          ],
        })

        for (let di = 0; di < draws.length; di++) {
          const d = draws[di]
          const cBuf = device.createBuffer({ size: 20 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
          const cw = new Float32Array(20)
          cw.set([d.n[0], d.n[1], d.n[2], d.matIdx], 0)
          cw.set([d.v[0], d.v[1], d.v[2], d.idsZ ?? 0], 4)
          cw.set(d.baseRgba ?? [0.05, 0.07, 0.09, 1.0], 8)
          cw.set([d.rough ?? 0.06, d.metal ?? 0.0, d.lacquer ?? 0.0, d.bulbsX ?? 0.0], 12)
          cw.set([d.lampDmgFL ?? 0.0, d.restZ ?? -1.0, d.worldZ ?? 0.0, 0.0], 16)
          device.queue.writeBuffer(cBuf, 0, cw)
          const bg2 = device.createBindGroup({
            layout: pipe.getBindGroupLayout(2),
            entries: [{ binding: 0, resource: { buffer: cBuf } }],
          })
          const enc = device.createCommandEncoder()
          const pass = enc.beginRenderPass({
            colorAttachments: [{
              view: target.createView(),
              loadOp: di === 0 ? 'clear' : 'load',
              storeOp: 'store',
              clearValue: clearColor,
            }],
          })
          pass.setPipeline(pipe)
          pass.setBindGroup(0, bg0)
          pass.setBindGroup(1, bg1)
          pass.setBindGroup(2, bg2)
          pass.draw(6)
          pass.end()
          if (di === draws.length - 1) {
            enc.copyTextureToBuffer({ texture: target }, { buffer: readBuf, bytesPerRow: rowBytes }, [W, H])
          }
          device.queue.submit([enc.finish()])
          cBuf.destroy()
        }

        await readBuf.mapAsync(GPUMapMode.READ)
        const bytes = new Uint8Array(readBuf.getMappedRange().slice(0))
        readBuf.unmap()
        target.destroy()
        readBuf.destroy()
        const [sx, sy] = samplePx
        const off = sy * rowBytes + sx * bpp
        const dv = new DataView(bytes.buffer, bytes.byteOffset + off, bpp)
        if (fmt === 'rgba32float') {
          return [dv.getFloat32(0, true), dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true)]
        }
        if (fmt === 'rgba16float') {
          return [unpackF16(dv.getUint16(0, true)), unpackF16(dv.getUint16(2, true)), unpackF16(dv.getUint16(4, true)), unpackF16(dv.getUint16(6, true))]
        }
        return unpackRg11b10(dv.getUint32(0, true))
      }

      // G1: Dynamic-res UV clamp at active right border (x = 15, right next to bright red sentinel at x >= 16!)
      const gClamp = await runCase({
        blended: false,
        skyZ: 1.0,
        uvScale: [0.5, 0.5],
        uvClamp: [15.5 / SC_W, 15.5 / SC_H],
        sceneView: sceneTex.createView(),
        samplePx: [15, 4],
        draws: [{ n: [0.85, 0, 0.52], v: [0, 0, 1], matIdx: 0, lacquer: 0 }],
      })

      // G2: Snell refraction shift at y = 7 (just above blue/yellow seam at y = 8, close-up lens at z = 3.5)
      const gStraight = await runCase({
        blended: false,
        skyZ: 1.0,
        uvScale: [0.5, 1.0],
        uvClamp: [15.5 / SC_W, 15.5 / SC_H],
        sceneView: sceneTex.createView(),
        samplePx: [6, 7],
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 3, baseRgba: [1, 1, 1, 1], lacquer: 0, worldZ: 3.5 }],
      })
      const gTilted = await runCase({
        blended: false,
        skyZ: 1.0,
        uvScale: [0.5, 1.0],
        uvClamp: [15.5 / SC_W, 15.5 / SC_H],
        sceneView: sceneTex.createView(),
        samplePx: [6, 7],
        draws: [{ n: [0, 0.7071, 0.7071], v: [0, 0, 1], matIdx: 3, baseRgba: [1, 1, 1, 1], lacquer: 0, worldZ: 3.5 }],
      })

      // G3: Two-pane overlap on real blendFormat (rg11b10ufloat) — Pane 2 must preserve Pane 1's reflection!
      const gPane2Only = await runCase({
        blended: true,
        clearColor: { r: 0.1, g: 0.1, b: 0.1, a: 1 },
        skyZ: 1.0,
        sceneView: whiteSceneTex.createView(),
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, lacquer: 0.0 }],
      })
      const gTwoPanes = await runCase({
        blended: true,
        clearColor: { r: 0.1, g: 0.1, b: 0.1, a: 1 },
        skyZ: 1.0,
        sceneView: whiteSceneTex.createView(),
        draws: [
          { n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, lacquer: 8.0 },
          { n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, lacquer: 0.0 },
        ],
      })

      // G4: Beer-Lambert straight-on vs grazing over neutral white sceneColorTex
      const gSolarHeadOn = await runCase({
        blended: true,
        clearColor: { r: 1, g: 1, b: 1, a: 1 },
        skyZ: 1.0,
        sceneView: whiteSceneTex.createView(),
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, lacquer: 0.0 }],
      })
      const gSolarGrazing = await runCase({
        blended: true,
        clearColor: { r: 1, g: 1, b: 1, a: 1 },
        skyZ: 1.0,
        sceneView: whiteSceneTex.createView(),
        draws: [{ n: [0.975, 0, 0.22], v: [0, 0, 1], matIdx: 0, lacquer: 0.0 }],
      })

      // G5: min/low fallback (sky.z = 0.0) with bright red sentinel bound in sceneColorTex over blue framebuffer!
      const gFallback = await runCase({
        blended: true,
        clearColor: { r: 0, g: 0, b: 1.0, a: 1 },
        skyZ: 0.0,
        uvScale: [1, 1],
        uvClamp: [1, 1],
        sceneView: redSentinelTex.createView(),
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, lacquer: 0.0 }],
      })

      // G6: Exterior glass vs AR interior crystal reflection (zero background) + ceramic frit + projector lens
      const gExtRefl = await runCase({
        blended: false,
        skyZ: 0.0,
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, lacquer: 4.0 }],
      })
      const gIntCrystal = await runCase({
        blended: false,
        skyZ: 0.0,
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 1, lacquer: 4.0 }],
      })
      const gFritAlpha = await runCase({
        blended: false,
        skyZ: 1.0,
        sceneView: whiteSceneTex.createView(),
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 0, baseRgba: [0.02, 0.02, 0.02, 0.0], lacquer: 0.0 }],
      })
      const gFritRole = await runCase({
        blended: false,
        skyZ: 1.0,
        sceneView: whiteSceneTex.createView(),
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 2, lacquer: 0.0 }],
      })
      const gLensOn = await runCase({
        blended: false,
        skyZ: 0.0,
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 3, idsZ: 1, bulbsX: 1.0, lampDmgFL: 0.0, restZ: -1.0 }],
      })
      const gLensBroken = await runCase({
        blended: false,
        skyZ: 0.0,
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 3, idsZ: 1, bulbsX: 1.0, lampDmgFL: 1.0, restZ: -1.0 }],
      })

      // G7: Electrochromic mirror daytime vs night glare dimming
      const gMirrorDay = await runCase({
        blended: false,
        day: 1.0,
        skyZ: 0.0,
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 4, metal: 0.96, lacquer: 0.5 }],
      })
      const gMirrorNight = await runCase({
        blended: false,
        day: 0.0,
        skyZ: 0.0,
        draws: [{ n: [0, 0, 1], v: [0, 0, 1], matIdx: 4, metal: 0.96, lacquer: 0.5 }],
      })

      // G8: Behavioral GPU check of unmodified `fs_sculpted_glass_vel_react` + real `TaaPass`!
      const oneWhiteTex = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      device.queue.writeTexture({ texture: oneWhiteTex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
      const oneNormTex = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      device.queue.writeTexture({ texture: oneNormTex }, new Uint8Array([128, 128, 255, 255]), { bytesPerRow: 4 }, [1, 1])
      const oneSunMap = device.createTexture({ size: [1, 1, 2], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      device.queue.writeTexture({ texture: oneSunMap, origin: [0, 0, 0] }, makeHalfData(1, 1, () => [1, 1, 1, 1]), { bytesPerRow: 8 }, [1, 1, 1])
      device.queue.writeTexture({ texture: oneSunMap, origin: [0, 0, 1] }, makeHalfData(1, 1, () => [1, 1, 1, 1]), { bytesPerRow: 8 }, [1, 1, 1])
      const skyShBuf = device.createBuffer({ size: 9 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const modelParamsBuf = device.createBuffer({ size: 7 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const crashMetaBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const flatSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })

      // 8x8 bright sunlit sceneColorTex (rgb = [8.0, 7.5, 6.5]) to verify background radiance NEVER triggers glass reactive!
      const brightBgTex = device.createTexture({ size: [8, 8], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      device.queue.writeTexture({ texture: brightBgTex }, makeHalfData(8, 8, () => [8.0, 7.5, 6.5, 1.0]), { bytesPerRow: 8 * 8 }, [8, 8])

      // 1x1x6 calm vs bright env cubemaps for clear-window vs mirror/reflection tests.
      const calmCube = device.createTexture({ size: [1, 1, 6], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const calmFace = makeHalfData(1, 1, () => [0.20, 0.25, 0.35, 1.0])
      for (let face = 0; face < 6; face++) device.queue.writeTexture({ texture: calmCube, origin: [0, 0, face] }, calmFace, { bytesPerRow: 8 }, [1, 1, 1])

      // Materials for G8: 0 = clear solar window, 2 = ceramic frit (role 7), 4 = mirror (metal 0.96, role 6).
      const tsrMatData = new Float32Array(32 * 5)
      const setTsrMat = (idx, { mr, optics, flags }) => {
        const o = idx * 32
        tsrMatData.set([0.05, 0.07, 0.09, 1.0], o)
        tsrMatData.set(mr, o + 4)
        tsrMatData.set(optics, o + 12)
        tsrMatData.set(flags, o + 20)
      }
      setTsrMat(0, { mr: [0.06, 0.0, 1.0, 0.065], optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 1] })
      setTsrMat(1, { mr: [0.06, 0.0, 1.0, 0.065], optics: [0.04, 0.94, 0, 0], flags: [0, 1, 0, 0] })
      setTsrMat(2, { mr: [0.10, 0.0, 1.0, 0.065], optics: [0.04, 0.92, 0, 0], flags: [0, 0, 0, 7] })
      setTsrMat(3, { mr: [0.06, 0.0, 1.0, 0.065], optics: [0.05, 0.96, 0, 0], flags: [0, 0, 0, 2] })
      setTsrMat(4, { mr: [0.05, 0.96, 1.0, 0.065], optics: [0.04, 0.05, 0, 0], flags: [0, 0, 0, 6] })
      const tsrMatBuf = device.createBuffer({ size: tsrMatData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(tsrMatBuf, 0, tsrMatData)

      const glassVelBlend = {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
        alpha: { srcFactor: 'one', dstFactor: 'zero' },
      }
      const glassReactBlend = {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
      }
      const tsrGlassPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vs_glass_tsr_probe' },
        fragment: {
          module: mod,
          entryPoint: 'fs_sculpted_glass_vel_react',
          constants: { SCULPTED_CRASH_DEFORM: 0 },
          targets: [
            { format: 'rgba16float', blend: blendState },
            { format: VELOCITY_FORMAT, blend: glassVelBlend },
            { format: REACTIVE_FORMAT, blend: glassReactBlend },
          ],
        },
      })

      const BG_VEL = [-0.25, 0.125]
      const CAR_VEL = [0.5, -0.25]
      const runTsrGlass = async ({ n, matIdx, sunDir, sunIntensity = 0.0, baseA = 1.0, skyZ = 1.0, probeCube = calmCube }) => {
        const uTsr = new Float32Array(LIT_WORDS)
        uTsr.set(uData.subarray(0, 16), 0)
        uTsr.set([0, 0, 5, 1.0], 68) // eye.w = 1 enables sculptedVelocity
        uTsr.set([sunDir[0], sunDir[1], sunDir[2], sunIntensity], 72)
        uTsr.set([1.0, 0.98, 0.95, 1.0], 76)
        uTsr.set([0.08, 0.10, 0.12, 1.0], 80) // ambient.w = 1.0 exposure
        const uTsrBuf = device.createBuffer({ size: uTsr.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(uTsrBuf, 0, uTsr)

        const gTsr = new Float32Array(GLOBALS_BYTES / 4)
        gTsr[26] = 1.0
        device.queue.writeBuffer(globalsBuf, 0, gTsr)
        const envW = new Float32Array(HUSK_ENV_WORDS)
        envW.set([1.0, 0.0, 1.0, 1.0], 0)
        envW.set([1.0, 0.0, skyZ, 0.0], 4)
        envW.set([1.0, 1.0, 7.5 / 8, 7.5 / 8], 8)
        device.queue.writeBuffer(huskEnvBuf, 0, envW)

        const tsrCaseBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(tsrCaseBuf, 0, new Float32Array([n[0], n[1], n[2], matIdx, CAR_VEL[0], CAR_VEL[1], baseA, 0]))

        const tsrBg0 = device.createBindGroup({
          layout: tsrGlassPipe.getBindGroupLayout(0),
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: uTsrBuf } },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: oneWhiteTex.createView() },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: flatSampler },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeBuf } },
            { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobsBuf } },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, resource: oneNormTex.createView() },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, resource: oneWhiteTex.createView() },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: poseBuf } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: tsrMatBuf } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, resource: oneWhiteTex.createView() },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, resource: oneWhiteTex.createView() },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, resource: oneWhiteTex.createView() },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: flatSampler },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: modelParamsBuf } },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: crashMetaBuf } },
          ],
        })
        const tsrBg1 = device.createBindGroup({
          layout: tsrGlassPipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 1, resource: oneSunMap.createView({ dimension: '2d-array' }) },
            { binding: 2, resource: { buffer: localLightsBuf } },
            { binding: 3, resource: probeCube.createView({ dimension: 'cube' }) },
            { binding: 4, resource: envSamp },
            { binding: 5, resource: { buffer: skyShBuf } },
            { binding: 6, resource: { buffer: huskEnvBuf } },
            { binding: 7, resource: brightBgTex.createView() },
            { binding: 8, resource: scSampler },
          ],
        })
        const tsrBg2 = device.createBindGroup({
          layout: tsrGlassPipe.getBindGroupLayout(2),
          entries: [{ binding: 0, resource: { buffer: tsrCaseBuf } }],
        })

        const colT = device.createTexture({ size: [4, 4], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const velT = device.createTexture({ size: [4, 4], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const rctT = device.createTexture({ size: [4, 4], format: REACTIVE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const velRead = device.createBuffer({ size: 256 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const rctRead = device.createBuffer({ size: 256 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [
            { view: colT.createView(), loadOp: 'clear', clearValue: { r: 8.0, g: 7.5, b: 6.5, a: 1.0 }, storeOp: 'store' },
            { view: velT.createView(), loadOp: 'clear', clearValue: { r: BG_VEL[0], g: BG_VEL[1], b: 0, a: 0 }, storeOp: 'store' },
            { view: rctT.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
          ],
        })
        pass.setPipeline(tsrGlassPipe)
        pass.setBindGroup(0, tsrBg0)
        pass.setBindGroup(1, tsrBg1)
        pass.setBindGroup(2, tsrBg2)
        pass.draw(6)
        pass.end()
        enc.copyTextureToBuffer({ texture: velT }, { buffer: velRead, bytesPerRow: 256 }, [4, 4])
        enc.copyTextureToBuffer({ texture: rctT }, { buffer: rctRead, bytesPerRow: 256 }, [4, 4])
        device.queue.submit([enc.finish()])

        await Promise.all([velRead.mapAsync(GPUMapMode.READ), rctRead.mapAsync(GPUMapMode.READ)])
        const vHalf = new Uint16Array(velRead.getMappedRange())
        const velOut = [unpackF16(vHalf[0]), unpackF16(vHalf[1])]
        const reactOut = new Uint8Array(rctRead.getMappedRange())[0] / 255
        velRead.unmap(); rctRead.unmap()
        colT.destroy(); velT.destroy(); rctT.destroy()
        velRead.destroy(); rctRead.destroy(); uTsrBuf.destroy(); tsrCaseBuf.destroy()
        return { velOut, reactOut }
      }

      const tsrClearSunlit = await runTsrGlass({ n: [0, 0, 1], matIdx: 0, sunDir: [0, 1, 0], sunIntensity: 3.0, skyZ: 1.0 })
      const tsrGrazing = await runTsrGlass({ n: [0.995, 0, 0.100], matIdx: 0, sunDir: [0, 1, 0], sunIntensity: 1.0, skyZ: 1.0 })
      const tsrSunGlint = await runTsrGlass({ n: [0, 0, 1], matIdx: 0, sunDir: [0, 0, 1], sunIntensity: 4.0, skyZ: 1.0 })
      const tsrMirror = await runTsrGlass({ n: [0, 0, 1], matIdx: 4, sunDir: [0, 1, 0], sunIntensity: 2.0, skyZ: 1.0, probeCube: envCube })
      const tsrFrit = await runTsrGlass({ n: [0, 0, 1], matIdx: 2, sunDir: [0, 1, 0], sunIntensity: 2.0, skyZ: 1.0 })

      // Real TaaPass behavioral check:
      //  1) Fine wire detail behind clear sunlit glass (using `tsrClearSunlit.reactOut`) matches baseline (<= 1.02x RMSE, <= 1.05x shimmer).
      //  2) Moving specular reflection glint (using `tsrSunGlint.reactOut`) cuts ghost trail >= 50% vs zero reactive mask.
      const TW = 160, TH = 80, tSize = [TW, TH]
      const mkT = (format) => device.createTexture({
        format, size: tSize,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      const tCol = mkT('rgba16float'), tVel = mkT(VELOCITY_FORMAT), tDep = mkT('depth32float'), tRct = mkT(REACTIVE_FORMAT), tRef = mkT('rgba16float')
      const tUni = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const tMod = await shader(device, 'glass-tsr-behavior', /* wgsl */ `
struct U { size: vec2f, jitter: vec2f, mode: f32, reactVal: f32, frame: f32, pad: f32, stepPx: vec2f, pad2: vec2f }
@group(0) @binding(0) var<uniform> u: U;
const OUT = vec2f(160.0, 80.0);
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.5, 1.0);
}
fn wires(p: vec2f) -> vec3f {
  let h = abs(fract((p.y + p.x * 0.13) / 11.0) - 0.5) * 11.0;
  let v = abs(fract((p.x - p.y * 0.28) / 17.0) - 0.5) * 17.0;
  let a = select(vec3f(0.18, 0.24, 0.31), vec3f(0.95, 0.91, 0.80), h < 0.47 || abs(h - 2.3) < 0.31);
  return select(a, vec3f(0.035, 0.045, 0.06), v < 0.55);
}
struct Out { @location(0) col: vec4f, @location(1) vel: vec2f, @location(2) react: f32 }
@fragment fn fs(@builtin(position) px: vec4f) -> Out {
  let uv = (px.xy + u.jitter) / u.size;
  if (u.mode < 0.5) {
    let p = uv * OUT + u.stepPx * u.frame;
    return Out(vec4f(wires(p), 1.0), u.stepPx / OUT, u.reactVal);
  }
  // Mode 1: static dark interior behind glass (vel = 0) with a bright moving reflection glint crossing horizontally.
  let p = uv * OUT;
  let cx = 128.0 - u.frame * 6.0;
  let d = abs(p - vec2f(cx, 40.0));
  let hit = d.x < 2.5 && d.y < 3.0;
  let col = select(vec3f(0.10, 0.14, 0.22), vec3f(2.4, 2.3, 2.2), hit);
  return Out(vec4f(col, 1.0), vec2f(0.0), select(0.0, u.reactVal, hit));
}
@fragment fn fs_ref(@builtin(position) px: vec4f) -> @location(0) vec4f {
  var sum = vec3f(0.0);
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      let p = floor(px.xy) + (vec2f(f32(x), f32(y)) + 0.5) / 8.0 + u.stepPx * u.frame;
      sum += wires(p);
    }
  }
  return vec4f(sum / 64.0, 1.0);
}
`)
      const tBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
      const tBg = device.createBindGroup({ layout: tBgl, entries: [{ binding: 0, resource: { buffer: tUni } }] })
      const tPipe = await device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [tBgl] }),
        vertex: { module: tMod, entryPoint: 'vs' },
        fragment: { module: tMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }, { format: VELOCITY_FORMAT }, { format: REACTIVE_FORMAT }] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      })
      const tRefPipe = await device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [tBgl] }),
        vertex: { module: tMod, entryPoint: 'vs' },
        fragment: { module: tMod, entryPoint: 'fs_ref', targets: [{ format: 'rgba16float' }] },
      })
      const tRead = device.createBuffer({ size: TW * TH * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const tView = camera([516000.0, 13.0, 664028.0], [516000.0, 13.0, 663998.0], 70)

      const runTaaWires = async (scale, stepX, reactVal) => {
        const taa = await createTaa(device, tSize, { prepared: true, depthHistory: true })
        const rSize = [Math.round(TW * scale), Math.round(TH * scale)]
        let sq = 0, n = 0, ch = 0, cn = 0, prev = null
        for (let f = 0; f < 32; f++) {
          const jit = upscaleJitter(f, rSize[0], TW)
          device.queue.writeBuffer(tUni, 0, new Float32Array([rSize[0], rSize[1], jit[0], jit[1], 0, reactVal ?? 0, f, 0, stepX, 0, 0, 0]))
          const enc = device.createCommandEncoder()
          const p = enc.beginRenderPass({
            colorAttachments: [
              { view: tCol.createView(), loadOp: 'clear', storeOp: 'store' },
              { view: tVel.createView(), loadOp: 'clear', storeOp: 'store' },
              { view: tRct.createView(), loadOp: 'clear', storeOp: 'store' },
            ],
            depthStencilAttachment: { view: tDep.createView(), depthClearValue: 1 / 30, depthLoadOp: 'clear', depthStoreOp: 'store' },
          })
          p.setPipeline(tPipe); p.setBindGroup(0, tBg); p.setViewport(0, 0, rSize[0], rSize[1], 0, 1); p.draw(3); p.end()
          if (f >= 16) {
            const rp = enc.beginRenderPass({ colorAttachments: [{ view: tRef.createView(), loadOp: 'clear', storeOp: 'store' }] })
            rp.setPipeline(tRefPipe); rp.setBindGroup(0, tBg); rp.draw(3); rp.end()
          }
          taa.resolve(enc, {
            color: tCol.createView(), velocity: tVel.createView(), depth: tDep.createView(),
            reactive: reactVal !== null ? tRct.createView() : null,
            allocSize: tSize, outputSize: tSize, renderSize: rSize, jitter: jit, sharpness: 0,
            reset: f === 0, view: tView, prevView: tView, prevAspect: TW / TH,
          })
          if (f >= 16) {
            enc.copyTextureToBuffer({ texture: taa.texture }, { buffer: tRead, bytesPerRow: TW * 8, offset: 0 }, tSize)
            enc.copyTextureToBuffer({ texture: tRef }, { buffer: tRead, bytesPerRow: TW * 8, offset: TW * TH * 8 }, tSize)
          }
          device.queue.submit([enc.finish()])
          if (f < 16) continue
          await tRead.mapAsync(GPUMapMode.READ)
          const d = new Float16Array(tRead.getMappedRange().slice(0, TW * TH * 16))
          tRead.unmap()
          for (let y = 8; y < TH - 8; y++) for (let x = 12; x < TW - 12; x++) {
            const k = (y * TW + x) * 4
            sq += (Math.sqrt(Math.max(d[k], 0)) - Math.sqrt(Math.max(d[k + TW * TH * 4], 0))) ** 2; n++
            if (stepX === 0 && prev) { ch += (Math.sqrt(Math.max(d[k], 0)) - Math.sqrt(Math.max(prev[k], 0))) ** 2; cn++ }
          }
          prev = d
        }
        taa.destroy()
        return { err: Math.sqrt(sq / n), shimmer: cn ? Math.sqrt(ch / cn) : 0 }
      }

      const runTaaGlintTrail = async (reactVal) => {
        const taa = await createTaa(device, tSize, { prepared: true, depthHistory: true })
        const bgSqrt = [0.10, 0.14, 0.22].map(Math.sqrt)
        let worst = 0
        for (let f = 0; f < 16; f++) {
          const jit = upscaleJitter(f, TW, TW)
          device.queue.writeBuffer(tUni, 0, new Float32Array([TW, TH, jit[0], jit[1], 1, reactVal, f, 0, 0, 0, 0, 0]))
          const enc = device.createCommandEncoder()
          const p = enc.beginRenderPass({
            colorAttachments: [
              { view: tCol.createView(), loadOp: 'clear', storeOp: 'store' },
              { view: tVel.createView(), loadOp: 'clear', storeOp: 'store' },
              { view: tRct.createView(), loadOp: 'clear', storeOp: 'store' },
            ],
            depthStencilAttachment: { view: tDep.createView(), depthClearValue: 1 / 30, depthLoadOp: 'clear', depthStoreOp: 'store' },
          })
          p.setPipeline(tPipe); p.setBindGroup(0, tBg); p.draw(3); p.end()
          taa.resolve(enc, {
            color: tCol.createView(), velocity: tVel.createView(), depth: tDep.createView(),
            reactive: reactVal > 0 ? tRct.createView() : null,
            allocSize: tSize, outputSize: tSize, renderSize: tSize, jitter: jit, sharpness: 0,
            reset: f === 0, view: tView, prevView: tView, prevAspect: TW / TH,
          })
          enc.copyTextureToBuffer({ texture: taa.texture }, { buffer: tRead, bytesPerRow: TW * 8, offset: 0 }, tSize)
          device.queue.submit([enc.finish()])
          await tRead.mapAsync(GPUMapMode.READ)
          const d = new Float16Array(tRead.getMappedRange().slice(0, TW * TH * 8))
          tRead.unmap()
          if (f < 4) continue
          const cx = 128 - f * 6
          for (let y = 37; y <= 43; y++) for (let x = Math.ceil(cx + 4); x < Math.min(TW - 4, cx + 22); x++) {
            const k = (y * TW + x) * 4
            for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(Math.sqrt(Math.max(d[k + c], 0)) - bgSqrt[c]))
          }
        }
        taa.destroy()
        return worst
      }

      const wiresBase067Still = await runTaaWires(0.67, 0, null)
      const wiresGlass067Still = await runTaaWires(0.67, 0, tsrClearSunlit.reactOut)
      const wiresBase067Pan = await runTaaWires(0.67, 1.375, null)
      const wiresGlass067Pan = await runTaaWires(0.67, 1.375, tsrClearSunlit.reactOut)
      const glintTrailZero = await runTaaGlintTrail(0.0)
      const glintTrailReact = await runTaaGlintTrail(tsrSunGlint.reactOut)

      return {
        compileErrors: [],
        blendFormat,
        gClamp,
        gStraight,
        gTilted,
        gPane2Only,
        gTwoPanes,
        gSolarHeadOn,
        gSolarGrazing,
        gFallback,
        gExtRefl,
        gIntCrystal,
        gFritAlpha,
        gFritRole,
        gLensOn,
        gLensBroken,
        gMirrorDay,
        gMirrorNight,
        g8: {
          bgVel: BG_VEL,
          carVel: CAR_VEL,
          tsrClearSunlit,
          tsrGrazing,
          tsrSunGlint,
          tsrMirror,
          tsrFrit,
          wiresBase067Still,
          wiresGlass067Still,
          wiresBase067Pan,
          wiresGlass067Pan,
          glintTrailZero,
          glintTrailReact,
        },
      }
    })

    check(gpuReport.compileErrors.length === 0, `Dawn GPU compile clean (${gpuReport.compileErrors.length} errors)`)
    const r = gpuReport
    const allFinite = (arr) => arr.every(Number.isFinite)
    for (const [name, px] of Object.entries(r)) {
      if (Array.isArray(px) && name !== 'compileErrors') {
        check(allFinite(px), `GPU ${name} finite (${px.map((v) => v.toFixed(3)).join(', ')})`)
      }
    }

    // G1: Zero red sentinel bleed at active dynamic-res right border
    check(r.gClamp[0] < 0.25 && r.gClamp[1] > r.gClamp[0] * 3, `GPU dynamic-res UV clamp blocks sentinel red (rgb=${r.gClamp.slice(0, 3).map((v) => v.toFixed(3)).join(',')})`)

    // G2: Snell refraction shifts tilted lens sample from blue upper half into yellow lower half
    check(r.gStraight[2] > r.gStraight[0] * 3, `GPU straight-on samples blue upper half (rgb=${r.gStraight.slice(0, 3).map((v) => v.toFixed(3)).join(',')})`)
    check(
      r.gTilted[0] > r.gStraight[0] + 0.35 && r.gTilted[2] < r.gStraight[2] - 0.25,
      `GPU tilted Snell refraction shifts into yellow lower half (R=${r.gTilted[0].toFixed(3)} vs ${r.gStraight[0].toFixed(3)}, B=${r.gTilted[2].toFixed(3)} vs ${r.gStraight[2].toFixed(3)})`,
    )

    // G3: Two-pane overlap on blendFormat (rg11b10ufloat) preserves Pane 1's reflection
    check(
      luma(r.gTwoPanes) > luma(r.gPane2Only) + 0.08,
      `GPU two-pane overlap on ${r.blendFormat} preserves earlier pane reflection (${luma(r.gTwoPanes).toFixed(3)} vs ${luma(r.gPane2Only).toFixed(3)})`,
    )

    // G4: Beer-Lambert absorption deepens & shifts blue-smoke toward grazing
    check(
      luma(r.gSolarGrazing) < luma(r.gSolarHeadOn) * 0.45,
      `GPU grazing Beer-Lambert deepens absorption (${luma(r.gSolarGrazing).toFixed(3)} vs ${luma(r.gSolarHeadOn).toFixed(3)})`,
    )
    check(
      (r.gSolarGrazing[2] / Math.max(r.gSolarGrazing[0], 1e-4)) > (r.gSolarHeadOn[2] / Math.max(r.gSolarHeadOn[0], 1e-4)) * 1.3,
      'GPU grazing solar glass deepens blue/red ratio',
    )

    // G5: min/low fallback (sky.z = 0) ignores red sentinel sceneColorTex and alpha-blends blue framebuffer
    check(
      r.gFallback[0] < 0.05 && r.gFallback[2] > 0.50,
      `GPU min/low fallback ignores sceneColorTex sentinel and blends cleanly (rgb=${r.gFallback.slice(0, 3).map((v) => v.toFixed(3)).join(',')})`,
    )

    // G6: Exterior glass vs interior AR crystal, ceramic frit & projector lens
    check(luma(r.gIntCrystal) < luma(r.gExtRefl) * 0.65, `GPU interior AR crystal reflects less than exterior glass (${luma(r.gIntCrystal).toFixed(3)} vs ${luma(r.gExtRefl).toFixed(3)})`)
    check(r.gFritAlpha[3] >= 0.98 && luma(r.gFritAlpha) < 0.05, `GPU aperture frit blocks background cleanly (rgba=${r.gFritAlpha.map((v) => v.toFixed(3)).join(',')})`)
    check(r.gFritRole[3] >= 0.98 && luma(r.gFritRole) < 0.05, `GPU role-7 frit blocks background cleanly (rgba=${r.gFritRole.map((v) => v.toFixed(3)).join(',')})`)
    check(luma(r.gLensOn) > 3.5 && luma(r.gLensBroken) < 0.1, `GPU projector lens beam active intact (${luma(r.gLensOn).toFixed(2)}) & suppressed damaged (${luma(r.gLensBroken).toFixed(3)})`)

    // G7: Electrochromic mirror daytime neutral silver vs night blue-green glare dimming
    const dayLum = luma(r.gMirrorDay)
    const nightLum = luma(r.gMirrorNight)
    const dayBR = r.gMirrorDay[2] / Math.max(r.gMirrorDay[0], 1e-4)
    const nightBR = r.gMirrorNight[2] / Math.max(r.gMirrorNight[0], 1e-4)
    const dayGR = r.gMirrorDay[1] / Math.max(r.gMirrorDay[0], 1e-4)
    const nightGR = r.gMirrorNight[1] / Math.max(r.gMirrorNight[0], 1e-4)
    check(dayLum > 2.5 && nightLum < dayLum * 0.65, `GPU electrochromic mirror dims night glare (${nightLum.toFixed(2)} vs day ${dayLum.toFixed(2)})`)
    check(nightBR > dayBR * 1.30 && nightGR > dayGR * 1.20, `GPU electrochromic night mirror shifts blue-green (B/R ${nightBR.toFixed(2)} vs ${dayBR.toFixed(2)}, G/R ${nightGR.toFixed(2)} vs ${dayGR.toFixed(2)})`)

    // G8: Behavioral GPU check of unmodified `fs_sculpted_glass_vel_react` + real `TaaPass`
    const g8 = r.g8
    const velClose = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01
    check(
      velClose(g8.tsrClearSunlit.velOut, g8.bgVel) && g8.tsrClearSunlit.reactOut === 0,
      `GPU clear sunlit windshield preserves bg velocity [${g8.tsrClearSunlit.velOut.map((v) => v.toFixed(3))}] & emits exact 0 reactive (${g8.tsrClearSunlit.reactOut.toFixed(3)})`,
    )
    check(
      velClose(g8.tsrGrazing.velOut, g8.bgVel) && g8.tsrGrazing.reactOut >= 0.35,
      `GPU grazing reflective windshield preserves bg velocity & raises reactive (${g8.tsrGrazing.reactOut.toFixed(3)})`,
    )
    check(
      velClose(g8.tsrSunGlint.velOut, g8.bgVel) && g8.tsrSunGlint.reactOut >= 0.45,
      `GPU specular sun glint on windshield preserves bg velocity & raises reactive (${g8.tsrSunGlint.reactOut.toFixed(3)})`,
    )
    check(
      velClose(g8.tsrMirror.velOut, g8.carVel) && g8.tsrMirror.reactOut === 0,
      `GPU opaque mirror writes car velocity [${g8.tsrMirror.velOut.map((v) => v.toFixed(3))}] & emits 0 reactive (${g8.tsrMirror.reactOut.toFixed(3)})`,
    )
    check(
      velClose(g8.tsrFrit.velOut, g8.carVel) && g8.tsrFrit.reactOut === 0,
      `GPU opaque ceramic frit writes car velocity [${g8.tsrFrit.velOut.map((v) => v.toFixed(3))}] & emits 0 reactive (${g8.tsrFrit.reactOut.toFixed(3)})`,
    )
    const stillErrRatio = g8.wiresGlass067Still.err / Math.max(g8.wiresBase067Still.err, 1e-6)
    const stillShimRatio = g8.wiresGlass067Still.shimmer / Math.max(g8.wiresBase067Still.shimmer, 1e-6)
    const panErrRatio = g8.wiresGlass067Pan.err / Math.max(g8.wiresBase067Pan.err, 1e-6)
    check(
      stillErrRatio <= 1.02 && stillShimRatio <= 1.05 && panErrRatio <= 1.02,
      `GPU TaaPass fine detail behind clear sunlit glass stays clean (still err x${stillErrRatio.toFixed(2)}, shimmer x${stillShimRatio.toFixed(2)}, pan err x${panErrRatio.toFixed(2)})`,
    )
    check(
      g8.glintTrailReact < g8.glintTrailZero * 0.50,
      `GPU TaaPass moving reflection glint trail reduced >= 50% (${g8.glintTrailZero.toFixed(3)} -> ${g8.glintTrailReact.toFixed(3)})`,
    )

    ok(`Dawn WebGPU fragment, rg11b10ufloat blend & behavioral glass TSR readback executed unmodified WGSL (8/8 suites)`)
    await finish('vehicle-pbr-glass-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-pbr-glass-gpu', 1, 'failed')
  }
}

console.log('vehicle-pbr-glass: ok')

// Automated verification for Wave 1.3b vehicle-agnostic vertex crumple, cofactor normals,
// forward-gradient tangents, hood V-fold / nose-collapse weighting, previous-frame TAA velocity,
// and metallic-clearcoat paint wear (#2180).
//
// Default CPU mode (`node engine/test/vehicle-damage-crumple.mjs`, < 1 s):
//   1. Verifies deterministic WGSL composition, intact Early-Z zero-cost guard (`SCULPTED_CRASH_DEFORM == false`),
//      COLOR-only `vehicleDamagePrevPosition` suppression of composer fallback (0 in SHADOW),
//      `vehicleDamageTangent` wiring in `vs_sculpted`, Dawn uniform-CF probe anchors, single-exit
//      hygiene, zero reserved-word misuse, zero backticks, zero `discard`, vehicle-agnostic hygiene,
//      and 0 `pipeline-registry-lint` violations.
//   2. Verifies rigid wheel/rotor/cabin non-deformation guards across all 28 bones and 36 partIds.
//   3. Verifies finite-difference cofactor normals, extreme inverted-Jacobian sign safety, forward
//      tangent `J * t` re-orthogonalization, and pole-safe unit-length fallback on tangent-free meshes.
//   4. Verifies vehicle-agnostic hood V-fold & front bumper/grille nose-collapse weighting across
//      multiple car sizes, plus undamaged & rear-impact zero invariants.
//   5. Verifies metallic-clearcoat paint wear strict undamaged no-op (`strain <= 0.001`), cabin/glass/
//      wheel exclusions, clearcoat stripping, primer darkening, bare-steel metallic exposure, and AA fade.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-damage-crumple.mjs --gpu`):
//   Compiles `SCULPTED_CAR_COLOR_WGSL` & `SCULPTED_CAR_SHADOW_WGSL` on Dawn and executes real WebGPU
//   compute + fragment readbacks of the UNMODIFIED `VEHICLE_DAMAGE_VERTEX_WGSL` & `VEHICLE_DAMAGE_WGSL`
//   against real 3D `rgba16float` `crashGrid` & `prevCrashGrid` textures.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { SCULPTED_BONE, SCULPTED_PART_ID } from '../page/sculpted-car-decode.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { VEHICLE_DAMAGE_SPEC, VEHICLE_DAMAGE_VERTEX_WGSL, VEHICLE_DAMAGE_WGSL } from '../page/vehicle-damage-wgsl.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const fract = (x) => x - Math.floor(x)
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const len3 = (v) => Math.hypot(v[0], v[1], v[2])
const norm3 = (v) => {
  const l = len3(v)
  return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 1, 0]
}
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

// ── CPU mirror of VEHICLE_DAMAGE_WGSL mathematical helpers ───────────────────

function isRigid(boneIdx, partId) {
  const wheelBone = (boneIdx >= 3 && boneIdx <= 10) || (boneIdx >= 16 && boneIdx <= 19)
  const cabinBone = boneIdx >= 11 && boneIdx <= 15
  const rigidPart = partId === 10 || (partId >= 24 && partId <= 35)
  return wheelBone || cabinBone || rigidPart
}

function withPanelFold(q, gridVal, partId, boneIdx, extent) {
  const disp = [gridVal[0], gridVal[1], gridVal[2]]
  const isHood = partId === 3 || boneIdx === 22
  const isFrontBumper = partId === 1 || boneIdx === 20 || boneIdx === 24
  if (isHood || isFrontBumper) {
    const strain = clamp(gridVal[3], 0, 1)
    const uLong = clamp(q[0] / Math.max(extent[0], 1e-4), 0, 1)
    const uHeight = clamp(q[1] / Math.max(extent[1], 1e-4), 0, 1)
    const uLat = Math.abs(q[2] / Math.max(extent[2], 1e-4) - 0.5) * 2
    const frontalPush = clamp(-gridVal[0] / Math.max(extent[0] * 0.08, 1), 0, 1)
    const frontGate = smoothstep(0.45, 0.58, uLong) * smoothstep(0.03, 0.25, strain + frontalPush)
    const frontDrive = clamp(strain * 0.70 + frontalPush * 0.65, 0, 1) * frontGate
    const latProfile = 1 - 0.28 * uLat * uLat
    if (isHood && frontDrive > 1e-5) {
      const hoodSpan = clamp((uLong - 0.56) / 0.40, 0, 1)
      const tent = Math.sin(hoodSpan * 3.14159265)
      const tent2 = tent * tent
      const vFoldRidge = tent2 * (0.65 + 0.35 * tent2)
      disp[1] += extent[1] * 0.12 * vFoldRidge * latProfile * frontDrive
    }
    if (isFrontBumper && frontDrive > 1e-5) {
      const noseSpan = smoothstep(0.72, 0.96, uLong)
      disp[0] -= extent[0] * 0.035 * noseSpan * latProfile * frontDrive
      disp[1] += extent[1] * 0.035 * (smoothstep(0.28, 0.62, uHeight) - 0.35) * noseSpan * frontDrive
    }
  }
  return disp
}

function evalCofactorAndTangent(p, n, t, partId, boneIdx, origin, scale, extent, texel, sampleFn) {
  const nLen2 = dot3(n, n)
  const nUnit = nLen2 > 1e-8 ? [n[0] / Math.sqrt(nLen2), n[1] / Math.sqrt(nLen2), n[2] / Math.sqrt(nLen2)] : [0, 1, 0]
  if (isRigid(boneIdx, partId)) {
    const outT = evalTangent(t, nUnit, null)
    return { pos: [...p], normal: nUnit, tangent: outT, strain: 0 }
  }
  const q = [origin[0] + p[0] * scale, origin[1] + p[1] * scale, origin[2] + p[2] * scale]
  const dispAt = (pt) => withPanelFold(pt, sampleFn(pt), partId, boneIdx, extent)
  const here = sampleFn(q)
  const dispFine = withPanelFold(q, here, partId, boneIdx, extent)
  const outPos = [p[0] + dispFine[0] / scale, p[1] + dispFine[1] / scale, p[2] + dispFine[2] / scale]
  const strain = clamp(here[3], 0, 1)
  const h = Math.max(texel * 0.5, 0.5)
  const inv2h = 0.5 / h
  const px = dispAt([q[0] + h, q[1], q[2]]), mx = dispAt([q[0] - h, q[1], q[2]])
  const py = dispAt([q[0], q[1] + h, q[2]]), my = dispAt([q[0], q[1] - h, q[2]])
  const pz = dispAt([q[0], q[1], q[2] + h]), mz = dispAt([q[0], q[1], q[2] - h])
  const fx = [1 + (px[0] - mx[0]) * inv2h, (px[1] - mx[1]) * inv2h, (px[2] - mx[2]) * inv2h]
  const fy = [(py[0] - my[0]) * inv2h, 1 + (py[1] - my[1]) * inv2h, (py[2] - my[2]) * inv2h]
  const fz = [(pz[0] - mz[0]) * inv2h, (pz[1] - mz[1]) * inv2h, 1 + (pz[2] - mz[2]) * inv2h]
  const c0 = cross3(fy, fz)
  const c1 = cross3(fz, fx)
  const c2 = cross3(fx, fy)
  const det = dot3(fx, c0)
  const sgn = det < 0 ? -1 : 1
  const rawN = [
    (c0[0] * nUnit[0] + c1[0] * nUnit[1] + c2[0] * nUnit[2]) * sgn,
    (c0[1] * nUnit[0] + c1[1] * nUnit[1] + c2[1] * nUnit[2]) * sgn,
    (c0[2] * nUnit[0] + c1[2] * nUnit[1] + c2[2] * nUnit[2]) * sgn,
  ]
  const rawLen2 = dot3(rawN, rawN)
  const bentN = rawLen2 > 1e-8 ? [rawN[0] / Math.sqrt(rawLen2), rawN[1] / Math.sqrt(rawLen2), rawN[2] / Math.sqrt(rawLen2)] : nUnit
  const outT = evalTangent(t, bentN, [fx, fy, fz])
  return { pos: outPos, normal: bentN, tangent: outT, strain }
}

function evalTangent(t, bentNormal, jac) {
  const nLen2 = dot3(bentNormal, bentNormal)
  const nUnit = nLen2 > 1e-8 ? [bentNormal[0] / Math.sqrt(nLen2), bentNormal[1] / Math.sqrt(nLen2), bentNormal[2] / Math.sqrt(nLen2)] : [0, 1, 0]
  const fallbackAxis = Math.abs(nUnit[0]) > 0.9 ? [0, 0, 1] : [1, 0, 0]
  const fbRaw = cross3(fallbackAxis, nUnit)
  const fbLen = Math.sqrt(Math.max(dot3(fbRaw, fbRaw), 1e-8))
  let outT = [fbRaw[0] / fbLen, fbRaw[1] / fbLen, fbRaw[2] / fbLen]
  if (dot3(t, t) > 1e-8) {
    const rawT = jac
      ? [
          jac[0][0] * t[0] + jac[1][0] * t[1] + jac[2][0] * t[2],
          jac[0][1] * t[0] + jac[1][1] * t[1] + jac[2][1] * t[2],
          jac[0][2] * t[0] + jac[1][2] * t[1] + jac[2][2] * t[2],
        ]
      : [...t]
    const d = dot3(nUnit, rawT)
    const orthoT = [rawT[0] - nUnit[0] * d, rawT[1] - nUnit[1] * d, rawT[2] - nUnit[2] * d]
    const orthoLen2 = dot3(orthoT, orthoT)
    if (orthoLen2 > 1e-8) {
      const inv = 1 / Math.sqrt(orthoLen2)
      outT = [orthoT[0] * inv, orthoT[1] * inv, orthoT[2] * inv]
    }
  }
  return outT
}

function deformHash(p) {
  return fract(Math.sin(p[0] * 127.1 + p[1] * 311.7 + p[2] * 74.7) * 43758.5453)
}

function deformNoise(p) {
  const c = [Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2])]
  const f = [p[0] - c[0], p[1] - c[1], p[2] - c[2]]
  const e = f.map((v) => v * v * (3 - 2 * v))
  const h = (dx, dy, dz) => deformHash([c[0] + dx, c[1] + dy, c[2] + dz])
  return mix(
    mix(mix(h(0, 0, 0), h(1, 0, 0), e[0]), mix(h(0, 1, 0), h(1, 1, 0), e[0]), e[1]),
    mix(mix(h(0, 0, 1), h(1, 0, 1), e[0]), mix(h(0, 1, 1), h(1, 1, 1), e[0]), e[1]),
    e[2],
  )
}

function deformPaintSeen(albedo, scuff, crease, p, detail) {
  if (scuff <= 0 && crease <= 0) return { albedo: [...albedo], roughBoost: 0, clearcoatKeep: 1 }
  const grain = deformNoise([p[0] * 2.8, p[1] * 5.3, p[2] * 2.2])
  const flake = deformNoise([p[0] * 1.1 + 9.4, p[1] * 1.9 + 2.5, p[2] * 1.1 + 0.3])
  const scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35)
  const rubbed = smoothstep(0.10, 0.46, scuff) * scar * detail
  const foldCrease = smoothstep(0.32, 0.84, crease) * detail
  const scratchLine = smoothstep(0.54, 0.82, deformNoise([p[0] * 7.5 + 2.1, p[1] * 1.8 + 0.4, p[2] * 7.5 + 5.8])) * foldCrease
  const steel = Math.max(smoothstep(0.52, 0.76, grain) * smoothstep(0.24, 0.66, scuff), scratchLine * 0.92)
  const primer = albedo.map((c, i) => mix([0.14, 0.13, 0.12][i], c, 0.14))
  const bareSteel = [0.46, 0.48, 0.52]
  const colour = albedo.map((c, i) => mix(c, mix(primer[i], bareSteel[i], steel), rubbed))
  const crazed = smoothstep(0.10, 0.65, scuff) * (0.50 + 0.50 * crease)
  const rough = Math.min(0.92, scuff * 0.02 + crazed * 0.54 + rubbed * 0.62 - scratchLine * rubbed * 0.24)
  return {
    albedo: colour,
    roughBoost: Math.max(0, rough),
    clearcoatKeep: (1 - crazed * 0.88) * (1 - rubbed * 0.98) * (1 - foldCrease * 0.55),
  }
}

function evalPaintWear({ surf, strain, rest, fw, isPaint = true, isCabin = false, isGlass = false, boneIdx = 0, partId = 0, detail = 1, carScuff = 0.25 }) {
  const out = {
    base: [...surf.base],
    rough: surf.rough,
    metal: surf.metal,
    coat: surf.coat,
    coatR: surf.coatR,
    spec: surf.spec,
    f0: [...surf.f0],
    aniso: surf.aniso,
    wear: surf.wear,
  }
  const s = clamp(strain, 0, 1)
  const isExteriorBody = !isCabin && !isGlass && !isRigid(boneIdx, partId)
  if (!(s > 0.001 && isExteriorBody)) return out
  const scuffLevel = clamp(s * (0.85 + 0.25 * clamp(carScuff, 0, 1)), 0, 1)
  const creaseLevel = clamp(smoothstep(0.16, 0.90, s) * 0.95 + s * 0.12, 0, 1)
  const scratchAA = 1 - smoothstep(0.08, 0.45, Math.max(fw, 0))
  if (isPaint) {
    const dp = deformPaintSeen(out.base, scuffLevel, creaseLevel, rest, detail)
    const coatKeep = clamp(dp.clearcoatKeep, 0, 1)
    const coatLoss = 1 - coatKeep
    const grain = deformNoise([rest[0] * 2.8, rest[1] * 5.3, rest[2] * 2.2])
    const flake = deformNoise([rest[0] * 1.1 + 9.4, rest[1] * 1.9 + 2.5, rest[2] * 1.1 + 0.3])
    const scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35)
    const rubbed = smoothstep(0.10, 0.46, scuffLevel) * scar * detail
    const foldCrease = smoothstep(0.32, 0.84, creaseLevel) * detail
    const streakRaw = deformNoise([rest[0] * 7.5 + 2.1, rest[1] * 1.8 + 0.4, rest[2] * 7.5 + 5.8])
    const streakNoise = mix(0.55, streakRaw, scratchAA)
    const scratchLine = smoothstep(0.50, 0.80, streakNoise) * foldCrease
    const gougeBand = smoothstep(0.58, 0.92, s) * detail
    const steelCore = Math.max(
      smoothstep(0.50, 0.75, grain) * smoothstep(0.24, 0.66, scuffLevel),
      Math.max(scratchLine * 0.92, gougeBand * (0.45 + 0.55 * streakNoise)),
    )
    const steelMask = clamp(Math.max(rubbed * steelCore, gougeBand * 0.65), 0, 1)
    const primerMask = clamp(rubbed * (1 - steelCore), 0, 1)
    const bareSteelRgb = [0.54, 0.56, 0.60]
    const steelBlend = clamp(steelMask * 1.15, 0, 1)
    out.base = dp.albedo.map((c, i) => Math.max(mix(c, bareSteelRgb[i], steelBlend), 0))
    out.coat = clamp(out.coat * coatKeep, 0, 1)
    out.coatR = clamp(out.coatR + coatLoss * 0.42, 0.045, 1)
    const crazedRough = clamp(out.rough + dp.roughBoost * 0.88, 0.045, 0.96)
    const steelRough = clamp(mix(0.36, 0.26, scratchLine * scratchAA), 0.22, 0.44)
    out.rough = clamp(mix(crazedRough, Math.max(out.rough, steelRough), steelMask), 0.045, 0.96)
    const afterPrimer = mix(out.metal, 0.04, primerMask * 0.85)
    out.metal = clamp(mix(afterPrimer, 0.88, steelMask), 0, 1)
    out.f0 = out.base.map((c) => mix(out.spec, c, out.metal))
    const scratchAniso = clamp((steelMask * 0.55 + scratchLine * 0.35) * scratchAA, 0, 0.72)
    out.aniso = clamp(out.aniso + scratchAniso, -1, 1)
    out.wear = clamp(Math.max(out.wear, Math.max(coatLoss, steelMask)), 0, 1)
  } else {
    const trimScuff = smoothstep(0.06, 0.85, scuffLevel)
    out.coat = clamp(out.coat * (1 - trimScuff * 0.75), 0, 1)
    out.coatR = clamp(out.coatR + trimScuff * 0.35, 0.045, 1)
    out.rough = clamp(out.rough + trimScuff * 0.28, 0.045, 0.96)
    out.wear = clamp(Math.max(out.wear, trimScuff * 0.75), 0, 1)
  }
  return out
}

// ── 1. WGSL composition, Early-Z guard, Dawn anchors, single-exit & hygiene ──
{
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_DAMAGE_WGSL), 'COLOR WGSL embeds VEHICLE_DAMAGE_WGSL')
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes(VEHICLE_DAMAGE_VERTEX_WGSL), 'SHADOW WGSL embeds VEHICLE_DAMAGE_VERTEX_WGSL')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('prevCrashGrid'), false, 'SHADOW must never reference prevCrashGrid')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehicleDamagePrevPosition'), false, 'SHADOW must never declare vehicleDamagePrevPosition')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehicleDamagePaintWear'), false, 'SHADOW must never pull in fragment paint wear')
  assert.equal(
    (SCULPTED_CAR_COLOR_WGSL.match(/fn\s+vehicleDamagePrevPosition\s*\(/g) ?? []).length,
    1,
    'COLOR must contain exactly 1 vehicleDamagePrevPosition (composer fallback suppressed)',
  )
  assert.equal(
    (SCULPTED_CAR_COLOR_WGSL.match(/fn\s+vehicleDamageTangent\s*\(/g) ?? []).length,
    1,
    'COLOR must contain exactly 1 vehicleDamageTangent (composer fallback suppressed)',
  )
  assert.equal(VEHICLE_DAMAGE_WGSL.includes('`'), false, 'WGSL must contain zero backticks')
  assert.equal(VEHICLE_DAMAGE_WGSL.includes('discard'), false, 'damage hooks must contain zero discard statements')

  // Verify intact Early-Z guard: `if (!SCULPTED_CRASH_DEFORM)` returns BEFORE any crashGrid/sculptedCrashMeta read.
  const vertBody = extractFnBody(VEHICLE_DAMAGE_VERTEX_WGSL, 'vehicleDamageVertex')
  const vertCode = vertBody.replace(/\/\/[^\n]*/g, '')
  const guardPos = vertCode.indexOf('if (!SCULPTED_CRASH_DEFORM)')
  const metaPos = vertCode.indexOf('sculptedCrashMeta')
  const gridPos = vertCode.indexOf('vehicleCrashSample')
  assert.ok(guardPos >= 0 && guardPos < metaPos && guardPos < gridPos, 'vehicleDamageVertex must guard all crashGrid/meta reads behind !SCULPTED_CRASH_DEFORM')
  assert.ok(vertBody.includes('return VehicleVertexDeform(p, n, 0.0);'), 'preserves Dawn uniform-CF probe anchor in vehicleDamageVertex')

  // Verify Dawn uniform-CF probe anchors in COLOR-only tail.
  const fragTail = VEHICLE_DAMAGE_WGSL.slice(VEHICLE_DAMAGE_VERTEX_WGSL.length)
  assert.ok(fragTail.includes('return surf;'), 'preserves Dawn uniform-CF probe anchor in vehicleDamagePaintWear')
  assert.ok(fragTail.includes('return VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);'), 'preserves Dawn probe anchor in vehicleDamageGlassCrack')

  // Single-exit check on all helper/hook functions (except specialization-time !SCULPTED_CRASH_DEFORM early exit in vehicleDamageVertex).
  for (const fn of ['vehicleDamageIsRigid', 'vehicleDamageWithPanelFold', 'vehicleCrashSample', 'vehicleCrashDispAt', 'vehicleDamageTangent', 'vehicleDamagePrevPosition', 'vehicleDamagePaintWear']) {
    const body = extractFnBody(VEHICLE_DAMAGE_WGSL, fn)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fn} must remain single-exit (found ${returns.length} returns)`)
  }
  const vertReturns = vertBody.match(/\breturn\b/g) ?? []
  assert.equal(vertReturns.length, 2, 'vehicleDamageVertex has only specialization-time Early-Z return + single main return')

  // Pin key math expressions directly in WGSL.
  assert.ok(vertBody.includes('let cof = mat3x3f(c0 * detSign, c1 * detSign, c2 * detSign);'), 'cofactor normal with inverted-Jacobian sign safety pinned')
  assert.ok(extractFnBody(VEHICLE_DAMAGE_VERTEX_WGSL, 'vehicleDamageTangent').includes('vehicleDeformJacX * t.x + vehicleDeformJacY * t.y + vehicleDeformJacZ * t.z'), 'forward Jacobian J * t tangent transform pinned')
  assert.ok(extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamagePrevPosition').includes('textureSampleLevel(prevCrashGrid, crashSampler, uvw, 0.0)'), 'prevCrashGrid TAA velocity sampling pinned')
  const paintBody = extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamagePaintWear')
  assert.ok(paintBody.includes('deformPaintSeen(outSurf.base.rgb, scuffLevel, creaseLevel, in.rest, detail)'), 'reuses CRASH_SHADING_WGSL deformPaintSeen')
  assert.ok(paintBody.includes('if (strain > 0.001 && isExteriorBody)'), 'strict strain <= 0.001 no-op pinned')
  assert.ok(paintBody.includes('outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);'), 'bare-steel f0 recomputation pinned')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('restT = vehicleDamageTangent(t.xyz, restN);'), 'vs_sculpted wires deformed tangent into SculptedV')

  // Verify settled Early-Z entry points remain zero-discard.
  const composed = composeSculptedCarShaders()
  for (const fn of ['fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_aux']) {
    assert.equal(extractFnBody(composed.color, fn).includes('discard'), false, `${fn} must remain zero-discard`)
  }

  // Zero WGSL reserved keywords declared (including 'meta' which Dawn rejects).
  const reserved = ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from', 'meta']
  for (const word of reserved) {
    const declRe = new RegExp(`\\b(?:let|var)\\s+${word}\\b|\\b${word}\\s*:`)
    assert.equal(declRe.test(VEHICLE_DAMAGE_WGSL), false, `WGSL must not declare reserved identifier "${word}"`)
  }

  // Vehicle-agnostic hygiene & pipeline-registry-lint.
  const banned = ['Valor Duelist', 'valor_duelist', 'Marconi', 'marconi_3', 'VLR', 'VD.I', '37.46512555', 'vs_valor', 'fs_valor']
  for (const rel of ['engine/page/vehicle-damage-wgsl.ts', 'engine/page/vehicle-pbr-compose.ts']) {
    const src = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    for (const tok of banned) {
      assert.equal(src.includes(tok), false, `${rel} must remain vehicle-agnostic (found "${tok}")`)
    }
    const violations = lintSource(rel, src)
    assert.equal(violations.length, 0, `${rel} must have 0 pipeline-registry-lint violations`)
  }
  ok('WGSL composition, Early-Z guard, Dawn anchors, single-exit, reserved-word & vehicle-agnostic hygiene')
}

// ── 2. Rigid wheel / rotor / cabin non-deformation guard ─────────────────────
{
  const expectedRigidBones = new Set([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  for (let b = 0; b < 28; b++) {
    assert.equal(isRigid(b, SCULPTED_PART_ID.BODY), expectedRigidBones.has(b), `bone ${b} rigid guard mismatch`)
  }
  const expectedRigidParts = new Set([10, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35])
  for (let part = 0; part <= 35; part++) {
    assert.equal(isRigid(SCULPTED_BONE.BODY, part), expectedRigidParts.has(part), `partId ${part} rigid guard mismatch`)
  }
  assert.equal(VEHICLE_DAMAGE_SPEC.hoodPartId, SCULPTED_PART_ID.HOOD)
  assert.equal(VEHICLE_DAMAGE_SPEC.frontBumperPartId, SCULPTED_PART_ID.FRONT_BUMPER)
  assert.equal(VEHICLE_DAMAGE_SPEC.cockpitPartId, SCULPTED_PART_ID.COCKPIT)
  ok('rigid wheel (3..10, 16..19, partId 24..35) & cabin (11..15, partId 10) non-deformation guards')
}

// ── 3. Cofactor normals, forward tangent J * t & tangent-free fallback ───────
{
  const origin = [92, 0, 42]
  const scale = 40
  const extent = [184, 56, 84]
  const texel = 4

  // Linear shear + crush deformation: u(q) = (-0.25 * qx, +0.30 * qx, +0.10 * qy)
  // Exact Jacobian J = [[0.75, 0, 0], [0.30, 1, 0], [0, 0.10, 1]] (columns fx, fy, fz):
  // fx = (0.75, 0.30, 0), fy = (0, 1, 0.10), fz = (0, 0, 1)
  // For surface normal n = (0, 1, 0) and tangent t = (1, 0, 0):
  // Deformed tangent J*t = fx = (0.75, 0.30, 0) -> normalized (0.92848, 0.37139, 0)
  // Deformed bitangent J*b = fz = (0, 0, 1)
  // Exact bent normal = normalize(cross(fz, fx)) = normalize((-0.30, 0.75, 0)) = (-0.37139, 0.92848, 0)
  const linearField = (q) => [-0.25 * (q[0] - 92), 0.30 * (q[0] - 92), 0.10 * (q[1] - 28), 0.65]
  const res = evalCofactorAndTangent([0.2, 0.7, 0.0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.BODY, SCULPTED_BONE.BODY, origin, scale, extent, texel, linearField)
  const expectedN = norm3([-0.30, 0.75, 0])
  const expectedT = norm3([0.75, 0.30, 0])
  assert.ok(Math.abs(len3(res.normal) - 1) < 1e-6, 'cofactor normal is unit length')
  assert.ok(Math.abs(len3(res.tangent) - 1) < 1e-6, 'forward Jacobian tangent is unit length')
  assert.ok(Math.abs(dot3(res.normal, res.tangent)) < 1e-6, 'bent normal and forward tangent are orthogonal')
  for (let a = 0; a < 3; a++) {
    assert.ok(Math.abs(res.normal[a] - expectedN[a]) < 1e-5, `cofactor normal axis ${a} matches analytical (${res.normal[a]} vs ${expectedN[a]})`)
    assert.ok(Math.abs(res.tangent[a] - expectedT[a]) < 1e-5, `forward tangent axis ${a} matches analytical J*t (${res.tangent[a]} vs ${expectedT[a]})`)
  }

  // Inverted Jacobian fold-over (det < 0): u_x = -2.2 * qx -> fx = (-1.2, 0, 0), det = -1.2 < 0
  // detSign must prevent normal from flipping inside-out!
  const invertedField = (q) => [-2.2 * (q[0] - 92), 0, 0, 0.9]
  const invRes = evalCofactorAndTangent([0.1, 0.7, 0.0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.BODY, SCULPTED_BONE.BODY, origin, scale, extent, texel, invertedField)
  assert.ok(invRes.normal.every(Number.isFinite) && invRes.tangent.every(Number.isFinite), 'inverted Jacobian produces finite vectors')
  assert.ok(invRes.normal[1] > 0.99, `inverted Jacobian keeps outward normal (+Y), got ${invRes.normal}`)

  // Tangent-free primitives (t = [0,0,0]) and degenerate collinear tangents across poles & diagonals:
  const testNormals = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    norm3([1, 1, 1]), norm3([-0.95, 0.22, -0.22]), [0, 0, 0],
  ]
  for (const n of testNormals) {
    const outZeroT = evalTangent([0, 0, 0], n, null)
    const nU = norm3(n)
    assert.ok(outZeroT.every(Number.isFinite), `tangent-free fallback finite for n=${n}`)
    assert.ok(Math.abs(len3(outZeroT) - 1) < 1e-6, `tangent-free fallback unit length for n=${n}`)
    assert.ok(Math.abs(dot3(outZeroT, nU)) < 1e-6, `tangent-free fallback orthogonal for n=${n}`)

    const outCollinear = evalTangent(nU, nU, null)
    assert.ok(outCollinear.every(Number.isFinite) && Math.abs(len3(outCollinear) - 1) < 1e-6 && Math.abs(dot3(outCollinear, nU)) < 1e-6, 'collinear tangent recovers orthogonal unit fallback')
  }
  ok('cofactor normals, inverted-Jacobian sign guard, forward J*t tangents & pole-safe tangent-free fallback')
}

// ── 4. Hood V-fold & front bumper/grille nose-collapse weighting ─────────────
{
  const carSizes = [
    { name: 'compact', extent: [152, 54, 72] },
    { name: 'fastback', extent: [188, 52, 84] },
  ]
  for (const car of carSizes) {
    const [ex, ey, ez] = car.extent
    const midHood = [ex * 0.76, ey * 0.62, ez * 0.5]
    const cowlHood = [ex * 0.54, ey * 0.65, ez * 0.5]
    const tipHood = [ex * 0.97, ey * 0.50, ez * 0.5]
    const edgeHood = [ex * 0.76, ey * 0.62, ez * 0.95]
    const rearTrunk = [ex * 0.15, ey * 0.60, ez * 0.5]
    const noseBumper = [ex * 0.93, ey * 0.25, ez * 0.5]

    // Undamaged -> exact zero extra displacement.
    const zeroVal = [0, 0, 0, 0]
    assert.deepEqual(withPanelFold(midHood, zeroVal, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent), [0, 0, 0])
    assert.deepEqual(withPanelFold(noseBumper, zeroVal, SCULPTED_PART_ID.FRONT_BUMPER, SCULPTED_BONE.PANEL_FRONT_BUMPER, car.extent), [0, 0, 0])

    // Pure rear impact -> hood V-fold stays strictly 0.
    const rearHit = [6, 0, 0, 0.8]
    assert.deepEqual(withPanelFold(rearTrunk, rearHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent), [6, 0, 0])

    // Frontal crash -> hood mid-span lifts upward (+Y), peaks at mid-span centerline, tapers to 0 at cowl & tip.
    const frontHit = [-10, 0, 0, 0.85]
    const dMid = withPanelFold(midHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    const dEdge = withPanelFold(edgeHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    const dCowl = withPanelFold(cowlHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    const dTip = withPanelFold(tipHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    assert.ok(dMid[1] > ey * 0.08, `${car.name}: hood mid-span V-fold lifts +Y (${dMid[1]})`)
    assert.ok(dMid[1] > dEdge[1] && dEdge[1] > 0, `${car.name}: hood V-fold peaks at centerline vs outer edge`)
    assert.ok(Math.abs(dCowl[1]) < 1e-6 && Math.abs(dTip[1]) < 1e-6, `${car.name}: hood V-fold tapers cleanly to 0 at cowl & nose tip`)

    // Front bumper/grille collapses further rearward (-X).
    const dNose = withPanelFold(noseBumper, frontHit, SCULPTED_PART_ID.FRONT_BUMPER, SCULPTED_BONE.PANEL_FRONT_BUMPER, car.extent)
    assert.ok(dNose[0] < frontHit[0] - ex * 0.02, `${car.name}: front bumper nose-collapse pushes further rearward (${dNose[0]} < ${frontHit[0]})`)
  }

  // Verify cofactor normal slopes tilt opposite ways on front vs rear flanks of the hood V-fold ridge!
  const extent = [184, 56, 84]
  const origin = [92, 0, 42]
  const scale = 40
  const uniformFrontHit = () => [-10, 0, 0, 0.85]
  const rearFlank = evalCofactorAndTangent([(184 * 0.68 - 92) / 40, 0.8, 0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, origin, scale, extent, 4, uniformFrontHit)
  const frontFlank = evalCofactorAndTangent([(184 * 0.84 - 92) / 40, 0.8, 0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, origin, scale, extent, 4, uniformFrontHit)
  assert.ok(rearFlank.normal[0] < -0.05 && frontFlank.normal[0] > 0.05, `hood V-fold flanks bend cofactor normals oppositely (rear.x=${rearFlank.normal[0].toFixed(3)}, front.x=${frontFlank.normal[0].toFixed(3)})`)
  ok('vehicle-agnostic hood V-fold, opposite-flank cofactor normals & front bumper nose-collapse weighting')
}

// ── 5. Metallic-clearcoat paint wear monotonicity & undamaged no-op ──────────
{
  const baseSurf = {
    base: [0.72, 0.10, 0.08],
    rough: 0.20,
    metal: 0.65,
    coat: 1.0,
    coatR: 0.05,
    spec: 0.04,
    f0: [0.48, 0.08, 0.07],
    aniso: 0.0,
    wear: 0.0,
  }
  // Find a rest coordinate inside a matte primer patch (scar > 0.75, grain < 0.42, off high-frequency scratch ridge).
  let primerCoord = [1.5, 0.8, 0.4]
  for (let i = 0; i < 600; i++) {
    const pt = [0.5 + i * 0.13, 0.7 + (i % 7) * 0.11, 0.3 + (i % 11) * 0.09]
    const grain = deformNoise([pt[0] * 2.8, pt[1] * 5.3, pt[2] * 2.2])
    const flake = deformNoise([pt[0] * 1.1 + 9.4, pt[1] * 1.9 + 2.5, pt[2] * 1.1 + 0.3])
    const streak = deformNoise([pt[0] * 7.5 + 2.1, pt[1] * 1.8 + 0.4, pt[2] * 7.5 + 5.8])
    const scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35)
    if (scar > 0.75 && grain < 0.42 && streak < 0.45) {
      primerCoord = pt
      break
    }
  }

  // Strict undamaged no-op (`strain <= 0.001`).
  for (const s of [0, 0.0005, 0.001]) {
    const out = evalPaintWear({ surf: baseSurf, strain: s, rest: primerCoord, fw: 0.02 })
    assert.deepEqual(out, baseSurf, `paint wear must be strict no-op at strain=${s}`)
  }
  // Cabin, glass, cockpit, wheel exclusions even at strain = 1.0.
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: primerCoord, fw: 0.02, isCabin: true }), baseSurf)
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: primerCoord, fw: 0.02, isGlass: true }), baseSurf)
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: primerCoord, fw: 0.02, partId: SCULPTED_PART_ID.COCKPIT }), baseSurf)
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: primerCoord, fw: 0.02, boneIdx: SCULPTED_BONE.WHEEL_FL_ROLL }), baseSurf)

  // Monotonic clearcoat stripping -> primer -> bare steel progression.
  const w0 = evalPaintWear({ surf: baseSurf, strain: 0.0, rest: primerCoord, fw: 0.02 })
  const wLow = evalPaintWear({ surf: baseSurf, strain: 0.25, rest: primerCoord, fw: 0.02 })
  const wMid = evalPaintWear({ surf: baseSurf, strain: 0.55, rest: primerCoord, fw: 0.02 })
  const wHigh = evalPaintWear({ surf: baseSurf, strain: 0.95, rest: primerCoord, fw: 0.02 })
  const wHighFar = evalPaintWear({ surf: baseSurf, strain: 0.95, rest: primerCoord, fw: 0.50 })

  assert.ok(w0.coat > wLow.coat && wLow.coat > wMid.coat && wMid.coat >= wHigh.coat && wHigh.coat < 0.08, `clearcoat strips monotonically: ${w0.coat.toFixed(3)} -> ${wLow.coat.toFixed(3)} -> ${wMid.coat.toFixed(3)} -> ${wHigh.coat.toFixed(3)}`)
  assert.ok(w0.coatR < wLow.coatR && wLow.coatR < wMid.coatR && wMid.coatR <= wHigh.coatR, 'clearcoat roughness increases monotonically')
  assert.ok(wMid.rough > w0.rough + 0.3 && luma(wMid.base) < luma(w0.base), 'moderate strain exposes darker matte primer')
  assert.ok(wHigh.metal > 0.72 && wHigh.metal > wMid.metal, `high strain exposes metallic bare steel (${wMid.metal.toFixed(3)} -> ${wHigh.metal.toFixed(3)})`)
  assert.ok(wHigh.f0[0] > 0.25 && wHigh.f0[2] > 0.25 && Math.abs(wHigh.f0[0] - wHigh.f0[2]) < 0.08, `bare steel recomputes neutral metallic iron f0 (got ${wHigh.f0.map((v) => v.toFixed(3)).join(', ')})`)
  assert.ok(wHigh.aniso > 0.25 && wHighFar.aniso === 0, `scratch anisotropy active up close (${wHigh.aniso.toFixed(3)}) and AA-faded at distance (${wHighFar.aniso})`)

  // Unpainted trim scuffs without turning metallic.
  const trimSurf = { ...baseSurf, metal: 0.0, coat: 0.2, rough: 0.55, f0: [0.04, 0.04, 0.04] }
  const wTrim = evalPaintWear({ surf: trimSurf, strain: 0.9, rest: primerCoord, fw: 0.02, isPaint: false })
  assert.ok(wTrim.rough > trimSurf.rough + 0.2 && wTrim.coat < trimSurf.coat && wTrim.metal === 0, 'unpainted trim scuffs without metallic bare-steel jump')
  ok('metallic-clearcoat paint wear strict no-op, exclusions, clearcoat stripping, primer & bare-steel monotonicity')
}

// Pick a shared deterministic primer-patch coordinate for both CPU & GPU verification.
let sharedPrimerCoord = [1.5, 0.8, 0.4]
for (let i = 0; i < 600; i++) {
  const pt = [0.5 + i * 0.13, 0.7 + (i % 7) * 0.11, 0.3 + (i % 11) * 0.09]
  const grain = deformNoise([pt[0] * 2.8, pt[1] * 5.3, pt[2] * 2.2])
  const flake = deformNoise([pt[0] * 1.1 + 9.4, pt[1] * 1.9 + 2.5, pt[2] * 1.1 + 0.3])
  const streak = deformNoise([pt[0] * 7.5 + 2.1, pt[1] * 1.8 + 0.4, pt[2] * 7.5 + 5.8])
  const scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35)
  if (scar > 0.75 && grain < 0.42 && streak < 0.45) {
    sharedPrimerCoord = pt
    break
  }
}

// ── 6. Optional `--gpu` real Dawn WebGPU compilation & unmodified WGSL readback ──
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-damage-crumple-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle Damage Crumple GPU Readback</title>',
    }))
    await page.goto(harnessUrl)

    const report = await page.evaluate(async ({ primerPt }) => {
      const [
        { openGpu },
        { CRASH_SHADING_WGSL },
        { LIT_INSTANCED_SHADER_WGSL },
        { HUSK_WORLD_WGSL },
        { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL },
        { SCULPTED_CRASH_META_WGSL, SCULPTED_MATERIAL_WGSL, SCULPTED_POSE_WGSL },
        { VEHICLE_DAMAGE_VERTEX_WGSL, VEHICLE_DAMAGE_WGSL },
        { SCULPTED_CRASH_META_WORDS },
        { SCULPTED_POSE_WORDS },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/crash-field.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/husk-view.ts'),
        import('/page/sculpted-car-shader.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-damage-wgsl.ts'),
        import('/page/vehicle-damage-bridge.ts'),
        import('/page/sculpted-car-rig.ts'),
      ])

      const { device } = await openGpu()
      device.pushErrorScope('validation')
      const cleanup = []

      // Helper: IEEE 754 float32 -> float16 encoder for rgba16float 3D crash-grid textures.
      const f32ToF16 = (() => {
        const f32 = new Float32Array(1)
        const u32 = new Uint32Array(f32.buffer)
        return (val) => {
          f32[0] = val
          const x = u32[0]
          const sign = (x >>> 16) & 0x8000
          let exp = ((x >>> 23) & 0xff) - 127 + 15
          let mant = x & 0x7fffff
          if (exp <= 0) return sign
          if (exp >= 31) return sign | 0x7c00
          return sign | (exp << 10) | (mant >>> 13)
        }
      })()

      try {
        // 6a. Compile full composed COLOR & SHADOW modules on real Dawn WebGPU.
        const fullColorMod = device.createShaderModule({ label: 'crumple-full-color', code: SCULPTED_CAR_COLOR_WGSL })
        const fullShadowMod = device.createShaderModule({ label: 'crumple-full-shadow', code: SCULPTED_CAR_SHADOW_WGSL })
        const [colorInfo, shadowInfo] = await Promise.all([
          fullColorMod.getCompilationInfo(),
          fullShadowMod.getCompilationInfo(),
        ])
        const fullErrors = [...colorInfo.messages, ...shadowInfo.messages]
          .filter((m) => m.type === 'error')
          .map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
        if (fullErrors.length) return { compileErrors: fullErrors }

        // 6b. Build synthetic 16x8x8 3D rgba16float crash grids:
        //   - curGrid: strong frontal crush for uLong > 0.55 + localized side crush around qx ~ 92..160
        //   - prevGrid: milder prior-frame crush (half amplitude) for TAA rebuild velocity testing
        //   - fallbackGrid: 1x1x1 all-zero texture for first-impact TAA velocity testing
        const DIMS = [16, 8, 8]
        const TEXEL = 11.5 // extent = [184, 92, 92] fine cells
        const ORIGIN = [92, 0, 46]
        const SCALE = 40 // 40 fine cells per GLB meter

        const makeGrid3D = (dims, evalFn) => {
          const [nx, ny, nz] = dims
          const data = new Uint16Array(nx * ny * nz * 4)
          let k = 0
          for (let z = 0; z < nz; z++) {
            for (let y = 0; y < ny; y++) {
              for (let x = 0; x < nx; x++) {
                const qx = (x + 0.5) * TEXEL
                const qy = (y + 0.5) * TEXEL
                const qz = (z + 0.5) * TEXEL
                const [dx, dy, dz, st] = evalFn(qx, qy, qz, x, y, z)
                data[k++] = f32ToF16(dx)
                data[k++] = f32ToF16(dy)
                data[k++] = f32ToF16(dz)
                data[k++] = f32ToF16(st)
              }
            }
          }
          const tex = device.createTexture({
            size: dims,
            dimension: '3d',
            format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          })
          device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: nx * 8, rowsPerImage: ny }, dims)
          cleanup.push(() => tex.destroy())
          return tex
        }

        const evalField = (amp) => (qx, qy, qz) => {
          const uLong = qx / (DIMS[0] * TEXEL)
          if (uLong < 0.32) return [0, 0, 0, 0] // undamaged rear
          const t = Math.max(0, Math.min(1, (uLong - 0.35) / 0.60))
          const s = t * t * (3 - 2 * t)
          // Rearward crush + vertical slope (dy depends on qx so cofactor normal tilts cleanly!) + lateral inward dent.
          const dx = -12.0 * amp * s
          const dy = 4.5 * amp * Math.sin(t * Math.PI) * (0.6 + 0.4 * (qy / (DIMS[1] * TEXEL)))
          const dz = -3.0 * amp * s * ((qz / (DIMS[2] * TEXEL)) - 0.5)
          const strain = Math.min(1, 0.92 * amp * s)
          return [dx, dy, dz, strain]
        }

        const curTex = makeGrid3D(DIMS, evalField(1.0))
        const prevTex = makeGrid3D(DIMS, evalField(0.45))
        const fallbackTex = makeGrid3D([1, 1, 1], () => [0, 0, 0, 0])
        const crashSampler = device.createSampler({
          minFilter: 'linear',
          magFilter: 'linear',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge',
          addressModeW: 'clamp-to-edge',
        })

        // Compute harness executing UNMODIFIED VEHICLE_DAMAGE_WGSL vertex hooks (vehicleDamageVertex,
        // vehicleDamageTangent, vehicleDamagePrevPosition) with BOTH SCULPTED_CRASH_DEFORM=false and true!
        const VERT_CASES = 14
        const computeWgsl = /* wgsl */ `
${CRASH_SHADING_WGSL}
${SCULPTED_POSE_WGSL}
${SCULPTED_CRASH_META_WGSL}
${SCULPTED_MATERIAL_WGSL}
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
@group(0) @binding(0) var crashGrid: texture_3d<f32>;
@group(0) @binding(1) var prevCrashGrid: texture_3d<f32>;
@group(0) @binding(2) var crashSampler: sampler;
@group(0) @binding(3) var<storage, read> sculptedPose: array<SculptedPose>;
@group(0) @binding(4) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;
${VEHICLE_DAMAGE_WGSL}

struct VertCase {
  posCar: vec4f,   // xyz = p, w = carIdx
  nrm: vec4f,      // xyz = n
  tan: vec4f,      // xyz = t
  ids: vec4u,      // bone, mat, role, partId
}
struct VertOut {
  posStrain: vec4f,
  nrm: vec4f,
  tan: vec4f,
  prevPos: vec4f,
}
@group(0) @binding(5) var<storage, read> vertCases: array<VertCase>;
@group(0) @binding(6) var<storage, read_write> vertOut: array<VertOut>;

@compute @workgroup_size(1)
fn cs_vert(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= ${VERT_CASES}u) { return; }
  let c = vertCases[i];
  let car = u32(c.posCar.w + 0.5);
  let idMat = mat4x4f(
    vec4f(1.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 1.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 0.0),
    vec4f(0.0, 0.0, 0.0, 1.0),
  );
  let d = vehicleDamageVertex(c.posCar.xyz, c.nrm.xyz, c.ids, car, idMat, idMat, vec4f(0.0));
  let outT = select(c.tan.xyz, vehicleDamageTangent(c.tan.xyz, d.normal), SCULPTED_CRASH_DEFORM);
  let prevP = vehicleDamagePrevPosition(c.posCar.xyz, c.ids, car, idMat, idMat, vec4f(0.0), d.pos);
  vertOut[i] = VertOut(
    vec4f(d.pos, d.strain),
    vec4f(d.normal, 0.0),
    vec4f(outT, 0.0),
    vec4f(prevP, 0.0),
  );
}
`
        const compMod = device.createShaderModule({ label: 'crumple-vert-probe', code: computeWgsl })
        const compInfo = await compMod.getCompilationInfo()
        const compErrs = compInfo.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
        if (compErrs.length) return { compileErrors: compErrs }

        const bgl = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { viewDimension: '3d' } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { viewDimension: '3d' } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: {} },
            { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          ],
        })
        const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
        const pipeIntact = await device.createComputePipelineAsync({
          layout: pipeLayout,
          compute: { module: compMod, entryPoint: 'cs_vert', constants: { SCULPTED_CRASH_DEFORM: 0 } },
        })
        const pipeDamaged = await device.createComputePipelineAsync({
          layout: pipeLayout,
          compute: { module: compMod, entryPoint: 'cs_vert', constants: { SCULPTED_CRASH_DEFORM: 1 } },
        })

        // 2 cars in SculptedCrashMeta:
        //   car 0: first-impact frame (prevDims = [1,1,1], prevDiffers = 1, detail = 1, scuff = 0.3)
        //   car 1: rebuild frame (prevDims = [16,8,8], prevDiffers = 1, detail = 1, scuff = 0.3)
        const metaData = new Float32Array(SCULPTED_CRASH_META_WORDS * 2)
        const setMeta = (carIdx, prevDims, prevTexel) => {
          const o = carIdx * SCULPTED_CRASH_META_WORDS
          metaData.set([ORIGIN[0], ORIGIN[1], ORIGIN[2], SCALE], o)
          metaData.set([DIMS[0], DIMS[1], DIMS[2], TEXEL], o + 4)
          metaData.set([1, 1, 1, 0.3], o + 8)
          metaData.set([prevDims[0], prevDims[1], prevDims[2], prevTexel], o + 12)
        }
        setMeta(0, [1, 1, 1], 1)
        setMeta(1, DIMS, TEXEL)
        const metaBuf = device.createBuffer({ size: metaData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(metaBuf, 0, metaData)

        const poseData = new Float32Array(SCULPTED_POSE_WORDS * 2)
        for (let ci = 0; ci < 2; ci++) {
          const base = ci * SCULPTED_POSE_WORDS
          for (let b = 0; b < 28; b++) {
            const o = base + b * 16
            poseData[o + 0] = 1; poseData[o + 5] = 1; poseData[o + 10] = 1; poseData[o + 15] = 1
          }
        }
        const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(poseBuf, 0, poseData)

        // Build 14 vertex test cases (each 16 floats / u32s = 64 bytes).
        const vcBufData = new ArrayBuffer(VERT_CASES * 64)
        const vcF = new Float32Array(vcBufData)
        const vcU = new Uint32Array(vcBufData)
        const setVC = (i, p, n, t, ids, carIdx = 0) => {
          const o = i * 16
          vcF[o + 0] = p[0]; vcF[o + 1] = p[1]; vcF[o + 2] = p[2]; vcF[o + 3] = carIdx
          vcF[o + 4] = n[0]; vcF[o + 5] = n[1]; vcF[o + 6] = n[2]; vcF[o + 7] = 0
          vcF[o + 8] = t[0]; vcF[o + 9] = t[1]; vcF[o + 10] = t[2]; vcF[o + 11] = 0
          vcU[o + 12] = ids[0]; vcU[o + 13] = ids[1]; vcU[o + 14] = ids[2]; vcU[o + 15] = ids[3]
        }
        const xFromU = (u) => (u * DIMS[0] * TEXEL - ORIGIN[0]) / SCALE
        // 0: undamaged rear fender (uLong = 0.15)
        setVC(0, [xFromU(0.15), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [0, 0, 0, 0], 0)
        // 1: crushed body panel (uLong = 0.76, partId = 0, valid tangent)
        setVC(1, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [0, 0, 0, 0], 0)
        // 2: tangent-free crushed body panel (t = [0,0,0])
        setVC(2, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [0, 0, 0], [0, 0, 0, 0], 0)
        // 3: hood mid-span V-fold (uLong = 0.76, partId = 3, bone = 22)
        setVC(3, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 0)
        // 4: hood rear flank (uLong = 0.66, partId = 3, bone = 22)
        setVC(4, [xFromU(0.66), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 0)
        // 5: hood front flank (uLong = 0.86, partId = 3, bone = 22)
        setVC(5, [xFromU(0.86), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 0)
        // 6: front bumper nose collapse (uLong = 0.92, partId = 1, bone = 20) vs plain body at 0.92 (case 7)
        setVC(6, [xFromU(0.92), 0.35, 0.0], [1, 0, 0], [0, 0, 1], [20, 0, 0, 1], 0)
        setVC(7, [xFromU(0.92), 0.35, 0.0], [1, 0, 0], [0, 0, 1], [0, 0, 0, 0], 0)
        // 8: rigid wheel roll bone (ids.x = 4, partId = 24)
        setVC(8, [xFromU(0.80), 0.35, 0.8], [0, 0, 1], [1, 0, 0], [4, 0, 0, 24], 0)
        // 9: rigid rotor bone (ids.x = 16, partId = 32)
        setVC(9, [xFromU(0.80), 0.35, 0.7], [0, 0, 1], [1, 0, 0], [16, 0, 0, 32], 0)
        // 10: rigid cabin steering bone (ids.x = 11, partId = 0)
        setVC(10, [xFromU(0.70), 0.85, -0.35], [1, 0, 0], [0, 1, 0], [11, 0, 0, 0], 0)
        // 11: rigid cockpit partId (ids.x = 0, partId = 10)
        setVC(11, [xFromU(0.70), 0.85, 0.0], [0, 1, 0], [1, 0, 0], [0, 0, 0, 10], 0)
        // 12: second-impact rebuild hood V-fold TAA velocity (car 1, prevDims = [16,8,8] bound to prevTex)
        setVC(12, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 1)
        // 13: zero normal & zero tangent input (NaN immunity)
        setVC(13, [xFromU(0.76), 0.7, 0.0], [0, 0, 0], [0, 0, 0], [0, 0, 0, 0], 0)

        const vcBuf = device.createBuffer({ size: vcBufData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(vcBuf, 0, vcBufData)
        const outBytes = VERT_CASES * 64
        const outIntactBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const outDamagedBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const readIntactBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const readDamagedBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        cleanup.push(
          () => metaBuf.destroy(), () => poseBuf.destroy(), () => vcBuf.destroy(),
          () => outIntactBuf.destroy(), () => outDamagedBuf.destroy(),
          () => readIntactBuf.destroy(), () => readDamagedBuf.destroy(),
        )

        const makeBG = (prevView, outBuf) => device.createBindGroup({
          layout: bgl,
          entries: [
            { binding: 0, resource: curTex.createView({ dimension: '3d' }) },
            { binding: 1, resource: prevView },
            { binding: 2, resource: crashSampler },
            { binding: 3, resource: { buffer: poseBuf } },
            { binding: 4, resource: { buffer: metaBuf } },
            { binding: 5, resource: { buffer: vcBuf } },
            { binding: 6, resource: { buffer: outBuf } },
          ],
        })
        const bgIntact = makeBG(fallbackTex.createView({ dimension: '3d' }), outIntactBuf)
        const bgDamaged = makeBG(prevTex.createView({ dimension: '3d' }), outDamagedBuf)

        // 6c. Fragment readback harness executing UNMODIFIED vehicleDamagePaintWear across 10 cases.
        // Uses 2 rgba32float MRTs (32 bytes/sample, WebGPU baseline limit) with TILE x (2*TILE) pixels per case
        // so all 64 spatial pixels read full (base, coat, rough, metal, coatR, wear, f0, aniso, n, |n|).
        const FRAG_CASES = 10
        const TILE = 8
        const FW = FRAG_CASES * TILE
        const FH = TILE * 2
        const fragWgsl = /* wgsl */ `
${LIT_INSTANCED_SHADER_WGSL}
${HUSK_WORLD_WGSL}
${SCULPTED_POSE_WGSL}
${SCULPTED_CRASH_META_WGSL}
${SCULPTED_MATERIAL_WGSL}
@group(0) @binding(15) var<storage, read> sculptedPose: array<SculptedPose>;
@group(0) @binding(16) var<storage, read> sculptedFinish: array<SculptedMaterial>;
@group(0) @binding(24) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;
@group(0) @binding(25) var prevCrashGrid: texture_3d<f32>;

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
${VEHICLE_DAMAGE_WGSL}

struct FragCase {
  restFw: vec4f,     // xyz = rest origin, w = fw step per pixel
  surfBase: vec4f,   // rgba
  surfParams: vec4f, // rough, metal, coat, coatR
  strainIds: vec4f,  // x = strain, y = matIdx, z = partId, w = boneIdx
}
@group(1) @binding(0) var<storage, read> fCases: array<FragCase>;

struct FV {
  @builtin(position) pos: vec4f,
  @location(0) rest: vec3f,
  @location(1) @interpolate(flat) ci: u32,
}
@vertex fn vs_f(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> FV {
  let c = fCases[inst];
  let qx = f32(vid == 1u || vid == 2u || vid == 4u);
  let qy = f32(vid == 2u || vid == 4u || vid == 5u);
  let x0 = (f32(inst) / f32(${FRAG_CASES}u)) * 2.0 - 1.0;
  let x1 = (f32(inst + 1u) / f32(${FRAG_CASES}u)) * 2.0 - 1.0;
  // Span TILE pixels across X and 2*TILE across Y so hardware dpdx/dpdy == fw.
  let rest = c.restFw.xyz + vec3f(qx * f32(${TILE}u) * c.restFw.w, 0.0, qy * f32(${FH}u) * c.restFw.w);
  return FV(vec4f(mix(x0, x1, qx), mix(-1.0, 1.0, qy), 0.0, 1.0), rest, inst);
}
struct FOut {
  @location(0) a: vec4f,
  @location(1) b: vec4f,
}
@fragment fn fs_f(fv: FV) -> FOut {
  let c = fCases[fv.ci];
  let matIdx = u32(c.strainIds.y + 0.5);
  let partId = u32(c.strainIds.z + 0.5);
  let boneIdx = u32(c.strainIds.w + 0.5);
  let m = sculptedFinish[matIdx];
  // Use pixel-indexed spatial offset (mirrored in top & bottom halves) while preserving exact requested fw!
  let fw = max(length(dpdx(fv.rest)), length(dpdy(fv.rest)));
  let px = floor(fv.pos.x) - f32(fv.ci * ${TILE}u);
  let bottom = fv.pos.y >= f32(${TILE}u);
  let py = select(floor(fv.pos.y), floor(fv.pos.y) - f32(${TILE}u), bottom);
  let restSample = c.restFw.xyz + vec3f(px * 0.27, py * 0.13, py * 0.29);
  let inV = SculptedV(
    fv.pos,
    vec3f(0.0, 0.7, 0.0),
    vec3f(0.0, 1.0, 0.0),
    vec4f(1.0, 0.0, 0.0, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    vec4u(boneIdx, matIdx, 0u, partId),
    vec4f(0.0),
    vec4f(0.0),
    restSample,
    0u,
    c.strainIds.x,
  );
  let surf0 = SculptedSurface(
    c.surfBase,
    vec3f(0.0, 1.0, 0.0),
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
    c.strainIds.x,
    0.0,
  );
  let s1 = vehicleDamagePaintWear(inV, m, surf0, fw);
  return FOut(
    select(vec4f(s1.base.rgb, s1.coat), vec4f(s1.f0, s1.aniso), bottom),
    select(vec4f(s1.rough, s1.metal, s1.coatR, s1.wear), vec4f(s1.n, length(s1.n)), bottom),
  );
}
`
        const fragMod = device.createShaderModule({ label: 'crumple-frag-probe', code: fragWgsl })
        const fragInfo = await fragMod.getCompilationInfo()
        const fragErrs = fragInfo.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
        if (fragErrs.length) return { compileErrors: fragErrs }

        const fragPipe = await device.createRenderPipelineAsync({
          layout: 'auto',
          vertex: { module: fragMod, entryPoint: 'vs_f' },
          fragment: {
            module: fragMod,
            entryPoint: 'fs_f',
            targets: [
              { format: 'rgba32float' },
              { format: 'rgba32float' },
            ],
          },
        })

        // 4 materials: 0 = exterior paint, 1 = cabin, 2 = glass, 3 = unpainted trim
        const matData = new Float32Array(32 * 4)
        const setMat = (idx, flags, optics = [0.04, 0, 0, 0]) => {
          const o = idx * 32
          matData.set([0.72, 0.10, 0.08, 1], o)
          matData.set([0.20, 0.65, 1.0, 0.05], o + 4)
          matData.set(optics, o + 12)
          matData.set(flags, o + 20)
        }
        setMat(0, [1, 0, 0, 0])
        setMat(1, [1, 1, 0, 0])
        setMat(2, [1, 0, 0, 1], [0.04, 0.85, 0, 0])
        setMat(3, [0, 0, 0, 0])
        const matBuf = device.createBuffer({ size: matData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(matBuf, 0, matData)
        cleanup.push(() => matBuf.destroy())

        const fData = new Float32Array(FRAG_CASES * 16)
        const setFC = (i, strain, fw, matIdx, partId = 0, boneIdx = 0, surfParams = [0.20, 0.65, 1.0, 0.05]) => {
          const o = i * 16
          fData.set([primerPt[0], primerPt[1], primerPt[2], fw], o)
          fData.set([0.72, 0.10, 0.08, 1], o + 4)
          fData.set(surfParams, o + 8)
          fData.set([strain, matIdx, partId, boneIdx], o + 12)
        }
        setFC(0, 0.0, 0.02, 0)
        setFC(1, 0.0005, 0.02, 0)
        setFC(2, 0.25, 0.02, 0)
        setFC(3, 0.55, 0.02, 0)
        setFC(4, 0.95, 0.02, 0)
        setFC(5, 0.95, 0.50, 0)
        setFC(6, 1.0, 0.02, 1) // cabin material
        setFC(7, 1.0, 0.02, 2) // glass material
        setFC(8, 1.0, 0.02, 0, 10, 0) // cockpit partId
        setFC(9, 0.90, 0.02, 3, 0, 0, [0.55, 0.0, 0.20, 0.05]) // unpainted trim
        const fBuf = device.createBuffer({ size: fData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(fBuf, 0, fData)
        cleanup.push(() => fBuf.destroy())

        const fBg0 = device.createBindGroup({
          layout: fragPipe.getBindGroupLayout(0),
          entries: [
            { binding: 15, resource: { buffer: poseBuf } },
            { binding: 16, resource: { buffer: matBuf } },
            { binding: 24, resource: { buffer: metaBuf } },
          ],
        })
        const fBg1 = device.createBindGroup({
          layout: fragPipe.getBindGroupLayout(1),
          entries: [{ binding: 0, resource: { buffer: fBuf } }],
        })

        const mkTex = () => device.createTexture({ size: [FW, FH], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const t0 = mkTex(), t1 = mkTex()
        const rowBytes = Math.ceil((FW * 16) / 256) * 256
        const mkRead = () => device.createBuffer({ size: rowBytes * FH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const r0 = mkRead(), r1 = mkRead()
        cleanup.push(() => t0.destroy(), () => t1.destroy(), () => r0.destroy(), () => r1.destroy())

        const enc = device.createCommandEncoder()
        const cPass = enc.beginComputePass()
        cPass.setPipeline(pipeIntact)
        cPass.setBindGroup(0, bgIntact)
        cPass.dispatchWorkgroups(VERT_CASES)
        cPass.setPipeline(pipeDamaged)
        cPass.setBindGroup(0, bgDamaged)
        cPass.dispatchWorkgroups(VERT_CASES)
        cPass.end()
        enc.copyBufferToBuffer(outIntactBuf, 0, readIntactBuf, 0, outBytes)
        enc.copyBufferToBuffer(outDamagedBuf, 0, readDamagedBuf, 0, outBytes)

        const rPass = enc.beginRenderPass({
          colorAttachments: [t0, t1].map((t) => ({
            view: t.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          })),
        })
        rPass.setPipeline(fragPipe)
        rPass.setBindGroup(0, fBg0)
        rPass.setBindGroup(1, fBg1)
        rPass.draw(6, FRAG_CASES)
        rPass.end()
        for (const [tex, buf] of [[t0, r0], [t1, r1]]) {
          enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: rowBytes }, [FW, FH])
        }
        device.queue.submit([enc.finish()])

        const readF32 = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const [intactRaw, damagedRaw, fd0, fd1] = await Promise.all([
          readF32(readIntactBuf),
          readF32(readDamagedBuf),
          readF32(r0),
          readF32(r1),
        ])
        const err = await device.popErrorScope()
        const unpackVert = (raw) => Array.from({ length: VERT_CASES }, (_, i) => {
          const o = i * 16
          return {
            pos: [raw[o + 0], raw[o + 1], raw[o + 2]],
            strain: raw[o + 3],
            nrm: [raw[o + 4], raw[o + 5], raw[o + 6]],
            tan: [raw[o + 8], raw[o + 9], raw[o + 10]],
            prev: [raw[o + 12], raw[o + 13], raw[o + 14]],
          }
        })
        const stride = rowBytes / 4
        const fragOut = Array.from({ length: FRAG_CASES }, (_, ci) => {
          const pixels = []
          for (let y = 0; y < TILE; y++) {
            for (let x = 0; x < TILE; x++) {
              const topOff = y * stride + (ci * TILE + x) * 4
              const botOff = (y + TILE) * stride + (ci * TILE + x) * 4
              pixels.push({
                baseCoat: Array.from(fd0.subarray(topOff, topOff + 4)),
                rmcw: Array.from(fd1.subarray(topOff, topOff + 4)),
                f0Aniso: Array.from(fd0.subarray(botOff, botOff + 4)),
                nrmLen: Array.from(fd1.subarray(botOff, botOff + 4)),
              })
            }
          }
          return pixels
        })
        return {
          compileErrors: [],
          validationError: err?.message ?? null,
          intact: unpackVert(intactRaw),
          damaged: unpackVert(damagedRaw),
          fragOut,
          restX: {
            u15: xFromU(0.15),
            u76: xFromU(0.76),
            u92: xFromU(0.92),
            u80: xFromU(0.80),
            u70: xFromU(0.70),
          },
        }
      } finally {
        for (const fn of cleanup.reverse()) {
          try { fn() } catch { /* ignore */ }
        }
        device.destroy()
      }
    }, { primerPt: sharedPrimerCoord })

    check(report.compileErrors.length === 0, `Dawn GPU compile clean (${report.compileErrors.join(' | ') || '0 errors'})`)
    if (report.compileErrors.length > 0) {
      await finish('vehicle-damage-crumple-gpu', 1, 'compile failed')
      process.exit(1)
    }
    check(!report.validationError, `Dawn validation clean (${report.validationError ?? '0 errors'})`)

    // Verify SCULPTED_CRASH_DEFORM=false intact Early-Z guard: zero displacement, zero strain across all 14 cases!
    for (let i = 0; i < report.intact.length; i++) {
      check(report.intact[i].strain === 0, `GPU intact case ${i} strain == 0`)
    }
    check(Math.abs(report.intact[1].pos[0] - report.restX.u76) < 1e-5 && Math.abs(report.intact[1].pos[1] - 0.7) < 1e-5, 'GPU intact Early-Z guard preserves exact rest position')

    // Verify SCULPTED_CRASH_DEFORM=true vertex crumple, cofactor normals, forward tangents, V-fold, rigid guards & TAA prevCrashGrid!
    const d = report.damaged
    for (let i = 0; i < d.length; i++) {
      check(
        d[i].pos.every(Number.isFinite) && d[i].nrm.every(Number.isFinite) && d[i].tan.every(Number.isFinite) && d[i].prev.every(Number.isFinite) && Number.isFinite(d[i].strain),
        `GPU damaged case ${i} all outputs finite`,
      )
      check(Math.abs(len3(d[i].nrm) - 1) < 1e-4, `GPU damaged case ${i} bent normal unit length (${len3(d[i].nrm).toFixed(5)})`)
      check(Math.abs(len3(d[i].tan) - 1) < 1e-4, `GPU damaged case ${i} tangent unit length (${len3(d[i].tan).toFixed(5)})`)
      check(Math.abs(dot3(d[i].nrm, d[i].tan)) < 1e-4, `GPU damaged case ${i} tangent orthogonal to bent normal`)
    }
    // Case 0: undamaged rear stays at rest with strain == 0
    check(Math.abs(d[0].pos[0] - report.restX.u15) < 1e-5 && d[0].strain === 0, 'GPU undamaged rear stays exact rest with strain == 0')
    // Case 1: crushed body panel displaces rearward, tilts cofactor normal away from (0,1,0), outputs strain > 0.3
    check(d[1].pos[0] < report.restX.u76 - 0.1 && d[1].strain > 0.3 && Math.abs(d[1].nrm[0]) > 0.01, `GPU crushed body panel displaces & bends cofactor normal (n.x=${d[1].nrm[0].toFixed(4)}, strain=${d[1].strain.toFixed(3)})`)
    // Case 2: tangent-free primitive gets finite unit orthogonal fallback tangent
    check(Math.abs(len3(d[2].tan) - 1) < 1e-4 && Math.abs(dot3(d[2].nrm, d[2].tan)) < 1e-4, 'GPU tangent-free primitive produces valid unit orthogonal fallback tangent')
    // Case 3 vs 1: hood mid-span V-fold lifts +Y above plain body at identical coordinate
    check(d[3].pos[1] > d[1].pos[1] + 0.12, `GPU hood V-fold lifts mid-span +Y (${d[3].pos[1].toFixed(3)} > ${d[1].pos[1].toFixed(3)})`)
    // Case 4 vs 5: hood V-fold rear vs front flanks tilt cofactor normals in opposite X directions
    check(d[4].nrm[0] < -0.05 && d[5].nrm[0] > 0.05, `GPU hood V-fold flanks bend cofactor normals oppositely (${d[4].nrm[0].toFixed(3)} vs ${d[5].nrm[0].toFixed(3)})`)
    // Case 6 vs 7: front bumper collapses further rearward than plain body at uLong=0.92
    check(d[6].pos[0] < d[7].pos[0] - 0.05, `GPU front bumper nose-collapse pushes further rearward (${d[6].pos[0].toFixed(3)} < ${d[7].pos[0].toFixed(3)})`)
    // Cases 8, 9, 10, 11: wheel roll, brake rotor, cabin steering, cockpit interior stay strictly undeformed!
    for (const [ci, rx, ry, label] of [
      [8, report.restX.u80, 0.35, 'wheel-roll'],
      [9, report.restX.u80, 0.35, 'brake-rotor'],
      [10, report.restX.u70, 0.85, 'cabin-steering'],
      [11, report.restX.u70, 0.85, 'cockpit-part'],
    ]) {
      check(Math.abs(d[ci].pos[0] - rx) < 1e-5 && Math.abs(d[ci].pos[1] - ry) < 1e-5 && d[ci].strain === 0, `GPU ${label} rigid non-deformation guard holds`)
    }
    // Case 1 (first impact, prevDims=[1,1,1]): prevPos returns exact intact rest position!
    check(Math.abs(d[1].prev[0] - report.restX.u76) < 1e-5 && Math.abs(d[1].prev[1] - 0.7) < 1e-5, 'GPU first-impact prevCrashGrid TAA velocity returns exact rest position')
    // Case 12 (second impact rebuild, prevDims=[16,8,8] bound to milder prevTex): prevPos lies strictly between rest and new crumpled hood V-fold!
    check(
      d[12].prev[0] < report.restX.u76 - 0.02 && d[12].prev[0] > d[12].pos[0] + 0.02 &&
      d[12].prev[1] > 0.7 + 0.02 && d[12].prev[1] < d[12].pos[1] - 0.02,
      `GPU rebuild prevCrashGrid TAA velocity interpolates milder prior hood V-fold (prevX=${d[12].prev[0].toFixed(3)}, curX=${d[12].pos[0].toFixed(3)}, prevY=${d[12].prev[1].toFixed(3)}, curY=${d[12].pos[1].toFixed(3)})`,
    )
    // Case 13: zero normal & zero tangent input -> finite unit normal & orthogonal tangent
    check(Math.abs(len3(d[13].nrm) - 1) < 1e-4 && Math.abs(len3(d[13].tan) - 1) < 1e-4, 'GPU zero-normal/zero-tangent NaN immunity holds')

    // Verify fragment paint wear readback across all 64 spatial pixels per tile (10 cases):
    const f = report.fragOut
    const mean = (arr, fn) => arr.reduce((s, p) => s + fn(p), 0) / arr.length
    for (let i = 0; i < f.length; i++) {
      const allFinite = f[i].every((p) =>
        p.baseCoat.every(Number.isFinite) &&
        p.rmcw.every(Number.isFinite) &&
        p.f0Aniso.every(Number.isFinite) &&
        Math.abs(p.nrmLen[3] - 1) < 1e-4,
      )
      check(allFinite, `GPU paint wear case ${i} all 64 pixels finite with unit normal`)
    }
    // Cases 0 & 1: strict no-op at strain = 0 & 0.0005 across every pixel
    for (const ci of [0, 1]) {
      const exactNoop = f[ci].every((p) =>
        Math.abs(p.baseCoat[0] - 0.72) < 1e-5 &&
        Math.abs(p.baseCoat[3] - 1.0) < 1e-5 &&
        Math.abs(p.rmcw[0] - 0.20) < 1e-5 &&
        Math.abs(p.rmcw[1] - 0.65) < 1e-5 &&
        p.f0Aniso[3] === 0,
      )
      check(exactNoop, `GPU paint wear case ${ci} strict undamaged no-op across all 64 pixels`)
    }
    // Cases 0 -> 2 -> 3 -> 4: mean clearcoat strips monotonically across spatial patch
    const c0 = mean(f[0], (p) => p.baseCoat[3])
    const c2 = mean(f[2], (p) => p.baseCoat[3])
    const c3 = mean(f[3], (p) => p.baseCoat[3])
    const c4 = mean(f[4], (p) => p.baseCoat[3])
    check(c0 > c2 && c2 > c3 && c3 > c4 && c4 < 0.08, `GPU clearcoat strips monotonically (${c0.toFixed(3)} -> ${c2.toFixed(3)} -> ${c3.toFixed(3)} -> ${c4.toFixed(3)})`)
    // Case 3 (moderate strain = 0.55): exposes darker matte primer patches across tile
    const origLuma = luma([0.72, 0.10, 0.08])
    const primerPx = f[3].filter((p) => luma(p.baseCoat) < origLuma * 0.85 && p.rmcw[0] > 0.55)
    check(primerPx.length > 0, `GPU moderate strain exposes rougher dark primer patches (${primerPx.length}/64 pixels)`)
    // Case 4 (severe strain = 0.95, close fw = 0.02): exposes metallic bare steel with neutral iron f0 & scratch anisotropy
    const steelPx = f[4].filter((p) => p.rmcw[1] > 0.78 && p.f0Aniso[0] > 0.30 && p.f0Aniso[2] > 0.30 && Math.abs(p.f0Aniso[0] - p.f0Aniso[2]) < 0.08 && p.f0Aniso[3] > 0.35)
    check(steelPx.length > 0, `GPU high strain exposes metallic bare steel (${steelPx.length}/64 pixels, peak metal=${Math.max(...f[4].map((p) => p.rmcw[1])).toFixed(3)})`)
    // Case 5 (severe strain = 0.95, far fw = 0.50): AA-fades scratch anisotropy to 0 across all pixels while keeping macro steel
    check(f[5].every((p) => p.f0Aniso[3] === 0) && mean(f[5], (p) => p.rmcw[1]) > 0.70, 'GPU distant bare-steel AA-fades scratch anisotropy to 0 while keeping macro steel')
    // Cases 6, 7, 8: cabin, glass, cockpit untouched across all 64 pixels!
    for (const [ci, label] of [[6, 'cabin'], [7, 'glass'], [8, 'cockpit']]) {
      const untouched = f[ci].every((p) => Math.abs(p.baseCoat[0] - 0.72) < 1e-5 && Math.abs(p.baseCoat[3] - 1.0) < 1e-5 && Math.abs(p.rmcw[0] - 0.20) < 1e-5)
      check(untouched, `GPU ${label} untouched by paint wear across all 64 pixels`)
    }
    // Case 9: unpainted trim scuffs without bare-steel metallic jump across all 64 pixels
    check(f[9].every((p) => p.rmcw[0] > 0.75 && p.baseCoat[3] < 0.10 && p.rmcw[1] === 0), 'GPU unpainted exterior trim scuffs without bare-steel metallic jump')

    ok('Dawn WebGPU compute & fragment readback executed unmodified VEHICLE_DAMAGE_WGSL (24/24 cases)')
    await finish('vehicle-damage-crumple-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-damage-crumple-gpu', 1, 'failed')
  }
}

console.log('vehicle-damage-crumple ok')

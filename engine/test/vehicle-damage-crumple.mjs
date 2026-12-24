// Automated verification for Wave 1.3b vehicle-agnostic vertex crumple, cofactor normals,
// forward-gradient tangents, frontal-push-gated hood V-fold & cohesive nose-collapse weighting,
// previous-frame TAA velocity, and metallic-clearcoat paint wear (#2180).
//
// Default CPU mode (`node engine/test/vehicle-damage-crumple.mjs`, < 1 s):
//   1. Verifies deterministic WGSL composition, intact Early-Z zero-cost guard (`SCULPTED_CRASH_DEFORM == false`),
//      COLOR-only `vehicleDamagePrevPosition` suppression of composer fallback (0 in SHADOW) & clean
//      `damagePrevVertex` override replacement, `vehicleDamageTangent` + un-deformed `restPoint` wiring
//      in `vs_sculpted`, Dawn uniform-CF probe anchors, single-exit hygiene, zero reserved-word misuse,
//      zero backticks, zero `discard`, vehicle-agnostic hygiene, and 0 `pipeline-registry-lint` violations.
//   2. Verifies rigid wheel/rotor/cockpit non-deformation guards across all 28 bones and 36 partIds.
//   3. Verifies finite-difference cofactor normals (`carCrashBend` parity + `front_facing` flip on inverted
//      Jacobians), forward tangent `J * t` re-orthogonalization, and pole-safe fallback on tangent-free meshes.
//   4. Verifies frontal-push-gated vehicle-agnostic hood V-fold & cohesive front bumper/grille/lamp nose-collapse
//      weighting (strictly zero on undamaged, roof, side, and rear impacts even at mid-hood `uLong = 0.76`).
//   5. Verifies metallic-clearcoat paint wear in `in.rest * 0.12` space: strict undamaged no-op (`strain <= 0.001`),
//      cabin/glass/wheel exclusions, clearcoat stripping, primer darkening, bare-steel exposure, and half-pixel
//      jitter stability at `fw = 0.50`.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-damage-crumple.mjs --gpu`):
//   Compiles `SCULPTED_CAR_COLOR_WGSL` & `SCULPTED_CAR_SHADOW_WGSL` on Dawn, executes real WebGPU compute +
//   fragment readbacks of unmodified `VEHICLE_DAMAGE_WGSL` (including non-frontal hood zero, groove normal tilt,
//   and half-pixel jitter stability), AND executes a real composed `vs_sculpted` + `fs_sculpted_vel` render pass
//   reading back the `rg16float` TAA velocity attachment on steady vs impact frames.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { SCULPTED_BONE, SCULPTED_PART_ID, SCULPTED_VERTEX_STRIDE } from '../page/sculpted-car-decode.ts'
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
  const isFrontNose = partId === 1 || partId === 12 || boneIdx === 20 || boneIdx === 24
  if (isHood || isFrontNose) {
    const strain = clamp(gridVal[3], 0, 1)
    const uLong = clamp(q[0] / Math.max(extent[0], 1e-4), 0, 1)
    const uHeight = clamp(q[1] / Math.max(extent[1], 1e-4), 0, 1)
    const uLat = Math.abs(q[2] / Math.max(extent[2], 1e-4) - 0.5) * 2
    const frontalPush = clamp(-gridVal[0] / Math.max(extent[0] * 0.08, 1), 0, 1)
    const pushGate = smoothstep(0.03, 0.25, frontalPush)
    const frontGate = smoothstep(0.45, 0.58, uLong) * pushGate
    const frontDrive = clamp(frontalPush * 0.70 + strain * 0.35, 0, 1) * frontGate
    const latProfile = 1 - 0.28 * uLat * uLat
    if (isHood && frontDrive > 1e-5) {
      const hoodSpan = clamp((uLong - 0.56) / 0.40, 0, 1)
      const tent = Math.sin(hoodSpan * 3.14159265)
      const tent2 = tent * tent
      const vFoldRidge = tent2 * (0.65 + 0.35 * tent2)
      disp[1] += extent[1] * 0.12 * vFoldRidge * latProfile * frontDrive
    }
    if (isFrontNose && frontDrive > 1e-5) {
      const noseSpan = smoothstep(0.72, 0.96, uLong)
      disp[0] -= extent[0] * 0.018 * noseSpan * latProfile * frontDrive
      disp[1] += extent[1] * 0.025 * (smoothstep(0.28, 0.62, uHeight) - 0.35) * noseSpan * frontDrive
    }
  }
  return disp
}

const tri = (x) => Math.abs(fract(x) * 2 - 1)
function plates(a, b) {
  const t0 = tri(a * 0.071 + b * 0.031), t1 = tri(b * 0.093 - a * 0.038 + 0.30 * t0), t2 = tri(a * 0.128 + b * 0.083 + 0.41)
  return t0 * 0.45 + t1 * 0.34 + t2 * 0.21
}
/** `vehicleDamageFacets`: what the plates add to the grid's push. */
function facets(q, g, extent) {
  const [x, y, z] = [Math.abs(g[0]), Math.abs(g[1]), Math.abs(g[2])]
  if (x + y + z <= 1e-4) return [0, 0, 0]
  const face = plates(q[1], q[2]), top = plates(q[0], q[2]), flank = plates(q[0], q[1])
  const lateral = clamp(q[2] / Math.max(extent[2], 1e-4) * 2 - 1, -1, 1)
  return [-g[0] * 0.42 * face, -g[1] * 0.42 * top - (x + z) * 0.30 * top, -g[2] * 0.42 * flank - x * 0.22 * flank * lateral]
}
/** `vehicleDamageScrape`. */
function scrape(q, g) {
  const fold = smoothstep(0.62, 0.86, Math.max(plates(q[1], q[2]), plates(q[0], q[2])))
  return smoothstep(1.2, 5.0, Math.hypot(g[0], g[1], g[2])) * (0.20 + 0.45 * fold)
}
/** The whole displacement a vertex takes: the fold of its panel and the plates. */
function crumpled(q, gridVal, partId, boneIdx, extent) {
  const f = facets(q, gridVal, extent)
  return withPanelFold(q, gridVal, partId, boneIdx, extent).map((v, a) => v + f[a])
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

/** `displace` is what a vertex takes from the grid; the analytic cases below pass the bare grid to check the normals alone. */
function evalCofactorAndTangent(p, n, t, partId, boneIdx, origin, scale, extent, texel, sampleFn, displace = crumpled) {
  const nLen2 = dot3(n, n)
  const nUnit = nLen2 > 1e-8 ? [n[0] / Math.sqrt(nLen2), n[1] / Math.sqrt(nLen2), n[2] / Math.sqrt(nLen2)] : [0, 1, 0]
  if (isRigid(boneIdx, partId)) {
    return { pos: [...p], normal: nUnit, tangent: evalTangent(t, nUnit, null), strain: 0, det: 1 }
  }
  const q = [origin[0] + p[0] * scale, origin[1] + p[1] * scale, origin[2] + p[2] * scale]
  const dispAt = (pt) => displace(pt, sampleFn(pt), partId, boneIdx, extent)
  const here = sampleFn(q)
  const dispFine = displace(q, here, partId, boneIdx, extent)
  const outPos = [p[0] + dispFine[0] / scale, p[1] + dispFine[1] / scale, p[2] + dispFine[2] / scale]
  const strain = clamp(Math.max(here[3], scrape(q, here)), 0, 1)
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
  const rawN = [
    c0[0] * nUnit[0] + c1[0] * nUnit[1] + c2[0] * nUnit[2],
    c0[1] * nUnit[0] + c1[1] * nUnit[1] + c2[1] * nUnit[2],
    c0[2] * nUnit[0] + c1[2] * nUnit[1] + c2[2] * nUnit[2],
  ]
  const rawLen2 = dot3(rawN, rawN)
  const bentN = rawLen2 > 1e-8 ? [rawN[0] / Math.sqrt(rawLen2), rawN[1] / Math.sqrt(rawLen2), rawN[2] / Math.sqrt(rawLen2)] : nUnit
  return { pos: outPos, normal: bentN, tangent: evalTangent(t, bentN, [fx, fy, fz]), strain, det }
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
  const fSafe = Math.max(fw, 0)
  const wearP = [rest[0] * 0.12, rest[1] * 0.12, rest[2] * 0.12]
  const scratchAA = 1 - smoothstep(0.18, 0.55, fSafe)
  const grainAA = 1 - smoothstep(0.25, 0.85, fSafe)
  if (isPaint) {
    const dp = deformPaintSeen(out.base, scuffLevel, creaseLevel, wearP, detail)
    const meanRubbed = smoothstep(0.10, 0.46, scuffLevel) * 0.464 * detail
    const meanFold = smoothstep(0.32, 0.84, creaseLevel) * detail
    const meanCrazed = smoothstep(0.10, 0.65, scuffLevel) * (0.50 + 0.50 * creaseLevel)
    const meanPrimer = out.base.map((c, i) => mix([0.14, 0.13, 0.12][i], c, 0.14))
    const meanAlbedo = out.base.map((c, i) => mix(c, meanPrimer[i], meanRubbed))
    const meanRoughBoost = Math.min(0.92, scuffLevel * 0.02 + meanCrazed * 0.54 + meanRubbed * 0.62)
    const meanCoatKeep = (1 - meanCrazed * 0.88) * (1 - meanRubbed * 0.98) * (1 - meanFold * 0.55)
    const dpAlbedo = meanAlbedo.map((c, i) => mix(c, dp.albedo[i], grainAA))
    const dpRoughBoost = mix(meanRoughBoost, dp.roughBoost, grainAA)
    const coatKeep = clamp(mix(meanCoatKeep, dp.clearcoatKeep, grainAA), 0, 1)
    const coatLoss = 1 - coatKeep
    const grain = mix(0.5, deformNoise([wearP[0] * 2.8, wearP[1] * 5.3, wearP[2] * 2.2]), grainAA)
    const flake = mix(0.5, deformNoise([wearP[0] * 1.1 + 9.4, wearP[1] * 1.9 + 2.5, wearP[2] * 1.1 + 0.3]), grainAA)
    const scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35)
    const rubbed = smoothstep(0.10, 0.46, scuffLevel) * scar * detail
    const foldCrease = smoothstep(0.32, 0.84, creaseLevel) * detail
    const streakRaw = deformNoise([wearP[0] * 7.5 + 2.1, wearP[1] * 1.8 + 0.4, wearP[2] * 7.5 + 5.8])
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
    out.base = dpAlbedo.map((c, i) => Math.max(mix(c, bareSteelRgb[i], steelBlend), 0))
    out.coat = clamp(out.coat * coatKeep, 0, 1)
    out.coatR = clamp(out.coatR + coatLoss * 0.42, 0.045, 1)
    const crazedRough = clamp(out.rough + dpRoughBoost * 0.88, 0.045, 0.96)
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
  // Minor 5: explicit damagePrevVertex override works standalone without duplicating fn vehicleDamagePrevPosition!
  const customPrev = composeSculptedCarShaders({
    damagePrevVertex: 'fn vehicleDamagePrevPosition(p: vec3f, ids: vec4u, car: u32, bodyPose: mat4x4f, bonePose: mat4x4f, tireDamage: vec4f, currentPos: vec3f) -> vec3f { return p; }',
  })
  assert.equal(
    (customPrev.color.match(/fn\s+vehicleDamagePrevPosition\s*\(/g) ?? []).length,
    1,
    'damagePrevVertex override alone replaces default vehicleDamagePrevPosition cleanly',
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
  assert.ok(fragTail.includes('var outMod = VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);'), 'preserves Dawn probe anchor in vehicleDamageGlassCrack')

  // Single-exit check on all helper/hook functions (except specialization-time !SCULPTED_CRASH_DEFORM early exit in vehicleDamageVertex).
  for (const fn of ['vehicleDamageIsRigid', 'vehicleDamageWithPanelFold', 'vehicleCrashSample', 'vehicleCrashDispAt', 'vehicleDamageTangent', 'vehicleDamagePrevPosition', 'vehicleDamagePaintWear']) {
    const body = extractFnBody(VEHICLE_DAMAGE_WGSL, fn)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fn} must remain single-exit (found ${returns.length} returns)`)
  }
  assert.equal((vertBody.match(/\breturn\b/g) ?? []).length, 2, 'vehicleDamageVertex has only specialization-time Early-Z return + single main return')

  // Pin key math expressions directly in WGSL (matching M1–M4 fixes & VEHICLE_DAMAGE_SPEC).
  assert.ok(vertBody.includes('let cof = mat3x3f(cross(fy, fz), cross(fz, fx), cross(fx, fy));'), 'cofactor normal matches carCrashBend without double-flip detSign (M4)')
  assert.equal(vertBody.includes('detSign'), false, 'must not apply detSign double-flip over sculptedNormal front_facing')
  const foldBody = extractFnBody(VEHICLE_DAMAGE_VERTEX_WGSL, 'vehicleDamageWithPanelFold')
  assert.ok(foldBody.includes('let pushGate = smoothstep(0.03, 0.25, frontalPush);'), 'hood V-fold & nose-collapse strictly gated on frontalPush (M3)')
  assert.ok(foldBody.includes(`disp.x -= extent.x * ${VEHICLE_DAMAGE_SPEC.noseCollapseFrac}`), 'nose-collapse fraction pinned to spec (M4/Minor 1)')
  assert.ok(foldBody.includes('partId == 12u'), 'front lamps deform cohesively with front bumper/grille (Minor 1)')
  assert.ok(extractFnBody(VEHICLE_DAMAGE_VERTEX_WGSL, 'vehicleDamageTangent').includes('vehicleDeformJacX * t.x + vehicleDeformJacY * t.y + vehicleDeformJacZ * t.z'), 'forward Jacobian J * t tangent transform pinned')
  assert.ok(extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamagePrevPosition').includes('textureSampleLevel(prevCrashGrid, crashSampler, uvw, 0.0)'), 'prevCrashGrid TAA velocity sampling pinned')
  const paintBody = extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamagePaintWear')
  assert.ok(paintBody.includes(`let wearP = in.rest * ${VEHICLE_DAMAGE_SPEC.wearRestScale};`), 'paint wear scales in.rest by 0.12 matching oracle-glb.ts:706 (M1)')
  assert.ok(paintBody.includes('deformPaintSeen(outSurf.base.rgb, scuffLevel, creaseLevel, wearP, detail)'), 'reuses CRASH_SHADING_WGSL deformPaintSeen in wearP space (M1)')
  assert.ok(paintBody.includes('let grainAA = 1.0 - smoothstep(0.25, 0.85, fSafe);'), 'mid-frequency grain/flake AA fade pinned (M1)')
  assert.ok(paintBody.includes('if (strain > 0.001 && isExteriorBody)'), 'strict strain <= 0.001 no-op pinned')
  assert.ok(paintBody.includes('outSurf.f0 = mix(vec3f(outSurf.spec), outSurf.base.rgb, outSurf.metal);'), 'bare-steel f0 recomputation pinned')
  const vsBody = extractFnBody(SCULPTED_CAR_COLOR_WGSL, 'vs_sculpted')
  assert.ok(vsBody.includes('restT = vehicleDamageTangent(t.xyz, restN);'), 'vs_sculpted wires deformed tangent into SculptedV')
  assert.ok(vsBody.includes('var restPoint = p;') && vsBody.includes('restPoint * modelParams.scale.x,'), 'vs_sculpted locks SculptedV.rest to un-deformed restPoint (M2)')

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
  ok('WGSL composition, Early-Z guard, M1–M4 pins, Dawn anchors, single-exit, reserved-word & vehicle-agnostic hygiene')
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
  assert.equal(VEHICLE_DAMAGE_SPEC.frontLampsPartId, SCULPTED_PART_ID.LAMPS_FRONT)
  assert.equal(VEHICLE_DAMAGE_SPEC.cockpitPartId, SCULPTED_PART_ID.COCKPIT)
  ok('rigid wheel (3..10, 16..19, partId 24..35) & cockpit/cabin (11..15, partId 10) non-deformation guards')
}

// ── 3. Cofactor normals, front_facing parity, forward tangent J * t & fallback ──
{
  const origin = [92, 0, 42]
  const scale = 40
  const extent = [184, 56, 84]
  const texel = 4

  // Linear shear + crush deformation: u(q) = (-0.25 * qx, +0.30 * qx, +0.10 * qy)
  const linearField = (q) => [-0.25 * (q[0] - 92), 0.30 * (q[0] - 92), 0.10 * (q[1] - 28), 0.65]
  const res = evalCofactorAndTangent([0.2, 0.7, 0.0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.BODY, SCULPTED_BONE.BODY, origin, scale, extent, texel, linearField, withPanelFold)
  const expectedN = norm3([-0.30, 0.75, 0])
  const expectedT = norm3([0.75, 0.30, 0])
  assert.ok(res.det > 0, 'smooth crush stays orientation-preserving (det > 0)')
  assert.ok(Math.abs(len3(res.normal) - 1) < 1e-6, 'cofactor normal is unit length')
  assert.ok(Math.abs(len3(res.tangent) - 1) < 1e-6, 'forward Jacobian tangent is unit length')
  assert.ok(Math.abs(dot3(res.normal, res.tangent)) < 1e-6, 'bent normal and forward tangent are orthogonal')
  for (let a = 0; a < 3; a++) {
    assert.ok(Math.abs(res.normal[a] - expectedN[a]) < 1e-5, `cofactor normal axis ${a} matches analytical`)
    assert.ok(Math.abs(res.tangent[a] - expectedT[a]) < 1e-5, `forward tangent axis ${a} matches analytical J*t`)
  }

  // M4: Inverted Jacobian fold-over (det < 0): triangle winding flips (`front_facing == false`), so
  // cofactor normal matches carCrashBend (flips with det < 0) and sculptedNormal's `n *= select(-1, 1, front)`
  // restores the outward +Y shaded normal without double-flipping!
  const invertedField = (q) => [-2.2 * (q[0] - 92), 0, 0, 0.9]
  const invRes = evalCofactorAndTangent([0.1, 0.7, 0.0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.BODY, SCULPTED_BONE.BODY, origin, scale, extent, texel, invertedField, withPanelFold)
  assert.ok(invRes.det < 0, 'inverted test field has det < 0')
  assert.ok(invRes.normal.every(Number.isFinite) && invRes.tangent.every(Number.isFinite), 'inverted Jacobian produces finite vectors')
  const frontFacingSign = invRes.det < 0 ? -1 : 1
  const shadedNormalY = invRes.normal[1] * frontFacingSign
  assert.ok(shadedNormalY > 0.99, `cofactor normal + sculptedNormal front_facing flip lights outward (+Y), got ${shadedNormalY}`)

  // Tangent-free primitives (t = [0,0,0]) and degenerate collinear tangents across poles & diagonals:
  const testNormals = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    norm3([1, 1, 1]), norm3([-0.95, 0.22, -0.22]), [0, 0, 0],
  ]
  for (const n of testNormals) {
    const outZeroT = evalTangent([0, 0, 0], n, null)
    const nU = norm3(n)
    assert.ok(outZeroT.every(Number.isFinite) && Math.abs(len3(outZeroT) - 1) < 1e-6 && Math.abs(dot3(outZeroT, nU)) < 1e-6, `tangent-free fallback valid for n=${n}`)
    const outCollinear = evalTangent(nU, nU, null)
    assert.ok(outCollinear.every(Number.isFinite) && Math.abs(len3(outCollinear) - 1) < 1e-6 && Math.abs(dot3(outCollinear, nU)) < 1e-6, 'collinear tangent recovers orthogonal unit fallback')
  }
  ok('cofactor normals, front_facing parity on inverted Jacobian, forward J*t tangents & pole-safe fallback')
}

// ── 4. Frontal-push-gated hood V-fold & cohesive nose-collapse weighting ─────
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
    const noseBumper = [ex * 0.93, ey * 0.25, ez * 0.5]

    // Undamaged -> exact zero extra displacement.
    const zeroVal = [0, 0, 0, 0]
    assert.deepEqual(withPanelFold(midHood, zeroVal, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent), [0, 0, 0])
    assert.deepEqual(withPanelFold(noseBumper, zeroVal, SCULPTED_PART_ID.FRONT_BUMPER, SCULPTED_BONE.PANEL_FRONT_BUMPER, car.extent), [0, 0, 0])

    // M3: Roof hit, side hit, and rear-end hit AT mid-hood uLong = 0.76 MUST add ZERO hood V-fold or nose collapse!
    for (const [label, nonFrontal] of [
      ['roof', [0, -5, 0, 0.85]],
      ['side', [0, 0, 6, 0.85]],
      ['rear', [6, 0, 0, 0.85]],
    ]) {
      assert.deepEqual(
        withPanelFold(midHood, nonFrontal, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent),
        nonFrontal.slice(0, 3),
        `${car.name}: ${label} hit at uLong=0.76 must trigger 0 hood V-fold`,
      )
      assert.deepEqual(
        withPanelFold(noseBumper, nonFrontal, SCULPTED_PART_ID.FRONT_BUMPER, SCULPTED_BONE.PANEL_FRONT_BUMPER, car.extent),
        nonFrontal.slice(0, 3),
        `${car.name}: ${label} hit at nose must trigger 0 nose collapse`,
      )
    }

    // Frontal crash -> hood mid-span lifts upward (+Y), peaks at mid-span centerline, tapers to 0 at cowl & tip.
    const frontHit = [-10, 0, 0, 0.85]
    const dMid = withPanelFold(midHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    const dEdge = withPanelFold(edgeHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    const dCowl = withPanelFold(cowlHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    const dTip = withPanelFold(tipHood, frontHit, SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, car.extent)
    assert.ok(dMid[1] > ey * 0.08, `${car.name}: hood mid-span V-fold lifts +Y (${dMid[1]})`)
    assert.ok(dMid[1] > dEdge[1] && dEdge[1] > 0, `${car.name}: hood V-fold peaks at centerline vs outer edge`)
    assert.ok(Math.abs(dCowl[1]) < 1e-6 && Math.abs(dTip[1]) < 1e-6, `${car.name}: hood V-fold tapers cleanly to 0 at cowl & nose tip`)

    // Front bumper & front lamps collapse cohesively rearward (-X) without bumper/lamp separation (Minor 1).
    const dNose = withPanelFold(noseBumper, frontHit, SCULPTED_PART_ID.FRONT_BUMPER, SCULPTED_BONE.PANEL_FRONT_BUMPER, car.extent)
    const dLamp = withPanelFold(noseBumper, frontHit, SCULPTED_PART_ID.LAMPS_FRONT, SCULPTED_BONE.BODY, car.extent)
    assert.ok(dNose[0] < frontHit[0] - ex * 0.01, `${car.name}: front bumper nose-collapse pushes rearward`)
    assert.deepEqual(dLamp, dNose, `${car.name}: front lamps deform cohesively with front bumper`)
  }

  // Verify cofactor normal slopes tilt opposite ways on front vs rear flanks of the hood V-fold ridge,
  // and nose-collapse stays safely invertible (det > 0) under a heavy 0.8x core compression ramp!
  const extent = [184, 56, 84]
  const origin = [92, 0, 42]
  const scale = 40
  const uniformFrontHit = () => [-10, 0, 0, 0.85]
  const rearFlank = evalCofactorAndTangent([(184 * 0.68 - 92) / 40, 0.8, 0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, origin, scale, extent, 4, uniformFrontHit)
  const frontFlank = evalCofactorAndTangent([(184 * 0.84 - 92) / 40, 0.8, 0], [0, 1, 0], [1, 0, 0], SCULPTED_PART_ID.HOOD, SCULPTED_BONE.PANEL_HOOD, origin, scale, extent, 4, uniformFrontHit)
  assert.ok(rearFlank.normal[0] < -0.05 && frontFlank.normal[0] > 0.05, `hood V-fold flanks bend cofactor normals oppositely`)
  const heavyNoseRamp = (q) => [-Math.max(0, (q[0] - 130) * 0.78), 0, 0, 0.9]
  const noseRes = evalCofactorAndTangent([(184 * 0.84 - 92) / 40, 0.4, 0], [1, 0, 0], [0, 0, 1], SCULPTED_PART_ID.FRONT_BUMPER, SCULPTED_BONE.PANEL_FRONT_BUMPER, origin, scale, extent, 4, heavyNoseRamp)
  assert.ok(noseRes.det > 0.05, `nose-collapse stays safely invertible under heavy compression (det=${noseRes.det.toFixed(3)})`)
  ok('frontal-push-gated hood V-fold, non-frontal zero, cohesive bumper/lamp nose-collapse & invertibility')
}

// ── 5. Metallic-clearcoat paint wear monotonicity, undamaged no-op & M1 jitter stability ──
const sharedPrimerCoord = (() => {
  for (let i = 0; i < 800; i++) {
    const pt = [4 + i * 1.1, 6 + (i % 7) * 0.9, 2.5 + (i % 11) * 0.8]
    const wp = [pt[0] * 0.12, pt[1] * 0.12, pt[2] * 0.12]
    const grain = deformNoise([wp[0] * 2.8, wp[1] * 5.3, wp[2] * 2.2])
    const flake = deformNoise([wp[0] * 1.1 + 9.4, wp[1] * 1.9 + 2.5, wp[2] * 1.1 + 0.3])
    const streak = deformNoise([wp[0] * 7.5 + 2.1, wp[1] * 1.8 + 0.4, wp[2] * 7.5 + 5.8])
    const scar = smoothstep(0.30, 0.72, flake * 0.65 + grain * 0.35)
    if (scar > 0.75 && grain < 0.42 && streak < 0.45) return pt
  }
  return [12.0, 6.0, 3.0]
})()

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
  for (const s of [0, 0.0005, 0.001]) {
    assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: s, rest: sharedPrimerCoord, fw: 0.02 }), baseSurf, `strict no-op at strain=${s}`)
  }
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: sharedPrimerCoord, fw: 0.02, isCabin: true }), baseSurf)
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: sharedPrimerCoord, fw: 0.02, isGlass: true }), baseSurf)
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: sharedPrimerCoord, fw: 0.02, partId: SCULPTED_PART_ID.COCKPIT }), baseSurf)
  assert.deepEqual(evalPaintWear({ surf: baseSurf, strain: 1.0, rest: sharedPrimerCoord, fw: 0.02, boneIdx: SCULPTED_BONE.WHEEL_FL_ROLL }), baseSurf)

  const w0 = evalPaintWear({ surf: baseSurf, strain: 0.0, rest: sharedPrimerCoord, fw: 0.02 })
  const wLow = evalPaintWear({ surf: baseSurf, strain: 0.25, rest: sharedPrimerCoord, fw: 0.02 })
  const wMid = evalPaintWear({ surf: baseSurf, strain: 0.55, rest: sharedPrimerCoord, fw: 0.02 })
  const wHigh = evalPaintWear({ surf: baseSurf, strain: 0.95, rest: sharedPrimerCoord, fw: 0.02 })
  const wHighFar = evalPaintWear({ surf: baseSurf, strain: 0.95, rest: sharedPrimerCoord, fw: 0.60 })

  assert.ok(w0.coat > wLow.coat && wLow.coat > wMid.coat && wMid.coat >= wHigh.coat && wHigh.coat < 0.08, 'clearcoat strips monotonically')
  assert.ok(w0.coatR < wLow.coatR && wLow.coatR < wMid.coatR && wMid.coatR <= wHigh.coatR, 'clearcoat roughness increases monotonically')
  assert.ok(wMid.rough > w0.rough + 0.3 && luma(wMid.base) < luma(w0.base), 'moderate strain exposes darker matte primer')
  assert.ok(wHigh.metal > 0.72 && wHigh.metal > wMid.metal, 'high strain exposes metallic bare steel')
  assert.ok(wHigh.f0[0] > 0.25 && wHigh.f0[2] > 0.25 && Math.abs(wHigh.f0[0] - wHigh.f0[2]) < 0.08, 'bare steel recomputes neutral metallic iron f0')
  assert.ok(wHigh.aniso > 0.25 && wHighFar.aniso === 0, 'scratch anisotropy active up close and AA-faded at distance')

  // M1: Half-pixel jitter stability test at strain = 0.40 and fw = 0.50 (average metalness & luma delta < 0.015).
  let sumMetalDelta = 0
  let sumLumaDelta = 0
  const N = 64
  for (let i = 0; i < N; i++) {
    const baseP = [10 + (i % 8) * 1.7, 5 + Math.floor(i / 8) * 1.3, 3.2 + (i % 5) * 1.1]
    const shiftP = [baseP[0] + 0.25, baseP[1], baseP[2] + 0.25] // half-pixel shift at fw = 0.50
    const a = evalPaintWear({ surf: baseSurf, strain: 0.40, rest: baseP, fw: 0.50 })
    const b = evalPaintWear({ surf: baseSurf, strain: 0.40, rest: shiftP, fw: 0.50 })
    sumMetalDelta += Math.abs(a.metal - b.metal)
    sumLumaDelta += Math.abs(luma(a.base) - luma(b.base))
  }
  const avgMetalDelta = sumMetalDelta / N
  const avgLumaDelta = sumLumaDelta / N
  assert.ok(avgMetalDelta < 0.015 && avgLumaDelta < 0.015, `half-pixel jitter at fw=0.50 must stay stable (avgMetalDelta=${avgMetalDelta.toFixed(4)}, avgLumaDelta=${avgLumaDelta.toFixed(4)})`)

  // Unpainted trim scuffs without turning metallic.
  const trimSurf = { ...baseSurf, metal: 0.0, coat: 0.2, rough: 0.55, f0: [0.04, 0.04, 0.04] }
  const wTrim = evalPaintWear({ surf: trimSurf, strain: 0.9, rest: sharedPrimerCoord, fw: 0.02, isPaint: false })
  assert.ok(wTrim.rough > trimSurf.rough + 0.2 && wTrim.coat < trimSurf.coat && wTrim.metal === 0, 'unpainted trim scuffs without bare-steel jump')
  ok(`metallic-clearcoat paint wear monotonicity & M1 half-pixel jitter stability (avgMetalDelta=${avgMetalDelta.toFixed(4)})`)
}

// ── 6. Optional `--gpu` real Dawn WebGPU compilation, unmodified WGSL & composed velocity readback ──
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

    const report = await page.evaluate(async ({ primerPt, vertexStride }) => {
      const [
        { openGpu, DEPTH },
        { CRASH_SHADING_WGSL },
        { LIT_INSTANCED_SHADER_WGSL, LIT_WORDS },
        { HUSK_WORLD_WGSL },
        { SCULPTED_BINDINGS, SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL },
        { SCULPTED_CRASH_META_WGSL, SCULPTED_MATERIAL_WGSL, SCULPTED_POSE_WGSL },
        { VEHICLE_DAMAGE_WGSL },
        { SCULPTED_CRASH_META_WORDS },
        { SCULPTED_MODEL_PARAMS_WORDS, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS },
        { GLOBALS_BYTES, VELOCITY_FORMAT },
        { LIGHTS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { WORKBENCH_KNOBS_BYTES, defaultWorkbenchKnobs, packWorkbenchKnobs },
        { HUSK_ENV_WORDS },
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
        import('/page/march.ts'),
        import('/page/lights.ts'),
        import('/page/tube-lights.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/husk-materials.ts'),
      ])

      const { device } = await openGpu()
      device.pushErrorScope('validation')
      const cleanup = []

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
      const f16ToF32 = (h) => {
        const s = (h & 0x8000) ? -1 : 1
        const e = (h >> 10) & 31
        const f = h & 1023
        return e === 0 ? s * f * 2 ** -24 : e === 31 ? (f ? NaN : s * Infinity) : s * (1 + f / 1024) * 2 ** (e - 15)
      }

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
        //   - curTex: frontal crush for uLong > 0.35 + pure roof/side non-frontal crush on top/left slab for M3 check
        //   - prevTex: milder prior-frame frontal crush (0.45x amplitude) for rebuild TAA velocity
        //   - nonFrontalTex: roof/side hit with dx == 0, dy = -5, strain = 0.85 everywhere (must trigger 0 hood V-fold!)
        //   - fallbackTex: 1x1x1 all-zero texture for first-impact TAA velocity
        const DIMS = [16, 8, 8]
        const TEXEL = 11.5 // extent = [184, 92, 92] fine cells
        const ORIGIN = [92, 0, 46]
        const SCALE = 40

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
                const [dx, dy, dz, st] = evalFn(qx, qy, qz)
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
          if (uLong < 0.32) return [0, 0, 0, 0]
          const t = Math.max(0, Math.min(1, (uLong - 0.35) / 0.60))
          const s = t * t * (3 - 2 * t)
          const dx = -12.0 * amp * s
          const dy = 4.5 * amp * Math.sin(t * Math.PI) * (0.6 + 0.4 * (qy / (DIMS[1] * TEXEL)))
          const dz = -3.0 * amp * s * ((qz / (DIMS[2] * TEXEL)) - 0.5)
          const strain = Math.min(1, 0.92 * amp * s)
          return [dx, dy, dz, strain]
        }

        const curTex = makeGrid3D(DIMS, evalField(1.0))
        const prevTex = makeGrid3D(DIMS, evalField(0.45))
        const nonFrontalTex = makeGrid3D(DIMS, () => [0, -5.0, 4.0, 0.85])
        const rearTex = makeGrid3D(DIMS, () => [6.0, 0, 0, 0.02])
        const fallbackTex = makeGrid3D([1, 1, 1], () => [0, 0, 0, 0])
        const crashSampler = device.createSampler({
          minFilter: 'linear',
          magFilter: 'linear',
          addressModeU: 'clamp-to-edge',
          addressModeV: 'clamp-to-edge',
          addressModeW: 'clamp-to-edge',
        })

        // Compute harness executing UNMODIFIED VEHICLE_DAMAGE_WGSL vertex hooks with SCULPTED_CRASH_DEFORM=0 & 1.
        // The last 64 are an 8 x 8 patch of a flat tail, pushed straight in by `rearTex` (#2590).
        const TAIL_FROM = 15, VERT_CASES = TAIL_FROM + 64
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
  posCar: vec4f,
  nrm: vec4f,
  tan: vec4f,
  ids: vec4u,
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

        // 2 cars in SculptedCrashMeta: car 0 = first impact (prevDims=[1,1,1]), car 1 = rebuild (prevDims=DIMS).
        const metaData = new Float32Array(SCULPTED_CRASH_META_WORDS * 2)
        const setMeta = (carIdx, prevDims, prevTexel, prevDiffers = 1) => {
          const o = carIdx * SCULPTED_CRASH_META_WORDS
          metaData.set([ORIGIN[0], ORIGIN[1], ORIGIN[2], SCALE], o)
          metaData.set([DIMS[0], DIMS[1], DIMS[2], TEXEL], o + 4)
          metaData.set([1, 1, prevDiffers, 0.3], o + 8)
          metaData.set([prevDims[0], prevDims[1], prevDims[2], prevTexel], o + 12)
        }
        setMeta(0, [1, 1, 1], 1, 1)
        setMeta(1, DIMS, TEXEL, 1)
        const metaBuf = device.createBuffer({ size: metaData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(metaBuf, 0, metaData)

        const poseData = new Float32Array(SCULPTED_POSE_WORDS * 2)
        for (let ci = 0; ci < 2; ci++) {
          const base = ci * SCULPTED_POSE_WORDS
          for (let b = 0; b < 28; b++) {
            const o = base + b * 16
            poseData[o + 0] = 1; poseData[o + 5] = 1; poseData[o + 10] = 1; poseData[o + 15] = 1
            const po = base + SCULPTED_POSE_LAYOUT.PREV_OFFSET + b * 16
            poseData[po + 0] = 1; poseData[po + 5] = 1; poseData[po + 10] = 1; poseData[po + 15] = 1
          }
        }
        const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(poseBuf, 0, poseData)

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
        setVC(0, [xFromU(0.15), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [0, 0, 0, 0], 0)
        setVC(1, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [0, 0, 0, 0], 0)
        setVC(2, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [0, 0, 0], [0, 0, 0, 0], 0)
        setVC(3, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 0)
        setVC(4, [xFromU(0.66), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 0)
        setVC(5, [xFromU(0.86), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 0)
        setVC(6, [xFromU(0.92), 0.35, 0.0], [1, 0, 0], [0, 0, 1], [20, 0, 0, 1], 0)
        setVC(7, [xFromU(0.92), 0.35, 0.0], [1, 0, 0], [0, 0, 1], [0, 0, 0, 0], 0)
        setVC(8, [xFromU(0.80), 0.35, 0.8], [0, 0, 1], [1, 0, 0], [4, 0, 0, 24], 0)
        setVC(9, [xFromU(0.80), 0.35, 0.7], [0, 0, 1], [1, 0, 0], [16, 0, 0, 32], 0)
        setVC(10, [xFromU(0.70), 0.85, -0.35], [1, 0, 0], [0, 1, 0], [11, 0, 0, 0], 0)
        setVC(11, [xFromU(0.70), 0.85, 0.0], [0, 1, 0], [1, 0, 0], [0, 0, 0, 10], 0)
        setVC(12, [xFromU(0.76), 0.7, 0.0], [0, 1, 0], [1, 0, 0], [22, 0, 0, 3], 1)
        setVC(13, [xFromU(0.76), 0.7, 0.0], [0, 0, 0], [0, 0, 0], [0, 0, 0, 0], 0)
        // 14: front lamp at uLong=0.92 (Minor 1: must match front bumper case 6!)
        setVC(14, [xFromU(0.92), 0.35, 0.0], [1, 0, 0], [0, 0, 1], [0, 0, 0, 12], 0)

        for (let k = 0; k < 64; k++) setVC(TAIL_FROM + k, [xFromU(0.05), 0.25 + (k & 7) * 0.07, -0.6 + (k >> 3) * 0.17], [-1, 0, 0], [0, 0, 1], [0, 0, 0, 0], 0)

        const vcBuf = device.createBuffer({ size: vcBufData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(vcBuf, 0, vcBufData)
        const outBytes = VERT_CASES * 64
        const outIntactBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const outDamagedBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const outNonFrontalBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const outRearBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const readRearBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const readIntactBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const readDamagedBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const readNonFrontalBuf = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        cleanup.push(
          () => metaBuf.destroy(), () => poseBuf.destroy(), () => vcBuf.destroy(),
          () => outIntactBuf.destroy(), () => outDamagedBuf.destroy(), () => outNonFrontalBuf.destroy(),
          () => outRearBuf.destroy(), () => readRearBuf.destroy(),
          () => readIntactBuf.destroy(), () => readDamagedBuf.destroy(), () => readNonFrontalBuf.destroy(),
        )

        const makeBG = (gridView, prevView, outBuf) => device.createBindGroup({
          layout: bgl,
          entries: [
            { binding: 0, resource: gridView },
            { binding: 1, resource: prevView },
            { binding: 2, resource: crashSampler },
            { binding: 3, resource: { buffer: poseBuf } },
            { binding: 4, resource: { buffer: metaBuf } },
            { binding: 5, resource: { buffer: vcBuf } },
            { binding: 6, resource: { buffer: outBuf } },
          ],
        })
        const bgIntact = makeBG(curTex.createView({ dimension: '3d' }), fallbackTex.createView({ dimension: '3d' }), outIntactBuf)
        const bgDamaged = makeBG(curTex.createView({ dimension: '3d' }), prevTex.createView({ dimension: '3d' }), outDamagedBuf)
        const bgNonFrontal = makeBG(nonFrontalTex.createView({ dimension: '3d' }), fallbackTex.createView({ dimension: '3d' }), outNonFrontalBuf)
        const bgRear = makeBG(rearTex.createView({ dimension: '3d' }), fallbackTex.createView({ dimension: '3d' }), outRearBuf)

        // 6c. Fragment readback harness executing UNMODIFIED vehicleDamagePaintWear across 12 cases:
        // Cases 0..9: paint wear matrix; Cases 10 & 11: M1 half-pixel jitter pair at strain=0.40, fw=0.50!
        const FRAG_CASES = 12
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
  restFw: vec4f,
  surfBase: vec4f,
  surfParams: vec4f,
  strainIds: vec4f,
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
  let fw = max(length(dpdx(fv.rest)), length(dpdy(fv.rest)));
  let px = floor(fv.pos.x) - f32(fv.ci * ${TILE}u);
  let bottom = fv.pos.y >= f32(${TILE}u);
  let py = select(floor(fv.pos.y), floor(fv.pos.y) - f32(${TILE}u), bottom);
  // Span ~16 fine cells across the 8x8 tile so in.rest * 0.12 samples ~2 full noise cells!
  let restSample = c.restFw.xyz + vec3f(px * 2.1, py * 1.05, py * 2.3);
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
            targets: [{ format: 'rgba32float' }, { format: 'rgba32float' }],
          },
        })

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
        const setFC = (i, strain, fw, matIdx, partId = 0, boneIdx = 0, surfParams = [0.20, 0.65, 1.0, 0.05], restOrigin = primerPt) => {
          const o = i * 16
          fData.set([restOrigin[0], restOrigin[1], restOrigin[2], fw], o)
          fData.set([0.72, 0.10, 0.08, 1], o + 4)
          fData.set(surfParams, o + 8)
          fData.set([strain, matIdx, partId, boneIdx], o + 12)
        }
        setFC(0, 0.0, 0.02, 0)
        setFC(1, 0.0005, 0.02, 0)
        setFC(2, 0.25, 0.02, 0)
        setFC(3, 0.55, 0.02, 0)
        setFC(4, 0.95, 0.02, 0)
        setFC(5, 0.95, 0.60, 0)
        setFC(6, 1.0, 0.02, 1)
        setFC(7, 1.0, 0.02, 2)
        setFC(8, 1.0, 0.02, 0, 10, 0)
        setFC(9, 0.90, 0.02, 3, 0, 0, [0.55, 0.0, 0.20, 0.05])
        // Cases 10 & 11: true half-pixel (0.25 fine-cell) jitter stability pair at strain=0.40, fw=0.50
        setFC(10, 0.40, 0.50, 0, 0, 0, [0.20, 0.65, 1.0, 0.05], [10.0, 5.0, 3.2])
        setFC(11, 0.40, 0.50, 0, 0, 0, [0.20, 0.65, 1.0, 0.05], [10.25, 5.0, 3.2])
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

        // 6d. Minor 4: Real composed SCULPTED_CAR_COLOR_WGSL (vs_sculpted + fs_sculpted_vel) draw reading back
        //     the rg16float TAA velocity target on a steady crumpled frame vs an impact frame!
        const VEL_SIZE = 16
        const bglColor0 = device.createBindGroupLayout({
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.KNOBS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX, texture: { viewDimension: '3d' } },
          ],
        })
        const bglColor1 = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: 'cube' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          ],
        })
        const velPipe = await device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bglColor0, bglColor1] }),
          vertex: {
            module: fullColorMod,
            entryPoint: 'vs_sculpted',
            constants: { SCULPTED_CRASH_DEFORM: 1 },
            buffers: [{
              arrayStride: vertexStride,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
                { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
                { shaderLocation: 3, offset: 28, format: 'float32x2' },
                { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
                { shaderLocation: 5, offset: 40, format: 'uint8x4' },
              ],
            }],
          },
          fragment: {
            module: fullColorMod,
            entryPoint: 'fs_sculpted_vel',
            constants: { SCULPTED_CRASH_DEFORM: 1 },
            targets: [{ format: 'rgba16float' }, { format: VELOCITY_FORMAT }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater-equal' },
        })

        // Uniform LitU: orthographic-like vp & prevVP mapping x in [-2, 2], y in [-2, 2] into NDC [-1, 1] with z=0.5, w=1.0,
        // and u.eye.w = 1.0 (temporal velocity enabled!).
        const litU = new Float32Array(LIT_WORDS)
        const writeOrthoMat = (off) => {
          litU[off + 0] = 0.5; litU[off + 5] = 0.5; litU[off + 10] = 0.0; litU[off + 14] = 0.5; litU[off + 15] = 1.0
        }
        writeOrthoMat(0) // u.vp
        writeOrthoMat(32) // u.prevVP (after vp[16] + world[16])
        litU[68] = 0; litU[69] = 0; litU[70] = 5; litU[71] = 1.0 // u.eye (w = 1 -> temporal velocity active!)
        litU[72] = 0; litU[73] = 1; litU[74] = 0; litU[75] = 1.0 // u.sun
        litU[76] = 1; litU[77] = 1; litU[78] = 1; litU[79] = 1.0 // u.sunColour
        litU[80] = 0.2; litU[81] = 0.2; litU[82] = 0.2; litU[83] = 1.0 // u.ambient
        const mkBuf = (data, usage) => {
          const b = device.createBuffer({ size: Math.max(256, data.byteLength), usage })
          device.queue.writeBuffer(b, 0, data)
          cleanup.push(() => b.destroy())
          return b
        }
        const litUBuf = mkBuf(litU, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const tubeBuf = mkBuf(new Float32Array(TUBE_LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const knobsBuf = mkBuf(packWorkbenchKnobs(defaultWorkbenchKnobs()), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const mpData = new Float32Array(SCULPTED_MODEL_PARAMS_WORDS)
        mpData[0] = 40; mpData[1] = 1 / 40; mpData[2] = 25
        const mpBuf = mkBuf(mpData, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const globalsBuf = mkBuf(new Float32Array(GLOBALS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const lightsBuf = mkBuf(new Float32Array(LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const shBuf = mkBuf(new Float32Array(36), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const envBuf = mkBuf(new Float32Array(HUSK_ENV_WORDS), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)

        // Separate crashMeta buffer for steady vs impact velocity draws:
        // car 0 = steady crumpled (crashFlags.z = 0), car 1 = first-impact crumpled (crashFlags.z = 1, prevDims = [1,1,1]).
        const velMetaData = new Float32Array(SCULPTED_CRASH_META_WORDS * 2)
        const writeVelMeta = (ci, prevDiffers) => {
          const o = ci * SCULPTED_CRASH_META_WORDS
          velMetaData.set([ORIGIN[0], ORIGIN[1], ORIGIN[2], SCALE], o)
          velMetaData.set([DIMS[0], DIMS[1], DIMS[2], TEXEL], o + 4)
          velMetaData.set([1, 1, prevDiffers, 0.3], o + 8)
          velMetaData.set([1, 1, 1, 1], o + 12)
        }
        writeVelMeta(0, 0)
        writeVelMeta(1, 1)
        const velMetaBuf = mkBuf(velMetaData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)

        // Full-screen triangle sitting in the crushed front region (uLong ~ 0.76 -> x ~ 1.2 m, pushed rearward by ~-0.25 m!).
        // Shift vertex positions so it covers the center pixel of VEL_SIZE x VEL_SIZE even after crumple!
        // Use a constant-displacement uniform frontal crush grid (-8 fine cells = -0.20 m along X) so every pixel has exact analytic velocity!
        const constCrushTex = makeGrid3D(DIMS, () => [-8.0, 0.0, 0.0, 0.75])
        const vtxBytes = new ArrayBuffer(3 * vertexStride)
        const vF32 = new Float32Array(vtxBytes)
        const vI16 = new Int16Array(vtxBytes)
        const vU8 = new Uint8Array(vtxBytes)
        const triVerts = [[-2.0, -2.0, 0.0], [4.0, -2.0, 0.0], [-2.0, 4.0, 0.0]]
        for (let vi = 0; vi < 3; vi++) {
          const bOff = vi * vertexStride
          const fOff = bOff >> 2
          const sOff = bOff >> 1
          vF32[fOff] = triVerts[vi][0]; vF32[fOff + 1] = triVerts[vi][1]; vF32[fOff + 2] = triVerts[vi][2]
          vI16[sOff + 6] = 0; vI16[sOff + 7] = 0; vI16[sOff + 8] = 32767; vI16[sOff + 9] = 32767
          vI16[sOff + 10] = 32767; vI16[sOff + 11] = 0; vI16[sOff + 12] = 0
          vU8[bOff + 36] = 255; vU8[bOff + 37] = 255; vU8[bOff + 38] = 255; vU8[bOff + 39] = 255
          vU8[bOff + 40] = 0; vU8[bOff + 41] = 0; vU8[bOff + 42] = 0; vU8[bOff + 43] = 0
        }
        const vtxBuf = mkBuf(new Uint8Array(vtxBytes), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST)

        const tex1x1 = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex1x1 }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
        const sunTex = device.createTexture({ size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const cubeTex = device.createTexture({ size: [1, 1, 6], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })
        cleanup.push(() => tex1x1.destroy(), () => sunTex.destroy(), () => cubeTex.destroy())

        const velBg0 = device.createBindGroup({
          layout: bglColor0,
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: litUBuf } },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeBuf } },
            { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobsBuf } },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: constCrushTex.createView({ dimension: '3d' }) },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: crashSampler },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: poseBuf } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: matBuf } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearSamp },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: mpBuf } },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: velMetaBuf } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: fallbackTex.createView({ dimension: '3d' }) },
          ],
        })
        const velBg1 = device.createBindGroup({
          layout: bglColor1,
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 1, resource: sunTex.createView({ dimension: '2d-array' }) },
            { binding: 2, resource: { buffer: lightsBuf } },
            { binding: 3, resource: cubeTex.createView({ dimension: 'cube' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: shBuf } },
            { binding: 6, resource: { buffer: envBuf } },
            { binding: 7, resource: tex1x1.createView() },
            { binding: 8, resource: linSamp },
          ],
        })

        const vColSteady = device.createTexture({ size: [VEL_SIZE, VEL_SIZE], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const vVelSteady = device.createTexture({ size: [VEL_SIZE, VEL_SIZE], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const vColImpact = device.createTexture({ size: [VEL_SIZE, VEL_SIZE], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const vVelImpact = device.createTexture({ size: [VEL_SIZE, VEL_SIZE], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const vDepth = device.createTexture({ size: [VEL_SIZE, VEL_SIZE], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const vRowBytes = 256
        const vReadSteady = device.createBuffer({ size: vRowBytes * VEL_SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const vReadImpact = device.createBuffer({ size: vRowBytes * VEL_SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        cleanup.push(
          () => vColSteady.destroy(), () => vVelSteady.destroy(),
          () => vColImpact.destroy(), () => vVelImpact.destroy(),
          () => vDepth.destroy(), () => vReadSteady.destroy(), () => vReadImpact.destroy(),
        )

        const enc = device.createCommandEncoder()
        const cPass = enc.beginComputePass()
        cPass.setPipeline(pipeIntact)
        cPass.setBindGroup(0, bgIntact)
        cPass.dispatchWorkgroups(VERT_CASES)
        cPass.setPipeline(pipeDamaged)
        cPass.setBindGroup(0, bgDamaged)
        cPass.dispatchWorkgroups(VERT_CASES)
        cPass.setBindGroup(0, bgNonFrontal)
        cPass.dispatchWorkgroups(VERT_CASES)
        cPass.setBindGroup(0, bgRear)
        cPass.dispatchWorkgroups(VERT_CASES)
        cPass.end()
        enc.copyBufferToBuffer(outIntactBuf, 0, readIntactBuf, 0, outBytes)
        enc.copyBufferToBuffer(outDamagedBuf, 0, readDamagedBuf, 0, outBytes)
        enc.copyBufferToBuffer(outNonFrontalBuf, 0, readNonFrontalBuf, 0, outBytes)
        enc.copyBufferToBuffer(outRearBuf, 0, readRearBuf, 0, outBytes)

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

        // Composed velocity passes: firstInstance 0 (steady) vs firstInstance 1 (impact frame).
        for (const [colTex, velTex, readBuf, inst] of [
          [vColSteady, vVelSteady, vReadSteady, 0],
          [vColImpact, vVelImpact, vReadImpact, 1],
        ]) {
          const vp = enc.beginRenderPass({
            colorAttachments: [
              { view: colTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
              { view: velTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 9, g: 9, b: 0, a: 0 } },
            ],
            depthStencilAttachment: { view: vDepth.createView(), depthLoadOp: 'clear', depthClearValue: 0.0, depthStoreOp: 'store' },
          })
          vp.setPipeline(velPipe)
          vp.setBindGroup(0, velBg0)
          vp.setBindGroup(1, velBg1)
          vp.setVertexBuffer(0, vtxBuf)
          vp.draw(3, 1, 0, inst)
          vp.end()
          enc.copyTextureToBuffer({ texture: velTex }, { buffer: readBuf, bytesPerRow: vRowBytes }, [VEL_SIZE, VEL_SIZE])
        }
        device.queue.submit([enc.finish()])

        const readF32 = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const readU16 = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Uint16Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const [intactRaw, damagedRaw, nonFrontalRaw, rearRaw, fd0, fd1, vSteadyU16, vImpactU16] = await Promise.all([
          readF32(readIntactBuf),
          readF32(readDamagedBuf),
          readF32(readNonFrontalBuf),
          readF32(readRearBuf),
          readF32(r0),
          readF32(r1),
          readU16(vReadSteady),
          readU16(vReadImpact),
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
        // Read center pixel (8, 8) of rg16float velocity buffers (2 u16s per pixel, row stride = vRowBytes / 2).
        const vCenterOff = 8 * (vRowBytes / 2) + 8 * 2
        const composedVelSteady = [f16ToF32(vSteadyU16[vCenterOff]), f16ToF32(vSteadyU16[vCenterOff + 1])]
        const composedVelImpact = [f16ToF32(vImpactU16[vCenterOff]), f16ToF32(vImpactU16[vCenterOff + 1])]
        return {
          compileErrors: [],
          validationError: err?.message ?? null,
          intact: unpackVert(intactRaw),
          damaged: unpackVert(damagedRaw),
          nonFrontal: unpackVert(nonFrontalRaw),
          tail: unpackVert(rearRaw).slice(TAIL_FROM),
          tailRestX: xFromU(0.05),
          fragOut,
          composedVelSteady,
          composedVelImpact,
          velCentre: [(8.5 / VEL_SIZE) * 2 - 1, 1 - (8.5 / VEL_SIZE) * 2],
          restX: { u15: xFromU(0.15), u76: xFromU(0.76), u92: xFromU(0.92), u80: xFromU(0.80), u70: xFromU(0.70) },
        }
      } finally {
        for (const fn of cleanup.reverse()) {
          try { fn() } catch { /* ignore */ }
        }
        device.destroy()
      }
    }, { primerPt: sharedPrimerCoord, vertexStride: SCULPTED_VERTEX_STRIDE })

    check(report.compileErrors.length === 0, `Dawn GPU compile clean (${report.compileErrors.join(' | ') || '0 errors'})`)
    if (report.compileErrors.length > 0) {
      await finish('vehicle-damage-crumple-gpu', 1, 'compile failed')
      process.exit(1)
    }
    check(!report.validationError, `Dawn validation clean (${report.validationError ?? '0 errors'})`)

    // Intact Early-Z guard (`SCULPTED_CRASH_DEFORM = 0`): zero displacement, zero strain across all 15 cases!
    for (let i = 0; i < report.intact.length; i++) {
      check(report.intact[i].strain === 0, `GPU intact case ${i} strain == 0`)
    }
    check(Math.abs(report.intact[1].pos[0] - report.restX.u76) < 1e-5 && Math.abs(report.intact[1].pos[1] - 0.7) < 1e-5, 'GPU intact Early-Z guard preserves exact rest position')

    const d = report.damaged
    for (let i = 0; i < d.length; i++) {
      check(
        d[i].pos.every(Number.isFinite) && d[i].nrm.every(Number.isFinite) && d[i].tan.every(Number.isFinite) && d[i].prev.every(Number.isFinite) && Number.isFinite(d[i].strain),
        `GPU damaged case ${i} all outputs finite`,
      )
      check(Math.abs(len3(d[i].nrm) - 1) < 1e-4 && Math.abs(len3(d[i].tan) - 1) < 1e-4 && Math.abs(dot3(d[i].nrm, d[i].tan)) < 1e-4, `GPU damaged case ${i} unit orthogonal (n, t) frame`)
    }
    check(Math.abs(d[0].pos[0] - report.restX.u15) < 1e-5 && d[0].strain === 0, 'GPU undamaged rear stays exact rest with strain == 0')
    check(d[1].pos[0] < report.restX.u76 - 0.1 && d[1].strain > 0.3 && Math.abs(d[1].nrm[0]) > 0.01, `GPU crushed body panel displaces & bends cofactor normal (n.x=${d[1].nrm[0].toFixed(4)})`)
    check(Math.abs(len3(d[2].tan) - 1) < 1e-4 && Math.abs(dot3(d[2].nrm, d[2].tan)) < 1e-4, 'GPU tangent-free primitive produces valid unit orthogonal fallback tangent')
    check(d[3].pos[1] > d[1].pos[1] + 0.12, `GPU hood V-fold lifts mid-span +Y (${d[3].pos[1].toFixed(3)} > ${d[1].pos[1].toFixed(3)})`)
    check(d[4].nrm[0] < -0.05 && d[5].nrm[0] > 0.05, `GPU hood V-fold flanks bend cofactor normals oppositely (${d[4].nrm[0].toFixed(3)} vs ${d[5].nrm[0].toFixed(3)})`)
    check(d[6].pos[0] < d[7].pos[0] - 0.03, `GPU front bumper nose-collapse pushes rearward (${d[6].pos[0].toFixed(3)} < ${d[7].pos[0].toFixed(3)})`)
    check(Math.abs(d[14].pos[0] - d[6].pos[0]) < 1e-5 && Math.abs(d[14].pos[1] - d[6].pos[1]) < 1e-5, 'GPU front lamps deform cohesively with front bumper (Minor 1)')
    // A flat tail pushed 15 cm straight in (#2590): it buckles into plates (rubber stays flat), no point goes further than
    // the push or comes back out, and the paint is scraped.
    {
      const went = report.tail.map((v) => (v.pos[0] - report.tailRestX) * 100), scraped = report.tail.map((v) => v.strain)
      const least = Math.min(...went), most = Math.max(...went), mean = scraped.reduce((a, b) => a + b, 0) / scraped.length
      check(most <= 15.01 && least >= 5, `GPU crushed tail stays between 5 cm in and the 15 cm it was pushed (${least.toFixed(1)} to ${most.toFixed(1)} cm)`)
      check(most - least >= 3, `GPU crushed tail is buckled by 3 cm or more, not flat (${(most - least).toFixed(1)} cm)`)
      check(mean >= 0.15, `GPU crushed tail is scraped (mean strain ${mean.toFixed(2)})`)
    }
    // M3 GPU check: non-frontal (roof/side) grid with dx == 0, strain == 0.85 MUST produce identical hood & plain-body Y (0 V-fold)!
    check(
      Math.abs(report.nonFrontal[3].pos[1] - report.nonFrontal[1].pos[1]) < 1e-5 &&
      Math.abs(report.nonFrontal[6].pos[0] - report.nonFrontal[7].pos[0]) < 1e-5,
      'GPU non-frontal roof/side impact at uLong=0.76 triggers 0 hood V-fold & 0 nose collapse (M3)',
    )
    for (const [ci, rx, ry, label] of [
      [8, report.restX.u80, 0.35, 'wheel-roll'],
      [9, report.restX.u80, 0.35, 'brake-rotor'],
      [10, report.restX.u70, 0.85, 'cabin-steering'],
      [11, report.restX.u70, 0.85, 'cockpit-part'],
    ]) {
      check(Math.abs(d[ci].pos[0] - rx) < 1e-5 && Math.abs(d[ci].pos[1] - ry) < 1e-5 && d[ci].strain === 0, `GPU ${label} rigid non-deformation guard holds`)
    }
    check(Math.abs(d[1].prev[0] - report.restX.u76) < 1e-5 && Math.abs(d[1].prev[1] - 0.7) < 1e-5, 'GPU first-impact prevCrashGrid TAA velocity returns exact rest position')
    check(
      d[12].prev[0] < report.restX.u76 - 0.02 && d[12].prev[0] > d[12].pos[0] + 0.02 &&
      d[12].prev[1] > 0.7 + 0.02 && d[12].prev[1] < d[12].pos[1] - 0.02,
      `GPU rebuild prevCrashGrid TAA velocity interpolates milder prior hood V-fold`,
    )
    check(Math.abs(len3(d[13].nrm) - 1) < 1e-4 && Math.abs(len3(d[13].tan) - 1) < 1e-4, 'GPU zero-normal/zero-tangent NaN immunity holds')

    // Fragment paint wear readback across all 64 spatial pixels per tile:
    const f = report.fragOut
    const mean = (arr, fn) => arr.reduce((s, p, i) => s + fn(p, i), 0) / arr.length
    for (let i = 0; i < f.length; i++) {
      const allFinite = f[i].every((p) =>
        p.baseCoat.every(Number.isFinite) && p.rmcw.every(Number.isFinite) &&
        p.f0Aniso.every(Number.isFinite) && Math.abs(p.nrmLen[3] - 1) < 1e-4,
      )
      check(allFinite, `GPU paint wear case ${i} all 64 pixels finite with unit normal`)
    }
    for (const ci of [0, 1]) {
      check(
        f[ci].every((p) => Math.abs(p.baseCoat[0] - 0.72) < 1e-5 && Math.abs(p.baseCoat[3] - 1.0) < 1e-5 && Math.abs(p.rmcw[0] - 0.20) < 1e-5 && Math.abs(p.rmcw[1] - 0.65) < 1e-5),
        `GPU paint wear case ${ci} strict undamaged no-op across all 64 pixels`,
      )
    }
    const c0 = mean(f[0], (p) => p.baseCoat[3])
    const c2 = mean(f[2], (p) => p.baseCoat[3])
    const c3 = mean(f[3], (p) => p.baseCoat[3])
    const c4 = mean(f[4], (p) => p.baseCoat[3])
    check(c0 > c2 && c2 > c3 && c3 > c4 && c4 < 0.08, `GPU clearcoat strips monotonically (${c0.toFixed(3)} -> ${c2.toFixed(3)} -> ${c3.toFixed(3)} -> ${c4.toFixed(3)})`)
    const origLuma = luma([0.72, 0.10, 0.08])
    const primerPx = f[3].filter((p) => luma(p.baseCoat) < origLuma * 0.85 && p.rmcw[0] > 0.55)
    check(primerPx.length > 0, `GPU moderate strain exposes rougher dark primer patches (${primerPx.length}/64 pixels)`)
    // Minor 3: assert VISIBLE groove normal tilt (surf.n perturbed away from (0,1,0) up close, exact (0,1,0) at distance)!
    const maxCloseNormalTilt = Math.max(...f[4].map((p) => Math.hypot(p.nrmLen[0], p.nrmLen[2])))
    const maxFarNormalTilt = Math.max(...f[5].map((p) => Math.hypot(p.nrmLen[0], p.nrmLen[2])))
    const steelPx = f[4].filter((p) => p.rmcw[1] > 0.78 && p.f0Aniso[0] > 0.30 && p.f0Aniso[2] > 0.30 && Math.abs(p.f0Aniso[0] - p.f0Aniso[2]) < 0.08)
    check(steelPx.length > 0 && maxCloseNormalTilt > 0.005, `GPU high strain exposes bare steel (${steelPx.length}/64 px) + visible groove normal tilt (${maxCloseNormalTilt.toFixed(4)})`)
    check(maxFarNormalTilt < 1e-5 && f[5].every((p) => p.f0Aniso[3] === 0) && mean(f[5], (p) => p.rmcw[1]) > 0.70, `GPU far distance AA-fades groove normal tilt (${maxFarNormalTilt.toFixed(6)}) & aniso to 0 while keeping macro steel`)
    // M1 GPU half-pixel jitter stability at strain=0.40, fw=0.50:
    const gpuJitterMetal = mean(f[10], (p, i) => Math.abs(p.rmcw[1] - f[11][i].rmcw[1]))
    const gpuJitterLuma = mean(f[10], (p, i) => Math.abs(luma(p.baseCoat) - luma(f[11][i].baseCoat)))
    check(gpuJitterMetal < 0.015 && gpuJitterLuma < 0.015, `GPU half-pixel jitter stability at fw=0.50 (metal=${gpuJitterMetal.toFixed(4)}, luma=${gpuJitterLuma.toFixed(4)})`)
    for (const [ci, label] of [[6, 'cabin'], [7, 'glass'], [8, 'cockpit']]) {
      check(f[ci].every((p) => Math.abs(p.baseCoat[0] - 0.72) < 1e-5 && Math.abs(p.baseCoat[3] - 1.0) < 1e-5), `GPU ${label} untouched by paint wear`)
    }
    check(f[9].every((p) => p.rmcw[0] > 0.75 && p.baseCoat[3] < 0.10 && p.rmcw[1] === 0), 'GPU unpainted exterior trim scuffs without bare-steel jump')

    // Minor 4: Composed SCULPTED_CAR_COLOR_WGSL (vs_sculpted + fs_sculpted_vel) rg16float TAA velocity readback!
    // The grid pushes -8 fine cells along X everywhere; each corner of the triangle takes that and the plates' share
    // (`crumpled`, this file's own copy). The centre pixel's velocity is what the corners moved, by their share of it.
    const want = (() => {
      const extent = [184, 92, 92], grid = [-8, 0, 0, 0.75]
      const rest = [[-2, -2, 0], [4, -2, 0], [-2, 4, 0]]
      const went = rest.map((p) => crumpled([92 + p[0] * 40, p[1] * 40, 46 + p[2] * 40], grid, 0, 0, extent).map((v) => v / 40))
      const [A, B, C] = rest.map((p, i) => [p[0] + went[i][0], p[1] + went[i][1]])
      const px = [report.velCentre[0] * 2, report.velCentre[1] * 2] // ortho: x in [-2, 2] is NDC [-1, 1]
      const area = (B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1])
      const wb = ((px[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (px[1] - A[1])) / area
      const wc = ((B[0] - A[0]) * (px[1] - A[1]) - (px[0] - A[0]) * (B[1] - A[1])) / area
      const moved = [0, 1].map((k) => went[0][k] * (1 - wb - wc) + went[1][k] * wb + went[2][k] * wc)
      return [-moved[0] * 0.25, moved[1] * 0.25] // previous minus now, metres to NDC (0.5) to screen (0.5, down is +)
    })()
    const [svx, svy] = report.composedVelSteady
    const [ivx, ivy] = report.composedVelImpact
    check(Math.abs(svx) < 1e-3 && Math.abs(svy) < 1e-3, `GPU composed fs_sculpted_vel steady crumpled frame velocity == (0, 0) (got ${svx.toFixed(4)}, ${svy.toFixed(4)})`)
    check(ivx > 0.02 && Math.abs(ivx - want[0]) < 1e-3 && Math.abs(ivy - want[1]) < 1e-3, `GPU composed fs_sculpted_vel impact frame emits the TAA velocity the skin really moved (${want.map((v) => v.toFixed(4))}; got ${ivx.toFixed(4)}, ${ivy.toFixed(4)})`)

    ok('Dawn WebGPU compute, fragment & composed velocity readback executed unmodified VEHICLE_DAMAGE_WGSL')
    await finish('vehicle-damage-crumple-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-damage-crumple-gpu', 1, 'failed')
  }
}

console.log('vehicle-damage-crumple ok')

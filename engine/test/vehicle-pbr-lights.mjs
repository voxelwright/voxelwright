// Automated verification for Wave 3.1 vehicle-agnostic sculpted-car lighting optics,
// live illuminated displays/switches & weather/rain coupling (#2185).
//
// Default CPU mode (`node engine/test/vehicle-pbr-lights.mjs`, < 1 s):
//   1. Verifies deterministic WGSL composition, single-exit hooks, Dawn uniform-CF probe anchors,
//      zero vehicle-specific tokens or Valor display coordinates, zero WGSL reserved-word misuse,
//      zero `discard` leaks, and pins critical WGSL expressions in `VEHICLE_PBR_LIGHTS_WGSL`.
//   2. Verifies 0 `pipeline-registry-lint` violations on `vehicle-pbr-lights.ts` & `vehicle-pbr-compose.ts`.
//   3. Verifies per-side asymmetric `lampDamage` attenuation, partial-damage deterministic flicker
//      monotonicity, and full kill at >= 0.85 across left/right headlights, taillights & side markers.
//   4. Verifies layered headlight/DRL/amber-diode & ruby light-guide/moulded/reverse taillight optics,
//      environmental exposure calibration, and hue-preserving day/night HDR soft-shoulder bounds.
//   5. Verifies manifest-driven (`modelParams`) 7-segment digital cluster readout, live P/R/N/D gear
//      indicator highlight, analog gauge needle glow, and night switch backlighting without daylight blowout.
//   6. Verifies velocity-aligned raindrop streaks, dual-scale beading `fw` AA fade, interior cabin
//      exclusion, and physically-based wet clearcoat darkening & roughness monotonicity in rain.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-pbr-lights.mjs --gpu`):
//   Compiles and executes the unmodified `VEHICLE_PBR_LIGHTS_WGSL` hooks directly in two WebGPU
//   fragment render passes (Rainy Night + Bright Daylight) with real hardware `dpdx`/`dpdy`
//   footprints and verifies GPU readback outputs across all 16 cases.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import {
  SCULPTED_MODEL_PARAMS_WORDS,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  writeSculptedDamageScalars,
  writeSculptedModelParams,
} from '../page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_PBR_LIGHTS_SPEC, VEHICLE_PBR_LIGHTS_WGSL } from '../page/vehicle-pbr-lights.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const fract = (x) => x - Math.floor(x)
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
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

// ── CPU mathematical model mirroring VEHICLE_PBR_LIGHTS_WGSL ────────────────

function finishHash2(x, y) {
  const px = fract(x * 0.1031)
  const py = fract(y * 0.1030)
  const pz = fract(x * 0.0973)
  const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33)
  const qx = px + d
  const qy = py + d
  const qz = pz + d
  return [fract((qx + qy) * qz), fract((qx + qz) * qy), fract((qy + qz) * qx)]
}

function litNightWeight(day) {
  const t = clamp(1 - day / 0.35, 0, 1)
  return t * t
}

function sculptedDigitBits(val) {
  const w0 = 63 | (6 << 7) | (91 << 14) | (79 << 21)
  const w1 = 102 | (109 << 7) | (125 << 14) | (7 << 21)
  const w2 = 127 | (111 << 7)
  const word = val < 4 ? w0 : val < 8 ? w1 : w2
  return (word >>> ((val & 3) * 7)) & 127
}

function sculptedSevenSegField(xy, value, centerY, halfHeight, footprint) {
  const digits = value > 99 ? 3 : value > 9 ? 2 : 1
  const scale = 19.0 / Math.max(halfHeight, 1.0)
  const sx = xy[0] * scale
  const sy = (xy[1] - centerY) * scale
  const stepX = digits === 3 ? 16.2 : 23.2
  const col = clamp(Math.floor(sx / stepX + digits * 0.5), 0, digits - 1)
  const place = digits - 1 - col
  const div = place === 2 ? 100 : place === 1 ? 10 : 1
  const val = Math.floor(value / div) % 10
  const bits = sculptedDigitBits(val)
  const center = (col + 0.5 - digits * 0.5) * stepX
  const x = sx - center
  const y = sy
  const hw = stepX * 0.316
  const r = digits === 3 ? 1.62 : 1.94
  const a = Math.max(0.16, Math.min(2.2, Math.max(footprint, 0) * scale * 0.5))
  const hmask = Math.abs(y) < 7.4 ? 64 : y > 0 ? 1 : 8
  const vmask = y > 0 ? (x > 0 ? 2 : 32) : (x > 0 ? 4 : 16)
  const dh = Math.hypot(Math.max(Math.abs(x) - hw + 0.68, 0), Math.min(Math.abs(y), Math.abs(Math.abs(y) - 14.8)))
  const dv = Math.hypot(Math.abs(x) - hw, Math.max(Math.abs(Math.abs(y) - 7.4) - 6.33, 0))
  const d = Math.min((bits & hmask) !== 0 ? dh : 99.0, (bits & vmask) !== 0 ? dv : 99.0)
  const core = 1 - smoothstep(r - a, r + a, d)
  const halo = Math.exp(-Math.max(d - r, 0) * 0.42) * (1 - smoothstep(r, r + 5.2, d)) * (1 - core * 0.65)
  return [core, halo]
}

function lampHdrShoulder(col, ceiling) {
  const out = [Math.max(col[0], 0), Math.max(col[1], 0), Math.max(col[2], 0)]
  const peak = Math.max(out[0], out[1], out[2])
  const safeCeil = Math.max(ceiling, 0.1)
  const knee = safeCeil * 0.55
  if (peak > knee) {
    const excess = peak - knee
    const span = Math.max(safeCeil - knee, 0.05)
    const target = knee + (excess * span) / (excess + span)
    const s = target / peak
    out[0] *= s
    out[1] *= s
    out[2] *= s
  }
  return out
}

function lampHealth(dmgRaw, seed, time = 0) {
  const dmg = clamp(dmgRaw, 0, 1)
  let health = 1 - smoothstep(0, 0.85, dmg)
  const flickerBand = smoothstep(0.28, 0.45, dmg)
  if (flickerBand > 0.001 && health > 0.0001) {
    const tStep = Math.floor(Math.max(time, 0) * 14.0)
    const h = finishHash2(tStep + seed * 17.3, seed * 7.1 + 3.1)
    const dip = smoothstep(0.18, 0.55, h[0])
    health *= mix(1.0, 0.20 + 0.80 * dip, flickerBand * 0.85)
  }
  return clamp(health, 0, 1)
}

function lampEnvGain(exposure, nightW, rain) {
  const expSafe = Math.max(exposure, 0.12)
  const expComp = clamp(0.85 / expSafe, 0.58, 1.85)
  const nightRainBoost = 1.0 + nightW * (0.48 + 0.24 * clamp(rain, 0, 1))
  return mix(0.76, expComp * nightRainBoost, 0.35 + 0.65 * nightW)
}

function rainSlopeCpu(uv, fw, speed, rain) {
  const aspect = 1.0 + 6.5 * smoothstep(0.04, 1.0, speed)
  const row = uv[1] * 1.55
  const qx = uv[0] * 0.43 + finishHash2(Math.floor(row), 0.618)[0]
  const qy = row
  const seed = finishHash2(Math.floor(qx), Math.floor(qy))
  const dx = (fract(qx) - 0.5 - 0.21 * (seed[0] - 0.5)) * (3.60 / aspect)
  const dy = (fract(qy) - 0.5 - 0.55 * (seed[1] - 0.5))
  const radius = (0.075 + 0.125 * seed[2]) * (1.0 - 0.26 * speed) * (1.0 + speed * dx * 1.35)
  const r = Math.hypot(dx, dy) / Math.max(0.01, radius)
  const coverage = smoothstep(1.0 - rain, 1.15 - rain, seed[2]) * (1.0 - smoothstep(0.25, 0.50, fw))
  const cap = (1.0 - smoothstep(0.72, 1.0, r)) * coverage
  const k = cap * 0.56 / Math.max(0.01, radius)
  return [(dx / aspect) * k, dy * k]
}

function rainStreakSlopeCpu(panel, fw, speed, rain, tWrap) {
  const fSafe = Math.max(fw, 0)
  const streakW = smoothstep(0.12, 0.72, speed) * rain * (1 - smoothstep(0.14, 0.42, fSafe))
  if (streakW <= 0.001) return [0, 0]
  const laneY = panel[1] * 2.25
  const laneId = Math.floor(laneY)
  const laneHash = finishHash2(laneId, 4.13)
  const driftX = tWrap * (0.65 + 2.8 * speed) * (0.75 + 0.5 * laneHash[1])
  const qx = panel[0] * (0.28 / (1.0 + 1.6 * speed)) + laneHash[0] * 5.7 + driftX
  const seed = finishHash2(Math.floor(qx) + 11.3, laneId + 29.7)
  const active = smoothstep(1.0 - rain * 0.92, 1.12 - rain * 0.92, seed[2])
  if (active <= 0.001) return [0, 0]
  const fx = fract(qx) - 0.5
  const fy = fract(laneY) - 0.5 - (seed[1] - 0.5) * 0.34
  const halfLen = 0.24 + 0.18 * speed
  const along = clamp(1.0 - Math.abs(fx) / Math.max(halfLen, 0.05), 0, 1)
  const headWeight = smoothstep(-halfLen, halfLen * 0.75, fx)
  const halfW = (0.085 + 0.055 * seed[0]) * (0.45 + 0.55 * headWeight)
  const uCross = fy / Math.max(halfW, 0.02)
  const crossEnv = Math.max(1.0 - uCross * uCross, 0)
  const profile = along * crossEnv * active * streakW
  return [(fx / Math.max(halfLen, 0.05)) * profile * 0.09, clamp(uCross, -1, 1) * profile * 0.34]
}

function evalWeatherNormalSlope(panel, fw, m, motion, nv, time = 0) {
  const fSafe = Math.max(fw, 0)
  const isExterior = (m.flags[0] > 0 || m.optics[1] > 0) && m.flags[1] < 0.5
  const rain = clamp(motion[3], 0, 1)
  if (!isExterior || fSafe >= 0.5 || rain <= 0.001) return [0, 0]
  const speed = clamp(motion[1], 0, 1)
  const tPos = Math.max(time, 0)
  const tWrap = tPos - Math.floor(tPos / 256.0) * 256.0
  const coarseAA = 1 - smoothstep(0.22, 0.48, fSafe)
  const fineAA = 1 - smoothstep(0.08, 0.24, fSafe)
  const primary = rainSlopeCpu([panel[0] + tWrap * (0.06 + 1.35 * speed), panel[1]], fSafe, speed, rain)
  let fineDrop = [0, 0]
  if (fineAA > 0.001) {
    const fd = rainSlopeCpu([panel[0] * 1.85 + 13.7 + tWrap * (0.03 + 0.65 * speed), panel[1] * 1.85 + 7.3], fSafe * 1.85, speed * 0.65, rain * 0.85)
    fineDrop = [fd[0] * 0.38 * fineAA, fd[1] * 0.38 * fineAA]
  }
  const streak = rainStreakSlopeCpu(panel, fSafe, speed, rain, tWrap)
  let sx = (primary[0] + fineDrop[0] + streak[0]) * coarseAA
  let sy = (primary[1] + fineDrop[1] + streak[1]) * coarseAA
  const mag = Math.hypot(sx, sy)
  if (mag > 0.65) {
    sx *= 0.65 / mag
    sy *= 0.65 / mag
  }
  if (m.optics[1] > 0) {
    const paneScale = mix(0.14, 0.66, smoothstep(0.15, 0.58, clamp(nv, 0, 1)))
    sx *= paneScale
    sy *= paneScale
  }
  return [sx, sy]
}

function evalWeatherSurface({ boneIdx = 0, m, surf, motion }) {
  const out = {
    base: [...surf.base],
    n: [...surf.n],
    rough: surf.rough,
    metal: surf.metal,
    coat: surf.coat,
    coatR: surf.coatR,
    spec: surf.spec,
    f0: [...surf.f0],
    variance: surf.variance ?? 0,
  }
  const rain = clamp(motion[3], 0, 1)
  const cabin = m.flags[1] > 0.5
  const isWheel = (boneIdx >= 3 && boneIdx < 11) || (boneIdx >= 16 && boneIdx < 20)
  if (!cabin && !isWheel && rain > 0.001) {
    const isGlass = m.optics[1] > 0.001
    const upWeight = smoothstep(-0.35, 0.55, out.n[1])
    const wetness = rain * mix(0.35, 1.0, upWeight)
    const minCurvRough = clamp(Math.sqrt(Math.sqrt(0.045 ** 4 + out.variance)), 0.045, 1.0)
    const roughDrop = wetness * (0.18 + 0.42 * smoothstep(0.08, 0.75, out.rough))
    out.rough = clamp(Math.min(out.rough, Math.max(minCurvRough, out.rough * (1 - roughDrop))), 0.045, 1.0)
    const coatDrop = wetness * (0.22 + 0.35 * smoothstep(0.05, 0.45, out.coatR))
    out.coatR = clamp(Math.min(out.coatR, Math.max(minCurvRough, out.coatR * (1 - coatDrop))), 0.045, 1.0)
    if (!isGlass) {
      const dielectric = 1.0 - out.metal * 0.85
      const porosity = clamp(0.18 + 0.62 * smoothstep(0.14, 0.85, surf.rough) * (1.0 - 0.55 * surf.coat), 0.14, 0.78)
      const albedoScale = clamp(1.0 - wetness * porosity * dielectric * 0.52, 0.58, 1.0)
      out.base[0] = Math.max(out.base[0], 0) * albedoScale
      out.base[1] = Math.max(out.base[1], 0) * albedoScale
      out.base[2] = Math.max(out.base[2], 0) * albedoScale
      out.coat = clamp(Math.max(out.coat, mix(out.coat, 0.72, wetness * 0.75)), 0, 1)
      out.f0 = [
        mix(out.spec, out.base[0], out.metal),
        mix(out.spec, out.base[1], out.metal),
        mix(out.spec, out.base[2], out.metal),
      ]
    }
  }
  return out
}

// ── 1. WGSL composition, single-exit, Dawn anchors & vehicle-agnostic hygiene ─
{
  const composed = composeSculptedCarShaders()
  assert.equal(composed.color, SCULPTED_CAR_COLOR_WGSL, 'composeSculptedCarShaders matches SCULPTED_CAR_COLOR_WGSL')
  assert.equal(composed.shadow, SCULPTED_CAR_SHADOW_WGSL, 'composeSculptedCarShaders matches SCULPTED_CAR_SHADOW_WGSL')
  assert.ok(composed.color.includes(VEHICLE_PBR_LIGHTS_WGSL), 'composed COLOR WGSL embeds VEHICLE_PBR_LIGHTS_WGSL')
  assert.ok(composed.color.includes('surf = vehiclePbrWeatherSurface(in, m, surf, fw, motion);'), 'sculptedLit wires vehiclePbrWeatherSurface in uniform CF')

  // Verify Dawn uniform-CF probe anchors used by games/voxels-world/test/wgsl-dawn-check.mjs.
  const weatherSlopeBody = extractFnBody(VEHICLE_PBR_LIGHTS_WGSL, 'vehiclePbrWeatherNormalSlope')
  const weatherSurfBody = extractFnBody(VEHICLE_PBR_LIGHTS_WGSL, 'vehiclePbrWeatherSurface')
  const lampEmBody = extractFnBody(VEHICLE_PBR_LIGHTS_WGSL, 'vehiclePbrLampEmissive')
  assert.ok(weatherSlopeBody.includes('var slope = vec2f(0.0);'), 'vehiclePbrWeatherNormalSlope keeps Dawn probe anchor')
  assert.ok(lampEmBody.includes('var em = baseEm;'), 'vehiclePbrLampEmissive keeps Dawn probe anchor')
  // Ensure the anchors do NOT appear earlier in the module (String.prototype.replace replaces first match).
  const slopeAnchorIdx = VEHICLE_PBR_LIGHTS_WGSL.indexOf('var slope = vec2f(0.0);')
  const slopeFnIdx = VEHICLE_PBR_LIGHTS_WGSL.indexOf('fn vehiclePbrWeatherNormalSlope(')
  assert.ok(slopeAnchorIdx > slopeFnIdx, 'var slope anchor first appears inside vehiclePbrWeatherNormalSlope')
  const emAnchorIdx = VEHICLE_PBR_LIGHTS_WGSL.indexOf('var em = baseEm;')
  const emFnIdx = VEHICLE_PBR_LIGHTS_WGSL.indexOf('fn vehiclePbrLampEmissive(')
  assert.ok(emAnchorIdx > emFnIdx, 'var em anchor first appears inside vehiclePbrLampEmissive')

  // Verify single-exit functions for predictable Metal AGX compile times.
  for (const fnName of [
    'sculptedDigitBits',
    'sculptedSevenSegField',
    'sculptedSevenSeg',
    'vehiclePbrLampHdrShoulder',
    'vehiclePbrLampHealth',
    'vehiclePbrLampEnvGain',
    'vehiclePbrRainStreakSlope',
    'vehiclePbrWeatherNormalSlope',
    'vehiclePbrWeatherSurface',
    'vehiclePbrLampEmissive',
  ]) {
    const body = extractFnBody(VEHICLE_PBR_LIGHTS_WGSL, fnName).replace(/\/\/[^\n]*/g, '')
    const retCount = (body.match(/\breturn\b/g) ?? []).length
    assert.equal(retCount, 1, `${fnName} must be single-exit (found ${retCount} returns)`)
  }

  // Zero `discard` statements in lights/weather module (settled Early-Z pipelines stay discard-free).
  assert.equal(/\bdiscard\b/.test(VEHICLE_PBR_LIGHTS_WGSL), false, 'VEHICLE_PBR_LIGHTS_WGSL must contain zero discard')

  // Zero vehicle-specific names or Valor-specific display coordinates in vehicle-pbr-lights.ts.
  const srcText = readFileSync(new URL('../page/vehicle-pbr-lights.ts', import.meta.url), 'utf8')
  for (const forbidden of [/\bvalor\b/i, /\bduelist\b/i, /\bmarconi\b/i, /\bhoshi\b/i, /\btoro\b/i, /\bcaliber\b/i, /0\.616/, /0\.894/, /-0\.396/]) {
    assert.equal(forbidden.test(srcText), false, `vehicle-pbr-lights.ts must remain vehicle-agnostic (matched ${forbidden})`)
  }

  // Guard against WGSL reserved / future-reserved identifiers in variable/param declarations.
  const wgslNoComments = VEHICLE_PBR_LIGHTS_WGSL.replace(/\/\/[^\n]*/g, '')
  for (const kw of ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from', 'mod', 'target', 'active']) {
    const declRe = new RegExp(`\\b(let|var|fn)\\s+${kw}\\b`)
    assert.equal(declRe.test(wgslNoComments), false, `WGSL reserved word "${kw}" used as identifier`)
  }

  // Pin critical WGSL invariants directly against source so test coverage cannot drift from shader.
  for (const [label, needle] of [
    ['headlamp left/right damage', 'mix(lampDamage.x, lampDamage.y, sideBlend)'],
    ['taillamp left/right damage', 'mix(lampDamage.z, lampDamage.w, sideBlend)'],
    ['night weight coupling', 'litNightWeight()'],
    ['exposure calibration', 'u.ambient.w * knobs.lighting0.x'],
    ['display origin uniform gate', 'modelParams.displayOrigin.w > 0.5'],
    ['display bounds uniform check', 'modelParams.displayBounds.x'],
    ['live gear index lookup', 'sculptedPose[in.car].dash.x'],
    ['depth-parallax reflector', 'lampReturn('],
    ['wet pane grazing clamp', 'wetPaneSlope('],
    ['cabin rain exclusion', 'm.flags.y < 0.5'],
    ['wheel bone exclusion in wet surface', 'in.ids.x >= 3u && in.ids.x < 11u'],
    ['wet roughness sharpening', 'outSurf.rough = clamp(min(outSurf.rough, targetRough), 0.045, 1.0)'],
    ['wet clearcoat roughness sharpening', 'outSurf.coatR = clamp(min(outSurf.coatR, targetCoatR), 0.045, 1.0)'],
  ]) {
    assert.ok(VEHICLE_PBR_LIGHTS_WGSL.includes(needle), `VEHICLE_PBR_LIGHTS_WGSL missing pinned invariant: ${label} (${needle})`)
  }
  assert.ok(weatherSurfBody.includes('!cabin && !isWheel && rain > 0.001'), 'vehiclePbrWeatherSurface gates on exterior non-wheel rain')

  ok('WGSL composition, single-exit hooks, pinned invariants, Dawn anchors & vehicle-agnostic hygiene')
}

// ── 2. pipeline-registry-lint verification (0 violations) ────────────────────
{
  for (const rel of ['../page/vehicle-pbr-lights.ts', '../page/vehicle-pbr-compose.ts']) {
    const url = new URL(rel, import.meta.url)
    const violations = lintSource(url.pathname, readFileSync(url, 'utf8'))
    assert.equal(violations.length, 0, `${rel} must have 0 pipeline-registry-lint violations: ${JSON.stringify(violations)}`)
  }
  ok('0 pipeline-registry-lint violations on vehicle-pbr-lights.ts & vehicle-pbr-compose.ts')
}

// ── 3. Per-side asymmetric lampDamage attenuation & flicker monotonicity ────
{
  // Intact == 1.0, killed >= 0.85 == 0.0, monotone non-increasing for all timestamps and seeds.
  for (const time of [0.0, 0.15, 0.72, 1.85, 5.4, 19.3]) {
    for (const seed of [1.3, 4.2, 11.7, 15.4, 29.0]) {
      assert.equal(lampHealth(0, seed, time), 1.0, `dmg=0 must be 1.0 (t=${time}, s=${seed})`)
      assert.equal(lampHealth(0.85, seed, time), 0.0, `dmg=0.85 must be 0.0 (t=${time}, s=${seed})`)
      assert.equal(lampHealth(1.0, seed, time), 0.0, `dmg=1.0 must be 0.0 (t=${time}, s=${seed})`)
      let prev = 1.0
      for (let step = 0; step <= 40; step++) {
        const dmg = step / 40
        const h = lampHealth(dmg, seed, time)
        assert.ok(Number.isFinite(h) && h >= 0 && h <= 1, `health finite in [0,1] at dmg=${dmg}`)
        assert.ok(h <= prev + 1e-9, `health must be monotonically non-increasing: ${h} > ${prev} at dmg=${dmg}, t=${time}`)
        prev = h
      }
    }
  }
  // Verify deterministic partial-damage flicker actually varies across time steps in (0.28, 0.85).
  const flickerSamples = new Set()
  for (let i = 0; i < 30; i++) {
    flickerSamples.add(lampHealth(0.50, 4.2, i * 0.1).toFixed(4))
  }
  assert.ok(flickerSamples.size >= 3, `partial damage should produce deterministic flicker variations (got ${flickerSamples.size})`)

  // Verify writeSculptedDamageScalars packs [headL, headR, tailL, tailR] cleanly into SCULPTED_POSE_LAYOUT.
  const pose = new Float32Array(SCULPTED_POSE_WORDS)
  writeSculptedDamageScalars(pose, 0, { lampDamage: [1.0, 0.0, 0.45, 0.92] })
  const lp = SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET
  assert.deepEqual([pose[lp], pose[lp + 1], pose[lp + 2], pose[lp + 3]], [1, 0, 0.45, 0.92].map((v) => Math.fround(v)))

  // Asymmetric left/right isolation at +/-20 fine cells (+/-0.5 m).
  const leftBlend = smoothstep(-2.0, 2.0, -20.0)
  const rightBlend = smoothstep(-2.0, 2.0, 20.0)
  assert.equal(leftBlend, 0.0, 'left lamp reads pure left damage channel')
  assert.equal(rightBlend, 1.0, 'right lamp reads pure right damage channel')
  assert.equal(lampHealth(mix(1.0, 0.0, leftBlend), 1.3, 0), 0.0, 'smashed headL kills left lamp')
  assert.equal(lampHealth(mix(1.0, 0.0, rightBlend), 4.2, 0), 1.0, 'smashed headL keeps right lamp 100% intact')

  ok('per-side lampDamage attenuation, monotone flicker curve & left/right isolation')
}

// ── 4. Environmental day/night HDR calibration & hue-preserving soft shoulder ─
{
  const dayExp = 1.08
  const nightExp = 0.65
  const gDay = lampEnvGain(dayExp, litNightWeight(1.0), 0.0)
  const gDryNight = lampEnvGain(nightExp, litNightWeight(0.0), 0.0)
  const gRainNight = lampEnvGain(nightExp, litNightWeight(0.0), 1.0)
  // After multiplying by scene exposure, rainy night > dry night > bright daylight!
  assert.ok(gRainNight * nightExp > gDryNight * nightExp, 'rainy night effective lamp gain exceeds dry night')
  assert.ok(gDryNight * nightExp > gDay * dayExp, 'dry night effective lamp gain exceeds daylight')
  assert.ok(gDay * dayExp > 0.6 && gDay * dayExp < 1.1, `daylight effective lamp gain stays crisp (${(gDay * dayExp).toFixed(3)})`)
  assert.ok(gRainNight * nightExp > 1.2 && gRainNight * nightExp < 2.2, `rainy night effective gain reaches bloom cleanly (${(gRainNight * nightExp).toFixed(3)})`)

  // Soft-shoulder preserves exact hue ratio, identity below knee, strictly <= ceiling.
  const ruby = [6.0, 0.24, 0.12]
  const dayRuby = lampHdrShoulder(ruby, VEHICLE_PBR_LIGHTS_SPEC.lampDayCeiling)
  const nightRuby = lampHdrShoulder(ruby, VEHICLE_PBR_LIGHTS_SPEC.lampNightCeiling)
  assert.ok(Math.max(...dayRuby) <= VEHICLE_PBR_LIGHTS_SPEC.lampDayCeiling + 1e-6, 'day ruby bounded by daylight ceiling')
  assert.ok(Math.max(...nightRuby) > Math.max(...dayRuby), 'night ceiling permits stronger HDR bloom than daylight')
  assert.ok(Math.abs((dayRuby[1] / dayRuby[0]) - (ruby[1] / ruby[0])) < 1e-6, 'HDR shoulder preserves exact ruby hue ratio')
  const extreme = lampHdrShoulder([1e5, 2e4, 1e3], VEHICLE_PBR_LIGHTS_SPEC.lampNightCeiling)
  assert.ok(extreme.every(Number.isFinite) && extreme[0] <= VEHICLE_PBR_LIGHTS_SPEC.lampNightCeiling + 1e-5, 'HDR shoulder bounds extreme inputs')
  const linearLow = lampHdrShoulder([1.0, 0.5, 0.25], 4.2)
  assert.deepEqual(linearLow, [1.0, 0.5, 0.25], 'HDR shoulder is identity below knee (0.55 * ceiling)')

  ok('day/night HDR exposure calibration & hue-preserving luminance soft-shoulder bounds')
}

// ── 5. Generic modelParams cluster 7-segment display & night switch backlight ─
{
  // Synthetic non-Valor manifest params to confirm complete vehicle-agnosticism.
  const syntheticParams = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), {
    lengthMm: 4500,
    authoredLengthMeters: 4.5,
    display: {
      nodeName: 'Cluster.Screen',
      planeOriginMeters: [0.5, 0.9, -0.35],
      planeNormal: [1, 0, 0],
      planeOffsetMm: 0,
      planeHalfThicknessMm: 0.25,
      halfWidthMm: 30,
      centerYMm: 0,
      halfHeightMm: 19,
      emissiveRgb: [1.1, 1.25, 1.4],
    },
  })
  assert.equal(syntheticParams[15], 1, 'displayOrigin.w enabled from manifest')
  assert.equal(syntheticParams[20], 30, 'displayBounds.x packed from manifest')

  // Verify 7-segment digits 0..9 produce distinct masks and valid AA/halo fields.
  const masks = new Set()
  for (let d = 0; d <= 9; d++) {
    let pattern = ''
    for (const [px, py] of [[0, 14.8], [0, 0], [0, -14.8], [-7.3, 7.4], [7.3, 7.4], [-7.3, -7.4], [7.3, -7.4]]) {
      const [core, halo] = sculptedSevenSegField([px, py], d, 0, 19, 0.5)
      assert.ok(core >= 0 && core <= 1 && halo >= 0 && halo <= 1, `7-seg core/halo in [0,1] for digit ${d}`)
      pattern += core > 0.5 ? '1' : '0'
    }
    masks.add(pattern)
  }
  assert.equal(masks.size, 10, 'all 10 decimal digits 0..9 produce distinct 7-segment bit patterns')
  // Multi-digit readout (e.g. 188 vs 42): center bar lit on 88/188, off on 0.
  const [c88] = sculptedSevenSegField([0, 0], 188, 0, 19, 0.5)
  const [c100] = sculptedSevenSegField([0, 0], 100, 0, 19, 0.5)
  assert.ok(c88 > 0.8 && c100 < 0.05, `3-digit center digit distinguishes 8 (${c88.toFixed(2)}) from 0 (${c100.toFixed(2)})`)

  // Verify night switch backlighting ladder: day-off < day-headOn < night-off < night-headOn.
  const switchOut = (bulbsX, day, exp) => {
    const nw = litNightWeight(day)
    const drive = Math.max(clamp(bulbsX, 0, 1) * (0.35 + 0.65 * nw), nw * 0.72)
    const expComp = clamp(0.85 / Math.max(exp, 0.12), 0.72, 1.55)
    const scale = mix(0.42, 1.38 * expComp, drive)
    const ceil = mix(1.35, 2.30, nw)
    const col = lampHdrShoulder([0.6 * scale, 0.55 * scale, 0.5 * scale], ceil)
    return col.map((c) => c * exp)
  }
  const swDayOff = luma(switchOut(0, 1.0, 1.08))
  const swDayOn = luma(switchOut(1, 1.0, 1.08))
  const swNightOff = luma(switchOut(0, 0.0, 0.65))
  const swNightOn = luma(switchOut(1, 0.0, 0.65))
  assert.ok(swDayOff < swDayOn, `daytime headlights gently lift cabin switches (${swDayOff.toFixed(3)} < ${swDayOn.toFixed(3)})`)
  assert.ok(swDayOff < swNightOff && swNightOff < swNightOn, `night switch backlight escalates cleanly (${swDayOff.toFixed(3)} < ${swNightOff.toFixed(3)} < ${swNightOn.toFixed(3)})`)
  assert.ok(swDayOn < 0.85 && swNightOn < 1.60, `switch backlighting stays legible without daylight or night blowout`)

  ok('generic modelParams 7-segment display, digit distinctness & day/night switch backlighting')
}

// ── 6. Weather raindrop beading/streaks AA & wet clearcoat roughness monotonicity ─
{
  const paintMat = { flags: [1, 0, 0, 0], optics: [0.04, 0, 0, 0] }
  const glassMat = { flags: [0, 0, 0, 1], optics: [0.04, 0.85, 0, 0] }
  const cabinMat = { flags: [1, 1, 0, 0], optics: [0.04, 0, 0, 0] }

  // Dry, cabin & far-distance must produce exact [0, 0] rain slope.
  assert.deepEqual(evalWeatherNormalSlope([1.2, 0.7], 0.03, paintMat, [0, 0.8, 0, 0.0], 0.8), [0, 0], 'dry exterior rain slope == 0')
  assert.deepEqual(evalWeatherNormalSlope([1.2, 0.7], 0.03, cabinMat, [0, 0.8, 0, 1.0], 0.8), [0, 0], 'interior cabin rain slope == 0')
  assert.deepEqual(evalWeatherNormalSlope([1.2, 0.7], 0.50, paintMat, [0, 0.8, 0, 1.0], 0.8), [0, 0], 'far fw>=0.5 rain slope == 0')

  // Sample across a grid of panel coordinates in heavy rain at highway speed:
  // close-up produces bounded non-zero beading/streaks, fading to 0 by fw=0.48.
  let closeSum = 0
  let midSum = 0
  let farSum = 0
  let glassFaceSum = 0
  let glassGrazingSum = 0
  for (let i = 0; i < 64; i++) {
    const pt = [0.2 + (i % 8) * 0.43, 0.1 + Math.floor(i / 8) * 0.37]
    const sClose = evalWeatherNormalSlope(pt, 0.03, paintMat, [0, 0.85, 0, 1.0], 0.85, 1.2)
    const sMid = evalWeatherNormalSlope(pt, 0.32, paintMat, [0, 0.85, 0, 1.0], 0.85, 1.2)
    const sFar = evalWeatherNormalSlope(pt, 0.49, paintMat, [0, 0.85, 0, 1.0], 0.85, 1.2)
    const mClose = Math.hypot(sClose[0], sClose[1])
    assert.ok(mClose <= VEHICLE_PBR_LIGHTS_SPEC.rainMaxSlope + 1e-6, `rain slope bounded <= 0.65 (got ${mClose})`)
    closeSum += mClose
    midSum += Math.hypot(sMid[0], sMid[1])
    farSum += Math.hypot(sFar[0], sFar[1])

    const gFace = evalWeatherNormalSlope(pt, 0.03, glassMat, [0, 0.85, 0, 1.0], 0.90, 1.2)
    const gGraz = evalWeatherNormalSlope(pt, 0.03, glassMat, [0, 0.85, 0, 1.0], 0.12, 1.2)
    glassFaceSum += Math.hypot(gFace[0], gFace[1])
    glassGrazingSum += Math.hypot(gGraz[0], gGraz[1])
  }
  assert.ok(closeSum > 0.5, `close-up rain beading/streaks active (sum=${closeSum.toFixed(3)})`)
  assert.ok(closeSum > midSum && midSum > farSum && farSum === 0, `rain slope AA decays smoothly (${closeSum.toFixed(3)} > ${midSum.toFixed(3)} > ${farSum})`)
  assert.ok(glassFaceSum > glassGrazingSum * 2.5, `wetPaneSlope attenuates grazing glass beads (${glassFaceSum.toFixed(3)} vs ${glassGrazingSum.toFixed(3)})`)

  // Wet surface monotonicity: roughness & coatR strictly decrease and albedo darkens monotonically with rain.
  const basePaintSurf = { base: [0.6, 0.5, 0.4, 1], n: [0, 1, 0], rough: 0.28, metal: 0.2, coat: 0.9, coatR: 0.10, spec: 0.04, f0: [0.15, 0.13, 0.11], variance: 0.00001 }
  const matteTrimSurf = { base: [0.35, 0.35, 0.35, 1], n: [0, 1, 0], rough: 0.78, metal: 0.0, coat: 0.0, coatR: 0.30, spec: 0.04, f0: [0.04, 0.04, 0.04], variance: 0 }
  const bareMetalSurf = { base: [0.85, 0.85, 0.85, 1], n: [0, 1, 0], rough: 0.22, metal: 1.0, coat: 0.0, coatR: 0.12, spec: 0.04, f0: [0.85, 0.85, 0.85], variance: 0 }

  let prevRough = Infinity
  let prevCoatR = Infinity
  let prevLum = Infinity
  for (const rain of [0.0, 0.25, 0.5, 0.75, 1.0]) {
    const s = evalWeatherSurface({ boneIdx: 0, m: paintMat, surf: basePaintSurf, motion: [0, 0.5, 0, rain] })
    assert.ok(s.rough >= VEHICLE_PBR_LIGHTS_SPEC.wetMinRoughness && s.rough <= prevRough + 1e-6, `wet rough monotone at rain=${rain}`)
    assert.ok(s.coatR >= VEHICLE_PBR_LIGHTS_SPEC.wetMinRoughness && s.coatR <= prevCoatR + 1e-6, `wet coatR monotone at rain=${rain}`)
    const lum = luma(s.base)
    assert.ok(lum <= prevLum + 1e-6 && lum >= luma(basePaintSurf.base) * VEHICLE_PBR_LIGHTS_SPEC.wetMinAlbedoScale - 1e-5, `wet albedo monotone & bounded at rain=${rain}`)
    prevRough = s.rough
    prevCoatR = s.coatR
    prevLum = lum
  }
  const wetPaint = evalWeatherSurface({ boneIdx: 0, m: paintMat, surf: basePaintSurf, motion: [0, 0.5, 0, 1.0] })
  const wetMatte = evalWeatherSurface({ boneIdx: 0, m: paintMat, surf: matteTrimSurf, motion: [0, 0.5, 0, 1.0] })
  const wetMetal = evalWeatherSurface({ boneIdx: 0, m: paintMat, surf: bareMetalSurf, motion: [0, 0.5, 0, 1.0] })
  assert.ok(wetPaint.rough < basePaintSurf.rough && wetPaint.coatR < basePaintSurf.coatR, 'rain sharpens paint rough & coatR')
  assert.ok(luma(wetMatte.base) / luma(matteTrimSurf.base) < luma(wetPaint.base) / luma(basePaintSurf.base), 'porous matte trim darkens more than glossy clearcoat')
  assert.ok(luma(wetMetal.base) / luma(bareMetalSurf.base) > luma(wetMatte.base) / luma(matteTrimSurf.base), 'bare metal resists porous diffuse darkening')
  assert.ok(wetMatte.coat > 0.4, 'rain film adds liquid clearcoat sheen onto matte trim')

  // Interior cabin, wheel bones & glass albedo stay strictly protected from rain darkening!
  const wetCabin = evalWeatherSurface({ boneIdx: 0, m: cabinMat, surf: matteTrimSurf, motion: [0, 0.5, 0, 1.0] })
  assert.deepEqual(wetCabin.base, matteTrimSurf.base, 'interior cabin albedo strictly untouched in rain')
  assert.equal(wetCabin.rough, matteTrimSurf.rough, 'interior cabin roughness strictly untouched in rain')
  const wetWheel = evalWeatherSurface({ boneIdx: 4, m: paintMat, surf: matteTrimSurf, motion: [0, 0.5, 0, 1.0] })
  assert.deepEqual(wetWheel.base, matteTrimSurf.base, 'wheel bone skipped by weather surface (owned by vehicle-pbr-wheels)')
  const wetGlass = evalWeatherSurface({ boneIdx: 0, m: glassMat, surf: basePaintSurf, motion: [0, 0.5, 0, 1.0] })
  assert.deepEqual(wetGlass.base, basePaintSurf.base, 'exterior glass albedo untouched while roughness sharpens')
  assert.ok(wetGlass.rough < basePaintSurf.rough, 'exterior glass roughness sharpens in rain')

  ok('velocity-aligned raindrop streaks, beading AA, cabin exclusion & wet clearcoat roughness monotonicity')
}

// ── 7. Optional real Dawn WebGPU execution of unmodified VEHICLE_PBR_LIGHTS_WGSL ─
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-pbr-lights-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle PBR Lights GPU Readback</title>',
    }))
    await page.goto(harnessUrl)

    // Pick a panel UV coordinate where close-up raindrop/streak normal slope is guaranteed non-zero.
    let activeRainPanel = [1.0, 0.5]
    for (let i = 0; i < 120; i++) {
      const pt = [0.25 + (i % 12) * 0.27, 0.15 + Math.floor(i / 12) * 0.23]
      const s = evalWeatherNormalSlope(pt, 0.03, { flags: [1, 0, 0, 0], optics: [0.04, 0, 0, 0] }, [0, 0.85, 0, 1.0], 0.85, 0.5)
      if (Math.hypot(s[0], s[1]) > 0.05) {
        activeRainPanel = pt
        break
      }
    }

    const gpuReport = await page.evaluate(async ({ activeRainPanel }) => {
      const [
        { openGpu },
        { LIT_INSTANCED_SHADER_WGSL, LIT_WORDS },
        { HUSK_WORLD_WGSL },
        { SCULPTED_POSE_WGSL, SCULPTED_MATERIAL_WGSL },
        { VEHICLE_PBR_LIGHTS_WGSL },
        { SCULPTED_MODEL_PARAMS_WORDS, SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS },
        { defaultWorkbenchKnobs, packWorkbenchKnobs, WORKBENCH_KNOBS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { GLOBALS_BYTES },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/husk-view.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-pbr-lights.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/tube-lights.ts'),
        import('/page/march.ts'),
      ])

      const { device } = await openGpu()
      const CASE_COUNT = 16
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
${VEHICLE_PBR_LIGHTS_WGSL}

struct ProbeCase {
  restBase: vec4f,   // xyz: rest origin, w: fw step per pixel
  baseEm: vec4f,     // rgb: baseEm, w: nv (or eye offset hint)
  surfBase: vec4f,   // rgb: base albedo, w: rough
  surfMeta: vec4f,   // x: metal, y: coat, z: coatR, w: boneIdx
  idsMeta: vec4f,    // x: matIdx, y: role (ids.z), z: carIdx, w: normalMode (0=+Y, 1=+X)
}
@group(2) @binding(0) var<storage, read> cases: array<ProbeCase>;

struct ProbeV {
  @builtin(position) pos: vec4f,
  @location(0) rest: vec3f,
  @location(1) @interpolate(flat) caseIdx: u32,
}

@vertex fn vs_probe(@builtin(vertex_index) vid: u32, @builtin(instance_index) inst: u32) -> ProbeV {
  let c = cases[inst];
  let qx = f32(vid == 1u || vid == 2u || vid == 4u);
  let qy = f32(vid == 2u || vid == 4u || vid == 5u);
  let x0 = (f32(inst) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let x1 = (f32(inst + 1u) / f32(${CASE_COUNT}u)) * 2.0 - 1.0;
  let ndcX = mix(x0, x1, qx);
  let ndcY = mix(-1.0, 1.0, qy);
  let rest = c.restBase.xyz + vec3f(qx * 4.0 * c.restBase.w, 0.0, qy * 4.0 * c.restBase.w);
  return ProbeV(vec4f(ndcX, ndcY, 0.0, 1.0), rest, inst);
}

struct ProbeOut {
  @location(0) a: vec4f, // top: (em.rgb, length(weatherSlope)), bottom: (wetBase.rgb, wetRough)
  @location(1) b: vec4f, // top: (wetCoatR, wetCoat, fw, exposure), bottom: (em * exposure, 0)
}

@fragment fn fs_probe(pv: ProbeV) -> ProbeOut {
  let c = cases[pv.caseIdx];
  let matIdx = u32(c.idsMeta.x + 0.5);
  let role = u32(c.idsMeta.y + 0.5);
  let carIdx = u32(c.idsMeta.z + 0.5);
  let boneIdx = u32(c.surfMeta.w + 0.5);
  let m = sculptedFinish[matIdx];
  let fw = max(length(dpdx(pv.rest)), length(dpdy(pv.rest)));
  let n = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), c.idsMeta.w > 0.5);
  let nv = clamp(c.baseEm.w, 0.05, 1.0);
  let tangentDir = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), c.idsMeta.w > 0.5);
  let vDir = normalize(n * nv + tangentDir * sqrt(max(1.0 - nv * nv, 0.0)));
  let inV = SculptedV(
    pv.pos,
    u.eye.xyz - vDir * 2.0,
    n,
    vec4f(tangentDir, 1.0),
    vec2f(0.5, 0.5),
    vec4f(1.0),
    vec4u(boneIdx, matIdx, role, 0u),
    vec4f(0.0),
    vec4f(0.0),
    pv.rest,
    carIdx,
    0.0,
  );
  let motion = sculptedPose[carIdx].surface;
  let panel = panelUV(pv.rest, n);
  let weatherSlope = vehiclePbrWeatherNormalSlope(panel, fw, m, motion, nv);
  let surf0 = SculptedSurface(
    vec4f(c.surfBase.rgb, 1.0),
    n,
    c.surfBase.w,
    c.surfMeta.x,
    c.surfMeta.y,
    c.surfMeta.z,
    0.04,
    mix(vec3f(0.04), c.surfBase.rgb, c.surfMeta.x),
    vec3f(0.0),
    c.baseEm.rgb,
    1.0,
    0.0,
    0.0,
    0.0,
  );
  let surf1 = vehiclePbrWeatherSurface(inV, m, surf0, fw, motion);
  let em = vehiclePbrLampEmissive(
    inV,
    m,
    c.baseEm.rgb,
    fw,
    sculptedPose[carIdx].bulbs,
    sculptedPose[carIdx].lampDamage,
  );
  let exposure = u.ambient.w * knobs.lighting0.x;
  let bottom = pv.pos.y >= 2.0;
  return ProbeOut(
    select(vec4f(em, length(weatherSlope)), vec4f(surf1.base.rgb, surf1.rough), bottom),
    select(vec4f(surf1.coatR, surf1.coat, fw, exposure), vec4f(em * exposure, 0.0), bottom),
  );
}
`
      const mod = device.createShaderModule({ code: harnessWgsl })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error')
      if (errs.length) {
        return { compileErrors: errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`) }
      }

      const pipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: mod, entryPoint: 'vs_probe' },
        fragment: {
          module: mod,
          entryPoint: 'fs_probe',
          targets: [{ format: 'rgba32float' }, { format: 'rgba32float' }],
        },
      })

      const knobsBuf = device.createBuffer({ size: WORKBENCH_KNOBS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(knobsBuf, 0, packWorkbenchKnobs(defaultWorkbenchKnobs()))

      // Generic synthetic display uniform params (scale = 40 fine cells/m, display centered at [0.5, 0.9, -0.35] m).
      const modelData = new Float32Array(SCULPTED_MODEL_PARAMS_WORDS)
      modelData.set([40.0, 0.025, 25.0, 0.0], 0)
      modelData.set([0.5, 0.9, -0.35, 1.0], 12) // displayOrigin
      modelData.set([1.0, 0.0, 0.0, 0.0], 16) // displayPlane (x = 0)
      modelData.set([30.0, 0.0, 19.0, 1.0], 20) // displayBounds
      modelData.set([1.2, 1.35, 1.5, 1.0], 24) // displayColor
      const modelBuf = device.createBuffer({ size: modelData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(modelBuf, 0, modelData)

      // 5 cars:
      // car 0: intact, lights ON (bulbs=[1, 0, 0, 88]), rain=1, speed=0.85, gear=D(3)
      // car 1: headL smashed [1, 0, 0, 0], tailL smashed [1, 0, 1, 0], lights ON + brake=1 + reverse=1
      // car 2: partial headL damage [0.5, 0, 0, 0], lights ON, rain=1
      // car 3: dry car (rain=0, speed=0, bulbs=[0, 0, 0, 0], gear=P(0))
      // car 4: brake ON + reverse ON, intact (bulbs=[1, 1, 1, 88], rain=1)
      const poseData = new Float32Array(SCULPTED_POSE_WORDS * 5)
      const initCar = (ci, { bulbs, surface, dash, lampDamage }) => {
        const base = ci * SCULPTED_POSE_WORDS
        for (let b = 0; b < 28; b++) {
          const bo = base + b * 16
          poseData[bo + 0] = 1
          poseData[bo + 5] = 1
          poseData[bo + 10] = 1
          poseData[bo + 15] = 1
        }
        poseData.set(bulbs, base + SCULPTED_POSE_LAYOUT.BULBS_OFFSET)
        poseData.set(surface, base + SCULPTED_POSE_LAYOUT.SURFACE_OFFSET)
        poseData.set(dash, base + SCULPTED_POSE_LAYOUT.DASH_OFFSET)
        poseData.set(lampDamage, base + SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET)
      }
      initCar(0, { bulbs: [1.0, 0.0, 0.0, 88], surface: [0, 0.85, 0, 1.0], dash: [3, 0, 0, 0], lampDamage: [0, 0, 0, 0] })
      initCar(1, { bulbs: [1.0, 1.0, 1.0, 88], surface: [0, 0.85, 0, 1.0], dash: [3, 0, 0, 0], lampDamage: [1.0, 0.0, 1.0, 0.0] })
      initCar(2, { bulbs: [1.0, 0.0, 0.0, 88], surface: [0, 0.85, 0, 1.0], dash: [3, 0, 0, 0], lampDamage: [0.5, 0.0, 0.0, 0.0] })
      initCar(3, { bulbs: [0.0, 0.0, 0.0, 0], surface: [0, 0.0, 0, 0.0], dash: [0, 0, 0, 0], lampDamage: [0, 0, 0, 0] })
      initCar(4, { bulbs: [1.0, 1.0, 1.0, 88], surface: [0, 0.85, 0, 1.0], dash: [3, 0, 0, 0], lampDamage: [0, 0, 0, 0] })
      const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(poseBuf, 0, poseData)

      // 6 materials:
      // 0: exterior paint (flags=[1,0,0,0])
      // 1: exterior headlight projector/DRL (flags=[0,0,0,2])
      // 2: exterior tail_continuous (flags=[0,0,0,3])
      // 3: exterior light_pipe reverse (flags=[0,0,0,5])
      // 4: cabin display/palette (flags=[0,1,1,0])
      // 5: cabin trim/switch (flags=[1,1,0,0])
      const matData = new Float32Array(32 * 6)
      const setMat = (idx, flags, optics = [0.04, 0, 0, 0]) => {
        const o = idx * 32
        matData.set([1, 1, 1, 1], o)
        matData.set([0.3, 0.1, 0.9, 0.08], o + 4)
        matData.set([0, 0, 0, 0], o + 8)
        matData.set(optics, o + 12)
        matData.set([0, 0, 0, 0], o + 16)
        matData.set(flags, o + 20)
      }
      setMat(0, [1, 0, 0, 0])
      setMat(1, [0, 0, 0, 2])
      setMat(2, [0, 0, 0, 3])
      setMat(3, [0, 0, 0, 5])
      setMat(4, [0, 1, 1, 0])
      setMat(5, [1, 1, 0, 0])
      const matBuf = device.createBuffer({ size: matData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(matBuf, 0, matData)

      // 16 probe cases (20 floats = 5 vec4f each):
      const caseData = new Float32Array(CASE_COUNT * 20)
      // Framebuffer pixel (x=1, y=1) has pos=(1.5, 1.5) -> qx=1.5/4, qy=1-1.5/4=2.5/4 (NDC +Y is top).
      const centeredRest = (pt, fw) => [pt[0] - 1.5 * fw, pt[1], pt[2] - 2.5 * fw]
      const setCase = (i, { rest, fw, baseEm, nv = 0.85, surfBase = [0.6, 0.5, 0.4], rough = 0.30, metal = 0.15, coat = 0.8, coatR = 0.10, boneIdx = 0, matIdx, role = 0, carIdx, normalMode = 0 }) => {
        const o = i * 20
        caseData.set([rest[0], rest[1], rest[2], fw], o)
        caseData.set([baseEm[0], baseEm[1], baseEm[2], nv], o + 4)
        caseData.set([surfBase[0], surfBase[1], surfBase[2], rough], o + 8)
        caseData.set([metal, coat, coatR, boneIdx], o + 12)
        caseData.set([matIdx, role, carIdx, normalMode], o + 16)
      }
      // 0: Intact left headlight (car 0, rest.z=-20)
      setCase(0, { rest: [80, 28, -20], fw: 0.05, baseEm: [1.5, 1.55, 1.65], matIdx: 1, role: 1, carIdx: 0, normalMode: 1 })
      // 1: Smashed left headlight (car 1, headL=1.0, rest.z=-20) -> exact 0!
      setCase(1, { rest: [80, 28, -20], fw: 0.05, baseEm: [1.5, 1.55, 1.65], matIdx: 1, role: 1, carIdx: 1, normalMode: 1 })
      // 2: Intact right headlight on SAME car 1 (headL=1.0, headR=0.0, rest.z=+20) -> bright!
      setCase(2, { rest: [80, 28, 20], fw: 0.05, baseEm: [1.5, 1.55, 1.65], matIdx: 1, role: 1, carIdx: 1, normalMode: 1 })
      // 3: Partial damage left headlight (car 2, headL=0.5, rest.z=-20) -> attenuated > 0 & < case 0!
      setCase(3, { rest: [80, 28, -20], fw: 0.05, baseEm: [1.5, 1.55, 1.65], matIdx: 1, role: 1, carIdx: 2, normalMode: 1 })
      // 4: Continuous ruby taillight running (car 0, bulbs.y=0)
      setCase(4, { rest: [-80, 32, -18], fw: 0.05, baseEm: [1.0, 0.04, 0.02], matIdx: 2, role: 2, carIdx: 0, normalMode: 1 })
      // 5: Continuous ruby taillight braking (car 4, bulbs.y=1) -> strictly brighter than case 4!
      setCase(5, { rest: [-80, 32, -18], fw: 0.05, baseEm: [1.0, 0.04, 0.02], matIdx: 2, role: 2, carIdx: 4, normalMode: 1 })
      // 6: Reverse light pipe (car 4, bulbs.z=1, flags.w=5) -> crisp white!
      setCase(6, { rest: [-80, 32, 18], fw: 0.05, baseEm: [0.05, 0.05, 0.05], matIdx: 3, role: 2, carIdx: 4, normalMode: 1 })
      // 7: Smashed left taillight (car 1, tailL=1.0, rest.z=-18) -> exact 0!
      setCase(7, { rest: [-80, 32, -18], fw: 0.05, baseEm: [1.0, 0.04, 0.02], matIdx: 2, role: 2, carIdx: 1, normalMode: 1 })
      // 8: Cabin 7-segment display center stroke of '88' (rest = [0.5, 0.9, -0.35 + 0.0116] * 40 = [20, 36, -13.536])
      // Wait: for 2-digit '88', stepX=23.2, col 1 center is +11.6 mm -> q.z = +11.6 mm -> z_m = -0.35 + 0.0116 = -0.3384 -> rest.z = -13.536!
      // And center horizontal bar is at q.y = 0 -> y_m = 0.9 -> rest.y = 36.0; x on plane q.x = 0 -> rest.x = 20.0!
      setCase(8, { rest: centeredRest([20.0, 36.0, -13.536], 0.004), fw: 0.004, baseEm: [0.0, 0.0, 0.0], matIdx: 4, role: 0, carIdx: 0 })
      // 9: Cabin active gear glyph D (role=11, dash.x=3)
      setCase(9, { rest: [20, 34, -14], fw: 0.02, baseEm: [0.6, 0.65, 0.7], matIdx: 4, role: 11, carIdx: 0 })
      // 10: Cabin inactive gear glyph P (role=8, dash.x=3)
      setCase(10, { rest: [20, 34, -14], fw: 0.02, baseEm: [0.6, 0.65, 0.7], matIdx: 4, role: 8, carIdx: 0 })
      // 11: Cabin backlit switch (flags.y=1, baseEm=[0.6, 0.55, 0.5]) on car 0 (bulbs.x=1)
      setCase(11, { rest: [18, 30, -10], fw: 0.02, baseEm: [0.6, 0.55, 0.5], matIdx: 5, role: 0, carIdx: 0 })
      // 12: Dark unlit cabin leather in heavy rain (flags.y=1, baseEm=[0,0,0], car 0 rain=1) -> 0 em, 0 rain slope, dry rough!
      setCase(12, { rest: centeredRest([activeRainPanel[0], 30, activeRainPanel[1]], 0.03), fw: 0.03, baseEm: [0, 0, 0], surfBase: [0.4, 0.35, 0.3], rough: 0.55, coat: 0.1, coatR: 0.25, matIdx: 5, role: 0, carIdx: 0 })
      // 13: Wet exterior paint in heavy rain + highway speed (car 0 rain=1, speed=0.85, fw=0.03)
      setCase(13, { rest: centeredRest([activeRainPanel[0], 30, activeRainPanel[1]], 0.03), fw: 0.03, baseEm: [0, 0, 0], surfBase: [0.6, 0.5, 0.4], rough: 0.36, metal: 0.1, coat: 0.85, coatR: 0.12, matIdx: 0, role: 0, carIdx: 0 })
      // 14: Dry exterior paint (car 3 rain=0, fw=0.03)
      setCase(14, { rest: centeredRest([activeRainPanel[0], 30, activeRainPanel[1]], 0.03), fw: 0.03, baseEm: [0, 0, 0], surfBase: [0.6, 0.5, 0.4], rough: 0.36, metal: 0.1, coat: 0.85, coatR: 0.12, matIdx: 0, role: 0, carIdx: 3 })
      // 15: Far-distance wet exterior paint (car 0 rain=1, fw=0.52) -> rain slope AA == 0!
      setCase(15, { rest: centeredRest([activeRainPanel[0], 30, activeRainPanel[1]], 0.52), fw: 0.52, baseEm: [0, 0, 0], surfBase: [0.6, 0.5, 0.4], rough: 0.36, metal: 0.1, coat: 0.85, coatR: 0.12, matIdx: 0, role: 0, carIdx: 0 })

      const caseBuf = device.createBuffer({ size: caseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(caseBuf, 0, caseData)

      const runEnvPass = async (dayVal, exposureVal) => {
        const uBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        const uData = new Float32Array(LIT_WORDS)
        uData[68] = 0; uData[69] = 5; uData[70] = 0; uData[71] = 0 // u.eye
        uData[83] = exposureVal // u.ambient.w (words 80..83)
        device.queue.writeBuffer(uBuf, 0, uData)

        const gBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        const gData = new Float32Array(GLOBALS_BYTES / 4)
        gData[11] = 0.5 // g.time
        gData[26] = dayVal // g.day
        device.queue.writeBuffer(gBuf, 0, gData)

        const bg0 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uBuf } },
            { binding: 4, resource: { buffer: knobsBuf } },
            { binding: 15, resource: { buffer: poseBuf } },
            { binding: 16, resource: { buffer: matBuf } },
            { binding: 21, resource: { buffer: modelBuf } },
          ],
        })
        const bg1 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(1),
          entries: [{ binding: 0, resource: { buffer: gBuf } }],
        })
        const bg2 = device.createBindGroup({
          layout: pipe.getBindGroupLayout(2),
          entries: [{ binding: 0, resource: { buffer: caseBuf } }],
        })

        const makeTarget = () => device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const t0 = makeTarget(), t1 = makeTarget()
        const rowBytes = Math.ceil((W * 16) / 256) * 256
        const makeRead = () => device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const r0 = makeRead(), r1 = makeRead()

        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [t0, t1].map((t) => ({
            view: t.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          })),
        })
        pass.setPipeline(pipe)
        pass.setBindGroup(0, bg0)
        pass.setBindGroup(1, bg1)
        pass.setBindGroup(2, bg2)
        pass.draw(6, CASE_COUNT)
        pass.end()
        enc.copyTextureToBuffer({ texture: t0 }, { buffer: r0, bytesPerRow: rowBytes }, [W, H])
        enc.copyTextureToBuffer({ texture: t1 }, { buffer: r1, bytesPerRow: rowBytes }, [W, H])
        device.queue.submit([enc.finish()])

        const readAll = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const [d0, d1] = await Promise.all([readAll(r0), readAll(r1)])
        const stride = rowBytes / 4
        const sampleAt = (arr, ci, y) => {
          const off = y * stride + (ci * 4 + 1) * 4
          return Array.from(arr.subarray(off, off + 4))
        }
        return Array.from({ length: CASE_COUNT }, (_, ci) => ({
          emSlope: sampleAt(d0, ci, 1),
          coatFw: sampleAt(d1, ci, 1),
          wetBaseRough: sampleAt(d0, ci, 2),
          emExp: sampleAt(d1, ci, 2),
        }))
      }

      const night = await runEnvPass(0.0, 0.65)
      const day = await runEnvPass(1.0, 1.08)
      return { compileErrors: [], night, day }
    }, { activeRainPanel })

    check(gpuReport.compileErrors.length === 0, `Dawn GPU compile clean (${gpuReport.compileErrors.length} errors: ${gpuReport.compileErrors.join('; ')})`)
    if (gpuReport.compileErrors.length > 0) {
      await finish('vehicle-pbr-lights-gpu', 1, 'compile failed')
      process.exit(1)
    }
    const { night, day } = gpuReport
    for (let i = 0; i < 16; i++) {
      check(night[i].emSlope.every(Number.isFinite) && night[i].wetBaseRough.every(Number.isFinite), `GPU night case ${i} finite`)
      check(day[i].emSlope.every(Number.isFinite) && day[i].wetBaseRough.every(Number.isFinite), `GPU day case ${i} finite`)
    }
    // Headlights: intact (0) bright, smashed left (1) == 0, intact right on same car (2) bright, partial (3) attenuated!
    check(luma(night[0].emSlope) > 2.0, `GPU intact headlight bright at night (lum=${luma(night[0].emSlope).toFixed(2)})`)
    check(luma(night[1].emSlope) === 0, `GPU smashed headL == 0 (got ${night[1].emSlope.slice(0, 3)})`)
    check(luma(night[2].emSlope) > 2.0, `GPU intact headR unaffected by smashed headL (lum=${luma(night[2].emSlope).toFixed(2)})`)
    check(luma(night[3].emSlope) > 0.05 && luma(night[3].emSlope) < luma(night[0].emSlope) * 0.6, `GPU partial headL damage attenuated (${luma(night[3].emSlope).toFixed(2)} < ${luma(night[0].emSlope).toFixed(2)})`)
    // Day vs rainy-night HDR exposure calibration: rainy night post-exposure headlight > bright daylight, both bounded!
    check(luma(night[0].emExp) > luma(day[0].emExp), `GPU rainy-night headlight blooms brighter than daylight (${luma(night[0].emExp).toFixed(2)} > ${luma(day[0].emExp).toFixed(2)})`)
    check(Math.max(...day[0].emSlope.slice(0, 3)) <= VEHICLE_PBR_LIGHTS_SPEC.lampDayCeiling + 1e-4, `GPU daylight headlight bounded <= ${VEHICLE_PBR_LIGHTS_SPEC.lampDayCeiling}`)

    // Taillights: brake (5) > running (4), ruby hue preserved, reverse (6) crisp white, smashed tailL (7) == 0!
    check(night[5].emSlope[0] > night[4].emSlope[0] * 1.6 && night[5].emSlope[0] > night[5].emSlope[1] * 3.0, `GPU brake escalates ruby taillight (${night[5].emSlope[0].toFixed(2)} > ${night[4].emSlope[0].toFixed(2)})`)
    check(night[6].emSlope[0] > 2.0 && night[6].emSlope[2] > 1.8, `GPU reverse light pipe emits crisp white (${night[6].emSlope.slice(0, 3).map((v) => v.toFixed(2))})`)
    check(luma(night[7].emSlope) === 0, `GPU smashed tailL == 0 (got ${night[7].emSlope.slice(0, 3)})`)

    // Cabin 7-segment display (8), live gear highlight (9 active vs 10 inactive), backlit switch (11 night vs day), dark leather (12)!
    check(luma(night[8].emSlope) > 0.8 && luma(day[8].emSlope) > 0.8, `GPU 7-segment speed '88' readable in day & night (${luma(day[8].emSlope).toFixed(2)} / ${luma(night[8].emSlope).toFixed(2)})`)
    check(luma(night[9].emSlope) > luma(night[10].emSlope) * 1.8, `GPU active gear glyph D brighter than inactive P (${luma(night[9].emSlope).toFixed(2)} vs ${luma(night[10].emSlope).toFixed(2)})`)
    check(luma(night[11].emExp) > luma(day[11].emExp) && Math.max(...night[11].emSlope.slice(0, 3)) <= VEHICLE_PBR_LIGHTS_SPEC.cabinSwitchNightCeiling + 1e-4, `GPU night cabin switch brighter than daylight & bounded (${luma(night[11].emExp).toFixed(2)} > ${luma(day[11].emExp).toFixed(2)})`)
    check(luma(night[12].emSlope) === 0 && night[12].emSlope[3] === 0 && Math.abs(night[12].wetBaseRough[3] - 0.55) < 1e-5, 'GPU dark cabin leather stays unlit & dry in heavy rain')

    // Rain/wet surface coupling: wet paint (13) vs dry paint (14) vs far wet paint (15)!
    check(night[13].emSlope[3] > 0.02 && night[13].emSlope[3] <= 0.6501, `GPU wet exterior paint has active bounded rain slope (${night[13].emSlope[3].toFixed(4)})`)
    check(night[14].emSlope[3] === 0 && Math.abs(night[14].wetBaseRough[3] - 0.36) < 1e-5, 'GPU dry exterior paint has 0 rain slope & untouched roughness')
    check(night[15].emSlope[3] === 0, `GPU far wet exterior paint AA fades rain slope to 0 (got ${night[15].emSlope[3]})`)
    check(night[13].wetBaseRough[3] < night[14].wetBaseRough[3] && night[13].coatFw[0] < night[14].coatFw[0], `GPU rain sharpens paint rough (${night[13].wetBaseRough[3].toFixed(3)} < ${night[14].wetBaseRough[3].toFixed(3)}) & coatR (${night[13].coatFw[0].toFixed(3)} < ${night[14].coatFw[0].toFixed(3)})`)
    check(luma(night[13].wetBaseRough) < luma(night[14].wetBaseRough), `GPU rain darkens wet exterior paint albedo (${luma(night[13].wetBaseRough).toFixed(3)} < ${luma(night[14].wetBaseRough).toFixed(3)})`)

    ok('Dawn WebGPU fragment readback executed unmodified VEHICLE_PBR_LIGHTS_WGSL (16/16 night + 16/16 day cases)')
    await finish('vehicle-pbr-lights-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-pbr-lights-gpu', 1, 'failed')
  }
}

console.log('vehicle-pbr-lights ok')

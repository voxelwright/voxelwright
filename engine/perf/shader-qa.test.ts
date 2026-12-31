// node engine/perf/shader-qa.test.ts --unit
// node --test engine/perf/shader-qa.test.ts
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { encodePng } from './look-dev.ts'
import {
  clearStaleRunArtifacts,
  DEFAULT_EXPOSURE_BOUNDS,
  DEFAULT_FURNACE_THRESHOLDS,
  DEFAULT_SEAM_THRESHOLDS,
  DEFAULT_TEMPORAL_THRESHOLDS,
  evaluateBoundaryContinuity,
  evaluateBrdfFurnaceAnalytical,
  evaluateExposureHistogram,
  evaluateTemporalStability,
  evaluateWhiteFurnace,
  formatMarkdownScorecard,
  LIGHTING_CONDITIONS,
  matchLightingConditionFromFilename,
  pinholeFocalPx,
  QA_CHECKS,
  QA_LIGHTING_PRESETS,
  VOXELWRIGHT_FURNACE_THRESHOLDS,
  WHITE_FURNACE_ROUGHNESS_SWEEP,
  yawStepToShiftPx,
  type SrgbFrame,
  type WhiteFurnaceSample,
} from './shader-qa.ts'

function temporary(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'shader-qa-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function solidFrame(width: number, height: number, r: number, g = r, b = r, label = 'solid'): SrgbFrame {
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255
  }
  return { rgba, width, height, label }
}

function linearToSrgbByte(v: number): number {
  const c = Math.max(0, Math.min(1, v))
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055
  return Math.max(0, Math.min(255, Math.round(s * 255)))
}

function rampFrame(width: number, height: number, minVal: number, maxVal: number, horizontal = true, label = 'ramp'): SrgbFrame {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = horizontal ? x / Math.max(1, width - 1) : y / Math.max(1, height - 1)
      const v = Math.max(0, Math.min(255, Math.round(minVal + (maxVal - minVal) * t)))
      const i = (y * width + x) * 4
      rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 255
    }
  }
  return { rgba, width, height, label }
}

/** High-contrast textured building facade shifted rigidly by `shiftX` pixels. */
function texturedFacade(width: number, height: number, shiftX: number, label = 'facade'): SrgbFrame {
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = x - shiftX
      const windowX = ((u % 12) + 12) % 12
      const windowY = y % 10
      const isWindow = windowX >= 3 && windowX <= 7 && windowY >= 2 && windowY <= 6
      const isTrim = windowX === 2 || windowX === 8
      const val = isWindow ? 32 : isTrim ? 215 : 148
      const i = (y * width + x) * 4
      rgba[i] = val; rgba[i + 1] = val; rgba[i + 2] = val; rgba[i + 3] = 255
    }
  }
  return { rgba, width, height, label }
}

function uniformHdr(width: number, height: number, value: number, channels: 3 | 4 = 3): Float32Array {
  const out = new Float32Array(width * height * channels)
  for (let p = 0; p < width * height; p++) {
    const i = p * channels
    out[i] = value; out[i + 1] = value; out[i + 2] = value
    if (channels === 4) out[i + 3] = 1
  }
  return out
}

// Reject browser/server dependencies at resolution time, including transitive imports.
const lazyGuard = `import { registerHooks } from 'node:module'
registerHooks({resolve(specifier, context, next) {
  if (/playwright|test\\/(kit|sf-overlay)\\.mjs|lib\\/mirror\\.ts|sf\\/street-frame\\.ts|player\\/serve\\.ts/.test(specifier)) {
    process.exit(99)
  }
  return next(specifier, context)
}})`

function cli(...args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(lazyGuard), join(import.meta.dirname, 'shader-qa.ts'), ...args],
    { encoding: 'utf8' },
  )
}

// ---------------------------------------------------------------------------
// 1. White Furnace Tests (Blocker 1, #7, #9)
// ---------------------------------------------------------------------------

test('white furnace passes energy-conserving dome across full roughness sweep', () => {
  const samples: WhiteFurnaceSample[] = []
  for (const material of ['dielectric', 'metallic'] as const) {
    for (const roughness of WHITE_FURNACE_ROUGHNESS_SWEEP) {
      const val = 0.99 - roughness * 0.04
      samples.push({ roughness, material, width: 4, height: 4, channels: 3, data: uniformHdr(4, 4, val) })
    }
  }
  const report = evaluateWhiteFurnace(samples)
  assert.equal(report.pass, true)
  assert.equal(report.totalNonFinite, 0)
  assert.equal(report.totalNegative, 0)
  assert.ok(report.worstMaxRadiance <= 1 + DEFAULT_FURNACE_THRESHOLDS.maxGainTolerance)
  assert.ok(report.worstMinMeanRadiance >= DEFAULT_FURNACE_THRESHOLDS.minMeanRadiance)
  assert.ok(report.worstMinRadiance >= DEFAULT_FURNACE_THRESHOLDS.minAngleRadiance)
  assert.equal(report.samples.length, 12)
})

test('white furnace rejects energy gain (1.15), dark grazing collapse (0.40), per-angle grazing collapse, and NaN/negative pixels', () => {
  const gain = evaluateWhiteFurnace([
    { roughness: 0.4, material: 'metallic', width: 4, height: 4, channels: 3, data: uniformHdr(4, 4, 1.15) },
  ])
  assert.equal(gain.pass, false)
  assert.ok(gain.worstMaxRadiance > 1.14)
  assert.equal(gain.samples[0].energyGainViolations, 16)
  assert.match(gain.failures[0], /energy gain/)

  const loss = evaluateWhiteFurnace([
    { roughness: 0.8, material: 'metallic', width: 4, height: 4, channels: 3, data: uniformHdr(4, 4, 0.40) },
  ])
  assert.equal(loss.pass, false)
  assert.ok(loss.worstMinMeanRadiance < 0.41)
  assert.match(loss.failures[0], /energy loss/)

  // Per-angle grazing collapse: 15 angles at 1.0 + 3 angles at 0.05 has mean ~0.84 (>= 0.70) yet MUST FAIL minAngleRadiance!
  const grazing = new Float32Array(18 * 3)
  for (let i = 0; i < 18; i++) {
    const v = i < 3 ? 0.05 : 1.0
    grazing[i * 3] = v; grazing[i * 3 + 1] = v; grazing[i * 3 + 2] = v
  }
  const grazingRes = evaluateWhiteFurnace([
    { roughness: 0.6, material: 'metallic', width: 18, height: 1, channels: 3, data: grazing },
  ])
  assert.equal(grazingRes.pass, false)
  assert.ok(grazingRes.samples[0].meanRadiance > DEFAULT_FURNACE_THRESHOLDS.minMeanRadiance)
  assert.equal(grazingRes.samples[0].grazingCollapseViolations, 3)
  assert.match(grazingRes.failures.join(' '), /grazing\/angle energy collapse/)

  const nanBuf = uniformHdr(4, 4, 0.95)
  nanBuf[3] = Number.NaN
  const nanRes = evaluateWhiteFurnace([
    { roughness: 0.2, material: 'dielectric', width: 4, height: 4, channels: 3, data: nanBuf },
  ])
  assert.equal(nanRes.pass, false)
  assert.equal(nanRes.totalNonFinite, 1)
  assert.match(nanRes.failures[0], /non-finite/)

  const negBuf = uniformHdr(4, 4, 0.95)
  negBuf[6] = -0.01
  const negRes = evaluateWhiteFurnace([
    { roughness: 0.2, material: 'dielectric', width: 4, height: 4, channels: 3, data: negBuf },
  ])
  assert.equal(negRes.pass, false)
  assert.equal(negRes.totalNegative, 1)
  assert.match(negRes.failures[0], /negative/)

  // maxNonFinite and maxNegative are strictly pinned to 0 and cannot be relaxed.
  const okSample: WhiteFurnaceSample = { roughness: 0.2, material: 'metallic', width: 2, height: 2, channels: 3, data: uniformHdr(2, 2, 0.98) }
  assert.throws(() => evaluateWhiteFurnace([okSample], { maxNonFinite: 1 }), /pinned to 0/)
  assert.throws(() => evaluateWhiteFurnace([okSample], { maxNegative: 1 }), /pinned to 0/)
})

test('analytical Voxelwright evalLocalGgxBrdf furnace separates strict metallic conservation from wrapped dielectric bound', () => {
  const report = evaluateBrdfFurnaceAnalytical({ sampleCount: 256 })
  assert.equal(report.pass, true, report.failures.join('; '))
  assert.equal(report.totalNonFinite, 0)
  assert.equal(report.totalNegative, 0)
  assert.equal(report.samples.length, WHITE_FURNACE_ROUGHNESS_SWEEP.length * 2)

  const metallicSamples = report.samples.filter((s) => s.material === 'metallic')
  const dielectricSamples = report.samples.filter((s) => s.material === 'dielectric')
  // Metals obey strict <= 1.05 energy conservation (matching ggxMultiScatterComp's 4.1% fit).
  for (const s of metallicSamples) {
    assert.ok(s.maxRadiance <= 1.05, `${s.label} metallic max=${s.maxRadiance} > 1.05`)
    assert.ok(s.minRadiance >= 0.90, `${s.label} metallic min=${s.minRadiance} < 0.90`)
    assert.equal(s.upperBound, 1 + VOXELWRIGHT_FURNACE_THRESHOLDS.maxGainTolerance)
  }
  // Dielectrics reflect the real pow(ndl, 0.72) wrap + grazing 1-F(V.H): mean <= 1.32, grazing peak <= 1.60.
  assert.ok(dielectricSamples.some((s) => s.meanRadiance > 1.10), 'expected evalLocalGgxBrdf pow(ndl,0.72) dielectric wrap > 1.10')
  for (const s of dielectricSamples) {
    assert.ok(s.meanRadiance <= 1.32, `${s.label} dielectric mean=${s.meanRadiance} > 1.32`)
    assert.ok(s.maxRadiance <= 1.60, `${s.label} dielectric max=${s.maxRadiance} > 1.60`)
    assert.equal(s.upperBound, VOXELWRIGHT_FURNACE_THRESHOLDS.maxDielectricRadiance)
  }
})

// ---------------------------------------------------------------------------
// 2. Exposure, Albedo & Linearized Luminance Parity Tests (Blocker 4, #12, #13)
// ---------------------------------------------------------------------------

test('exposure histogram linearizes sRGB identically to linear HDR and reports hdrSanity honestly', () => {
  // Build identical linear ramp in [0.02 .. 0.80] as Float32Array HDR and as 8-bit sRGB PNG buffer.
  const n = 64
  const hdr = new Float32Array(n * 3)
  const rgba = Buffer.alloc(n * 4)
  for (let i = 0; i < n; i++) {
    const lin = 0.02 + (i / (n - 1)) * 0.78
    hdr[i * 3] = lin; hdr[i * 3 + 1] = lin; hdr[i * 3 + 2] = lin
    const b = linearToSrgbByte(lin)
    rgba[i * 4] = b; rgba[i * 4 + 1] = b; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255
  }
  const rep = evaluateExposureHistogram([
    { condition: 'noon', label: 'hdr-ramp', width: n, height: 1, channels: 3, data: hdr },
    { condition: 'noon', label: 'srgb-ramp', width: n, height: 1, rgba },
  ])
  assert.equal(rep.pass, true, rep.failures.join('; '))
  assert.equal(rep.hdrSanity, 'partial')
  const [hdrRes, srgbRes] = rep.frames
  assert.equal(hdrRes.hdrSanity, 'checked')
  assert.equal(hdrRes.nonFiniteCount, 0)
  assert.equal(hdrRes.negativeCount, 0)
  assert.equal(srgbRes.hdrSanity, 'not-measured')
  assert.equal(srgbRes.nonFiniteCount, null)
  assert.equal(srgbRes.negativeCount, null)
  assert.ok(Math.abs(hdrRes.p50 - srgbRes.p50) < 0.005, `HDR p50=${hdrRes.p50} vs sRGB p50=${srgbRes.p50}`)
  assert.ok(
    Math.abs(hdrRes.dynamicRangeStops - srgbRes.dynamicRangeStops) < 0.08,
    `HDR stops=${hdrRes.dynamicRangeStops} vs sRGB stops=${srgbRes.dynamicRangeStops}`,
  )
})

test('exposure histogram passes valid noon/night and fails clipped plaster, crushed noon, and HDR NaN/Inf', () => {
  const noon = rampFrame(32, 16, 40, 225, true, 'sf-noon')
  const night = rampFrame(32, 16, 10, 120, true, 'sf-night')
  const ok = evaluateExposureHistogram([
    { condition: 'noon', ...noon },
    { condition: 'night', ...night },
  ])
  assert.equal(ok.pass, true, ok.failures.join('; '))
  assert.equal(ok.hdrSanity, 'not-measured')
  assert.equal(ok.totalNonFinite, null)
  assert.ok(ok.frames[0].p50 >= DEFAULT_EXPOSURE_BOUNDS.noon.minP50)
  assert.ok(ok.frames[0].dynamicRangeStops > 4)

  // >10% clipped white plaster on a noon frame
  const clipped = rampFrame(20, 10, 50, 200, true, 'noon-clipped')
  for (let p = 0; p < 30; p++) {
    clipped.rgba[p * 4] = 255; clipped.rgba[p * 4 + 1] = 255; clipped.rgba[p * 4 + 2] = 255
  }
  const clipReport = evaluateExposureHistogram([{ condition: 'noon', ...clipped }])
  assert.equal(clipReport.pass, false)
  assert.ok(clipReport.frames[0].clippedHighlightPct >= 15)
  assert.match(clipReport.failures.join(' '), /clipped highlights/)

  // Crushed-black noon
  const crushed = solidFrame(16, 16, 1, 1, 1, 'noon-crushed')
  const crushReport = evaluateExposureHistogram([{ condition: 'noon', ...crushed }])
  assert.equal(crushReport.pass, false)
  assert.equal(crushReport.frames[0].crushedBlackPct, 100)
  assert.match(crushReport.failures.join(' '), /crushed blacks/)

  // HDR NaN + Inf + negative
  const hdr = new Float32Array(16 * 3)
  for (let p = 0; p < 16; p++) {
    const v = 0.05 + (p / 15) * 0.65
    hdr[p * 3] = v; hdr[p * 3 + 1] = v; hdr[p * 3 + 2] = v
  }
  hdr[0] = Number.NaN
  hdr[3] = Number.POSITIVE_INFINITY
  hdr[6] = -0.05
  const hdrReport = evaluateExposureHistogram([
    { condition: 'noon', label: 'hdr-bad', width: 16, height: 1, channels: 3, data: hdr },
  ])
  assert.equal(hdrReport.pass, false)
  assert.equal(hdrReport.hdrSanity, 'checked')
  assert.equal(hdrReport.totalNonFinite, 2)
  assert.equal(hdrReport.totalNegative, 1)
})

test('overcast preset uses real cloud=1/fog=0 weather and whole-token condition matcher rejects ambiguous names', () => {
  const overcast = QA_LIGHTING_PRESETS.find((p) => p.condition === 'overcast')
  assert.ok(overcast)
  assert.equal(overcast.cloud, 1)
  assert.equal(overcast.fog, 0)
  assert.equal(overcast.rain, 0)

  assert.equal(matchLightingConditionFromFilename('clay-noon.png'), 'noon')
  assert.equal(matchLightingConditionFromFilename('sf_golden-hour_01.png'), 'golden-hour')
  assert.equal(matchLightingConditionFromFilename('afternoon.png'), null)
  assert.throws(() => matchLightingConditionFromFilename('rain-night.png'), /Ambiguous lighting condition/)
})

// ---------------------------------------------------------------------------
// 3. Temporal Stability, Reprojected Pan Shimmer & Ghosting Tests (Blockers 2 & 3)
// ---------------------------------------------------------------------------

test('reprojected pan shimmer passes clean 1px/4px/8px textured facade pans and fails injected edge shimmer', () => {
  for (const shift of [1, 4, 8]) {
    const pan = [0, 1, 2, 3, 4].map((t) => texturedFacade(80, 32, t * shift, `pan-${shift}-${t}`))
    // With known shift
    const knownRes = evaluateTemporalStability({ pan, panShiftPx: shift })
    assert.equal(knownRes.pass, true, `known shift=${shift} failed: ${knownRes.failures.join('; ')}`)
    assert.equal(knownRes.shimmer?.shiftMode, 'known')
    assert.equal(knownRes.shimmer?.edgeShimmerMean, 0)
    assert.equal(knownRes.ghostStatus, 'unmeasured')

    // With automatic shift estimation (no panShiftPx supplied)
    const estRes = evaluateTemporalStability({ pan })
    assert.equal(estRes.pass, true, `estimated shift=${shift} failed: ${estRes.failures.join('; ')}`)
    assert.equal(estRes.shimmer?.shiftMode, 'estimated')
    assert.equal(estRes.shimmer?.edgeShimmerMean, 0)
  }

  // Inject alternating shimmer/fireflies along the translating facade's window edges -> MUST FAIL!
  const shimmeringPan = [0, 1, 2, 3, 4].map((t) => {
    const f = texturedFacade(80, 32, t * 4, `shimmer-${t}`)
    if (t % 2 === 1) {
      for (let y = 4; y < 28; y++) {
        for (let x = 20; x < 60; x++) {
          const i = (y * 80 + x) * 4
          if (f.rgba[i] === 215 || f.rgba[i] === 32) {
            f.rgba[i] = 255; f.rgba[i + 1] = 255; f.rgba[i + 2] = 255
          }
        }
      }
    }
    return f
  })
  const shimmerFail = evaluateTemporalStability({ pan: shimmeringPan, panShiftPx: 4 })
  assert.equal(shimmerFail.pass, false)
  assert.ok((shimmerFail.shimmer?.edgeShimmerMean ?? 0) > DEFAULT_TEMPORAL_THRESHOLDS.maxEdgeShimmerMean)
  assert.ok(yawStepToShiftPx(0.01, 1280, 720, 60) < 0)
})

test('per-pixel projective yaw reprojection passes a 0.008 rad perspective-rotated textured facade with wide margin', () => {
  const width = 160
  const height = 90
  const fovDeg = 60
  const yawStep = 0.008
  const focalPx = pinholeFocalPx(width, height, fovDeg, 'vertical')
  const cx = (width - 1) * 0.5
  const cy = (height - 1) * 0.5

  // Render an analytic 3D planar textured facade at z = 1 under exact perspective camera yaw rotation.
  const renderAtYaw = (yaw: number, idx: number): SrgbFrame => {
    const rgba = Buffer.alloc(width * height * 4)
    const cosY = Math.cos(yaw)
    const sinY = Math.sin(yaw)
    for (let y = 0; y < height; y++) {
      const rayY = (y - cy) / focalPx
      for (let x = 0; x < width; x++) {
        const rayX = (x - cx) / focalPx
        // Rotate camera ray by +yaw around Y into world space: (wx, wy, wz)
        const wx = rayX * cosY + sinY
        const wz = -rayX * sinY + cosY
        // Intersect plane wz = 1 -> world coords (u, v)
        const u = wx / wz
        const v = rayY / wz
        // Smooth band-limited architectural facade (pilasters + window bays)
        const bay = 0.5 + 0.5 * Math.sin(u * 26)
        const floorBand = 0.5 + 0.5 * Math.sin(v * 20)
        const lum = Math.round(55 + 150 * (0.65 * bay + 0.35 * floorBand))
        const i = (y * width + x) * 4
        rgba[i] = lum; rgba[i + 1] = lum; rgba[i + 2] = lum; rgba[i + 3] = 255
      }
    }
    return { rgba, width, height, label: `yaw-${idx}` }
  }

  const pan = [0, 1, 2, 3, 4].map((t) => renderAtYaw(t * yawStep, t))
  const res = evaluateTemporalStability({
    pan,
    panYawStepRad: yawStep,
    panFovDeg: fovDeg,
    panFovAxis: 'vertical',
    steppedPan: true,
  })
  assert.equal(res.pass, true, res.failures.join('; '))
  assert.equal(res.shimmer?.shiftMode, 'projective-yaw')
  assert.equal(res.shimmer?.steppedPan, true)
  assert.ok(
    (res.shimmer?.edgeShimmerMean ?? 1) < 0.008,
    `expected projective yaw shimmer < 0.008, got ${res.shimmer?.edgeShimmerMean}`,
  )
})

test('temporal stability rejects short pan/still/ghost sequences, 0-sample ghosting, and catches 95% ghost trails', () => {
  // Never silently return pass=true on 1-frame pan!
  assert.throws(() => evaluateTemporalStability({ pan: [solidFrame(8, 8, 100)] }), /requires at least 3 frames/)
  assert.throws(() => evaluateTemporalStability({ still: [solidFrame(8, 8, 100)] }), /requires at least 2 frames/)
  // 2-frame maskless ghost without explicit background must be rejected!
  assert.throws(
    () => evaluateTemporalStability({ ghost: { frames: [solidFrame(8, 8, 50), solidFrame(8, 8, 50)] } }),
    /at least 3 frames/,
  )

  // 3 identical frames -> 0 wake samples -> MUST FAIL (never silently pass!)
  const zeroWake = evaluateTemporalStability({
    ghost: { frames: [solidFrame(8, 8, 50), solidFrame(8, 8, 50), solidFrame(8, 8, 50)] },
  })
  assert.equal(zeroWake.pass, false)
  assert.equal(zeroWake.ghost?.trailSampleCount, 0)
  assert.equal(zeroWake.ghostStatus, 'unmeasured')
  assert.match(zeroWake.failures[0], /0 wake samples/)

  // Heavy 95% ghost trail in maskless 3-frame [bg, occupied, 95%-stuck-trail] MUST FAIL!
  const bg = solidFrame(16, 8, 40)
  const occupied = solidFrame(16, 8, 40)
  const heavyTrail = solidFrame(16, 8, 40)
  const cleanCleared = solidFrame(16, 8, 40)
  for (let y = 0; y < 8; y++) {
    for (let x = 2; x < 8; x++) {
      const i = (y * 16 + x) * 4
      occupied.rgba[i] = 240; occupied.rgba[i + 1] = 240; occupied.rgba[i + 2] = 240
      // 95% of the delta (40 + 0.95 * 200 = 230) remains stuck as a TAA trail!
      heavyTrail.rgba[i] = 230; heavyTrail.rgba[i + 1] = 230; heavyTrail.rgba[i + 2] = 230
    }
  }
  const heavyFail = evaluateTemporalStability({ ghost: { frames: [bg, occupied, heavyTrail] } })
  assert.equal(heavyFail.pass, false)
  assert.equal(heavyFail.ghostStatus, 'measured')
  assert.equal(heavyFail.ghost?.trailSampleCount, 48)
  assert.ok((heavyFail.ghost?.ghostTrailMean ?? 0) > 0.7)

  const cleanPass = evaluateTemporalStability({ ghost: { frames: [bg, occupied, cleanCleared] } })
  assert.equal(cleanPass.pass, true)
  assert.equal(cleanPass.ghostStatus, 'measured')
  assert.equal(cleanPass.ghost?.ghostTrailMean, 0)
})

test('still-camera stability catches boil and passes identical still frames', () => {
  const base = rampFrame(16, 16, 30, 210)
  const pass = evaluateTemporalStability({ still: [base, base, base, base] })
  assert.equal(pass.pass, true)
  assert.equal(pass.still?.stillMeanStd, 0)

  const a = solidFrame(16, 16, 40), b = solidFrame(16, 16, 220)
  const fail = evaluateTemporalStability({ still: [a, b, a, b] })
  assert.equal(fail.pass, false)
  assert.ok((fail.still?.boilPixelPct ?? 0) > 90)
})

// ---------------------------------------------------------------------------
// 4. Boundary Continuity / Seam Validation Tests (Blocker 5)
// ---------------------------------------------------------------------------

test('boundary continuity passes smooth ramp, fails abrupt step, and rejects fractional range or huge bandWidth', () => {
  const smooth = rampFrame(32, 32, 40, 220, false, 'smooth-vertical')
  const passReport = evaluateBoundaryContinuity(smooth, [
    { name: 'near-far-smooth', orientation: 'horizontal', position: 16, bandWidth: 4 },
  ])
  assert.equal(passReport.pass, true, passReport.failures.join('; '))
  assert.equal(passReport.nearFarSeamStatus, 'measured')
  assert.ok(passReport.seams[0].seamLumaRatio <= DEFAULT_SEAM_THRESHOLDS.maxSeamRatio)

  // Horizon-only seam check honestly reports nearFarSeamStatus = 'not-measured'
  const horizonOnly = evaluateBoundaryContinuity(smooth, [
    { name: 'camera-horizon', orientation: 'horizontal', position: 16, bandWidth: 4, source: 'camera-horizon' },
  ])
  assert.equal(horizonOnly.pass, true)
  assert.equal(horizonOnly.nearFarSeamStatus, 'not-measured')

  // Only a whole word names a near/far seam: 'linear' and 'farm' hold the letters and are not one.
  const statusOf = (name: string, source?: string) => evaluateBoundaryContinuity(smooth, [
    { name, orientation: 'horizontal', position: 16, bandWidth: 4, ...(source ? { source } : {}) },
  ]).nearFarSeamStatus
  for (const name of ['linear-ramp', 'farm-road', 'nearest-filter']) assert.equal(statusOf(name), 'not-measured', name)
  for (const name of ['near-far', 'FAR tile edge', 'near_far_band', 'voxel/impostor']) assert.equal(statusOf(name), 'measured', name)
  assert.equal(statusOf('band-1', 'near-voxel-far-impostor'), 'measured')

  // Abrupt brightness step across horizontal seam at y = 16
  const stepped = solidFrame(32, 32, 90, 90, 90, 'stepped-seam')
  for (let y = 16; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const i = (y * 32 + x) * 4
      stepped.rgba[i] = 170; stepped.rgba[i + 1] = 170; stepped.rgba[i + 2] = 170
    }
  }
  const failReport = evaluateBoundaryContinuity(stepped, [
    { name: 'near-voxel-far-impostor', orientation: 'horizontal', position: 16, bandWidth: 4 },
  ])
  assert.equal(failReport.pass, false)
  assert.ok(failReport.seams[0].seamLumaRatio > 20)

  // Blocker 5 regressions: fractional rangeStart, NaN rangeEnd, and huge bandWidth MUST throw immediately!
  assert.throws(
    () => evaluateBoundaryContinuity(smooth, [{ name: 'bad-range', orientation: 'horizontal', position: 16, rangeStart: 0.5 }]),
    /safe integers/,
  )
  assert.throws(
    () => evaluateBoundaryContinuity(smooth, [{ name: 'nan-range', orientation: 'horizontal', position: 16, rangeEnd: Number.NaN }]),
    /safe integers/,
  )
  assert.throws(
    () => evaluateBoundaryContinuity(smooth, [{ name: 'huge-band', orientation: 'horizontal', position: 16, bandWidth: 2_000_000_000 }]),
    /bandWidth/,
  )
})

// ---------------------------------------------------------------------------
// 5. CLI Contract, Threshold Parity, Symlink/Hardlink Guard & Lazy-Import Tests
// ---------------------------------------------------------------------------

test('CLI list and --help work offline with zero browser/Playwright imports', () => {
  const help = cli('--help')
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /shader-qa/)

  const listed = cli('list', '--json')
  assert.equal(listed.status, 0, listed.stderr)
  const parsed = JSON.parse(listed.stdout)
  assert.deepEqual(parsed.checks, [...QA_CHECKS])
  assert.deepEqual(parsed.lightingConditions, [...LIGHTING_CONDITIONS])
  assert.deepEqual(parsed.roughnessSweep, [...WHITE_FURNACE_ROUGHNESS_SWEEP])
  assert.equal(parsed.thresholds.voxelwrightFurnace.maxDielectricRadiance, 1.60)
  assert.equal(parsed.thresholds.voxelwrightFurnace.maxDielectricMeanRadiance, 1.32)
})

test('CLI analyze preserves furnace.json thresholds, guards symlink/hardlink overwrites, and rejects ambiguous exposure/bad seams', (t) => {
  const dir = temporary(t)
  const captures = join(dir, 'captures')
  const expDir = join(captures, 'exposure')
  const stillDir = join(captures, 'temporal', 'still')
  const panDir = join(captures, 'temporal', 'pan')
  mkdirSync(expDir, { recursive: true })
  mkdirSync(stillDir, { recursive: true })
  mkdirSync(panDir, { recursive: true })

  // Furnace JSON persisting VOXELWRIGHT_FURNACE_THRESHOLDS (Blocker 7 parity between run & analyze)
  const furnacePath = join(captures, 'furnace.json')
  writeFileSync(
    furnacePath,
    JSON.stringify({
      thresholds: VOXELWRIGHT_FURNACE_THRESHOLDS,
      samples: [
        { roughness: 0.2, material: 'dielectric', width: 2, height: 2, channels: 3, data: Array(12).fill(1.22) },
        { roughness: 0.6, material: 'metallic', width: 2, height: 2, channels: 3, data: Array(12).fill(1.01) },
      ],
    }),
  )
  // Valid exposure frames + unrelated afternoon.png (must be ignored by whole-token matching)
  const noon = rampFrame(24, 12, 40, 220)
  const night = rampFrame(24, 12, 10, 110)
  writeFileSync(join(expDir, 'noon.png'), encodePng(noon.rgba, noon.width, noon.height))
  writeFileSync(join(expDir, 'night.png'), encodePng(night.rgba, night.width, night.height))
  writeFileSync(join(expDir, 'afternoon.png'), encodePng(solidFrame(8, 8, 0).rgba, 8, 8))

  // Valid temporal frames with pan-meta.json
  const basePng = encodePng(noon.rgba, noon.width, noon.height)
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(stillDir, `s${i}.png`), basePng)
    const f = texturedFacade(64, 24, i * 4)
    writeFileSync(join(panDir, `p${i}.png`), encodePng(f.rgba, f.width, f.height))
  }
  writeFileSync(join(panDir, 'pan-meta.json'), JSON.stringify({ dxPx: 4, dyPx: 0 }))

  // Valid smooth seams.json
  const smooth = rampFrame(24, 24, 40, 200, false)
  writeFileSync(join(captures, 'seam.png'), encodePng(smooth.rgba, smooth.width, smooth.height))
  writeFileSync(
    join(captures, 'seams.json'),
    JSON.stringify({ image: 'seam.png', seams: [{ name: 'horizon', orientation: 'horizontal', position: 12, bandWidth: 3 }] }),
  )

  const outMd = join(dir, 'scorecard.md')
  const passRun = cli('analyze', '--dir', captures, '--md', '--out', outMd, '--strict')
  assert.equal(passRun.status, 0, passRun.stderr)
  assert.match(passRun.stdout, /# Shader QA Scorecard — PASS/)
  assert.match(passRun.stdout, /hdrSanity=not-measured/)
  assert.match(passRun.stdout, /ghost=unmeasured/)
  assert.equal(readFileSync(outMd, 'utf8'), passRun.stdout)

  // Overwriting an input file via direct path, symlink, OR hardlink MUST exit 2 without touching input!
  const originalFurnace = readFileSync(furnacePath, 'utf8')
  const symOut = join(dir, 'furnace-symlink.json')
  const hardOut = join(dir, 'furnace-hardlink.json')
  symlinkSync(furnacePath, symOut)
  linkSync(furnacePath, hardOut)
  for (const target of [furnacePath, symOut, hardOut]) {
    const res = cli('analyze', '--dir', captures, '--out', target)
    assert.equal(res.status, 2, `expected exit 2 when --out aliases input via ${target}`)
    assert.match(res.stderr, /overwrite input/)
  }
  assert.equal(readFileSync(furnacePath, 'utf8'), originalFurnace)

  // Ambiguous exposure filename rain-night.png -> exit 2
  const ambigDir = join(dir, 'ambig-exp')
  mkdirSync(ambigDir)
  writeFileSync(join(ambigDir, 'rain-night.png'), basePng)
  assert.equal(cli('analyze', '--exposure', ambigDir).status, 2)

  // Bad seams.json (fractional rangeStart & huge bandWidth) -> exit 2
  const badSeamsA = join(dir, 'bad-seams-a.json')
  writeFileSync(badSeamsA, JSON.stringify({ image: join(captures, 'seam.png'), seams: [{ name: 's', orientation: 'horizontal', position: 12, rangeStart: 0.5 }] }))
  assert.equal(cli('analyze', '--seams', badSeamsA).status, 2)

  const badSeamsB = join(dir, 'bad-seams-b.json')
  writeFileSync(badSeamsB, JSON.stringify({ image: join(captures, 'seam.png'), seams: [{ name: 's', orientation: 'horizontal', position: 12, bandWidth: 2_000_000_000 }] }))
  assert.equal(cli('analyze', '--seams', badSeamsB).status, 2)

  // Bad furnace.json attempting to relax maxNonFinite or maxNegative above 0 -> exit 2!
  const badFurnaceA = join(dir, 'bad-furnace-nan.json')
  writeFileSync(badFurnaceA, JSON.stringify({
    thresholds: { maxNonFinite: 1 },
    samples: [{ roughness: 0.2, material: 'metallic', width: 2, height: 2, channels: 3, data: Array(12).fill(0.98) }],
  }))
  assert.equal(cli('analyze', '--furnace', badFurnaceA).status, 2)

  const badFurnaceB = join(dir, 'bad-furnace-neg.json')
  writeFileSync(badFurnaceB, JSON.stringify({
    thresholds: { maxNegative: 2 },
    samples: [{ roughness: 0.2, material: 'metallic', width: 2, height: 2, channels: 3, data: Array(12).fill(0.98) }],
  }))
  assert.equal(cli('analyze', '--furnace', badFurnaceB).status, 2)

  // Energy-gaining metallic failure -> strict exits 1, non-strict exits 0
  writeFileSync(
    furnacePath,
    JSON.stringify({
      samples: [{ roughness: 0.2, material: 'metallic', width: 2, height: 2, channels: 3, data: Array(12).fill(1.25) }],
    }),
  )
  const strictFail = cli('analyze', '--dir', captures, '--json', '--strict')
  assert.equal(strictFail.status, 1, strictFail.stderr)
  const failReport = JSON.parse(strictFail.stdout)
  assert.equal(failReport.pass, false)
  assert.equal(failReport.furnace.pass, false)
  assert.match(formatMarkdownScorecard(failReport), /FAIL/)

  const nonStrict = cli('analyze', '--dir', captures, '--json')
  assert.equal(nonStrict.status, 0, nonStrict.stderr)
  assert.equal(JSON.parse(nonStrict.stdout).pass, false)

  // Analytical furnace self-check CLI flag works offline
  const analytical = cli('analyze', '--analytical-furnace', '--strict', '--json')
  assert.equal(analytical.status, 0, analytical.stderr)
  assert.equal(JSON.parse(analytical.stdout).furnace.pass, true)
})

test('clearStaleRunArtifacts surgically removes only active check outputs and preserves user files', (t) => {
  const dir = temporary(t)
  mkdirSync(join(dir, 'exposure'), { recursive: true })
  mkdirSync(join(dir, 'temporal', 'still'), { recursive: true })
  mkdirSync(join(dir, 'temporal', 'pan'), { recursive: true })
  mkdirSync(join(dir, 'temporal', 'ghost'), { recursive: true })

  writeFileSync(join(dir, 'furnace.json'), '{}')
  writeFileSync(join(dir, 'report.json'), '{}')
  writeFileSync(join(dir, 'report.md'), '# keep me')
  writeFileSync(join(dir, 'exposure', 'noon.png'), 'old-noon')
  writeFileSync(join(dir, 'exposure', 'notes.txt'), 'user notes')
  writeFileSync(join(dir, 'temporal', 'still', 'still-00.png'), 'old-still')
  writeFileSync(join(dir, 'temporal', 'pan', 'pan-00.png'), 'old-pan')
  writeFileSync(join(dir, 'temporal', 'pan', 'pan-meta.json'), '{}')
  writeFileSync(join(dir, 'temporal', 'ghost', 'bg.png'), 'hand-captured-bg')

  // Running only `furnace` with default JSON output removes furnace.json + report.json,
  // while preserving temporal/ghost/bg.png, exposure/notes.txt, exposure/noon.png, and report.md!
  clearStaleRunArtifacts(dir, ['furnace'], 'json')
  assert.equal(existsSync(join(dir, 'furnace.json')), false)
  assert.equal(existsSync(join(dir, 'report.json')), false)
  assert.equal(existsSync(join(dir, 'report.md')), true)
  assert.equal(existsSync(join(dir, 'exposure', 'notes.txt')), true)
  assert.equal(existsSync(join(dir, 'exposure', 'noon.png')), true)
  assert.equal(existsSync(join(dir, 'temporal', 'ghost', 'bg.png')), true)
  assert.equal(existsSync(join(dir, 'temporal', 'still', 'still-00.png')), true)

  // Running `temporal` removes only its known still/pan files — never hand-captured temporal/ghost/bg.png!
  clearStaleRunArtifacts(dir, ['temporal'], 'json')
  assert.equal(existsSync(join(dir, 'temporal', 'still', 'still-00.png')), false)
  assert.equal(existsSync(join(dir, 'temporal', 'pan', 'pan-00.png')), false)
  assert.equal(existsSync(join(dir, 'temporal', 'pan', 'pan-meta.json')), false)
  assert.equal(existsSync(join(dir, 'temporal', 'ghost', 'bg.png')), true)
  assert.equal(existsSync(join(dir, 'exposure', 'notes.txt')), true)
})

test('CLI invalid flags, missing files, and malformed JSON exit with status 2', (t) => {
  const dir = temporary(t)
  const badJson = join(dir, 'bad.json')
  writeFileSync(badJson, '{not-valid-json')
  const cases: string[][] = [
    [],
    ['unknown-cmd'],
    ['list', '--strict'],
    ['analyze'],
    ['analyze', '--dir', join(dir, 'missing')],
    ['analyze', '--furnace', badJson],
    ['analyze', '--json', '--md', '--analytical-furnace'],
    ['run', '--dist', join(dir, 'no-dist')],
  ]
  for (const args of cases) {
    const res = cli(...args)
    assert.equal(res.status, 2, `expected exit 2 for [${args.join(' ')}], got ${res.status}: ${res.stderr}`)
  }
})

test('still-camera boil regressions stay wired in shader-qa, GI, clouds, frame-scene, and Salesforce Tower stop (#2883)', () => {
  const here = import.meta.dirname
  const qaSrc = readFileSync(join(here, 'shader-qa.ts'), 'utf8')
  assert.match(qaSrc, /hwui:\s*'0'/, 'shader-qa live capture must suppress hardware UI overlay via hwui=0')
  const temporalIdx = qaSrc.indexOf("if (checksSet.has('temporal'))")
  const exposureIdx = qaSrc.indexOf("if (checksSet.has('exposure'))")
  assert.ok(temporalIdx > 0 && exposureIdx > 0 && temporalIdx < exposureIdx,
    'shader-qa must capture temporal before exposure so rain runoff drying cannot contaminate dry-noon boil')
  assert.match(qaSrc, /await settleStreet\(page,\s*128\)/, 'temporal still capture must settle amortized GI/cloud/exposure cycles')

  const scenariosSrc = readFileSync(join(here, '../page/scenarios.ts'), 'utf8')
  assert.match(scenariosSrc, /Salesforce Tower[\s\S]{0,120}streetAt:\s*\[530470,\s*673360\]/,
    'Salesforce Tower stop must sit on open Mission St outside the tower footprint')

  const giFiltersSrc = readFileSync(join(here, '../page/gi/filters.ts'), 'utf8')
  assert.match(giFiltersSrc, /if \(sumW <= 0\.01\)\s*\{\s*let centerPrev = vec2i\(round\(prevPos\)\)/,
    'GI SVGF temporal reprojection must keep 3x3 geometric fallback for jittered 1-px corners')

  const giTraceSrc = readFileSync(join(here, '../page/gi/trace.ts'), 'utf8')
  assert.match(giTraceSrc, /let blue = ign\(pxF\);/,
    'GI trace Cranley-Patterson spatial blue noise must stay independent of frameIdx')

  const cloudsSrc = readFileSync(join(here, '../page/volumetric-clouds.ts'), 'utf8')
  assert.match(cloudsSrc, /const sceneSteady = steadyFrames >= 32/,
    'volumetric clouds must wait 2 full 4x4 Bayer cycles (32 frames) before lowering steady-scene freshW')

  const frameSceneSrc = readFileSync(join(here, '../../games/voxels-world/places/sf/main/frame-scene.ts'), 'utf8')
  assert.match(frameSceneSrc, /Math\.abs\(seconds - prevAirClockSeconds\) > 0\.5\) localAirSeconds = seconds[\s\S]{0,60}localAirSeconds \+= dt \* worldRate/,
    'SF airSeconds must re-sync on deterministic clock jumps (pinLookDevClock) and scale with worldRate so tempo.rate=0 freezes air/water')

  const drawLightingSrc = readFileSync(join(here, '../page/march/draw-lighting.ts'), 'utf8')
  assert.match(drawLightingSrc, /st\.voxelizer\.emitterCount > 0[\s\S]{0,120}activeSkyline != null/,
    'draw-lighting must include staged voxelizer emitters (blasts/headlights) and active skyline feed in giDynamicLighting')
  assert.match(drawLightingSrc, /inject\([\s\S]{0,450}dynamicLighting:\s*giDynamicLighting/,
    'draw-lighting must pass giDynamicLighting to gi.inject() so cascades stay fast during dynamic lights and extinguishment')
})

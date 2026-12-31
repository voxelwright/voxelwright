// node engine/perf/shader-qa.test.ts --unit
// node --test engine/perf/shader-qa.test.ts
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { encodePng } from './look-dev.ts'
import {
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
  QA_CHECKS,
  WHITE_FURNACE_ROUGHNESS_SWEEP,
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
// 1. White Furnace Tests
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
  assert.equal(report.samples.length, 12)
})

test('white furnace rejects energy gain (1.15), dark grazing collapse (0.40), and NaN/negative pixels', () => {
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
})

test('analytical Voxelwright GGX + Turquin multiscattering white furnace check passes', () => {
  const report = evaluateBrdfFurnaceAnalytical({ sampleCount: 256 })
  assert.equal(report.pass, true, report.failures.join('; '))
  assert.equal(report.totalNonFinite, 0)
  assert.equal(report.totalNegative, 0)
  assert.equal(report.samples.length, WHITE_FURNACE_ROUGHNESS_SWEEP.length * 2)
  assert.ok(report.worstMinMeanRadiance > 0.92, `expected multiscattering mean > 0.92, got ${report.worstMinMeanRadiance}`)
  assert.ok(report.worstMaxRadiance <= 1.05, `expected max <= 1.05, got ${report.worstMaxRadiance}`)
})

// ---------------------------------------------------------------------------
// 2. Exposure, Albedo & NaN/Inf Sanity Tests
// ---------------------------------------------------------------------------

test('exposure histogram passes valid noon and night frames with realistic dynamic range', () => {
  const noon = rampFrame(32, 16, 30, 225, true, 'sf-noon')
  const night = rampFrame(32, 16, 6, 110, true, 'sf-night')
  const report = evaluateExposureHistogram([
    { condition: 'noon', ...noon },
    { condition: 'night', ...night },
  ])
  assert.equal(report.pass, true, report.failures.join('; '))
  assert.equal(report.frames.length, 2)
  assert.ok(report.frames[0].p50 >= DEFAULT_EXPOSURE_BOUNDS.noon.minP50)
  assert.ok(report.frames[0].clippedHighlightPct === 0)
  assert.ok(report.frames[1].p50 <= DEFAULT_EXPOSURE_BOUNDS.night.maxP50)
  assert.ok(report.frames[0].dynamicRangeStops > 2)
})

test('exposure histogram fails clipped noon plaster (>10% at 1.0), crushed-black noon, and HDR NaN/Inf', () => {
  // >10% clipped white plaster on a noon frame
  const clipped = rampFrame(20, 10, 40, 200, true, 'noon-clipped')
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
    const v = 0.15 + (p / 15) * 0.65
    hdr[p * 3] = v; hdr[p * 3 + 1] = v; hdr[p * 3 + 2] = v
  }
  hdr[0] = Number.NaN
  hdr[3] = Number.POSITIVE_INFINITY
  hdr[6] = -0.05
  const hdrReport = evaluateExposureHistogram([
    { condition: 'noon', label: 'hdr-bad', width: 16, height: 1, channels: 3, data: hdr },
  ])
  assert.equal(hdrReport.pass, false)
  assert.equal(hdrReport.totalNonFinite, 2)
  assert.equal(hdrReport.totalNegative, 1)
})

// ---------------------------------------------------------------------------
// 3. Temporal Stability / Motion Shimmer & TAA Ghosting Tests
// ---------------------------------------------------------------------------

test('temporal stability passes identical still frames and smooth linear pan', () => {
  const stillBase = rampFrame(16, 16, 30, 210)
  const still = [stillBase, stillBase, stillBase, stillBase]
  // Smooth linear luminance drift has zero second temporal difference
  const pan = [0, 1, 2, 3, 4].map((t) => solidFrame(16, 16, 80 + t * 8, 80 + t * 8, 80 + t * 8, `pan-${t}`))
  const report = evaluateTemporalStability({ still, pan })
  assert.equal(report.pass, true, report.failures.join('; '))
  assert.equal(report.still?.stillMeanStd, 0)
  assert.equal(report.still?.boilPixelPct, 0)
  assert.ok((report.shimmer?.edgeShimmerMean ?? 1) < 0.005)
  assert.equal(report.shimmer?.fireflyPixelPct, 0)
})

test('temporal stability catches still boil, alternating flicker / specular fireflies, and TAA ghosting', () => {
  // Alternating flicker / specular fireflies on edges
  const flickerA = solidFrame(16, 16, 40)
  const flickerB = solidFrame(16, 16, 40)
  for (let y = 0; y < 16; y++) {
    for (let x = 8; x < 16; x++) {
      const i = (y * 16 + x) * 4
      flickerA.rgba[i] = 245; flickerA.rgba[i + 1] = 245; flickerA.rgba[i + 2] = 245
      flickerB.rgba[i] = 60; flickerB.rgba[i + 1] = 60; flickerB.rgba[i + 2] = 60
    }
  }
  const flickerReport = evaluateTemporalStability({ still: [flickerA, flickerB, flickerA, flickerB] })
  assert.equal(flickerReport.pass, false)
  assert.ok((flickerReport.still?.boilPixelPct ?? 0) > 40)
  assert.ok((flickerReport.shimmer?.edgeShimmerMean ?? 0) > DEFAULT_TEMPORAL_THRESHOLDS.maxEdgeShimmerMean)
  assert.ok((flickerReport.shimmer?.fireflyPixelPct ?? 0) > 40)

  // TAA ghosting trail left behind in disoccluded wake after object jumps from left half to right half
  const bg = solidFrame(16, 8, 50)
  const prevMask = new Uint8Array(16 * 8)
  const currMask = new Uint8Array(16 * 8)
  const prevFrame = solidFrame(16, 8, 50)
  const ghostedFinal = solidFrame(16, 8, 50)
  const cleanFinal = solidFrame(16, 8, 50)
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 6; x++) {
      const p = y * 16 + x
      prevMask[p] = 1
      prevFrame.rgba[p * 4] = 230; prevFrame.rgba[p * 4 + 1] = 230; prevFrame.rgba[p * 4 + 2] = 230
      // Residual TAA trail of +60 luma over background 50
      ghostedFinal.rgba[p * 4] = 110; ghostedFinal.rgba[p * 4 + 1] = 110; ghostedFinal.rgba[p * 4 + 2] = 110
    }
    for (let x = 10; x < 16; x++) {
      const p = y * 16 + x
      currMask[p] = 1
      ghostedFinal.rgba[p * 4] = 230; ghostedFinal.rgba[p * 4 + 1] = 230; ghostedFinal.rgba[p * 4 + 2] = 230
      cleanFinal.rgba[p * 4] = 230; cleanFinal.rgba[p * 4 + 1] = 230; cleanFinal.rgba[p * 4 + 2] = 230
    }
  }
  const ghostFail = evaluateTemporalStability({
    ghost: { frames: [prevFrame, ghostedFinal], background: bg, prevMask, currMask },
  })
  assert.equal(ghostFail.pass, false)
  assert.ok((ghostFail.ghost?.ghostTrailMean ?? 0) > 0.2)
  assert.equal(ghostFail.ghost?.ghostTrailPixelPct, 100)

  const ghostPass = evaluateTemporalStability({
    ghost: { frames: [prevFrame, cleanFinal], background: bg, prevMask, currMask },
  })
  assert.equal(ghostPass.pass, true)
  assert.equal(ghostPass.ghost?.ghostTrailMean, 0)
})

// ---------------------------------------------------------------------------
// 4. Boundary Continuity / Seam Tests
// ---------------------------------------------------------------------------

test('boundary continuity passes smooth ramp across seam and fails abrupt near-far brightness step', () => {
  const smooth = rampFrame(32, 32, 40, 220, false, 'smooth-vertical')
  const passReport = evaluateBoundaryContinuity(smooth, [
    { name: 'near-far-smooth', orientation: 'horizontal', position: 16, bandWidth: 4 },
  ])
  assert.equal(passReport.pass, true, passReport.failures.join('; '))
  assert.ok(passReport.seams[0].seamLumaRatio <= DEFAULT_SEAM_THRESHOLDS.maxSeamRatio)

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
  assert.match(failReport.failures[0], /near-voxel-far-impostor/)

  // Vertical seam check (voxel <-> vehicle)
  const vStepped = solidFrame(32, 16, 80)
  for (let y = 0; y < 16; y++) {
    for (let x = 16; x < 32; x++) {
      const i = (y * 32 + x) * 4
      vStepped.rgba[i] = 180; vStepped.rgba[i + 1] = 180; vStepped.rgba[i + 2] = 180
    }
  }
  const vFail = evaluateBoundaryContinuity(vStepped, [
    { name: 'voxel-vehicle', orientation: 'vertical', position: 16, bandWidth: 3 },
  ])
  assert.equal(vFail.pass, false)
  assert.match(vFail.failures[0], /voxel-vehicle/)
})

// ---------------------------------------------------------------------------
// 5. CLI Contract & Lazy-Import Guard Tests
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
})

test('CLI analyze runs all 4 checks offline, respects --strict exit codes, writes --md/--out safely', (t) => {
  const dir = temporary(t)
  const captures = join(dir, 'captures')
  const expDir = join(captures, 'exposure')
  const stillDir = join(captures, 'temporal', 'still')
  const panDir = join(captures, 'temporal', 'pan')
  mkdirSync(expDir, { recursive: true })
  mkdirSync(stillDir, { recursive: true })
  mkdirSync(panDir, { recursive: true })

  // Valid furnace.json
  writeFileSync(
    join(captures, 'furnace.json'),
    JSON.stringify({
      samples: [
        { roughness: 0.2, material: 'dielectric', width: 2, height: 2, channels: 3, data: Array(12).fill(0.97) },
        { roughness: 0.6, material: 'metallic', width: 2, height: 2, channels: 3, data: Array(12).fill(0.94) },
      ],
    }),
  )
  // Valid exposure frames
  const noon = rampFrame(24, 12, 30, 220)
  const night = rampFrame(24, 12, 6, 100)
  writeFileSync(join(expDir, 'noon.png'), encodePng(noon.rgba, noon.width, noon.height))
  writeFileSync(join(expDir, 'night.png'), encodePng(night.rgba, night.width, night.height))
  // Valid temporal frames
  const basePng = encodePng(noon.rgba, noon.width, noon.height)
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(stillDir, `s${i}.png`), basePng)
    const p = solidFrame(16, 12, 80 + i * 6)
    writeFileSync(join(panDir, `p${i}.png`), encodePng(p.rgba, p.width, p.height))
  }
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
  assert.equal(readFileSync(outMd, 'utf8'), passRun.stdout)

  // Overwriting an input file must be rejected with exit 2
  const overwrite = cli('analyze', '--dir', captures, '--out', join(captures, 'furnace.json'))
  assert.equal(overwrite.status, 2)
  assert.match(overwrite.stderr, /overwrite input/)

  // Now inject an energy-gaining furnace failure -> strict exits 1, non-strict exits 0
  writeFileSync(
    join(captures, 'furnace.json'),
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

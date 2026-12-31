#!/usr/bin/env node
// Objective PBR calibration, exposure sanity, temporal shimmer, and boundary seam gate
// (Perf Lab Pillar 11, Wave D3, #2883).
//
// Pure offline math and analysis run on CPU with zero browser/Playwright imports.
// Only the `run` subcommand lazily loads the SF server and headless Chrome capture harness.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertNotOverwritingInputs, decodePng, deltaE76, rec709Luma, srgbToLinear } from './look-dev.ts'
import { sfPageParts } from '../sf/page-html.ts'

declare global {
  var __shaderQaCreateCompute: typeof import('../page/pipeline-registry.ts').createComputePipelineAsync | undefined
}

export const QA_CHECKS = ['furnace', 'exposure', 'temporal', 'seams'] as const
export type QaCheckName = (typeof QA_CHECKS)[number]

export const LIGHTING_CONDITIONS = ['noon', 'golden-hour', 'overcast', 'rain', 'night'] as const
export type LightingCondition = (typeof LIGHTING_CONDITIONS)[number]

export const WHITE_FURNACE_ROUGHNESS_SWEEP: readonly number[] = [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]
export const MAX_SEAM_BAND_WIDTH = 64

export interface SrgbFrame {
  readonly rgba: Uint8Array
  readonly width: number
  readonly height: number
  readonly label?: string
}

export interface HdrFrame {
  readonly data: Float32Array | readonly number[]
  readonly width: number
  readonly height: number
  readonly channels: 3 | 4
  readonly label?: string
}

export type WhiteFurnaceMaterial = 'dielectric' | 'metallic'

export interface WhiteFurnaceSample {
  readonly roughness: number
  readonly material: WhiteFurnaceMaterial
  readonly label?: string
  readonly width: number
  readonly height: number
  readonly channels?: 3 | 4
  /** Linear HDR RGB/RGBA radiance samples under a uniform 1.0 radiance dome. */
  readonly data?: Float32Array | readonly number[]
  /** Decoded 8-bit sRGB RGBA image (converted to linear via sRGB EOTF). */
  readonly rgba?: Uint8Array
}

export interface WhiteFurnaceThresholds {
  /** Allowed energy excess above 1.0 for metallic/ideal surfaces (`maxRadiance <= 1 + maxGainTolerance`). */
  readonly maxGainTolerance: number
  /**
   * Optional explicit dielectric per-angle ceiling. Defaults to `1 + maxGainTolerance` for ideal Lambert+GGX.
   * For Voxelwright's `evalLocalGgxBrdf`, `pow(ndl, 0.72)` headlight-pool wrap (`march-shade-wgsl.ts:1005`)
   * plus grazing `kD = 1 - F(V.H)` at low roughness yields ~1.15-1.24 mean and up to 1.56 at NdotV=0.15,
   * while metals remain strictly <= 1.05.
   */
  readonly maxDielectricRadiance?: number
  /** Optional explicit dielectric mean ceiling across angles (e.g. 1.32 for Voxelwright's wrapped diffuse). */
  readonly maxDielectricMeanRadiance?: number
  readonly minMeanRadiance: number
  /** Per-angle/per-pixel minimum radiance floor so grazing collapses cannot hide inside a passing mean. */
  readonly minAngleRadiance: number
  readonly maxNonFinite: number
  readonly maxNegative: number
}

export const DEFAULT_FURNACE_THRESHOLDS: WhiteFurnaceThresholds = {
  maxGainTolerance: 0.02,
  minMeanRadiance: 0.70,
  minAngleRadiance: 0.55,
  maxNonFinite: 0,
  maxNegative: 0,
}

/**
 * Calibrated bounds for Voxelwright's `evalLocalGgxBrdf` (`engine/page/march-shade-wgsl.ts`):
 * - Metals stay strictly energy-conserving within Turquin multiscattering fit tolerance (<= 1.05).
 * - Dielectrics allow mean <= 1.32 and grazing peak <= 1.60 exclusively for the deliberate
 *   `pow(ndl, 0.72)` headlight-pool wrap + single-light `kD = 1 - F(V.H)` at NdotV = 0.15, r <= 0.2.
 */
export const VOXELWRIGHT_FURNACE_THRESHOLDS: WhiteFurnaceThresholds = {
  maxGainTolerance: 0.05,
  maxDielectricRadiance: 1.60,
  maxDielectricMeanRadiance: 1.32,
  minMeanRadiance: 0.70,
  minAngleRadiance: 0.55,
  maxNonFinite: 0,
  maxNegative: 0,
}

export interface WhiteFurnaceSampleResult {
  readonly label: string
  readonly roughness: number
  readonly material: WhiteFurnaceMaterial
  readonly pixelCount: number
  readonly nonFiniteCount: number
  readonly negativeCount: number
  readonly minRadiance: number
  readonly maxRadiance: number
  readonly meanRadiance: number
  readonly p95Radiance: number
  readonly upperBound: number
  readonly maxChannelExcess: number
  readonly energyGainViolations: number
  readonly grazingCollapseViolations: number
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface WhiteFurnaceReport {
  readonly pass: boolean
  readonly thresholds: WhiteFurnaceThresholds
  readonly totalNonFinite: number
  readonly totalNegative: number
  readonly worstMaxRadiance: number
  readonly worstMinRadiance: number
  readonly worstMinMeanRadiance: number
  readonly samples: readonly WhiteFurnaceSampleResult[]
  readonly failures: readonly string[]
}

export interface ExposureBounds {
  readonly minP50: number
  readonly maxP50: number
  readonly maxClippedPct: number
  readonly maxCrushedPct: number
  readonly minDynamicRangeStops: number
  readonly maxDynamicRangeStops: number
  readonly crushedThreshold: number
  readonly clippedThreshold: number
}

/**
 * Linear Rec.709 luminance bounds across lighting conditions.
 * Both 8-bit sRGB PNGs (linearized via sRGB EOTF) and linear HDR float buffers are evaluated in linear light.
 */
export const DEFAULT_EXPOSURE_BOUNDS: Record<LightingCondition, ExposureBounds> = {
  noon: {
    minP50: 0.06,
    maxP50: 0.58,
    maxClippedPct: 5.0,
    maxCrushedPct: 10.0,
    minDynamicRangeStops: 1.5,
    maxDynamicRangeStops: 12.0,
    crushedThreshold: 0.001,
    clippedThreshold: 0.96,
  },
  'golden-hour': {
    minP50: 0.025,
    maxP50: 0.45,
    maxClippedPct: 8.0,
    maxCrushedPct: 20.0,
    minDynamicRangeStops: 1.5,
    maxDynamicRangeStops: 12.0,
    crushedThreshold: 0.001,
    clippedThreshold: 0.96,
  },
  overcast: {
    minP50: 0.04,
    maxP50: 0.52,
    maxClippedPct: 5.0,
    maxCrushedPct: 12.0,
    minDynamicRangeStops: 1.2,
    maxDynamicRangeStops: 11.0,
    crushedThreshold: 0.001,
    clippedThreshold: 0.96,
  },
  rain: {
    minP50: 0.02,
    maxP50: 0.40,
    maxClippedPct: 6.0,
    maxCrushedPct: 22.0,
    minDynamicRangeStops: 1.2,
    maxDynamicRangeStops: 12.0,
    crushedThreshold: 0.001,
    clippedThreshold: 0.96,
  },
  night: {
    minP50: 0.002,
    maxP50: 0.14,
    maxClippedPct: 5.0,
    maxCrushedPct: 65.0,
    minDynamicRangeStops: 1.0,
    maxDynamicRangeStops: 13.0,
    crushedThreshold: 0.001,
    clippedThreshold: 0.96,
  },
}

export interface ExposureFrameInput {
  readonly condition: LightingCondition
  readonly label?: string
  readonly width: number
  readonly height: number
  readonly channels?: 3 | 4
  readonly data?: Float32Array | readonly number[]
  readonly rgba?: Uint8Array
}

export interface ExposureFrameResult {
  readonly condition: LightingCondition
  readonly label: string
  readonly kind: 'hdr' | 'srgb'
  readonly hdrSanity: 'checked' | 'not-measured'
  readonly pixelCount: number
  readonly nonFiniteCount: number | null
  readonly negativeCount: number | null
  readonly p01: number
  readonly p05: number
  readonly p50: number
  readonly p95: number
  readonly p99: number
  readonly mean: number
  readonly maxLuminance: number
  readonly crushedBlackPct: number
  readonly clippedHighlightPct: number
  readonly dynamicRangeStops: number
  readonly histogram16: readonly number[]
  readonly bounds: ExposureBounds
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface ExposureReport {
  readonly pass: boolean
  readonly hdrSanity: 'checked' | 'partial' | 'not-measured'
  readonly totalNonFinite: number | null
  readonly totalNegative: number | null
  readonly frames: readonly ExposureFrameResult[]
  readonly failures: readonly string[]
}

export interface TemporalThresholds {
  readonly boilPixelStdThreshold: number
  readonly maxStillMeanStd: number
  readonly maxStillP95Std: number
  readonly maxBoilPixelPct: number
  readonly maxStillMeanDeltaE: number
  readonly maxEdgeShimmerMean: number
  readonly maxEdgeShimmerP95: number
  readonly fireflyThreshold: number
  readonly maxFireflyPixelPct: number
  readonly ghostPixelThreshold: number
  readonly maxGhostTrailMean: number
  readonly maxGhostTrailPixelPct: number
}

export const DEFAULT_TEMPORAL_THRESHOLDS: TemporalThresholds = {
  boilPixelStdThreshold: 0.008,
  maxStillMeanStd: 0.008,
  maxStillP95Std: 0.02,
  maxBoilPixelPct: 1.5,
  maxStillMeanDeltaE: 1.5,
  maxEdgeShimmerMean: 0.035,
  maxEdgeShimmerP95: 0.12,
  fireflyThreshold: 0.25,
  maxFireflyPixelPct: 0.5,
  ghostPixelThreshold: 0.03,
  maxGhostTrailMean: 0.025,
  maxGhostTrailPixelPct: 2.0,
}

export interface GhostInput {
  readonly frames: readonly SrgbFrame[]
  readonly background?: SrgbFrame
  /** 1 = inside object silhouette on previous frame, 0 = background. */
  readonly prevMask?: Uint8Array
  /** 1 = inside object silhouette on final frame, 0 = background. */
  readonly currMask?: Uint8Array
}

export interface TemporalInput {
  readonly still?: readonly SrgbFrame[]
  readonly pan?: readonly SrgbFrame[]
  /** Known horizontal shift in pixels from frame t to t+1 (positive = image content shifts right). */
  readonly panShiftPx?: number | readonly number[]
  /** Known vertical shift in pixels from frame t to t+1 (positive = image content shifts down). */
  readonly panShiftPy?: number | readonly number[]
  /** Known camera yaw step in radians from frame t to t+1 (+yaw = camera turns right) for per-pixel projective reprojection. */
  readonly panYawStepRad?: number | readonly number[]
  /** Camera field of view in degrees (vertical FOV by default, matching Voxelwright's `engine.fov`). */
  readonly panFovDeg?: number
  readonly panFovAxis?: 'vertical' | 'horizontal'
  /** True when pan frames were captured with stepped camera movement + frame waits rather than continuous per-frame motion. */
  readonly steppedPan?: boolean
  readonly ghost?: GhostInput
}

export interface StillBoilMetrics {
  readonly frameCount: number
  readonly stillMeanStd: number
  readonly stillP95Std: number
  readonly stillMeanDeltaE: number
  readonly stillMaxDeltaE: number
  readonly boilPixelPct: number
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface EdgeShimmerMetrics {
  readonly source: 'pan' | 'still'
  readonly frameCount: number
  readonly shiftMode: 'projective-yaw' | 'known' | 'estimated' | 'none'
  readonly steppedPan: boolean
  readonly meanAbsShiftPx: number
  readonly edgePixelCount: number
  readonly edgeShimmerMean: number
  readonly edgeShimmerP95: number
  readonly fireflyPixelPct: number
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface GhostTrailMetrics {
  readonly trailSampleCount: number
  readonly ghostTrailMean: number
  readonly ghostTrailP95: number
  readonly ghostTrailPixelPct: number
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface TemporalReport {
  readonly pass: boolean
  readonly thresholds: TemporalThresholds
  readonly ghostStatus: 'measured' | 'unmeasured'
  readonly still?: StillBoilMetrics
  readonly shimmer?: EdgeShimmerMetrics
  readonly ghost?: GhostTrailMetrics
  readonly failures: readonly string[]
}

export interface SeamThresholds {
  readonly maxSeamRatio: number
  readonly minVisibleLumaStep: number
  readonly maxCrossLumaDelta: number
  readonly maxCrossDeltaE: number
  readonly lumaEps: number
  readonly deltaEEps: number
}

export const DEFAULT_SEAM_THRESHOLDS: SeamThresholds = {
  maxSeamRatio: 3.0,
  minVisibleLumaStep: 0.015,
  maxCrossLumaDelta: 0.08,
  maxCrossDeltaE: 8.0,
  lumaEps: 0.005,
  deltaEEps: 0.5,
}

export interface SeamSpec {
  readonly name: string
  readonly orientation: 'horizontal' | 'vertical'
  readonly position: number
  readonly rangeStart?: number
  readonly rangeEnd?: number
  readonly bandWidth?: number
  readonly source?: string
  readonly thresholds?: Partial<SeamThresholds>
}

export interface SeamResult {
  readonly name: string
  readonly orientation: 'horizontal' | 'vertical'
  readonly position: number
  readonly span: number
  readonly meanCrossLumaDelta: number
  readonly p95CrossLumaDelta: number
  readonly meanIntraLumaDelta: number
  readonly seamLumaRatio: number
  readonly meanCrossDeltaE: number
  readonly p95CrossDeltaE: number
  readonly meanIntraDeltaE: number
  readonly seamDeltaERatio: number
  readonly thresholds: SeamThresholds
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface BoundaryContinuityReport {
  readonly pass: boolean
  readonly nearFarSeamStatus: 'measured' | 'not-measured'
  readonly seams: readonly SeamResult[]
  readonly failures: readonly string[]
}

export interface ShaderQaReport {
  readonly version: 1
  readonly pass: boolean
  readonly mode: 'analyze' | 'run'
  readonly checksRun: readonly QaCheckName[]
  readonly furnace?: WhiteFurnaceReport
  readonly exposure?: ExposureReport
  readonly temporal?: TemporalReport
  readonly seams?: BoundaryContinuityReport
  readonly failures: readonly string[]
}

interface LightingPreset {
  readonly condition: LightingCondition
  readonly route: string
  readonly at: readonly [number, number | null, number]
  readonly look: readonly [number, number]
  readonly hour: number
  readonly rain: number
  readonly cloud: number
  readonly fog: number
}

/** Matches `SKY` weather states in `engine/page/weather.ts` (`overcast: { rain: 0, cloud: 1, fog: 0 }`). */
export const QA_LIGHTING_PRESETS: readonly LightingPreset[] = [
  { condition: 'noon', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 12, rain: 0, cloud: 0, fog: 0 },
  { condition: 'golden-hour', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 18, rain: 0, cloud: 0, fog: 0 },
  { condition: 'overcast', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 13.5, rain: 0, cloud: 1, fog: 0 },
  { condition: 'rain', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 13, rain: 1, cloud: 1, fog: 0 },
  { condition: 'night', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 23, rain: 0, cloud: 0, fog: 0 },
]

function validateDims(width: number, height: number): number {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height > 64 * 1024 * 1024) {
    throw Error(`Invalid image dimensions: ${width}x${height}`)
  }
  return width * height
}

function rec709Linear(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function percentileSorted(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return sorted[idx]
}

/** Computes pinhole focal length in pixels (square pixels; vertical FOV matches Voxelwright's `engine.fov`). */
export function pinholeFocalPx(
  width: number,
  height: number,
  fovDeg: number,
  fovAxis: 'vertical' | 'horizontal' = 'vertical',
): number {
  if (!Number.isFinite(fovDeg) || fovDeg <= 1 || fovDeg >= 179) {
    throw Error('Invalid fovDeg for projective pan reprojection')
  }
  validateDims(width, height)
  const halfSpan = (fovAxis === 'horizontal' ? width : height) * 0.5
  return halfSpan / Math.tan((fovDeg * Math.PI) / 360)
}

/** Converts a small horizontal camera yaw step (radians, +yaw = turn right) to center-row screen shift (pixels). */
export function yawStepToShiftPx(
  yawStepRad: number,
  width: number,
  height: number,
  fovDeg: number,
  fovAxis: 'vertical' | 'horizontal' = 'vertical',
): number {
  if (!Number.isFinite(yawStepRad)) throw Error('Invalid yawStepRad for pan reprojection')
  return -yawStepRad * pinholeFocalPx(width, height, fovDeg, fovAxis)
}

/**
 * Exact per-pixel projective yaw reprojection: maps pixel `(x, y)` in the reference frame to its
 * corresponding coordinates in a frame rotated horizontally by `deltaYawRad` (+yaw = camera turns right).
 */
export function projectYawPixel(
  x: number,
  y: number,
  cx: number,
  cy: number,
  focalPx: number,
  deltaYawRad: number,
): { readonly x: number; readonly y: number; readonly valid: boolean } {
  const dx = x - cx
  const dy = y - cy
  const theta = Math.atan2(dx, focalPx)
  const thetaTarget = theta - deltaYawRad
  const cosTarget = Math.cos(thetaTarget)
  if (cosTarget <= 1e-4) return { x: -1, y: -1, valid: false }
  const xTarget = cx + focalPx * Math.tan(thetaTarget)
  const yTarget = cy + dy * (Math.cos(theta) / cosTarget)
  return { x: xTarget, y: yTarget, valid: Number.isFinite(xTarget) && Number.isFinite(yTarget) }
}

// ---------------------------------------------------------------------------
// 1. White Furnace Energy-Conservation Check
// ---------------------------------------------------------------------------

/**
 * Evaluates linear radiance or decoded sRGB probe targets illuminated by a uniform 1.0 radiance dome
 * across a roughness sweep for dielectric (albedo = 1.0) and metallic (metalness = 1.0) materials.
 */
export function evaluateWhiteFurnace(
  samples: readonly WhiteFurnaceSample[],
  thresholdOverrides: Partial<WhiteFurnaceThresholds> = {},
): WhiteFurnaceReport {
  if (!samples.length) throw Error('White furnace requires at least one sample')
  const thresholds: WhiteFurnaceThresholds = { ...DEFAULT_FURNACE_THRESHOLDS, ...thresholdOverrides }
  if (!Number.isFinite(thresholds.maxGainTolerance) || thresholds.maxGainTolerance < 0) {
    throw Error('Expected maxGainTolerance >= 0')
  }
  if (
    thresholds.maxDielectricRadiance !== undefined &&
    (!Number.isFinite(thresholds.maxDielectricRadiance) || thresholds.maxDielectricRadiance < 1.0)
  ) {
    throw Error('Expected maxDielectricRadiance >= 1.0')
  }
  if (
    thresholds.maxDielectricMeanRadiance !== undefined &&
    (!Number.isFinite(thresholds.maxDielectricMeanRadiance) || thresholds.maxDielectricMeanRadiance < 1.0)
  ) {
    throw Error('Expected maxDielectricMeanRadiance >= 1.0')
  }
  if (!Number.isFinite(thresholds.minMeanRadiance) || thresholds.minMeanRadiance < 0 || thresholds.minMeanRadiance > 1.5) {
    throw Error('Expected minMeanRadiance in [0, 1.5]')
  }
  if (!Number.isFinite(thresholds.minAngleRadiance) || thresholds.minAngleRadiance < 0 || thresholds.minAngleRadiance > 1.5) {
    throw Error('Expected minAngleRadiance in [0, 1.5]')
  }
  if (thresholds.maxNonFinite !== 0 || thresholds.maxNegative !== 0) {
    throw Error('White furnace maxNonFinite and maxNegative are pinned to 0 and cannot be relaxed')
  }

  let totalNonFinite = 0
  let totalNegative = 0
  let worstMaxRadiance = 0
  let worstMinRadiance = Infinity
  let worstMinMeanRadiance = Infinity
  const allFailures: string[] = []

  const results: WhiteFurnaceSampleResult[] = samples.map((sample) => {
    if (!Number.isFinite(sample.roughness) || sample.roughness < 0 || sample.roughness > 1) {
      throw Error(`White furnace sample roughness must be in [0, 1], got ${sample.roughness}`)
    }
    const pixelCount = validateDims(sample.width, sample.height)
    const label = sample.label ?? `${sample.material}-r${sample.roughness.toFixed(2)}`
    let nonFiniteCount = 0
    let negativeCount = 0
    let energyGainViolations = 0
    let grazingCollapseViolations = 0
    let minRadiance = Infinity
    let maxRadiance = -Infinity
    let sumRadiance = 0
    const finiteLumas = new Float64Array(pixelCount)
    let finiteCount = 0
    const upperBound = sample.material === 'dielectric' && thresholds.maxDielectricRadiance !== undefined
      ? thresholds.maxDielectricRadiance
      : 1.0 + thresholds.maxGainTolerance

    if (sample.data !== undefined) {
      const channels = sample.channels ?? (sample.data.length === pixelCount * 3 ? 3 : 4)
      if (sample.data.length !== pixelCount * channels) {
        throw Error(`White furnace sample "${label}" length ${sample.data.length} does not match ${sample.width}x${sample.height}x${channels}`)
      }
      for (let p = 0; p < pixelCount; p++) {
        const i = p * channels
        const r = sample.data[i]
        const g = sample.data[i + 1]
        const b = sample.data[i + 2]
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          nonFiniteCount++
          continue
        }
        if (r < 0 || g < 0 || b < 0) negativeCount++
        const peak = Math.max(r, g, b)
        const low = Math.min(r, g, b)
        const lum = rec709Linear(r, g, b)
        if (peak > upperBound) energyGainViolations++
        if (lum < thresholds.minAngleRadiance) grazingCollapseViolations++
        if (low < minRadiance) minRadiance = low
        if (peak > maxRadiance) maxRadiance = peak
        sumRadiance += lum
        finiteLumas[finiteCount++] = lum
      }
    } else if (sample.rgba !== undefined) {
      if (sample.rgba.length !== pixelCount * 4) {
        throw Error(`White furnace RGBA sample "${label}" length ${sample.rgba.length} does not match ${sample.width}x${sample.height}x4`)
      }
      for (let p = 0; p < pixelCount; p++) {
        const i = p * 4
        const r = srgbToLinear(sample.rgba[i] / 255)
        const g = srgbToLinear(sample.rgba[i + 1] / 255)
        const b = srgbToLinear(sample.rgba[i + 2] / 255)
        const peak = Math.max(r, g, b)
        const low = Math.min(r, g, b)
        const lum = rec709Linear(r, g, b)
        if (peak > upperBound) energyGainViolations++
        if (lum < thresholds.minAngleRadiance) grazingCollapseViolations++
        if (low < minRadiance) minRadiance = low
        if (peak > maxRadiance) maxRadiance = peak
        sumRadiance += lum
        finiteLumas[finiteCount++] = lum
      }
    } else {
      throw Error(`White furnace sample "${label}" must provide linear data or rgba pixels`)
    }

    const validSlice = finiteLumas.subarray(0, finiteCount)
    validSlice.sort()
    const meanRadiance = finiteCount > 0 ? sumRadiance / finiteCount : 0
    const p95Radiance = percentileSorted(validSlice, 0.95)
    if (finiteCount === 0) {
      minRadiance = 0
      maxRadiance = 0
    }
    const maxChannelExcess = Math.max(0, maxRadiance - 1.0)
    const failures: string[] = []
    if (nonFiniteCount > thresholds.maxNonFinite) {
      failures.push(`${label}: ${nonFiniteCount} non-finite (NaN/Inf) pixels`)
    }
    if (negativeCount > thresholds.maxNegative) {
      failures.push(`${label}: ${negativeCount} negative radiance pixels`)
    }
    if (maxRadiance > upperBound) {
      failures.push(`${label}: energy gain max=${maxRadiance.toFixed(4)} > ${upperBound.toFixed(4)} (${energyGainViolations} px)`)
    }
    if (
      sample.material === 'dielectric' &&
      thresholds.maxDielectricMeanRadiance !== undefined &&
      meanRadiance > thresholds.maxDielectricMeanRadiance
    ) {
      failures.push(
        `${label}: dielectric mean radiance=${meanRadiance.toFixed(4)} > ${thresholds.maxDielectricMeanRadiance.toFixed(4)}`,
      )
    }
    if (meanRadiance < thresholds.minMeanRadiance) {
      failures.push(`${label}: energy loss mean=${meanRadiance.toFixed(4)} < ${thresholds.minMeanRadiance.toFixed(4)}`)
    }
    if (minRadiance < thresholds.minAngleRadiance) {
      failures.push(
        `${label}: grazing/angle energy collapse min=${minRadiance.toFixed(4)} < ${thresholds.minAngleRadiance.toFixed(4)} (${grazingCollapseViolations} px)`,
      )
    }

    totalNonFinite += nonFiniteCount
    totalNegative += negativeCount
    if (maxRadiance > worstMaxRadiance) worstMaxRadiance = maxRadiance
    if (minRadiance < worstMinRadiance) worstMinRadiance = minRadiance
    if (meanRadiance < worstMinMeanRadiance) worstMinMeanRadiance = meanRadiance
    allFailures.push(...failures)

    return {
      label,
      roughness: sample.roughness,
      material: sample.material,
      pixelCount,
      nonFiniteCount,
      negativeCount,
      minRadiance,
      maxRadiance,
      meanRadiance,
      p95Radiance,
      upperBound,
      maxChannelExcess,
      energyGainViolations,
      grazingCollapseViolations,
      pass: failures.length === 0,
      failures,
    }
  })

  if (!Number.isFinite(worstMinRadiance)) worstMinRadiance = 0
  if (!Number.isFinite(worstMinMeanRadiance)) worstMinMeanRadiance = 0
  return {
    pass: allFailures.length === 0,
    thresholds,
    totalNonFinite,
    totalNegative,
    worstMaxRadiance,
    worstMinRadiance,
    worstMinMeanRadiance,
    samples: results,
    failures: allFailures,
  }
}

/** Van der Corput radical inverse in base 2 for deterministic Hammersley QMC hemisphere quadrature. */
function radicalInverseBase2(bits: number): number {
  let b = bits >>> 0
  b = ((b << 16) | (b >>> 16)) >>> 0
  b = (((b & 0x55555555) << 1) | ((b & 0xaaaaaaaa) >>> 1)) >>> 0
  b = (((b & 0x33333333) << 2) | ((b & 0xcccccccc) >>> 2)) >>> 0
  b = (((b & 0x0f0f0f0f) << 4) | ((b & 0xf0f0f0f0) >>> 4)) >>> 0
  b = (((b & 0x00ff00ff) << 8) | ((b & 0xff00ff00) >>> 8)) >>> 0
  return b * 2.3283064365386963e-10
}

/**
 * Exact CPU mirror of Voxelwright's analytic Turquin multiscattering compensation
 * (`ggxMultiScatterComp` in `engine/page/march-shade-wgsl.ts:927-943`).
 */
export function ggxMultiScatterComp(ndotv: number, roughness: number, f0: number): number {
  const r = Math.max(0.045, Math.min(1.0, roughness))
  const a = r * r
  const a2 = a * a
  const m = Math.max(0.05, Math.min(1.0, ndotv))
  const m2 = m * m
  const om = 1.0 - m
  const kms = Math.max(
    0.0,
    -0.20457 * a
    - 0.06374 * a2
    + 2.46716 * a * m
    + 0.80472 * a2 * m
    - 2.69148 * a * m2
    + 1.91704 * a2 * m2
    + 0.36474 * r * om * om * om,
  )
  return 1.0 + f0 * kms
}

/**
 * Exact CPU mirror of Voxelwright's `evalLocalGgxBrdf` (`engine/page/march-shade-wgsl.ts:989-1054`)
 * for unit white albedo (`vec3f(1.0)`) and `clearcoat = 0`. Returns irradiance/PI transfer factors.
 */
export function evalLocalGgxBrdfCpu(
  ndvIn: number,
  ndlRaw: number,
  ndh: number,
  vdh: number,
  roughness: number,
  metallic: number,
  multiscatter = true,
): { readonly diffFactor: number; readonly specFactor: number } {
  if (ndlRaw <= -0.04) return { diffFactor: 0, specFactor: 0 }
  const ndl = Math.max(ndlRaw, 0)
  const diffPow = ndl ** 0.72
  const m = Math.max(0, Math.min(1, metallic))
  const r = Math.max(0.045, Math.min(1, roughness))
  const specEnergy = (1 - 0.78 * r * r) * (1 - m) + m
  if (ndl <= 0) return { diffFactor: (1 - m) * diffPow, specFactor: 0 }

  const ndv = Math.max(ndvIn, 1e-3)
  const a = r * r
  const a2 = a * a
  const dDen = ndh * ndh * (a2 - 1) + 1
  const D = a2 / Math.max(Math.PI * dDen * dDen, 1e-12)
  const gv = ndl * Math.sqrt(ndv * ndv * (1 - a2) + a2)
  const gl = ndv * Math.sqrt(ndl * ndl * (1 - a2) + a2)
  const vis = 0.5 / Math.max(gv + gl, 1e-7)
  const dv = Math.min(D * vis, 1e6)

  const f0 = 0.04 * (1 - m) + 1.0 * m
  const omV = 1 - Math.max(0, Math.min(1, vdh))
  const omV2 = omV * omV
  const F = f0 + (1 - f0) * omV2 * omV2 * omV
  const kD = (1 - F * specEnergy) * (1 - m)
  const msComp = multiscatter ? ggxMultiScatterComp(ndv, r, f0) : 1.0
  return {
    diffFactor: kD * diffPow,
    specFactor: F * (dv * Math.PI * specEnergy * ndl) * msComp,
  }
}

export interface AnalyticalFurnaceOptions {
  readonly roughnesses?: readonly number[]
  readonly ndotvGrid?: readonly number[]
  readonly sampleCount?: number
  readonly multiscatter?: boolean
  readonly thresholds?: Partial<WhiteFurnaceThresholds>
}

/**
 * Pure CPU analytical white-furnace integration of Voxelwright's actual `evalLocalGgxBrdf`
 * (`engine/page/march-shade-wgsl.ts:989-1054`) under a unit radiance dome (`L_i = 1.0`, `albedo = 1.0`).
 * Integrates specular via GGX-NDF importance sampling (`(specFactor / PI) / p_spec`) and diffuse via
 * cosine-weighted hemisphere sampling (`diffFactor / ndl`).
 */
export function evaluateBrdfFurnaceAnalytical(opts: AnalyticalFurnaceOptions = {}): WhiteFurnaceReport {
  const roughnesses = opts.roughnesses ?? WHITE_FURNACE_ROUGHNESS_SWEEP
  const ndotvGrid = opts.ndotvGrid ?? [0.15, 0.35, 0.55, 0.75, 0.9, 1.0]
  const sampleCount = opts.sampleCount ?? 512
  const multiscatter = opts.multiscatter ?? true
  const thresholds: Partial<WhiteFurnaceThresholds> = {
    ...VOXELWRIGHT_FURNACE_THRESHOLDS,
    ...opts.thresholds,
  }

  const samples: WhiteFurnaceSample[] = []
  const materials: readonly WhiteFurnaceMaterial[] = ['dielectric', 'metallic']
  const twoPi = 2 * Math.PI

  for (const material of materials) {
    const metallic = material === 'metallic' ? 1.0 : 0.0
    for (const roughness of roughnesses) {
      const r = Math.max(0.045, Math.min(1.0, roughness))
      const a = r * r
      const a2 = a * a
      const data = new Float32Array(ndotvGrid.length * 3)

      for (let vi = 0; vi < ndotvGrid.length; vi++) {
        const ndv = Math.max(0.05, Math.min(1.0, ndotvGrid[vi]))
        const vx = Math.sqrt(Math.max(0, 1 - ndv * ndv))
        const vz = ndv
        let specAcc = 0
        let diffAcc = 0

        for (let k = 0; k < sampleCount; k++) {
          const u1 = (k + 0.5) / sampleCount
          const u2 = radicalInverseBase2(k)
          const phi = twoPi * u2
          const cosPhi = Math.cos(phi)
          const sinPhi = Math.sin(phi)

          // Specular lobe: sample H from GGX NDF p(H) = D(H)*(N.H), p(L) = p(H)/(4*(V.H)).
          const cosThetaH = Math.sqrt((1 - u1) / (1 + (a2 - 1) * u1))
          const sinThetaH = Math.sqrt(Math.max(0, 1 - cosThetaH * cosThetaH))
          const hx = sinThetaH * cosPhi
          const hz = cosThetaH
          const vdh = vx * hx + vz * hz
          if (vdh > 1e-6) {
            const lz = 2 * vdh * hz - vz
            if (lz > 1e-6) {
              const ndh = Math.max(hz, 1e-6)
              const dDen = ndh * ndh * (a2 - 1) + 1
              const D = a2 / Math.max(Math.PI * dDen * dDen, 1e-12)
              const pdfL = (D * ndh) / Math.max(4 * vdh, 1e-12)
              const brdf = evalLocalGgxBrdfCpu(ndv, lz, ndh, vdh, roughness, metallic, multiscatter)
              specAcc += (brdf.specFactor / Math.PI) / Math.max(pdfL, 1e-12)
            }
          }

          // Diffuse lobe: cosine-weighted hemisphere p(L) = (N.L)/PI -> integrand (diffFactor/PI)/p(L) = diffFactor/ndl.
          if (metallic < 0.5) {
            const cosThetaL = Math.sqrt(1 - u1)
            const sinThetaL = Math.sqrt(Math.max(0, u1))
            if (cosThetaL > 1e-6) {
              const lx = sinThetaL * cosPhi
              const ly = sinThetaL * sinPhi
              const lz = cosThetaL
              const hRawX = lx + vx
              const hRawY = ly
              const hRawZ = lz + vz
              const hLen = Math.hypot(hRawX, hRawY, hRawZ)
              const invH = hLen > 1e-7 ? 1 / hLen : 0
              const ndhD = hLen > 1e-7 ? Math.max(0, hRawZ * invH) : 1
              const vdhD = hLen > 1e-7 ? Math.max(0, (vx * hRawX + vz * hRawZ) * invH) : ndv
              const brdf = evalLocalGgxBrdfCpu(ndv, lz, ndhD, vdhD, roughness, metallic, multiscatter)
              diffAcc += brdf.diffFactor / cosThetaL
            }
          }
        }

        const radiance = (specAcc + diffAcc) / sampleCount
        data[vi * 3] = radiance
        data[vi * 3 + 1] = radiance
        data[vi * 3 + 2] = radiance
      }

      samples.push({
        roughness,
        material,
        label: `analytical-${material}-r${roughness.toFixed(2)}`,
        width: ndotvGrid.length,
        height: 1,
        channels: 3,
        data,
      })
    }
  }

  return evaluateWhiteFurnace(samples, thresholds)
}

// ---------------------------------------------------------------------------
// 2. Exposure, Albedo & NaN/Inf Sanity Check (Linear Rec.709 Luminance)
// ---------------------------------------------------------------------------

export function evaluateExposureHistogram(
  frames: readonly ExposureFrameInput[],
  boundsOverrides: Partial<Record<LightingCondition, Partial<ExposureBounds>>> = {},
): ExposureReport {
  if (!frames.length) throw Error('Exposure check requires at least one frame')
  let checkedCount = 0
  let nonFiniteSum = 0
  let negativeSum = 0
  const allFailures: string[] = []

  const results: ExposureFrameResult[] = frames.map((frame) => {
    const pixelCount = validateDims(frame.width, frame.height)
    const label = frame.label ?? frame.condition
    const bounds: ExposureBounds = { ...DEFAULT_EXPOSURE_BOUNDS[frame.condition], ...boundsOverrides[frame.condition] }
    const kind: 'hdr' | 'srgb' = frame.data !== undefined ? 'hdr' : 'srgb'
    const hdrSanity: 'checked' | 'not-measured' = kind === 'hdr' ? 'checked' : 'not-measured'

    let nonFiniteCount = 0
    let negativeCount = 0
    let crushedCount = 0
    let clippedCount = 0
    let sumLuma = 0
    let maxLuminance = 0
    const finiteLumas = new Float64Array(pixelCount)
    let finiteCount = 0
    const hist16 = new Array<number>(16).fill(0)

    if (frame.data !== undefined) {
      const channels = frame.channels ?? (frame.data.length === pixelCount * 3 ? 3 : 4)
      if (frame.data.length !== pixelCount * channels) {
        throw Error(`Exposure HDR frame "${label}" length ${frame.data.length} does not match ${frame.width}x${frame.height}x${channels}`)
      }
      checkedCount++
      for (let p = 0; p < pixelCount; p++) {
        const i = p * channels
        const r = frame.data[i]
        const g = frame.data[i + 1]
        const b = frame.data[i + 2]
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          nonFiniteCount++
          continue
        }
        if (r < 0 || g < 0 || b < 0) negativeCount++
        const lum = Math.max(0, rec709Linear(r, g, b))
        if (lum < bounds.crushedThreshold) crushedCount++
        if (lum >= bounds.clippedThreshold) clippedCount++
        if (lum > maxLuminance) maxLuminance = lum
        sumLuma += lum
        finiteLumas[finiteCount++] = lum
        const bin = Math.max(0, Math.min(15, Math.floor(Math.min(lum, 0.999999) * 16)))
        hist16[bin]++
      }
    } else if (frame.rgba !== undefined) {
      if (frame.rgba.length !== pixelCount * 4) {
        throw Error(`Exposure sRGB frame "${label}" length ${frame.rgba.length} does not match ${frame.width}x${frame.height}x4`)
      }
      for (let p = 0; p < pixelCount; p++) {
        const i = p * 4
        // Linearize sRGB bytes before applying Rec.709 luminance weights so stops and p50 match linear HDR.
        const rLin = srgbToLinear(frame.rgba[i] / 255)
        const gLin = srgbToLinear(frame.rgba[i + 1] / 255)
        const bLin = srgbToLinear(frame.rgba[i + 2] / 255)
        const lum = rec709Linear(rLin, gLin, bLin)
        if (lum < bounds.crushedThreshold) crushedCount++
        if (lum >= bounds.clippedThreshold) clippedCount++
        if (lum > maxLuminance) maxLuminance = lum
        sumLuma += lum
        finiteLumas[finiteCount++] = lum
        const bin = Math.max(0, Math.min(15, Math.floor(Math.min(lum, 0.999999) * 16)))
        hist16[bin]++
      }
    } else {
      throw Error(`Exposure frame "${label}" must provide linear data or rgba pixels`)
    }

    const sorted = finiteLumas.subarray(0, finiteCount)
    sorted.sort()
    const p01 = percentileSorted(sorted, 0.01)
    const p05 = percentileSorted(sorted, 0.05)
    const p50 = percentileSorted(sorted, 0.50)
    const p95 = percentileSorted(sorted, 0.95)
    const p99 = percentileSorted(sorted, 0.99)
    const mean = finiteCount > 0 ? sumLuma / finiteCount : 0
    const denom = Math.max(finiteCount, 1)
    const crushedBlackPct = (100 * crushedCount) / denom
    const clippedHighlightPct = (100 * clippedCount) / denom
    const dynamicRangeStops = Math.log2(Math.max(p95, 1e-4) / Math.max(p05, 1e-4))
    const histogram16 = hist16.map((n) => n / denom)

    const failures: string[] = []
    if (kind === 'hdr' && nonFiniteCount > 0) failures.push(`${label}: ${nonFiniteCount} non-finite (NaN/Inf) pixels`)
    if (kind === 'hdr' && negativeCount > 0) failures.push(`${label}: ${negativeCount} negative channel pixels`)
    if (p50 < bounds.minP50) failures.push(`${label}: linear median luma p50=${p50.toFixed(4)} < min ${bounds.minP50.toFixed(4)}`)
    if (p50 > bounds.maxP50) failures.push(`${label}: linear median luma p50=${p50.toFixed(4)} > max ${bounds.maxP50.toFixed(4)}`)
    if (clippedHighlightPct > bounds.maxClippedPct) {
      failures.push(`${label}: clipped highlights ${clippedHighlightPct.toFixed(2)}% > max ${bounds.maxClippedPct.toFixed(2)}%`)
    }
    if (crushedBlackPct > bounds.maxCrushedPct) {
      failures.push(`${label}: crushed blacks ${crushedBlackPct.toFixed(2)}% > max ${bounds.maxCrushedPct.toFixed(2)}%`)
    }
    if (dynamicRangeStops < bounds.minDynamicRangeStops) {
      failures.push(`${label}: dynamic range ${dynamicRangeStops.toFixed(2)} stops < min ${bounds.minDynamicRangeStops.toFixed(2)}`)
    }
    if (dynamicRangeStops > bounds.maxDynamicRangeStops) {
      failures.push(`${label}: dynamic range ${dynamicRangeStops.toFixed(2)} stops > max ${bounds.maxDynamicRangeStops.toFixed(2)}`)
    }

    if (kind === 'hdr') {
      nonFiniteSum += nonFiniteCount
      negativeSum += negativeCount
    }
    allFailures.push(...failures)

    return {
      condition: frame.condition,
      label,
      kind,
      hdrSanity,
      pixelCount,
      nonFiniteCount: kind === 'hdr' ? nonFiniteCount : null,
      negativeCount: kind === 'hdr' ? negativeCount : null,
      p01,
      p05,
      p50,
      p95,
      p99,
      mean,
      maxLuminance,
      crushedBlackPct,
      clippedHighlightPct,
      dynamicRangeStops,
      histogram16,
      bounds,
      pass: failures.length === 0,
      failures,
    }
  })

  const hdrSanity: 'checked' | 'partial' | 'not-measured' =
    checkedCount === 0 ? 'not-measured' : checkedCount === results.length ? 'checked' : 'partial'

  return {
    pass: allFailures.length === 0,
    hdrSanity,
    totalNonFinite: checkedCount > 0 ? nonFiniteSum : null,
    totalNegative: checkedCount > 0 ? negativeSum : null,
    frames: results,
    failures: allFailures,
  }
}

// ---------------------------------------------------------------------------
// 3. Temporal Stability / Motion Shimmer & Ghosting Check
// ---------------------------------------------------------------------------

function extractLumaPlane(frame: SrgbFrame): Float32Array {
  const count = validateDims(frame.width, frame.height)
  if (frame.rgba.length !== count * 4) throw Error(`Frame "${frame.label ?? 'frame'}" RGBA length mismatch`)
  const out = new Float32Array(count)
  for (let p = 0; p < count; p++) out[p] = rec709Luma(frame.rgba, p * 4) / 255
  return out
}

function assertSameDimensions(frames: readonly SrgbFrame[], name: string): { width: number; height: number; count: number } {
  if (!frames.length) throw Error(`Temporal "${name}" sequence is empty`)
  const { width, height } = frames[0]
  const count = validateDims(width, height)
  for (const frame of frames) {
    if (frame.width !== width || frame.height !== height || frame.rgba.length !== count * 4) {
      throw Error(`Temporal "${name}" frames must share dimensions ${width}x${height}`)
    }
  }
  return { width, height, count }
}

function sampleBilinear(plane: Float32Array, width: number, height: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(width - 1, x))
  const cy = Math.max(0, Math.min(height - 1, y))
  const x0 = Math.floor(cx)
  const y0 = Math.floor(cy)
  const x1 = Math.min(width - 1, x0 + 1)
  const y1 = Math.min(height - 1, y0 + 1)
  const fx = cx - x0
  const fy = cy - y0
  const a = plane[y0 * width + x0] * (1 - fx) + plane[y0 * width + x1] * fx
  const b = plane[y1 * width + x0] * (1 - fx) + plane[y1 * width + x1] * fx
  return a * (1 - fy) + b * fy
}

/** Estimates rigid horizontal pixel translation from frame `a` to frame `b` via bounded interior SAD search. */
function estimateHorizontalShift(a: Float32Array, b: Float32Array, width: number, height: number): number {
  const maxShift = Math.min(16, Math.floor((width - 4) / 3))
  if (maxShift < 1) return 0
  const xStart = maxShift
  const xEnd = width - maxShift
  const yStart = Math.max(0, Math.floor(height * 0.1))
  const yEnd = Math.min(height, Math.ceil(height * 0.9))
  let bestDx = 0
  let bestScore = Infinity
  for (let dx = -maxShift; dx <= maxShift; dx++) {
    let sad = 0
    for (let y = yStart; y < yEnd; y++) {
      const row = y * width
      for (let x = xStart; x < xEnd; x++) {
        sad += Math.abs(b[row + x + dx] - a[row + x])
      }
    }
    if (sad < bestScore) {
      bestScore = sad
      bestDx = dx
    }
  }
  return bestDx
}

function resolveStepShifts(
  spec: number | readonly number[] | undefined,
  stepCount: number,
  label: string,
): number[] | undefined {
  if (spec === undefined) return undefined
  if (typeof spec === 'number') {
    if (!Number.isFinite(spec)) throw Error(`Expected finite ${label}`)
    return new Array<number>(stepCount).fill(spec)
  }
  if (spec.length !== stepCount) {
    throw Error(`${label} length (${spec.length}) must equal frame transitions (${stepCount})`)
  }
  for (const s of spec) {
    if (!Number.isFinite(s)) throw Error(`Expected finite entries in ${label}`)
  }
  return [...spec]
}

function computeStillBoil(frames: readonly SrgbFrame[], thresholds: TemporalThresholds): StillBoilMetrics {
  if (frames.length < 2) throw Error('Still-camera stability requires at least 2 frames')
  const { count } = assertSameDimensions(frames, 'still')
  const lumas = frames.map(extractLumaPlane)
  const n = frames.length
  const stds = new Float64Array(count)
  let sumStd = 0
  let boilCount = 0

  for (let p = 0; p < count; p++) {
    let mean = 0
    for (let t = 0; t < n; t++) mean += lumas[t][p]
    mean /= n
    let varSum = 0
    for (let t = 0; t < n; t++) {
      const d = lumas[t][p] - mean
      varSum += d * d
    }
    const std = Math.sqrt(varSum / n)
    stds[p] = std
    sumStd += std
    if (std > thresholds.boilPixelStdThreshold) boilCount++
  }

  let sumDeltaE = 0
  let maxDeltaE = 0
  const pairs = n - 1
  for (let t = 0; t < pairs; t++) {
    const a = frames[t].rgba
    const b = frames[t + 1].rgba
    for (let p = 0; p < count; p++) {
      const i = p * 4
      if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2]) continue
      const de = deltaE76(a, b, i)
      sumDeltaE += de
      if (de > maxDeltaE) maxDeltaE = de
    }
  }

  stds.sort()
  const stillMeanStd = sumStd / count
  const stillP95Std = percentileSorted(stds, 0.95)
  const stillMeanDeltaE = sumDeltaE / (count * pairs)
  const boilPixelPct = (100 * boilCount) / count
  const failures: string[] = []

  if (stillMeanStd > thresholds.maxStillMeanStd) {
    failures.push(`still boil meanStd=${stillMeanStd.toFixed(4)} > ${thresholds.maxStillMeanStd.toFixed(4)}`)
  }
  if (stillP95Std > thresholds.maxStillP95Std) {
    failures.push(`still boil p95Std=${stillP95Std.toFixed(4)} > ${thresholds.maxStillP95Std.toFixed(4)}`)
  }
  if (boilPixelPct > thresholds.maxBoilPixelPct) {
    failures.push(`still boil pixels=${boilPixelPct.toFixed(2)}% > ${thresholds.maxBoilPixelPct.toFixed(2)}%`)
  }
  if (stillMeanDeltaE > thresholds.maxStillMeanDeltaE) {
    failures.push(`still mean ΔE=${stillMeanDeltaE.toFixed(3)} > ${thresholds.maxStillMeanDeltaE.toFixed(3)}`)
  }

  return {
    frameCount: n,
    stillMeanStd,
    stillP95Std,
    stillMeanDeltaE,
    stillMaxDeltaE: maxDeltaE,
    boilPixelPct,
    pass: failures.length === 0,
    failures,
  }
}

function computeEdgeSpecularShimmer(
  frames: readonly SrgbFrame[],
  source: 'pan' | 'still',
  thresholds: TemporalThresholds,
  panOpts: {
    readonly panShiftPx?: number | readonly number[]
    readonly panShiftPy?: number | readonly number[]
    readonly panYawStepRad?: number | readonly number[]
    readonly panFovDeg?: number
    readonly panFovAxis?: 'vertical' | 'horizontal'
    readonly steppedPan?: boolean
  } = {},
): EdgeShimmerMetrics {
  if (frames.length < 3) throw Error(`Edge/specular shimmer on "${source}" requires at least 3 frames`)
  const { width, height } = assertSameDimensions(frames, source)
  const lumas = frames.map(extractLumaPlane)
  const stepCount = frames.length - 1
  const triplets = frames.length - 2

  let dxSteps: number[] = new Array<number>(stepCount).fill(0)
  let dySteps: number[] = new Array<number>(stepCount).fill(0)
  let yawSteps: number[] | undefined
  let focalPx = 0
  let shiftMode: 'projective-yaw' | 'known' | 'estimated' | 'none'

  if (source === 'pan') {
    const knownYaw = resolveStepShifts(panOpts.panYawStepRad, stepCount, 'panYawStepRad')
    if (knownYaw) {
      if (panOpts.panFovDeg === undefined) {
        throw Error('panYawStepRad requires panFovDeg for projective yaw reprojection')
      }
      focalPx = pinholeFocalPx(width, height, panOpts.panFovDeg, panOpts.panFovAxis ?? 'vertical')
      yawSteps = knownYaw
      dxSteps = knownYaw.map((rad) => -rad * focalPx)
      shiftMode = 'projective-yaw'
    } else {
      const knownDx = resolveStepShifts(panOpts.panShiftPx, stepCount, 'panShiftPx')
      const knownDy = resolveStepShifts(panOpts.panShiftPy, stepCount, 'panShiftPy')
      if (knownDx || knownDy) {
        dxSteps = knownDx ?? new Array<number>(stepCount).fill(0)
        dySteps = knownDy ?? new Array<number>(stepCount).fill(0)
        shiftMode = 'known'
      } else {
        dxSteps = []
        for (let t = 0; t < stepCount; t++) {
          dxSteps.push(estimateHorizontalShift(lumas[t], lumas[t + 1], width, height))
        }
        shiftMode = 'estimated'
      }
    }
  } else {
    shiftMode = 'none'
  }

  const meanAbsShiftPx = dxSteps.reduce((acc, v, idx) => acc + Math.hypot(v, dySteps[idx]), 0) / stepCount
  const cx = (width - 1) * 0.5
  const cy = (height - 1) * 0.5
  const edgeD2Values: number[] = []
  let weightedSum = 0
  let weightTotal = 0
  let fireflyCount = 0
  let totalTripletPixels = 0

  for (let t = 1; t <= triplets; t++) {
    const prev = lumas[t - 1]
    const curr = lumas[t]
    const next = lumas[t + 1]
    const dxPrev = dxSteps[t - 1]
    const dyPrev = dySteps[t - 1]
    const dxNext = dxSteps[t]
    const dyNext = dySteps[t]
    const yawPrev = yawSteps ? yawSteps[t - 1] : 0
    const yawNext = yawSteps ? yawSteps[t] : 0

    const xLo = shiftMode === 'projective-yaw' ? 0 : Math.max(0, Math.ceil(Math.max(dxPrev, -dxNext, 0)))
    const xHi = shiftMode === 'projective-yaw' ? width : Math.min(width, Math.floor(Math.min(width + dxPrev, width - dxNext, width)))
    const yLo = shiftMode === 'projective-yaw' ? 0 : Math.max(0, Math.ceil(Math.max(dyPrev, -dyNext, 0)))
    const yHi = shiftMode === 'projective-yaw' ? height : Math.min(height, Math.floor(Math.min(height + dyPrev, height - dyNext, height)))
    if (xHi <= xLo || yHi <= yLo) {
      throw Error(`Pan shift (${dxPrev.toFixed(1)}, ${dxNext.toFixed(1)}) leaves no overlapping interior on ${width}x${height} frame`)
    }

    for (let y = yLo; y < yHi; y++) {
      const ym = Math.max(0, y - 1)
      const yp = Math.min(height - 1, y + 1)
      for (let x = xLo; x < xHi; x++) {
        const xm = Math.max(0, x - 1)
        const xp = Math.min(width - 1, x + 1)
        const p = y * width + x
        let lPrev: number
        let lNext: number
        if (shiftMode === 'none') {
          lPrev = prev[p]
          lNext = next[p]
        } else if (shiftMode === 'projective-yaw') {
          const prevPt = projectYawPixel(x, y, cx, cy, focalPx, -yawPrev)
          const nextPt = projectYawPixel(x, y, cx, cy, focalPx, yawNext)
          if (
            !prevPt.valid || !nextPt.valid ||
            prevPt.x < 0 || prevPt.x > width - 1 || prevPt.y < 0 || prevPt.y > height - 1 ||
            nextPt.x < 0 || nextPt.x > width - 1 || nextPt.y < 0 || nextPt.y > height - 1
          ) {
            continue
          }
          lPrev = sampleBilinear(prev, width, height, prevPt.x, prevPt.y)
          lNext = sampleBilinear(next, width, height, nextPt.x, nextPt.y)
        } else {
          lPrev = sampleBilinear(prev, width, height, x - dxPrev, y - dyPrev)
          lNext = sampleBilinear(next, width, height, x + dxNext, y + dyNext)
        }
        const lCurr = curr[p]
        // Reprojected second temporal difference vanishes on clean rigid/projective pans while isolating edge flicker & fireflies.
        const d2 = Math.abs(lNext - 2 * lCurr + lPrev) * 0.5

        const tl = curr[ym * width + xm], tc = curr[ym * width + x], tr = curr[ym * width + xp]
        const ml = curr[y * width + xm], mr = curr[y * width + xp]
        const bl = curr[yp * width + xm], bc = curr[yp * width + x], br = curr[yp * width + xp]
        const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl)
        const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr)
        const edge = Math.min(1, Math.hypot(gx, gy) * 0.25)
        const spec = Math.max(0, Math.min(1, (Math.max(lPrev, lCurr, lNext) - 0.70) / 0.30))
        const weight = Math.max(0.05, Math.min(1.0, edge * 2.0 + spec))

        weightedSum += d2 * weight
        weightTotal += weight
        if (edge >= 0.12 || spec >= 0.25 || d2 > thresholds.fireflyThreshold) {
          edgeD2Values.push(d2)
        }
        if (d2 > thresholds.fireflyThreshold) {
          fireflyCount++
        }
        totalTripletPixels++
      }
    }
  }
  if (totalTripletPixels === 0) {
    throw Error(`Pan reprojection left 0 overlapping pixels on ${width}x${height} frame`)
  }

  const edgeShimmerMean = weightTotal > 0 ? weightedSum / weightTotal : 0
  const sortedEdge = Float64Array.from(edgeD2Values)
  sortedEdge.sort()
  const edgeShimmerP95 = sortedEdge.length > 0 ? percentileSorted(sortedEdge, 0.95) : edgeShimmerMean
  const fireflyPixelPct = (100 * fireflyCount) / totalTripletPixels
  const failures: string[] = []

  if (edgeShimmerMean > thresholds.maxEdgeShimmerMean) {
    failures.push(`${source} shimmer mean=${edgeShimmerMean.toFixed(4)} > ${thresholds.maxEdgeShimmerMean.toFixed(4)}`)
  }
  if (edgeShimmerP95 > thresholds.maxEdgeShimmerP95) {
    failures.push(`${source} shimmer p95=${edgeShimmerP95.toFixed(4)} > ${thresholds.maxEdgeShimmerP95.toFixed(4)}`)
  }
  if (fireflyPixelPct > thresholds.maxFireflyPixelPct) {
    failures.push(`${source} fireflies=${fireflyPixelPct.toFixed(2)}% > ${thresholds.maxFireflyPixelPct.toFixed(2)}%`)
  }

  return {
    source,
    frameCount: frames.length,
    shiftMode,
    steppedPan: Boolean(panOpts.steppedPan),
    meanAbsShiftPx,
    edgePixelCount: edgeD2Values.length,
    edgeShimmerMean,
    edgeShimmerP95,
    fireflyPixelPct,
    pass: failures.length === 0,
    failures,
  }
}

function computeGhostTrail(ghost: GhostInput, thresholds: TemporalThresholds): GhostTrailMetrics {
  const { count } = assertSameDimensions(ghost.frames, 'ghost')
  if (!ghost.background && ghost.frames.length < 3) {
    throw Error('TAA ghosting check requires either an explicit background frame or at least 3 frames ([bg, occupied, cleared])')
  }
  if (ghost.background && ghost.frames.length < 2 && !(ghost.prevMask && ghost.currMask && ghost.frames.length >= 1)) {
    throw Error('TAA ghosting check with explicit background requires at least 2 frames (or 1 final frame with prevMask & currMask)')
  }

  const finalFrame = ghost.frames[ghost.frames.length - 1]
  const bgFrame = ghost.background ?? ghost.frames[0]
  const prevFrame = ghost.frames.length >= 2 ? ghost.frames[ghost.frames.length - 2] : finalFrame
  if (bgFrame.width !== finalFrame.width || bgFrame.height !== finalFrame.height || bgFrame.rgba.length !== count * 4) {
    throw Error('Ghost background frame dimensions must match ghost sequence')
  }
  if (ghost.prevMask && ghost.prevMask.length !== count) throw Error('Ghost prevMask length mismatch')
  if (ghost.currMask && ghost.currMask.length !== count) throw Error('Ghost currMask length mismatch')

  const finalLuma = extractLumaPlane(finalFrame)
  const bgLuma = extractLumaPlane(bgFrame)
  const prevLuma = extractLumaPlane(prevFrame)

  const residuals: number[] = []
  let sumResidual = 0
  let ghostCount = 0

  for (let p = 0; p < count; p++) {
    let inTrailZone = false
    if (ghost.prevMask && ghost.currMask) {
      inTrailZone = ghost.prevMask[p] !== 0 && ghost.currMask[p] === 0
    } else if (ghost.currMask) {
      inTrailZone = ghost.currMask[p] === 0 && Math.abs(prevLuma[p] - bgLuma[p]) > 0.08
    } else {
      // Maskless 3-frame [cleanBg, occupied, cleared/jumped]: every pixel occupied in prev (differing from bg)
      // belongs to the wake zone — never drop heavy (>=90%) ghost trails!
      inTrailZone = Math.abs(prevLuma[p] - bgLuma[p]) > 0.08
    }
    if (!inTrailZone) continue
    const residual = Math.abs(finalLuma[p] - bgLuma[p])
    residuals.push(residual)
    sumResidual += residual
    if (residual > thresholds.ghostPixelThreshold) ghostCount++
  }

  const sorted = Float64Array.from(residuals)
  sorted.sort()
  const trailSampleCount = residuals.length
  const ghostTrailMean = trailSampleCount > 0 ? sumResidual / trailSampleCount : 0
  const ghostTrailP95 = trailSampleCount > 0 ? percentileSorted(sorted, 0.95) : 0
  const ghostTrailPixelPct = trailSampleCount > 0 ? (100 * ghostCount) / trailSampleCount : 0
  const failures: string[] = []

  if (trailSampleCount === 0) {
    failures.push('TAA ghost check found 0 wake samples (unmeasured — provide clean background + occupied/moved foreground)')
  } else {
    if (ghostTrailMean > thresholds.maxGhostTrailMean) {
      failures.push(`TAA ghost trail mean=${ghostTrailMean.toFixed(4)} > ${thresholds.maxGhostTrailMean.toFixed(4)}`)
    }
    if (ghostTrailPixelPct > thresholds.maxGhostTrailPixelPct) {
      failures.push(`TAA ghost trail pixels=${ghostTrailPixelPct.toFixed(2)}% > ${thresholds.maxGhostTrailPixelPct.toFixed(2)}%`)
    }
  }

  return {
    trailSampleCount,
    ghostTrailMean,
    ghostTrailP95,
    ghostTrailPixelPct,
    pass: failures.length === 0,
    failures,
  }
}

export function evaluateTemporalStability(
  input: TemporalInput,
  thresholdOverrides: Partial<TemporalThresholds> = {},
): TemporalReport {
  const thresholds: TemporalThresholds = { ...DEFAULT_TEMPORAL_THRESHOLDS, ...thresholdOverrides }
  if (!input.still && !input.pan && !input.ghost) {
    throw Error('Temporal stability check requires at least one of still, pan, or ghost sequences')
  }
  const failures: string[] = []
  let still: StillBoilMetrics | undefined
  let shimmer: EdgeShimmerMetrics | undefined
  let ghost: GhostTrailMetrics | undefined

  if (input.still !== undefined) {
    still = computeStillBoil(input.still, thresholds)
    failures.push(...still.failures)
  }
  if (input.pan !== undefined) {
    // Never silently ignore short pan sequences; require >= 3 frames explicitly.
    shimmer = computeEdgeSpecularShimmer(input.pan, 'pan', thresholds, {
      panShiftPx: input.panShiftPx,
      panShiftPy: input.panShiftPy,
      panYawStepRad: input.panYawStepRad,
      panFovDeg: input.panFovDeg,
      panFovAxis: input.panFovAxis,
      steppedPan: input.steppedPan,
    })
    failures.push(...shimmer.failures)
  } else if (input.still && input.still.length >= 3) {
    shimmer = computeEdgeSpecularShimmer(input.still, 'still', thresholds)
    failures.push(...shimmer.failures)
  }
  if (input.ghost !== undefined) {
    ghost = computeGhostTrail(input.ghost, thresholds)
    failures.push(...ghost.failures)
  }

  const ghostStatus: 'measured' | 'unmeasured' = ghost && ghost.trailSampleCount > 0 ? 'measured' : 'unmeasured'

  return {
    pass: failures.length === 0,
    thresholds,
    ghostStatus,
    ...(still ? { still } : {}),
    ...(shimmer ? { shimmer } : {}),
    ...(ghost ? { ghost } : {}),
    failures,
  }
}

// ---------------------------------------------------------------------------
// 4. Boundary Continuity / Seam Check
// ---------------------------------------------------------------------------

function validateSeamThresholds(thresholds: SeamThresholds, name: string): void {
  const checks: readonly [string, number, boolean][] = [
    ['maxSeamRatio', thresholds.maxSeamRatio, false],
    ['minVisibleLumaStep', thresholds.minVisibleLumaStep, false],
    ['maxCrossLumaDelta', thresholds.maxCrossLumaDelta, false],
    ['maxCrossDeltaE', thresholds.maxCrossDeltaE, false],
    ['lumaEps', thresholds.lumaEps, true],
    ['deltaEEps', thresholds.deltaEEps, true],
  ]
  for (const [key, value, strictlyPositive] of checks) {
    if (!Number.isFinite(value) || (strictlyPositive ? value <= 0 : value < 0)) {
      throw Error(`Seam "${name}" invalid threshold ${key}=${value}`)
    }
  }
}

/** A whole word, with `_` as a separator too, so that `linear-ramp` is not a near seam. */
const NEAR_FAR_WORD = /(?<![a-z0-9])(?:near|far|impostors?)(?![a-z0-9])/i

export function evaluateBoundaryContinuity(
  image: SrgbFrame,
  seams: readonly SeamSpec[],
  thresholdOverrides: Partial<SeamThresholds> = {},
  opts: { readonly nearFarSeamStatus?: 'measured' | 'not-measured' } = {},
): BoundaryContinuityReport {
  const count = validateDims(image.width, image.height)
  if (image.rgba.length !== count * 4) throw Error('Boundary continuity RGBA length mismatch')
  if (!seams.length) throw Error('Boundary continuity requires at least one seam specification')

  const lumas = extractLumaPlane(image)
  const { width, height, rgba } = image
  const allFailures: string[] = []

  const results: SeamResult[] = seams.map((seam) => {
    const thresholds: SeamThresholds = { ...DEFAULT_SEAM_THRESHOLDS, ...thresholdOverrides, ...seam.thresholds }
    validateSeamThresholds(thresholds, seam.name)
    const bandWidth = seam.bandWidth ?? 3
    if (!Number.isSafeInteger(bandWidth) || bandWidth < 1 || bandWidth > MAX_SEAM_BAND_WIDTH) {
      throw Error(`Seam "${seam.name}" bandWidth must be an integer in [1, ${MAX_SEAM_BAND_WIDTH}], got ${bandWidth}`)
    }

    const axisLimit = seam.orientation === 'horizontal' ? height : width
    const spanLimit = seam.orientation === 'horizontal' ? width : height
    if (!Number.isSafeInteger(seam.position) || seam.position < 1 || seam.position >= axisLimit) {
      throw Error(`Seam "${seam.name}" position ${seam.position} out of range [1, ${axisLimit - 1}]`)
    }
    const rangeStart = seam.rangeStart ?? 0
    const rangeEnd = seam.rangeEnd ?? spanLimit
    if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd)) {
      throw Error(`Seam "${seam.name}" rangeStart (${rangeStart}) and rangeEnd (${rangeEnd}) must be safe integers`)
    }
    if (rangeStart < 0 || rangeEnd > spanLimit || rangeEnd <= rangeStart) {
      throw Error(`Seam "${seam.name}" range [${rangeStart}, ${rangeEnd}) out of bounds [0, ${spanLimit}]`)
    }

    const span = rangeEnd - rangeStart
    const crossLumas = new Float64Array(span)
    const crossDeltaEs = new Float64Array(span)
    let sumCrossLuma = 0
    let sumCrossDeltaE = 0
    let sumIntraLuma = 0
    let sumIntraDeltaE = 0
    let intraSamples = 0

    const idxOf = (axis: number, along: number): number =>
      seam.orientation === 'horizontal' ? axis * width + along : along * width + axis

    for (let u = rangeStart; u < rangeEnd; u++) {
      const a0 = idxOf(seam.position - 1, u)
      const b0 = idxOf(seam.position, u)
      const cLuma = Math.abs(lumas[b0] - lumas[a0])
      const cDe = deltaE76(rgba.subarray(a0 * 4, a0 * 4 + 4), rgba.subarray(b0 * 4, b0 * 4 + 4), 0)
      crossLumas[u - rangeStart] = cLuma
      crossDeltaEs[u - rangeStart] = cDe
      sumCrossLuma += cLuma
      sumCrossDeltaE += cDe

      for (let k = 1; k <= bandWidth; k++) {
        const aPrev = seam.position - 1 - k
        const aCurr = seam.position - k
        if (aPrev >= 0 && aCurr >= 0) {
          const p1 = idxOf(aPrev, u)
          const p2 = idxOf(aCurr, u)
          sumIntraLuma += Math.abs(lumas[p2] - lumas[p1])
          sumIntraDeltaE += deltaE76(rgba.subarray(p1 * 4, p1 * 4 + 4), rgba.subarray(p2 * 4, p2 * 4 + 4), 0)
          intraSamples++
        }
        const bCurr = seam.position + k - 1
        const bNext = seam.position + k
        if (bCurr < axisLimit && bNext < axisLimit) {
          const p1 = idxOf(bCurr, u)
          const p2 = idxOf(bNext, u)
          sumIntraLuma += Math.abs(lumas[p2] - lumas[p1])
          sumIntraDeltaE += deltaE76(rgba.subarray(p1 * 4, p1 * 4 + 4), rgba.subarray(p2 * 4, p2 * 4 + 4), 0)
          intraSamples++
        }
      }
    }

    crossLumas.sort()
    crossDeltaEs.sort()
    const meanCrossLumaDelta = sumCrossLuma / span
    const p95CrossLumaDelta = percentileSorted(crossLumas, 0.95)
    const meanIntraLumaDelta = intraSamples > 0 ? sumIntraLuma / intraSamples : 0
    const seamLumaRatio = meanCrossLumaDelta / Math.max(meanIntraLumaDelta, thresholds.lumaEps)

    const meanCrossDeltaE = sumCrossDeltaE / span
    const p95CrossDeltaE = percentileSorted(crossDeltaEs, 0.95)
    const meanIntraDeltaE = intraSamples > 0 ? sumIntraDeltaE / intraSamples : 0
    const seamDeltaERatio = meanCrossDeltaE / Math.max(meanIntraDeltaE, thresholds.deltaEEps)

    const metrics = [
      meanCrossLumaDelta, p95CrossLumaDelta, meanIntraLumaDelta, seamLumaRatio,
      meanCrossDeltaE, p95CrossDeltaE, meanIntraDeltaE, seamDeltaERatio,
    ]
    if (metrics.some((v) => !Number.isFinite(v))) {
      throw Error(`Seam "${seam.name}" produced non-finite continuity metric`)
    }

    const failures: string[] = []
    if (seamLumaRatio > thresholds.maxSeamRatio && meanCrossLumaDelta > thresholds.minVisibleLumaStep) {
      failures.push(
        `seam "${seam.name}": luma step ratio ${seamLumaRatio.toFixed(2)}x > ${thresholds.maxSeamRatio.toFixed(2)}x (cross=${meanCrossLumaDelta.toFixed(4)}, intra=${meanIntraLumaDelta.toFixed(4)})`,
      )
    }
    if (meanCrossLumaDelta > thresholds.maxCrossLumaDelta && seamLumaRatio > 1.5) {
      failures.push(
        `seam "${seam.name}": cross luma jump ${meanCrossLumaDelta.toFixed(4)} > ${thresholds.maxCrossLumaDelta.toFixed(4)}`,
      )
    }
    if (meanCrossDeltaE > thresholds.maxCrossDeltaE && seamDeltaERatio > thresholds.maxSeamRatio) {
      failures.push(
        `seam "${seam.name}": cross ΔE ${meanCrossDeltaE.toFixed(2)} > ${thresholds.maxCrossDeltaE.toFixed(2)} (ratio=${seamDeltaERatio.toFixed(2)}x)`,
      )
    }

    allFailures.push(...failures)
    return {
      name: seam.name,
      orientation: seam.orientation,
      position: seam.position,
      span,
      meanCrossLumaDelta,
      p95CrossLumaDelta,
      meanIntraLumaDelta,
      seamLumaRatio,
      meanCrossDeltaE,
      p95CrossDeltaE,
      meanIntraDeltaE,
      seamDeltaERatio,
      thresholds,
      pass: failures.length === 0,
      failures,
    }
  })

  const hasNearFarSeam = seams.some((s) => NEAR_FAR_WORD.test(s.name) || NEAR_FAR_WORD.test(s.source ?? ''))
  const nearFarSeamStatus: 'measured' | 'not-measured' = opts.nearFarSeamStatus ?? (hasNearFarSeam ? 'measured' : 'not-measured')

  return {
    pass: allFailures.length === 0,
    nearFarSeamStatus,
    seams: results,
    failures: allFailures,
  }
}

// ---------------------------------------------------------------------------
// Offline Input Loaders (strict unknown validation, zero type escapes)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJsonFile(path: string, context: string): unknown {
  if (!existsSync(path)) throw Error(`${context} not found: ${path}`)
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw Error(`Malformed JSON in ${context} (${path}): ${err instanceof Error ? err.message : String(err)}`)
  }
}

function readNumberArray(value: unknown, context: string): number[] {
  if (!Array.isArray(value)) throw Error(`${context} must be an array of numbers`)
  const out: number[] = []
  for (const item of value) {
    if (typeof item === 'number') out.push(item)
    else if (item === null || item === 'NaN') out.push(Number.NaN)
    else if (item === 'Infinity') out.push(Number.POSITIVE_INFINITY)
    else if (item === '-Infinity') out.push(Number.NEGATIVE_INFINITY)
    else throw Error(`${context} contains non-numeric entry`)
  }
  return out
}

function isLightingCondition(value: string): value is LightingCondition {
  return LIGHTING_CONDITIONS.some((c) => c === value)
}

/** Whole-token lighting condition matching. Rejects ambiguous filenames like `rain-night.png` and ignores `afternoon.png`. */
export function matchLightingConditionFromFilename(filename: string): LightingCondition | null {
  const stem = basename(filename, extname(filename)).toLowerCase()
  const matched: LightingCondition[] = []
  for (const cond of LIGHTING_CONDITIONS) {
    const pattern = new RegExp(`(?:^|[_-])${cond}(?:$|[_-])`)
    if (pattern.test(stem)) matched.push(cond)
  }
  if (matched.length > 1) {
    throw Error(`Ambiguous lighting condition in filename "${filename}" (matched: ${matched.join(', ')})`)
  }
  return matched.length === 1 ? matched[0] : null
}

function readPngFrame(path: string, label?: string): SrgbFrame {
  if (!existsSync(path)) throw Error(`PNG frame not found: ${path}`)
  try {
    const decoded = decodePng(readFileSync(path))
    return { rgba: decoded.rgba, width: decoded.width, height: decoded.height, label: label ?? basename(path, '.png') }
  } catch (err) {
    throw Error(`${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function loadFurnaceInput(path: string, inputFiles: Set<string>): { samples: WhiteFurnaceSample[]; thresholds: Partial<WhiteFurnaceThresholds> } {
  inputFiles.add(resolve(path))
  const raw = readJsonFile(path, 'furnace input')
  if (!isRecord(raw) || !Array.isArray(raw.samples) || raw.samples.length === 0) {
    throw Error(`Furnace JSON (${path}) must contain a non-empty "samples" array`)
  }
  const baseDir = dirname(path)
  const samples: WhiteFurnaceSample[] = raw.samples.map((entry, idx) => {
    if (!isRecord(entry)) throw Error(`Furnace sample #${idx} must be an object`)
    const roughness = typeof entry.roughness === 'number' && Number.isFinite(entry.roughness) ? entry.roughness : -1
    if (roughness < 0 || roughness > 1) throw Error(`Furnace sample #${idx} requires roughness in [0, 1]`)
    const mat = entry.material
    if (mat !== 'dielectric' && mat !== 'metallic') {
      throw Error(`Furnace sample #${idx} material must be "dielectric" or "metallic"`)
    }
    const label = typeof entry.label === 'string' ? entry.label : undefined
    if (typeof entry.png === 'string') {
      const pngPath = resolve(baseDir, entry.png)
      inputFiles.add(pngPath)
      const img = readPngFrame(pngPath, label)
      return { roughness, material: mat, label, width: img.width, height: img.height, rgba: img.rgba }
    }
    const width = typeof entry.width === 'number' ? entry.width : 0
    const height = typeof entry.height === 'number' ? entry.height : 0
    const channels = entry.channels === 3 ? 3 : 4
    const data = readNumberArray(entry.data, `Furnace sample #${idx} data`)
    return { roughness, material: mat, label, width, height, channels, data }
  })
  const thresholds: Partial<WhiteFurnaceThresholds> = {}
  if (isRecord(raw.thresholds)) {
    const t = raw.thresholds
    if (typeof t.maxNonFinite === 'number' && t.maxNonFinite !== 0) {
      throw Error(`Furnace JSON (${path}) cannot relax maxNonFinite above 0 (got ${t.maxNonFinite})`)
    }
    if (typeof t.maxNegative === 'number' && t.maxNegative !== 0) {
      throw Error(`Furnace JSON (${path}) cannot relax maxNegative above 0 (got ${t.maxNegative})`)
    }
    if (typeof t.maxGainTolerance === 'number') Object.assign(thresholds, { maxGainTolerance: t.maxGainTolerance })
    if (typeof t.maxDielectricRadiance === 'number') Object.assign(thresholds, { maxDielectricRadiance: t.maxDielectricRadiance })
    if (typeof t.maxDielectricMeanRadiance === 'number') Object.assign(thresholds, { maxDielectricMeanRadiance: t.maxDielectricMeanRadiance })
    if (typeof t.minMeanRadiance === 'number') Object.assign(thresholds, { minMeanRadiance: t.minMeanRadiance })
    if (typeof t.minAngleRadiance === 'number') Object.assign(thresholds, { minAngleRadiance: t.minAngleRadiance })
  }
  return { samples, thresholds }
}

function loadExposureInput(path: string, inputFiles: Set<string>): ExposureFrameInput[] {
  if (!existsSync(path)) throw Error(`Exposure path not found: ${path}`)
  const st = statSync(path)
  if (st.isDirectory()) {
    const files = readdirSync(path).filter((f) => extname(f).toLowerCase() === '.png').sort()
    const frames: ExposureFrameInput[] = []
    for (const file of files) {
      const cond = matchLightingConditionFromFilename(file)
      if (!cond) continue
      const full = join(path, file)
      inputFiles.add(resolve(full))
      const img = readPngFrame(full, basename(file, extname(file)))
      frames.push({ condition: cond, label: basename(file, extname(file)), width: img.width, height: img.height, rgba: img.rgba })
    }
    if (!frames.length) {
      throw Error(`No PNG frames matching whole-token lighting conditions (${LIGHTING_CONDITIONS.join(', ')}) found in ${path}`)
    }
    return frames
  }
  inputFiles.add(resolve(path))
  const raw = readJsonFile(path, 'exposure input')
  if (!isRecord(raw) || !Array.isArray(raw.frames) || raw.frames.length === 0) {
    throw Error(`Exposure JSON (${path}) must contain a non-empty "frames" array`)
  }
  const baseDir = dirname(path)
  return raw.frames.map((entry, idx) => {
    if (!isRecord(entry) || typeof entry.condition !== 'string' || !isLightingCondition(entry.condition)) {
      throw Error(`Exposure frame #${idx} requires a valid condition (${LIGHTING_CONDITIONS.join(', ')})`)
    }
    const label = typeof entry.label === 'string' ? entry.label : entry.condition
    if (typeof entry.png === 'string') {
      const pngPath = resolve(baseDir, entry.png)
      inputFiles.add(pngPath)
      const img = readPngFrame(pngPath, label)
      return { condition: entry.condition, label, width: img.width, height: img.height, rgba: img.rgba }
    }
    const width = typeof entry.width === 'number' ? entry.width : 0
    const height = typeof entry.height === 'number' ? entry.height : 0
    const channels = entry.channels === 3 ? 3 : 4
    const data = readNumberArray(entry.data, `Exposure frame #${idx} data`)
    return { condition: entry.condition, label, width, height, channels, data }
  })
}

function loadPngSequence(dir: string, inputFiles: Set<string>): SrgbFrame[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  const files = readdirSync(dir).filter((f) => extname(f).toLowerCase() === '.png').sort()
  return files.map((file) => {
    const full = join(dir, file)
    inputFiles.add(resolve(full))
    return readPngFrame(full, basename(file, extname(file)))
  })
}

function loadTemporalInput(dir: string, inputFiles: Set<string>): TemporalInput {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw Error(`Temporal directory not found: ${dir}`)
  const still = loadPngSequence(join(dir, 'still'), inputFiles)
  const pan = loadPngSequence(join(dir, 'pan'), inputFiles)
  const ghostFrames = loadPngSequence(join(dir, 'ghost'), inputFiles)
  let panShiftPx: number | number[] | undefined
  let panShiftPy: number | number[] | undefined
  let panYawStepRad: number | number[] | undefined
  let panFovDeg: number | undefined
  let panFovAxis: 'vertical' | 'horizontal' | undefined
  let steppedPan: boolean | undefined
  const panMetaPath = join(dir, 'pan', 'pan-meta.json')
  if (pan.length > 0 && existsSync(panMetaPath)) {
    inputFiles.add(resolve(panMetaPath))
    const meta = readJsonFile(panMetaPath, 'pan metadata')
    if (!isRecord(meta)) throw Error(`pan-meta.json (${panMetaPath}) must be a JSON object`)
    if (typeof meta.yawStepRad === 'number') panYawStepRad = meta.yawStepRad
    else if (Array.isArray(meta.yawStepRad)) panYawStepRad = readNumberArray(meta.yawStepRad, 'pan-meta yawStepRad')
    if (typeof meta.fovDeg === 'number') panFovDeg = meta.fovDeg
    if (meta.fovAxis === 'vertical' || meta.fovAxis === 'horizontal') panFovAxis = meta.fovAxis
    if (typeof meta.steppedPan === 'boolean') steppedPan = meta.steppedPan
    if (typeof meta.dxPx === 'number') panShiftPx = meta.dxPx
    else if (Array.isArray(meta.dxPx)) panShiftPx = readNumberArray(meta.dxPx, 'pan-meta dxPx')
    if (typeof meta.dyPx === 'number') panShiftPy = meta.dyPx
    else if (Array.isArray(meta.dyPx)) panShiftPy = readNumberArray(meta.dyPx, 'pan-meta dyPx')
  }

  if (still.length > 0 && still.length < 2) throw Error(`Temporal still/ (${dir}) needs at least 2 PNGs, found ${still.length}`)
  if (pan.length > 0 && pan.length < 3) throw Error(`Temporal pan/ (${dir}) needs at least 3 PNGs, found ${pan.length}`)
  if (ghostFrames.length > 0 && ghostFrames.length < 3) {
    throw Error(`Temporal ghost/ (${dir}) needs at least 3 PNGs ([cleanBg, occupied, cleared]), found ${ghostFrames.length}`)
  }
  if (!still.length && !pan.length && !ghostFrames.length) {
    throw Error(`Temporal directory (${dir}) needs still/ (>=2 PNGs), pan/ (>=3 PNGs), or ghost/ (>=3 PNGs)`)
  }
  return {
    ...(still.length >= 2 ? { still } : {}),
    ...(pan.length >= 3
      ? {
        pan,
        ...(panShiftPx !== undefined ? { panShiftPx } : {}),
        ...(panShiftPy !== undefined ? { panShiftPy } : {}),
        ...(panYawStepRad !== undefined ? { panYawStepRad } : {}),
        ...(panFovDeg !== undefined ? { panFovDeg } : {}),
        ...(panFovAxis !== undefined ? { panFovAxis } : {}),
        ...(steppedPan !== undefined ? { steppedPan } : {}),
      }
      : {}),
    ...(ghostFrames.length >= 3 ? { ghost: { frames: ghostFrames } } : {}),
  }
}

function loadSeamsInput(
  path: string,
  inputFiles: Set<string>,
): { image: SrgbFrame; seams: SeamSpec[]; nearFarSeamStatus?: 'measured' | 'not-measured' } {
  inputFiles.add(resolve(path))
  const raw = readJsonFile(path, 'seams input')
  if (!isRecord(raw) || typeof raw.image !== 'string' || !Array.isArray(raw.seams) || raw.seams.length === 0) {
    throw Error(`Seams JSON (${path}) must contain "image" path and non-empty "seams" array`)
  }
  const nearFarSeamStatus = raw.nearFarSeamStatus === 'measured' || raw.nearFarSeamStatus === 'not-measured'
    ? raw.nearFarSeamStatus
    : undefined
  const imgPath = resolve(dirname(path), raw.image)
  inputFiles.add(imgPath)
  const image = readPngFrame(imgPath)
  const seams: SeamSpec[] = raw.seams.map((entry, idx) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) {
      throw Error(`Seam #${idx} requires a non-empty name`)
    }
    const orientation = entry.orientation
    if (orientation !== 'horizontal' && orientation !== 'vertical') {
      throw Error(`Seam "${entry.name}" orientation must be "horizontal" or "vertical"`)
    }
    if (typeof entry.position !== 'number' || !Number.isSafeInteger(entry.position)) {
      throw Error(`Seam "${entry.name}" requires an integer position`)
    }
    if (entry.rangeStart !== undefined && (typeof entry.rangeStart !== 'number' || !Number.isSafeInteger(entry.rangeStart))) {
      throw Error(`Seam "${entry.name}" rangeStart must be a safe integer`)
    }
    if (entry.rangeEnd !== undefined && (typeof entry.rangeEnd !== 'number' || !Number.isSafeInteger(entry.rangeEnd))) {
      throw Error(`Seam "${entry.name}" rangeEnd must be a safe integer`)
    }
    if (entry.bandWidth !== undefined && (typeof entry.bandWidth !== 'number' || !Number.isSafeInteger(entry.bandWidth))) {
      throw Error(`Seam "${entry.name}" bandWidth must be a safe integer`)
    }
    return {
      name: entry.name.trim(),
      orientation,
      position: entry.position,
      ...(typeof entry.rangeStart === 'number' ? { rangeStart: entry.rangeStart } : {}),
      ...(typeof entry.rangeEnd === 'number' ? { rangeEnd: entry.rangeEnd } : {}),
      ...(typeof entry.bandWidth === 'number' ? { bandWidth: entry.bandWidth } : {}),
      ...(typeof entry.source === 'string' ? { source: entry.source } : {}),
    }
  })
  return { image, seams, ...(nearFarSeamStatus ? { nearFarSeamStatus } : {}) }
}

// ---------------------------------------------------------------------------
// 5. Formatting: Plain Text & Markdown Scorecard
// ---------------------------------------------------------------------------

export function formatMarkdownScorecard(report: ShaderQaReport): string {
  const lines: string[] = [
    `# Shader QA Scorecard — ${report.pass ? 'PASS' : 'FAIL'}`,
    '',
    '| Check | Status | Key Metrics |',
    '| --- | --- | --- |',
  ]
  if (report.furnace) {
    const f = report.furnace
    lines.push(
      `| White Furnace | ${f.pass ? 'PASS' : 'FAIL'} | samples=${f.samples.length}, maxRad=${f.worstMaxRadiance.toFixed(4)}, minMean=${f.worstMinMeanRadiance.toFixed(4)}, minAngle=${f.worstMinRadiance.toFixed(4)}, nonFinite=${f.totalNonFinite}, neg=${f.totalNegative} |`,
    )
  }
  if (report.exposure) {
    const e = report.exposure
    const summary = e.frames
      .map((fr) => `${fr.condition}: linP50=${fr.p50.toFixed(3)} stops=${fr.dynamicRangeStops.toFixed(1)} clip=${fr.clippedHighlightPct.toFixed(1)}%`)
      .join('; ')
    const hdrNote = e.hdrSanity === 'not-measured'
      ? 'hdrSanity=not-measured (sRGB PNG)'
      : `hdrSanity=${e.hdrSanity} (nonFinite=${e.totalNonFinite}, neg=${e.totalNegative})`
    lines.push(`| Exposure & Sanity | ${e.pass ? 'PASS' : 'FAIL'} | ${summary} (${hdrNote}) |`)
  }
  if (report.temporal) {
    const t = report.temporal
    const parts: string[] = []
    if (t.still) parts.push(`stillStd=${t.still.stillMeanStd.toFixed(4)}, boil=${t.still.boilPixelPct.toFixed(2)}%`)
    if (t.shimmer) parts.push(`shimmerMean=${t.shimmer.edgeShimmerMean.toFixed(4)} (${t.shimmer.shiftMode} dx=${t.shimmer.meanAbsShiftPx.toFixed(1)}px), fireflies=${t.shimmer.fireflyPixelPct.toFixed(2)}%`)
    if (t.ghost) parts.push(`ghostMean=${t.ghost.ghostTrailMean.toFixed(4)}, trail=${t.ghost.ghostTrailPixelPct.toFixed(2)}%`)
    else parts.push(`ghost=${t.ghostStatus}`)
    lines.push(`| Temporal Shimmer | ${t.pass ? 'PASS' : 'FAIL'} | ${parts.join('; ')} |`)
  }
  if (report.seams) {
    const s = report.seams
    const worstRatio = s.seams.reduce((acc, item) => Math.max(acc, item.seamLumaRatio), 0)
    lines.push(`| Boundary Seams | ${s.pass ? 'PASS' : 'FAIL'} | seams=${s.seams.length}, worstLumaRatio=${worstRatio.toFixed(2)}x, nearFar=${s.nearFarSeamStatus} |`)
  }
  if (report.failures.length) {
    lines.push('', '## Failures', '')
    for (const fail of report.failures) lines.push(`- ${fail}`)
  }
  return lines.join('\n') + '\n'
}

export function formatSummaryText(report: ShaderQaReport): string {
  const lines: string[] = [`shader-qa ${report.pass ? 'PASS' : 'FAIL'} checks=[${report.checksRun.join(',')}]`]
  if (report.furnace) {
    const f = report.furnace
    lines.push(
      `  ${f.pass ? 'PASS' : 'FAIL'} furnace samples=${f.samples.length} worstMax=${f.worstMaxRadiance.toFixed(4)} worstMinMean=${f.worstMinMeanRadiance.toFixed(4)} worstMinAngle=${f.worstMinRadiance.toFixed(4)} nonFinite=${f.totalNonFinite} neg=${f.totalNegative}`,
    )
  }
  if (report.exposure) {
    for (const fr of report.exposure.frames) {
      lines.push(
        `  ${fr.pass ? 'PASS' : 'FAIL'} exposure:${fr.condition} linP05=${fr.p05.toFixed(4)} linP50=${fr.p50.toFixed(4)} linP95=${fr.p95.toFixed(4)} stops=${fr.dynamicRangeStops.toFixed(2)} clip=${fr.clippedHighlightPct.toFixed(2)}% crush=${fr.crushedBlackPct.toFixed(2)}% hdrSanity=${fr.hdrSanity}`,
      )
    }
  }
  if (report.temporal) {
    const t = report.temporal
    if (t.still) {
      lines.push(
        `  ${t.still.pass ? 'PASS' : 'FAIL'} temporal:still meanStd=${t.still.stillMeanStd.toFixed(4)} p95Std=${t.still.stillP95Std.toFixed(4)} boil=${t.still.boilPixelPct.toFixed(2)}% meanΔE=${t.still.stillMeanDeltaE.toFixed(3)}`,
      )
    }
    if (t.shimmer) {
      lines.push(
        `  ${t.shimmer.pass ? 'PASS' : 'FAIL'} temporal:shimmer(${t.shimmer.source},${t.shimmer.shiftMode}) mean=${t.shimmer.edgeShimmerMean.toFixed(4)} p95=${t.shimmer.edgeShimmerP95.toFixed(4)} fireflies=${t.shimmer.fireflyPixelPct.toFixed(2)}%`,
      )
    }
    if (t.ghost) {
      lines.push(
        `  ${t.ghost.pass ? 'PASS' : 'FAIL'} temporal:ghost samples=${t.ghost.trailSampleCount} mean=${t.ghost.ghostTrailMean.toFixed(4)} p95=${t.ghost.ghostTrailP95.toFixed(4)} trail=${t.ghost.ghostTrailPixelPct.toFixed(2)}%`,
      )
    } else {
      lines.push(`  INFO temporal:ghost status=${t.ghostStatus}`)
    }
  }
  if (report.seams) {
    for (const s of report.seams.seams) {
      lines.push(
        `  ${s.pass ? 'PASS' : 'FAIL'} seam:${s.name} ratio=${s.seamLumaRatio.toFixed(2)}x crossLuma=${s.meanCrossLumaDelta.toFixed(4)} intraLuma=${s.meanIntraLumaDelta.toFixed(4)} crossΔE=${s.meanCrossDeltaE.toFixed(2)}`,
      )
    }
    lines.push(`  INFO seams:nearFar status=${report.seams.nearFarSeamStatus}`)
  }
  return lines.join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// 6. Lazy-Imported Headless GPU Capture Driver (`run` subcommand)
// ---------------------------------------------------------------------------

function captureCommit(dist: string, overlay: boolean): string | null {
  if (overlay) {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() : null
  }
  const indexHtml = join(dist, 'sf/index.html')
  if (!existsSync(indexHtml)) return null
  const { realmJson } = sfPageParts(readFileSync(indexHtml, 'utf8'))
  const realm: unknown = realmJson ? JSON.parse(realmJson) : null
  return isRecord(realm) && typeof realm.commit === 'string' ? realm.commit : null
}

const RUN_TEMPORAL_FRAME_COUNT = 6

/**
 * Surgically removes ONLY the exact files that `run` writes for the active `--checks`.
 * Never deletes directories recursively so user files (e.g. `exposure/notes.txt`, `report.md`,
 * `temporal/ghost/bg.png`) and outputs from unrelated checks stay untouched.
 */
export function clearStaleRunArtifacts(
  outDir: string,
  checks: readonly QaCheckName[],
  reportFormat: 'json' | 'md' = 'json',
): void {
  const active = new Set(checks)
  const files: string[] = [
    reportFormat === 'md' ? 'report.md' : 'report.json',
    'capture-meta.json',
  ]
  if (active.has('furnace')) {
    files.push('furnace.json')
  }
  if (active.has('exposure')) {
    for (const preset of QA_LIGHTING_PRESETS) {
      files.push(join('exposure', `${preset.condition}.png`))
    }
  }
  if (active.has('temporal')) {
    for (let i = 0; i < RUN_TEMPORAL_FRAME_COUNT; i++) {
      const idx = String(i).padStart(2, '0')
      files.push(join('temporal', 'still', `still-${idx}.png`))
      files.push(join('temporal', 'pan', `pan-${idx}.png`))
    }
    files.push(join('temporal', 'pan', 'pan-meta.json'))
  }
  if (active.has('seams')) {
    files.push('seams.json', 'seams-frame.png')
  }
  for (const rel of files) {
    rmSync(join(outDir, rel), { force: true })
  }
}

async function applyCameraAndWeather(page: import('playwright').Page, preset: LightingPreset): Promise<void> {
  await page.evaluate((p: LightingPreset) => {
    const e = globalThis.engine
    const [x, y, z] = p.at
    e.realmControls?.fold(true)
    e.me.walk(false)
    Object.assign(e.pose, {
      x,
      y: y ?? e.ground(x, z) + 3,
      z,
      yaw: (p.look[0] * Math.PI) / 180,
      pitch: (p.look[1] * Math.PI) / 180,
    })
    e.world?.noteTeleport()
    e.hour = p.hour
    e.rain = p.rain
    if (e.march) e.march.cloud = p.cloud
    e.fog = p.fog
    e.scale = 1
  }, preset)
}

async function runLiveCapture(
  dist: string,
  checks: readonly QaCheckName[],
  outDir: string,
  overlay: boolean,
  reportFormat: 'json' | 'md' = 'json',
): Promise<ShaderQaReport> {
  // Resolve commit metadata and surgically clear stale artifacts BEFORE launching Chrome/GPU work.
  const commit = captureCommit(dist, overlay)
  clearStaleRunArtifacts(outDir, checks, reportFormat)

  const [{ here, launchChrome, turn, shotBuffer }, { mirrorPage }, { settleStreet }] = await Promise.all([
    import('../test/kit.mjs'),
    import('../test/lib/mirror.ts'),
    import('../sf/street-frame.ts'),
  ])

  const checksSet = new Set(checks)
  const failures: string[] = []
  let furnace: WhiteFurnaceReport | undefined
  let exposure: ExposureReport | undefined
  let temporal: TemporalReport | undefined
  let seams: BoundaryContinuityReport | undefined

  const unlock = await turn()
  try {
    const site = overlay
      ? await import('../test/sf-overlay.mjs').then((server) => server.overlay(dist, here))
      : await import('../player/serve.ts').then((server) => server.plain(dist))
    try {
      const browser: import('playwright').Browser = await launchChrome()
      try {
        // White-furnace GPU probe calling Voxelwright's ACTUAL `evalLocalGgxBrdf` from `localPbrGgxWgsl`.
        if (checksSet.has('furnace')) {
          const { localPbrGgxWgsl } = await import('../page/march-shade-wgsl.ts')
          const furnaceWgsl = /* wgsl */ `
            ${localPbrGgxWgsl('')}
            struct Params { roughness: f32, metallic: f32, rowIndex: u32, ndotvCount: u32, sampleCount: u32, pad0: u32, pad1: u32, pad2: u32 }
            @group(0) @binding(0) var<uniform> p: Params;
            @group(0) @binding(1) var<storage, read_write> outRad: array<vec4f>;

            fn radInv2(bitsIn: u32) -> f32 {
              var b = bitsIn;
              b = (b << 16u) | (b >> 16u);
              b = ((b & 0x55555555u) << 1u) | ((b & 0xAAAAAAAAu) >> 1u);
              b = ((b & 0x33333333u) << 2u) | ((b & 0xCCCCCCCCu) >> 2u);
              b = ((b & 0x0F0F0F0Fu) << 4u) | ((b & 0xF0F0F0F0u) >> 4u);
              b = ((b & 0x00FF00FFu) << 8u) | ((b & 0xFF00FF00u) >> 8u);
              return f32(b) * 2.3283064365386963e-10;
            }

            @compute @workgroup_size(16)
            fn main(@builtin(global_invocation_id) gid: vec3u) {
              let idx = gid.x;
              if (idx >= p.ndotvCount) { return; }
              let ndv = mix(0.15, 1.0, (f32(idx) + 0.5) / f32(p.ndotvCount));
              let V = vec3f(sqrt(max(0.0, 1.0 - ndv * ndv)), 0.0, ndv);
              let N = vec3f(0.0, 0.0, 1.0);
              let r = clamp(p.roughness, 0.045, 1.0);
              let a = r * r;
              let a2 = a * a;
              var specAcc = vec3f(0.0);
              var diffAcc = vec3f(0.0);
              let nF = f32(p.sampleCount);
              for (var k = 0u; k < p.sampleCount; k = k + 1u) {
                let u1 = (f32(k) + 0.5) / nF;
                let u2 = radInv2(k);
                let phi = 6.28318530718 * u2;
                let cosH = sqrt((1.0 - u1) / (1.0 + (a2 - 1.0) * u1));
                let sinH = sqrt(max(0.0, 1.0 - cosH * cosH));
                let H = vec3f(sinH * cos(phi), sinH * sin(phi), cosH);
                let vdh = dot(V, H);
                if (vdh > 1e-6) {
                  let L = normalize(2.0 * vdh * H - V);
                  if (L.z > 1e-6) {
                    let dDen = cosH * cosH * (a2 - 1.0) + 1.0;
                    let D = a2 / max(LOCAL_PBR_PI * dDen * dDen, 1e-12);
                    let pdfL = (D * cosH) / max(4.0 * vdh, 1e-12);
                    let brdf = evalLocalGgxBrdf(N, V, L, vec3f(1.0), p.roughness, p.metallic, 0.0);
                    specAcc += (brdf.specFactor / LOCAL_PBR_PI) / max(pdfL, 1e-12);
                  }
                }
                if (p.metallic < 0.5) {
                  let cosL = sqrt(1.0 - u1);
                  let sinL = sqrt(max(0.0, u1));
                  if (cosL > 1e-6) {
                    let L = vec3f(sinL * cos(phi), sinL * sin(phi), cosL);
                    let brdf = evalLocalGgxBrdf(N, V, L, vec3f(1.0), p.roughness, p.metallic, 0.0);
                    diffAcc += brdf.diffFactor / cosL;
                  }
                }
              }
              let rad = (specAcc + diffAcc) / nF;
              outRad[p.rowIndex * p.ndotvCount + idx] = vec4f(rad, 1.0);
            }
          `
          const pageDir = join(import.meta.dirname, '../page')
          const registryJs = stripTypeScriptTypes(readFileSync(join(pageDir, 'pipeline-registry.ts'), 'utf8'))
          const stallBlameJs = stripTypeScriptTypes(readFileSync(join(pageDir, 'stall-blame.ts'), 'utf8'))
          const context = await browser.newContext({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 })
          try {
            await mirrorPage(context)
            const page = await context.newPage()
            const furnaceErrors: string[] = []
            page.on('pageerror', (err) => furnaceErrors.push(err.message))
            await page.route('**/shader-qa-registry/pipeline-registry.ts', (r) => r.fulfill({ contentType: 'text/javascript', body: registryJs }))
            await page.route('**/shader-qa-registry/stall-blame.ts', (r) => r.fulfill({ contentType: 'text/javascript', body: stallBlameJs }))
            await page.route('**/shader-qa-furnace', (r) => r.fulfill({
              contentType: 'text/html',
              body: `<!doctype html><title>White Furnace</title><script type="module">
                import { createComputePipelineAsync } from '/shader-qa-registry/pipeline-registry.ts';
                globalThis.__shaderQaCreateCompute = createComputePipelineAsync;
              </script>`,
            }))
            await page.goto(`${site.url}/shader-qa-furnace`, { waitUntil: 'domcontentloaded', timeout: 60000 })
            await page.waitForFunction(() => typeof globalThis.__shaderQaCreateCompute === 'function', null, { timeout: 30000 })
            const gpuSamples = await page.evaluate(async ({ roughnesses, code }: { roughnesses: readonly number[]; code: string }) => {
              const createComputePipelineAsync = globalThis.__shaderQaCreateCompute
              if (!createComputePipelineAsync) throw Error('Pipeline registry helper unavailable')
              const adapter = await navigator.gpu?.requestAdapter()
              if (!adapter) throw Error('WebGPU adapter unavailable for white furnace probe')
              const device = await adapter.requestDevice()
              const ndotvCount = 16
              const sampleCount = 256
              const totalPairs = roughnesses.length * 2
              const outputFloats = totalPairs * ndotvCount * 4
              const uniformBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
              const outBuf = device.createBuffer({ size: outputFloats * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
              const readBuf = device.createBuffer({ size: outputFloats * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
              const mod = device.createShaderModule({ label: 'shader-qa-white-furnace', code })
              const info = await mod.getCompilationInfo()
              const errMsg = info.messages.find((m) => m.type === 'error')
              if (errMsg) throw Error(`White furnace WGSL compile error: ${errMsg.message}`)
              const pipe = await createComputePipelineAsync(
                device,
                { label: 'shader-qa-white-furnace', layout: 'auto', compute: { module: mod, entryPoint: 'main' } },
                { warmPhase: 'studio' },
              )
              const bg = device.createBindGroup({
                layout: pipe.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: uniformBuf } },
                  { binding: 1, resource: { buffer: outBuf } },
                ],
              })
              const rawU = new ArrayBuffer(32)
              const f32U = new Float32Array(rawU)
              const u32U = new Uint32Array(rawU)
              let row = 0
              for (const metallic of [0, 1]) {
                for (const roughness of roughnesses) {
                  f32U[0] = roughness
                  f32U[1] = metallic
                  u32U[2] = row
                  u32U[3] = ndotvCount
                  u32U[4] = sampleCount
                  device.queue.writeBuffer(uniformBuf, 0, rawU)
                  const enc = device.createCommandEncoder()
                  const pass = enc.beginComputePass()
                  pass.setPipeline(pipe)
                  pass.setBindGroup(0, bg)
                  pass.dispatchWorkgroups(1)
                  pass.end()
                  device.queue.submit([enc.finish()])
                  row++
                }
              }
              const copyEnc = device.createCommandEncoder()
              copyEnc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outputFloats * 4)
              device.queue.submit([copyEnc.finish()])
              await readBuf.mapAsync(GPUMapMode.READ)
              const mapped = Array.from(new Float32Array(readBuf.getMappedRange()))
              readBuf.unmap()
              uniformBuf.destroy(); outBuf.destroy(); readBuf.destroy(); device.destroy()
              return { ndotvCount, sampleCount, mapped }
            }, { roughnesses: WHITE_FURNACE_ROUGHNESS_SWEEP, code: furnaceWgsl })
            if (furnaceErrors.length) throw Error('furnace probe pageerror: ' + furnaceErrors.join(', '))

            const samples: WhiteFurnaceSample[] = []
            let row = 0
            for (const material of ['dielectric', 'metallic'] as const) {
              for (const roughness of WHITE_FURNACE_ROUGHNESS_SWEEP) {
                const start = row * gpuSamples.ndotvCount * 4
                const slice = gpuSamples.mapped.slice(start, start + gpuSamples.ndotvCount * 4)
                samples.push({
                  roughness,
                  material,
                  label: `gpu-${material}-r${roughness.toFixed(2)}`,
                  width: gpuSamples.ndotvCount,
                  height: 1,
                  channels: 4,
                  data: slice,
                })
                row++
              }
            }
            mkdirSync(outDir, { recursive: true })
            // Persist exact thresholds and grid metadata so `analyze --dir` agrees 1:1 with `run`.
            writeFileSync(
              join(outDir, 'furnace.json'),
              JSON.stringify({
                brdf: 'evalLocalGgxBrdf',
                grid: { roughnesses: WHITE_FURNACE_ROUGHNESS_SWEEP, ndotvCount: gpuSamples.ndotvCount, sampleCount: gpuSamples.sampleCount },
                thresholds: VOXELWRIGHT_FURNACE_THRESHOLDS,
                samples,
              }, null, 2) + '\n',
            )
            furnace = evaluateWhiteFurnace(samples, VOXELWRIGHT_FURNACE_THRESHOLDS)
            failures.push(...furnace.failures)
          } finally {
            await context.close()
          }
        }

        const needsSf = checksSet.has('exposure') || checksSet.has('temporal') || checksSet.has('seams')
        if (needsSf) {
          const width = 1280
          const height = 720
          const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
          try {
            await mirrorPage(context)
            const page = await context.newPage()
            const pageErrors: string[] = []
            page.on('pageerror', (err) => pageErrors.push(err.message))
            const basePreset = QA_LIGHTING_PRESETS[0]
            const [sx, sy, sz] = basePreset.at
            const query = new URLSearchParams({
              at: [sx, sy ?? 120, sz].join(','), look: basePreset.look.join(','),
              walk: '0', first: '0', arrival: '0', intro: '0', street: '0', boards: '0',
              people: '0', rest: '0', hour: String(basePreset.hour), rain: '0', scale: '1', sound: '0', hwui: '0',
            })
            await page.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
            await page.goto(`${site.url}/sf/index.html?${query}`, { waitUntil: 'domcontentloaded', timeout: 120000 })
            await page.waitForFunction(() => document.documentElement.dataset.failed === '1' || Boolean(globalThis.engine?.seen?.whole), null, { timeout: 120000 })
            const bootFailed = await page.evaluate(() => document.documentElement.dataset.failed === '1')
            if (bootFailed) throw Error('SF failed to start (dataset.failed === "1")')
            await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' })
            // Apply shared ground-relative camera pose unconditionally before any SF check runs.
            await applyCameraAndWeather(page, basePreset)

            // Run `temporal` before `exposure` (whose `rain` preset soaks road-runoff for ~14 s of drying)
            // so still-camera boil measures clean dry-noon temporal stability rather than post-rain road drying.
            if (checksSet.has('temporal')) {
              const stillDir = join(outDir, 'temporal', 'still')
              const panDir = join(outDir, 'temporal', 'pan')
              mkdirSync(stillDir, { recursive: true })
              mkdirSync(panDir, { recursive: true })
              await applyCameraAndWeather(page, basePreset)
              await page.evaluate(() => { globalThis.engine.tempo.rate = 0 })
              // Allow amortized GI cascades (8-frame stride x 4-frame c2 stagger), SVGF temporal history,
              // volumetric cloud 4x4 cycle, and TAA stationary samples to converge after teleport before measuring boil.
              await settleStreet(page, 96)
              const stillFrames: SrgbFrame[] = []
              for (let i = 0; i < RUN_TEMPORAL_FRAME_COUNT; i++) {
                await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(undefined))))
                const png = await shotBuffer(page, { requireCanvas: true })
                const name = `still-${String(i).padStart(2, '0')}`
                writeFileSync(join(stillDir, `${name}.png`), png)
                const decoded = decodePng(png)
                stillFrames.push({ ...decoded, label: name })
              }
              // Stepped-yaw capture (shotBuffer pauses between steps); record exact yawStepRad + fovDeg
              // for per-pixel projective reprojection and mark steppedPan=true honestly.
              const yawStepRad = 0.004
              const fovDeg = await page.evaluate(() => globalThis.engine.fov)
              const dxPx = yawStepToShiftPx(yawStepRad, width, height, fovDeg)
              const panFrames: SrgbFrame[] = []
              for (let i = 0; i < RUN_TEMPORAL_FRAME_COUNT; i++) {
                if (i > 0) {
                  await page.evaluate((step: number) => {
                    globalThis.engine.pose.yaw += step
                    return new Promise((r) => requestAnimationFrame(() => r(undefined)))
                  }, yawStepRad)
                }
                const png = await shotBuffer(page, { requireCanvas: true })
                const name = `pan-${String(i).padStart(2, '0')}`
                writeFileSync(join(panDir, `${name}.png`), png)
                const decoded = decodePng(png)
                panFrames.push({ ...decoded, label: name })
              }
              writeFileSync(
                join(panDir, 'pan-meta.json'),
                JSON.stringify({ yawStepRad, fovDeg, fovAxis: 'vertical', dxPx, dyPx: 0, steppedPan: true }, null, 2) + '\n',
              )
              await page.evaluate(() => { globalThis.engine.tempo.rate = 1 })
              temporal = evaluateTemporalStability({
                still: stillFrames,
                pan: panFrames,
                panYawStepRad: yawStepRad,
                panFovDeg: fovDeg,
                panFovAxis: 'vertical',
                steppedPan: true,
              })
              failures.push(...temporal.failures)
            }

            if (checksSet.has('exposure')) {
              const expDir = join(outDir, 'exposure')
              mkdirSync(expDir, { recursive: true })
              const exposureFrames: ExposureFrameInput[] = []
              for (const preset of QA_LIGHTING_PRESETS) {
                await applyCameraAndWeather(page, preset)
                await settleStreet(page, 24)
                const png = await shotBuffer(page, { requireCanvas: true })
                writeFileSync(join(expDir, `${preset.condition}.png`), png)
                const decoded = decodePng(png)
                exposureFrames.push({ condition: preset.condition, label: preset.condition, width: decoded.width, height: decoded.height, rgba: decoded.rgba })
              }
              exposure = evaluateExposureHistogram(exposureFrames)
              failures.push(...exposure.failures)
            }

            if (checksSet.has('seams')) {
              await applyCameraAndWeather(page, basePreset)
              await settleStreet(page, 20)
              const cam = await page.evaluate(() => {
                const v = globalThis.engine.view()
                return { forwardY: v.forward[1], tanHalf: v.tanHalf }
              })
              const png = await shotBuffer(page, { requireCanvas: true })
              const seamImgPath = join(outDir, 'seams-frame.png')
              writeFileSync(seamImgPath, png)
              const decoded = decodePng(png)
              const bandWidth = 4
              const minRow = bandWidth + 1
              const maxRow = decoded.height - bandWidth - 2
              const pitchSin = Math.max(-0.95, Math.min(0.95, cam.forwardY))
              const pitchTan = pitchSin / Math.sqrt(Math.max(1e-6, 1 - pitchSin * pitchSin))
              const horizonRow = Math.round(decoded.height * 0.5 + (pitchTan * decoded.height * 0.5) / cam.tanHalf)
              if (horizonRow < minRow || horizonRow > maxRow) {
                throw Error(`Derived camera-horizon row ${horizonRow} is outside [${minRow}, ${maxRow}]`)
              }
              const derivedSeams: SeamSpec[] = [
                { name: 'camera-horizon', orientation: 'horizontal', position: horizonRow, bandWidth, source: 'camera-horizon' },
              ]
              writeFileSync(
                join(outDir, 'seams.json'),
                JSON.stringify({ image: 'seams-frame.png', nearFarSeamStatus: 'not-measured', seams: derivedSeams }, null, 2) + '\n',
              )
              seams = evaluateBoundaryContinuity({ ...decoded, label: 'seams-frame' }, derivedSeams, {}, { nearFarSeamStatus: 'not-measured' })
              failures.push(...seams.failures)
            }

            if (pageErrors.length) throw Error('SF pageerror: ' + pageErrors.join(', '))
          } finally {
            await context.close()
          }
        }
      } finally {
        await browser.close()
      }
    } finally {
      site.stop()
    }
  } finally {
    unlock()
  }

  const metaPath = join(outDir, 'capture-meta.json')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(metaPath, JSON.stringify({ dist, overlay, commit, checks }, null, 2) + '\n')

  return {
    version: 1,
    pass: failures.length === 0,
    mode: 'run',
    checksRun: checks,
    ...(furnace ? { furnace } : {}),
    ...(exposure ? { exposure } : {}),
    ...(temporal ? { temporal } : {}),
    ...(seams ? { seams } : {}),
    failures,
  }
}

// ---------------------------------------------------------------------------
// 7. CLI Entrypoint
// ---------------------------------------------------------------------------

export const USAGE = `shader-qa — Objective PBR calibration, exposure sanity, temporal shimmer & seam gate (#2883)

Usage:
  node engine/perf/shader-qa.ts list [--json]
  node engine/perf/shader-qa.ts analyze [--dir <captures-dir>] [--furnace <json>] [--exposure <dir-or-json>]
                                        [--temporal <dir>] [--seams <json>] [--analytical-furnace]
                                        [--json] [--md] [--out <file>] [--strict]
  node engine/perf/shader-qa.ts run --dist <dir> [--overlay] [--checks all|furnace,exposure,temporal,seams]
                                    [--out <dir>] [--json] [--md] [--strict]

Checks:
  furnace   White-furnace BRDF energy conservation (evalLocalGgxBrdf) + grazing floor + NaN/Inf/negative check
  exposure  Linearized Rec.709 luminance histogram & plaster/night exposure bounds + honest HDR sanity
  temporal  Still-camera boil, motion-reprojected pan edge/specular shimmer, and TAA ghost trail
  seams     Luminance & Lab ΔE gradient continuity across declared or visibility-derived seam bands

Exit codes:
  0  Pass (or non-strict report)
  1  Check failure under --strict
  2  Invalid flags, missing inputs, or malformed JSON`

function prepareOutputFile(path: string, inputFiles: ReadonlySet<string>): void {
  assertNotOverwritingInputs(path, inputFiles)
  if (existsSync(path) && !statSync(path).isFile()) throw Error('Expected output file path: ' + path)
  mkdirSync(dirname(path), { recursive: true })
  assertNotOverwritingInputs(path, inputFiles)
  accessSync(existsSync(path) ? path : dirname(path), constants.W_OK)
}

function parseCheckList(spec: string | undefined): QaCheckName[] {
  if (!spec || spec.trim() === 'all') return [...QA_CHECKS]
  const names = spec.split(',').map((s) => s.trim()).filter(Boolean)
  if (!names.length) throw Error('Empty --checks list')
  const out: QaCheckName[] = []
  for (const name of names) {
    const match = QA_CHECKS.find((c) => c === name)
    if (!match) throw Error(`Unknown check "${name}" (expected one of: ${QA_CHECKS.join(', ')})`)
    if (!out.includes(match)) out.push(match)
  }
  return out
}

async function main(args: string[]): Promise<void> {
  const str = { type: 'string' } as const
  const bool = { type: 'boolean' } as const
  const { positionals, values: opts } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: bool,
      md: bool,
      strict: bool,
      overlay: bool,
      'analytical-furnace': bool,
      dir: str,
      furnace: str,
      exposure: str,
      temporal: str,
      seams: str,
      dist: str,
      checks: str,
      out: str,
    },
  })

  if (opts.help) {
    process.stdout.write(USAGE + '\n')
    return
  }

  const [mode] = positionals
  if (positionals.length !== 1 || !['list', 'analyze', 'run'].includes(mode)) {
    throw Error(USAGE)
  }

  const allowedByMode: Record<string, readonly string[]> = {
    list: ['json'],
    analyze: ['dir', 'furnace', 'exposure', 'temporal', 'seams', 'analytical-furnace', 'json', 'md', 'out', 'strict'],
    run: ['dist', 'overlay', 'checks', 'out', 'json', 'md', 'strict'],
  }
  const allowed = allowedByMode[mode]
  for (const [key, value] of Object.entries(opts)) {
    if (typeof value === 'string' && !value.trim()) throw Error('Empty --' + key)
    if (!allowed.includes(key)) throw Error('Unexpected --' + key)
  }
  if (opts.json && opts.md) throw Error('Choose either --json or --md, not both')

  if (mode === 'list') {
    const catalog = {
      checks: QA_CHECKS,
      roughnessSweep: WHITE_FURNACE_ROUGHNESS_SWEEP,
      lightingConditions: LIGHTING_CONDITIONS,
      presets: QA_LIGHTING_PRESETS,
      thresholds: {
        furnace: DEFAULT_FURNACE_THRESHOLDS,
        voxelwrightFurnace: VOXELWRIGHT_FURNACE_THRESHOLDS,
        exposure: DEFAULT_EXPOSURE_BOUNDS,
        temporal: DEFAULT_TEMPORAL_THRESHOLDS,
        seams: DEFAULT_SEAM_THRESHOLDS,
      },
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(catalog, null, 2) + '\n')
    } else {
      const lines = [
        `checks: ${QA_CHECKS.join(', ')}`,
        `roughnessSweep: ${WHITE_FURNACE_ROUGHNESS_SWEEP.join(', ')}`,
        `lightingConditions: ${LIGHTING_CONDITIONS.join(', ')}`,
        `furnace: maxGainTolerance=${DEFAULT_FURNACE_THRESHOLDS.maxGainTolerance} minMeanRadiance=${DEFAULT_FURNACE_THRESHOLDS.minMeanRadiance} minAngleRadiance=${DEFAULT_FURNACE_THRESHOLDS.minAngleRadiance}`,
        `voxelwrightFurnace: maxGainTolerance=${VOXELWRIGHT_FURNACE_THRESHOLDS.maxGainTolerance} maxDielectricRadiance=${VOXELWRIGHT_FURNACE_THRESHOLDS.maxDielectricRadiance}`,
        `temporal: maxStillMeanStd=${DEFAULT_TEMPORAL_THRESHOLDS.maxStillMeanStd} maxBoilPixelPct=${DEFAULT_TEMPORAL_THRESHOLDS.maxBoilPixelPct}% maxEdgeShimmerMean=${DEFAULT_TEMPORAL_THRESHOLDS.maxEdgeShimmerMean}`,
        `seams: maxSeamRatio=${DEFAULT_SEAM_THRESHOLDS.maxSeamRatio}x maxCrossLumaDelta=${DEFAULT_SEAM_THRESHOLDS.maxCrossLumaDelta} maxCrossDeltaE=${DEFAULT_SEAM_THRESHOLDS.maxCrossDeltaE}`,
      ]
      process.stdout.write(lines.join('\n') + '\n')
    }
    return
  }

  if (mode === 'run') {
    if (!opts.dist || !existsSync(join(opts.dist, 'sf/current.json'))) {
      throw Error('run requires --dist <built SF directory containing sf/current.json>')
    }
    const checks = parseCheckList(opts.checks)
    const outDir = opts.out ? resolve(opts.out) : resolve('shader-qa-out')
    if (existsSync(outDir) && !statSync(outDir).isDirectory()) {
      throw Error('run --out must be a directory: ' + outDir)
    }
    mkdirSync(outDir, { recursive: true })
    accessSync(outDir, constants.W_OK)
    // Redirect console.log to stderr so kit.mjs turn logs never pollute --json/--md stdout.
    console.log = console.error
    const reportFormat: 'json' | 'md' = opts.md ? 'md' : 'json'
    const report = await runLiveCapture(resolve(opts.dist), checks, outDir, Boolean(opts.overlay), reportFormat)
    const payload = opts.json
      ? JSON.stringify(report, null, 2) + '\n'
      : opts.md
        ? formatMarkdownScorecard(report)
        : formatSummaryText(report)
    process.stdout.write(payload)
    writeFileSync(join(outDir, opts.md ? 'report.md' : 'report.json'), opts.md ? payload : JSON.stringify(report, null, 2) + '\n')
    if (!report.pass && opts.strict) process.exitCode = 1
    return
  }

  // Offline `analyze` mode — zero browser imports.
  const inputFiles = new Set<string>()
  const baseDir = opts.dir ? resolve(opts.dir) : undefined
  if (baseDir && (!existsSync(baseDir) || !statSync(baseDir).isDirectory())) {
    throw Error('analyze --dir must be an existing directory: ' + baseDir)
  }

  const furnacePath = opts.furnace ?? (baseDir && existsSync(join(baseDir, 'furnace.json')) ? join(baseDir, 'furnace.json') : undefined)
  const exposurePath = opts.exposure
    ?? (baseDir && existsSync(join(baseDir, 'exposure')) ? join(baseDir, 'exposure')
      : baseDir && existsSync(join(baseDir, 'exposure.json')) ? join(baseDir, 'exposure.json') : undefined)
  const temporalPath = opts.temporal ?? (baseDir && existsSync(join(baseDir, 'temporal')) ? join(baseDir, 'temporal') : undefined)
  const seamsPath = opts.seams ?? (baseDir && existsSync(join(baseDir, 'seams.json')) ? join(baseDir, 'seams.json') : undefined)

  if (!furnacePath && !opts['analytical-furnace'] && !exposurePath && !temporalPath && !seamsPath) {
    throw Error('analyze found no check inputs (supply --dir <captures>, --furnace, --exposure, --temporal, --seams, or --analytical-furnace)')
  }

  const checksRun: QaCheckName[] = []
  const failures: string[] = []
  let furnace: WhiteFurnaceReport | undefined
  let exposure: ExposureReport | undefined
  let temporal: TemporalReport | undefined
  let seams: BoundaryContinuityReport | undefined

  if (furnacePath) {
    const loaded = loadFurnaceInput(furnacePath, inputFiles)
    furnace = evaluateWhiteFurnace(loaded.samples, loaded.thresholds)
    checksRun.push('furnace')
    failures.push(...furnace.failures)
  } else if (opts['analytical-furnace']) {
    furnace = evaluateBrdfFurnaceAnalytical()
    checksRun.push('furnace')
    failures.push(...furnace.failures)
  }

  if (exposurePath) {
    const loaded = loadExposureInput(exposurePath, inputFiles)
    exposure = evaluateExposureHistogram(loaded)
    checksRun.push('exposure')
    failures.push(...exposure.failures)
  }

  if (temporalPath) {
    const loaded = loadTemporalInput(temporalPath, inputFiles)
    temporal = evaluateTemporalStability(loaded)
    checksRun.push('temporal')
    failures.push(...temporal.failures)
  }

  if (seamsPath) {
    const loaded = loadSeamsInput(seamsPath, inputFiles)
    seams = evaluateBoundaryContinuity(
      loaded.image,
      loaded.seams,
      {},
      loaded.nearFarSeamStatus ? { nearFarSeamStatus: loaded.nearFarSeamStatus } : {},
    )
    checksRun.push('seams')
    failures.push(...seams.failures)
  }

  if (opts.out) prepareOutputFile(opts.out, inputFiles)

  const report: ShaderQaReport = {
    version: 1,
    pass: failures.length === 0,
    mode: 'analyze',
    checksRun,
    ...(furnace ? { furnace } : {}),
    ...(exposure ? { exposure } : {}),
    ...(temporal ? { temporal } : {}),
    ...(seams ? { seams } : {}),
    failures,
  }

  const payload = opts.json
    ? JSON.stringify(report, null, 2) + '\n'
    : opts.md
      ? formatMarkdownScorecard(report)
      : formatSummaryText(report)
  process.stdout.write(payload)
  if (opts.out) writeFileSync(opts.out, payload)
  if (!report.pass && opts.strict) process.exitCode = 1
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error('shader-qa:', error instanceof Error ? error.message : error)
    process.exitCode = 2
  }
}

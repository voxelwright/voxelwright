#!/usr/bin/env node
// Objective PBR calibration, exposure sanity, temporal shimmer, and boundary seam gate
// (Perf Lab Pillar 11, Wave D3, #2883).
//
// Pure offline math and analysis run on CPU with zero browser/Playwright imports.
// Only the `run` subcommand lazily loads the SF server and headless Chrome capture harness.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { decodePng, deltaE76, rec709Luma, srgbToLinear } from './look-dev.ts'
import { sfPageParts } from '../sf/page-html.ts'

declare global {
  var __shaderQaCreateCompute: typeof import('../page/pipeline-registry.ts').createComputePipelineAsync | undefined
}

export const QA_CHECKS = ['furnace', 'exposure', 'temporal', 'seams'] as const
export type QaCheckName = (typeof QA_CHECKS)[number]

export const LIGHTING_CONDITIONS = ['noon', 'golden-hour', 'overcast', 'rain', 'night'] as const
export type LightingCondition = (typeof LIGHTING_CONDITIONS)[number]

export const WHITE_FURNACE_ROUGHNESS_SWEEP: readonly number[] = [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]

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
  readonly maxGainTolerance: number
  readonly minMeanRadiance: number
  readonly maxNonFinite: number
  readonly maxNegative: number
}

export const DEFAULT_FURNACE_THRESHOLDS: WhiteFurnaceThresholds = {
  maxGainTolerance: 0.02,
  minMeanRadiance: 0.70,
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
  readonly maxChannelExcess: number
  readonly energyGainViolations: number
  readonly pass: boolean
  readonly failures: readonly string[]
}

export interface WhiteFurnaceReport {
  readonly pass: boolean
  readonly thresholds: WhiteFurnaceThresholds
  readonly totalNonFinite: number
  readonly totalNegative: number
  readonly worstMaxRadiance: number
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

export const DEFAULT_EXPOSURE_BOUNDS: Record<LightingCondition, ExposureBounds> = {
  noon: {
    minP50: 0.22,
    maxP50: 0.78,
    maxClippedPct: 5.0,
    maxCrushedPct: 10.0,
    minDynamicRangeStops: 1.0,
    maxDynamicRangeStops: 12.0,
    crushedThreshold: 0.01,
    clippedThreshold: 0.99,
  },
  'golden-hour': {
    minP50: 0.14,
    maxP50: 0.70,
    maxClippedPct: 8.0,
    maxCrushedPct: 20.0,
    minDynamicRangeStops: 1.0,
    maxDynamicRangeStops: 12.0,
    crushedThreshold: 0.01,
    clippedThreshold: 0.99,
  },
  overcast: {
    minP50: 0.18,
    maxP50: 0.74,
    maxClippedPct: 5.0,
    maxCrushedPct: 12.0,
    minDynamicRangeStops: 0.8,
    maxDynamicRangeStops: 11.0,
    crushedThreshold: 0.01,
    clippedThreshold: 0.99,
  },
  rain: {
    minP50: 0.12,
    maxP50: 0.66,
    maxClippedPct: 6.0,
    maxCrushedPct: 22.0,
    minDynamicRangeStops: 0.8,
    maxDynamicRangeStops: 12.0,
    crushedThreshold: 0.01,
    clippedThreshold: 0.99,
  },
  night: {
    minP50: 0.02,
    maxP50: 0.38,
    maxClippedPct: 5.0,
    maxCrushedPct: 65.0,
    minDynamicRangeStops: 0.5,
    maxDynamicRangeStops: 13.0,
    crushedThreshold: 0.01,
    clippedThreshold: 0.99,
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
  readonly pixelCount: number
  readonly nonFiniteCount: number
  readonly negativeCount: number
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
  readonly totalNonFinite: number
  readonly totalNegative: number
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
  readonly weather: 'clear' | 'rain'
  readonly fog: number
}

export const QA_LIGHTING_PRESETS: readonly LightingPreset[] = [
  { condition: 'noon', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 12, weather: 'clear', fog: 0 },
  { condition: 'golden-hour', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 18, weather: 'clear', fog: 0 },
  { condition: 'overcast', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 13.5, weather: 'clear', fog: 0.65 },
  { condition: 'rain', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 13, weather: 'rain', fog: 0.35 },
  { condition: 'night', route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour: 23, weather: 'clear', fog: 0 },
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
  if (!Number.isFinite(thresholds.minMeanRadiance) || thresholds.minMeanRadiance < 0 || thresholds.minMeanRadiance > 1.5) {
    throw Error('Expected minMeanRadiance in [0, 1.5]')
  }

  let totalNonFinite = 0
  let totalNegative = 0
  let worstMaxRadiance = 0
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
    let minRadiance = Infinity
    let maxRadiance = -Infinity
    let sumRadiance = 0
    const finiteLumas = new Float64Array(pixelCount)
    let finiteCount = 0
    const upperBound = 1.0 + thresholds.maxGainTolerance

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
        if (r < 0 || g < 0 || b < 0) {
          negativeCount++
        }
        const peak = Math.max(r, g, b)
        const low = Math.min(r, g, b)
        const lum = rec709Linear(r, g, b)
        if (peak > upperBound) energyGainViolations++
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
    if (meanRadiance < thresholds.minMeanRadiance) {
      failures.push(`${label}: energy loss mean=${meanRadiance.toFixed(4)} < ${thresholds.minMeanRadiance.toFixed(4)}`)
    }

    totalNonFinite += nonFiniteCount
    totalNegative += negativeCount
    if (maxRadiance > worstMaxRadiance) worstMaxRadiance = maxRadiance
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
      maxChannelExcess,
      energyGainViolations,
      pass: failures.length === 0,
      failures,
    }
  })

  if (!Number.isFinite(worstMinMeanRadiance)) worstMinMeanRadiance = 0
  return {
    pass: allFailures.length === 0,
    thresholds,
    totalNonFinite,
    totalNegative,
    worstMaxRadiance,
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
 * (`ggxMultiScatterComp` in `engine/page/march-shade-wgsl.ts`).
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

export interface AnalyticalFurnaceOptions {
  readonly roughnesses?: readonly number[]
  readonly ndotvGrid?: readonly number[]
  readonly sampleCount?: number
  readonly multiscatter?: boolean
  readonly thresholds?: Partial<WhiteFurnaceThresholds>
}

/**
 * Pure CPU analytical white-furnace integration of Voxelwright's height-correlated Smith GGX +
 * Schlick Fresnel + Turquin multiscattering BRDF under a unit radiance dome (`L_i = 1.0`, `albedo = 1.0`).
 * Uses deterministic Hammersley GGX-NDF importance sampling (specular) and cosine-weighted sampling (diffuse).
 */
export function evaluateBrdfFurnaceAnalytical(opts: AnalyticalFurnaceOptions = {}): WhiteFurnaceReport {
  const roughnesses = opts.roughnesses ?? WHITE_FURNACE_ROUGHNESS_SWEEP
  const ndotvGrid = opts.ndotvGrid ?? [0.15, 0.35, 0.55, 0.75, 0.9, 1.0]
  const sampleCount = opts.sampleCount ?? 512
  const multiscatter = opts.multiscatter ?? true
  // Voxelwright's fitted Turquin multiscattering polynomial documents <= 4.1% max furnace error
  // (engine/page/march-shade-wgsl.ts:925); honor explicit caller overrides if passed.
  const thresholds: Partial<WhiteFurnaceThresholds> = {
    maxGainTolerance: multiscatter ? 0.05 : DEFAULT_FURNACE_THRESHOLDS.maxGainTolerance,
    ...opts.thresholds,
  }

  const samples: WhiteFurnaceSample[] = []
  const materials: readonly WhiteFurnaceMaterial[] = ['dielectric', 'metallic']
  const twoPi = 2 * Math.PI

  for (const material of materials) {
    const metallic = material === 'metallic' ? 1.0 : 0.0
    const f0 = metallic > 0.5 ? 1.0 : 0.04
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

          // GGX NDF importance sampling for specular lobe: p(H) = D(H) * (N.H), p(L) = p(H) / (4 * V.H)
          const phi = twoPi * u2
          const cosThetaH = Math.sqrt((1 - u1) / (1 + (a2 - 1) * u1))
          const sinThetaH = Math.sqrt(Math.max(0, 1 - cosThetaH * cosThetaH))
          const hx = sinThetaH * Math.cos(phi)
          const hy = sinThetaH * Math.sin(phi)
          const hz = cosThetaH
          const vdh = vx * hx + vz * hz
          if (vdh > 1e-6) {
            const lz = 2 * vdh * hz - vz
            if (lz > 1e-6) {
              const ndl = lz
              const ndh = Math.max(hz, 1e-6)
              const gv = ndl * Math.sqrt(ndv * ndv * (1 - a2) + a2)
              const gl = ndv * Math.sqrt(ndl * ndl * (1 - a2) + a2)
              const vis = 0.5 / Math.max(gv + gl, 1e-7)
              const om = 1 - Math.min(1, vdh)
              const om2 = om * om
              const fresnel = f0 + (1 - f0) * om2 * om2 * om
              specAcc += fresnel * (4 * vis * ndl * vdh / ndh)
            }
          }

          // Cosine-weighted hemisphere sampling for dielectric Lambertian diffuse with
          // roughness-aware Fresnel energy split (Lagarde IBL split: 1 - F_rough(N.V, r)).
          if (metallic < 0.5) {
            const cosThetaL = Math.sqrt(1 - u1)
            const sinThetaL = Math.sqrt(Math.max(0, u1))
            const lx = sinThetaL * Math.cos(phi)
            const ly = sinThetaL * Math.sin(phi)
            const lz = cosThetaL
            if (lz > 0) {
              const omV = 1 - ndv
              const omV2 = omV * omV
              const fRoughMax = Math.max(1 - r, f0)
              const fRough = f0 + (fRoughMax - f0) * omV2 * omV2 * omV
              // Keep lx/ly used to mirror hemisphere direction sampling cleanly.
              const dirLen = Math.hypot(lx, ly, lz)
              if (dirLen > 0) diffAcc += 1 - fRough
            }
          }
        }

        const msComp = multiscatter ? ggxMultiScatterComp(ndv, r, f0) : 1.0
        const spec = (specAcc / sampleCount) * msComp
        const diff = metallic < 0.5 ? diffAcc / sampleCount : 0
        const radiance = spec + diff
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
// 2. Exposure, Albedo & NaN/Inf Sanity Check
// ---------------------------------------------------------------------------

export function evaluateExposureHistogram(
  frames: readonly ExposureFrameInput[],
  boundsOverrides: Partial<Record<LightingCondition, Partial<ExposureBounds>>> = {},
): ExposureReport {
  if (!frames.length) throw Error('Exposure check requires at least one frame')
  let totalNonFinite = 0
  let totalNegative = 0
  const allFailures: string[] = []

  const results: ExposureFrameResult[] = frames.map((frame) => {
    const pixelCount = validateDims(frame.width, frame.height)
    const label = frame.label ?? frame.condition
    const bounds: ExposureBounds = { ...DEFAULT_EXPOSURE_BOUNDS[frame.condition], ...boundsOverrides[frame.condition] }
    const kind: 'hdr' | 'srgb' = frame.data !== undefined ? 'hdr' : 'srgb'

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
        const lum = rec709Luma(frame.rgba, i) / 255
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
    if (nonFiniteCount > 0) failures.push(`${label}: ${nonFiniteCount} non-finite (NaN/Inf) pixels`)
    if (negativeCount > 0) failures.push(`${label}: ${negativeCount} negative channel pixels`)
    if (p50 < bounds.minP50) failures.push(`${label}: median luma p50=${p50.toFixed(4)} < min ${bounds.minP50.toFixed(4)}`)
    if (p50 > bounds.maxP50) failures.push(`${label}: median luma p50=${p50.toFixed(4)} > max ${bounds.maxP50.toFixed(4)}`)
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

    totalNonFinite += nonFiniteCount
    totalNegative += negativeCount
    allFailures.push(...failures)

    return {
      condition: frame.condition,
      label,
      kind,
      pixelCount,
      nonFiniteCount,
      negativeCount,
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

  return {
    pass: allFailures.length === 0,
    totalNonFinite,
    totalNegative,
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
): EdgeShimmerMetrics {
  if (frames.length < 3) throw Error(`Edge/specular shimmer on "${source}" requires at least 3 frames`)
  const { width, height, count } = assertSameDimensions(frames, source)
  const lumas = frames.map(extractLumaPlane)
  const triplets = frames.length - 2

  const edgeD2Values: number[] = []
  let weightedSum = 0
  let weightTotal = 0
  let fireflyCount = 0
  let totalTripletPixels = 0

  for (let t = 1; t <= triplets; t++) {
    const prev = lumas[t - 1]
    const curr = lumas[t]
    const next = lumas[t + 1]
    for (let y = 0; y < height; y++) {
      const ym = Math.max(0, y - 1)
      const yp = Math.min(height - 1, y + 1)
      for (let x = 0; x < width; x++) {
        const xm = Math.max(0, x - 1)
        const xp = Math.min(width - 1, x + 1)
        const p = y * width + x
        const lPrev = prev[p]
        const lCurr = curr[p]
        const lNext = next[p]
        // Second temporal difference cancels linear motion/ramps while isolating alternating flicker & single-frame fireflies.
        const d2 = Math.abs(lNext - 2 * lCurr + lPrev) * 0.5

        // Sobel gradient on current frame for edge weighting.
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

  const edgeShimmerMean = weightTotal > 0 ? weightedSum / weightTotal : 0
  const sortedEdge = Float64Array.from(edgeD2Values)
  sortedEdge.sort()
  const edgeShimmerP95 = sortedEdge.length > 0 ? percentileSorted(sortedEdge, 0.95) : edgeShimmerMean
  const fireflyPixelPct = totalTripletPixels > 0 ? (100 * fireflyCount) / totalTripletPixels : 0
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
  if (ghost.frames.length < 2) throw Error('TAA ghosting check requires at least 2 frames')
  const finalFrame = ghost.frames[ghost.frames.length - 1]
  const bgFrame = ghost.background ?? ghost.frames[0]
  if (bgFrame.width !== finalFrame.width || bgFrame.height !== finalFrame.height || bgFrame.rgba.length !== count * 4) {
    throw Error('Ghost background frame dimensions must match ghost sequence')
  }
  if (ghost.prevMask && ghost.prevMask.length !== count) throw Error('Ghost prevMask length mismatch')
  if (ghost.currMask && ghost.currMask.length !== count) throw Error('Ghost currMask length mismatch')

  const finalLuma = extractLumaPlane(finalFrame)
  const bgLuma = extractLumaPlane(bgFrame)
  const prevLuma = extractLumaPlane(ghost.frames[ghost.frames.length - 2])

  const residuals: number[] = []
  let sumResidual = 0
  let ghostCount = 0

  for (let p = 0; p < count; p++) {
    let inTrailZone = false
    if (ghost.prevMask && ghost.currMask) {
      inTrailZone = ghost.prevMask[p] !== 0 && ghost.currMask[p] === 0
    } else if (ghost.currMask) {
      inTrailZone = ghost.currMask[p] === 0
    } else {
      // Automatic disoccluded wake: pixels occupied in frame t-1 (differing from bg) that are no longer foreground.
      const prevDiff = Math.abs(prevLuma[p] - bgLuma[p])
      const currDiff = Math.abs(finalLuma[p] - bgLuma[p])
      inTrailZone = prevDiff > 0.10 && currDiff < prevDiff * 0.9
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

  if (ghostTrailMean > thresholds.maxGhostTrailMean) {
    failures.push(`TAA ghost trail mean=${ghostTrailMean.toFixed(4)} > ${thresholds.maxGhostTrailMean.toFixed(4)}`)
  }
  if (ghostTrailPixelPct > thresholds.maxGhostTrailPixelPct) {
    failures.push(`TAA ghost trail pixels=${ghostTrailPixelPct.toFixed(2)}% > ${thresholds.maxGhostTrailPixelPct.toFixed(2)}%`)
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

  if (input.still) {
    still = computeStillBoil(input.still, thresholds)
    failures.push(...still.failures)
  }
  if (input.pan && input.pan.length >= 3) {
    shimmer = computeEdgeSpecularShimmer(input.pan, 'pan', thresholds)
    failures.push(...shimmer.failures)
  } else if (input.still && input.still.length >= 3) {
    shimmer = computeEdgeSpecularShimmer(input.still, 'still', thresholds)
    failures.push(...shimmer.failures)
  }
  if (input.ghost) {
    ghost = computeGhostTrail(input.ghost, thresholds)
    failures.push(...ghost.failures)
  }

  return {
    pass: failures.length === 0,
    thresholds,
    ...(still ? { still } : {}),
    ...(shimmer ? { shimmer } : {}),
    ...(ghost ? { ghost } : {}),
    failures,
  }
}

// ---------------------------------------------------------------------------
// 4. Boundary Continuity / Seam Check
// ---------------------------------------------------------------------------

export function evaluateBoundaryContinuity(
  image: SrgbFrame,
  seams: readonly SeamSpec[],
  thresholdOverrides: Partial<SeamThresholds> = {},
): BoundaryContinuityReport {
  const count = validateDims(image.width, image.height)
  if (image.rgba.length !== count * 4) throw Error('Boundary continuity RGBA length mismatch')
  if (!seams.length) throw Error('Boundary continuity requires at least one seam specification')

  const lumas = extractLumaPlane(image)
  const { width, height, rgba } = image
  const allFailures: string[] = []

  const results: SeamResult[] = seams.map((seam) => {
    const thresholds: SeamThresholds = { ...DEFAULT_SEAM_THRESHOLDS, ...thresholdOverrides, ...seam.thresholds }
    const bandWidth = seam.bandWidth ?? 3
    if (!Number.isSafeInteger(bandWidth) || bandWidth < 1) throw Error(`Seam "${seam.name}" invalid bandWidth ${bandWidth}`)

    const axisLimit = seam.orientation === 'horizontal' ? height : width
    const spanLimit = seam.orientation === 'horizontal' ? width : height
    if (!Number.isSafeInteger(seam.position) || seam.position < 1 || seam.position >= axisLimit) {
      throw Error(`Seam "${seam.name}" position ${seam.position} out of range [1, ${axisLimit - 1}]`)
    }
    const rangeStart = Math.max(0, seam.rangeStart ?? 0)
    const rangeEnd = Math.min(spanLimit, seam.rangeEnd ?? spanLimit)
    if (rangeEnd <= rangeStart) throw Error(`Seam "${seam.name}" has empty range [${rangeStart}, ${rangeEnd})`)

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

  return {
    pass: allFailures.length === 0,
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

function readPngFrame(path: string, label?: string): SrgbFrame {
  if (!existsSync(path)) throw Error(`PNG frame not found: ${path}`)
  const decoded = decodePng(readFileSync(path))
  return { rgba: decoded.rgba, width: decoded.width, height: decoded.height, label: label ?? basename(path, '.png') }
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
    if (typeof t.maxGainTolerance === 'number') Object.assign(thresholds, { maxGainTolerance: t.maxGainTolerance })
    if (typeof t.minMeanRadiance === 'number') Object.assign(thresholds, { minMeanRadiance: t.minMeanRadiance })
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
      const stem = basename(file, extname(file)).toLowerCase()
      const cond = LIGHTING_CONDITIONS.find((c) => stem === c || stem.endsWith('-' + c) || stem.includes(c))
      if (!cond) continue
      const full = join(path, file)
      inputFiles.add(resolve(full))
      const img = readPngFrame(full, stem)
      frames.push({ condition: cond, label: stem, width: img.width, height: img.height, rgba: img.rgba })
    }
    if (!frames.length) {
      throw Error(`No PNG frames matching lighting conditions (${LIGHTING_CONDITIONS.join(', ')}) found in ${path}`)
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
  let ghost: GhostInput | undefined
  if (ghostFrames.length >= 2) {
    ghost = { frames: ghostFrames }
  }
  if (still.length < 2 && pan.length < 3 && !ghost) {
    throw Error(`Temporal directory (${dir}) needs still/ (>=2 PNGs), pan/ (>=3 PNGs), or ghost/ (>=2 PNGs)`)
  }
  return {
    ...(still.length >= 2 ? { still } : {}),
    ...(pan.length >= 3 ? { pan } : {}),
    ...(ghost ? { ghost } : {}),
  }
}

function loadSeamsInput(path: string, inputFiles: Set<string>): { image: SrgbFrame; seams: SeamSpec[] } {
  inputFiles.add(resolve(path))
  const raw = readJsonFile(path, 'seams input')
  if (!isRecord(raw) || typeof raw.image !== 'string' || !Array.isArray(raw.seams) || raw.seams.length === 0) {
    throw Error(`Seams JSON (${path}) must contain "image" path and non-empty "seams" array`)
  }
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
    return {
      name: entry.name.trim(),
      orientation,
      position: entry.position,
      ...(typeof entry.rangeStart === 'number' ? { rangeStart: entry.rangeStart } : {}),
      ...(typeof entry.rangeEnd === 'number' ? { rangeEnd: entry.rangeEnd } : {}),
      ...(typeof entry.bandWidth === 'number' ? { bandWidth: entry.bandWidth } : {}),
    }
  })
  return { image, seams }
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
      `| White Furnace | ${f.pass ? 'PASS' : 'FAIL'} | samples=${f.samples.length}, maxRad=${f.worstMaxRadiance.toFixed(4)}, minMean=${f.worstMinMeanRadiance.toFixed(4)}, nonFinite=${f.totalNonFinite}, neg=${f.totalNegative} |`,
    )
  }
  if (report.exposure) {
    const e = report.exposure
    const summary = e.frames
      .map((fr) => `${fr.condition}: p50=${fr.p50.toFixed(2)} clip=${fr.clippedHighlightPct.toFixed(1)}%`)
      .join('; ')
    lines.push(`| Exposure & Sanity | ${e.pass ? 'PASS' : 'FAIL'} | ${summary} (nonFinite=${e.totalNonFinite}, neg=${e.totalNegative}) |`)
  }
  if (report.temporal) {
    const t = report.temporal
    const parts: string[] = []
    if (t.still) parts.push(`stillStd=${t.still.stillMeanStd.toFixed(4)}, boil=${t.still.boilPixelPct.toFixed(2)}%`)
    if (t.shimmer) parts.push(`shimmerMean=${t.shimmer.edgeShimmerMean.toFixed(4)}, fireflies=${t.shimmer.fireflyPixelPct.toFixed(2)}%`)
    if (t.ghost) parts.push(`ghostMean=${t.ghost.ghostTrailMean.toFixed(4)}, trail=${t.ghost.ghostTrailPixelPct.toFixed(2)}%`)
    lines.push(`| Temporal Shimmer | ${t.pass ? 'PASS' : 'FAIL'} | ${parts.join('; ')} |`)
  }
  if (report.seams) {
    const s = report.seams
    const worstRatio = s.seams.reduce((acc, item) => Math.max(acc, item.seamLumaRatio), 0)
    lines.push(`| Boundary Seams | ${s.pass ? 'PASS' : 'FAIL'} | seams=${s.seams.length}, worstLumaRatio=${worstRatio.toFixed(2)}x |`)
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
      `  ${f.pass ? 'PASS' : 'FAIL'} furnace samples=${f.samples.length} worstMax=${f.worstMaxRadiance.toFixed(4)} worstMinMean=${f.worstMinMeanRadiance.toFixed(4)} nonFinite=${f.totalNonFinite} neg=${f.totalNegative}`,
    )
  }
  if (report.exposure) {
    for (const fr of report.exposure.frames) {
      lines.push(
        `  ${fr.pass ? 'PASS' : 'FAIL'} exposure:${fr.condition} p05=${fr.p05.toFixed(3)} p50=${fr.p50.toFixed(3)} p95=${fr.p95.toFixed(3)} stops=${fr.dynamicRangeStops.toFixed(2)} clip=${fr.clippedHighlightPct.toFixed(2)}% crush=${fr.crushedBlackPct.toFixed(2)}%`,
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
        `  ${t.shimmer.pass ? 'PASS' : 'FAIL'} temporal:shimmer(${t.shimmer.source}) mean=${t.shimmer.edgeShimmerMean.toFixed(4)} p95=${t.shimmer.edgeShimmerP95.toFixed(4)} fireflies=${t.shimmer.fireflyPixelPct.toFixed(2)}%`,
      )
    }
    if (t.ghost) {
      lines.push(
        `  ${t.ghost.pass ? 'PASS' : 'FAIL'} temporal:ghost mean=${t.ghost.ghostTrailMean.toFixed(4)} p95=${t.ghost.ghostTrailP95.toFixed(4)} trail=${t.ghost.ghostTrailPixelPct.toFixed(2)}%`,
      )
    }
  }
  if (report.seams) {
    for (const s of report.seams.seams) {
      lines.push(
        `  ${s.pass ? 'PASS' : 'FAIL'} seam:${s.name} ratio=${s.seamLumaRatio.toFixed(2)}x crossLuma=${s.meanCrossLumaDelta.toFixed(4)} intraLuma=${s.meanIntraLumaDelta.toFixed(4)} crossΔE=${s.meanCrossDeltaE.toFixed(2)}`,
      )
    }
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

async function runLiveCapture(
  dist: string,
  checks: readonly QaCheckName[],
  outDir: string,
  overlay: boolean,
): Promise<ShaderQaReport> {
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
        // White-furnace GPU probe using Voxelwright's actual localPbrGgxWgsl() BRDF on WebGPU.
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
              let r = clamp(p.roughness, 0.045, 1.0);
              let a = r * r;
              let a2 = a * a;
              let f0 = mix(vec3f(0.04), vec3f(1.0), p.metallic);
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
                    let ndl = L.z;
                    let gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
                    let gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
                    let vis = 0.5 / max(gv + gl, 1e-7);
                    let om = 1.0 - clamp(vdh, 0.0, 1.0);
                    let om2 = om * om;
                    let F = f0 + (vec3f(1.0) - f0) * (om2 * om2 * om);
                    specAcc += F * (4.0 * vis * ndl * vdh / max(cosH, 1e-6));
                  }
                }
                if (p.metallic < 0.5) {
                  let omV = 1.0 - ndv;
                  let omV2 = omV * omV;
                  let fRough = f0 + (max(vec3f(1.0 - r), f0) - f0) * (omV2 * omV2 * omV);
                  diffAcc += vec3f(1.0) - fRough;
                }
              }
              let ms = ggxMultiScatterComp(ndv, r, f0);
              let rad = (specAcc / nF) * ms + select(vec3f(0.0), diffAcc / nF, p.metallic < 0.5);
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
              return { ndotvCount, mapped }
            }, { roughnesses: WHITE_FURNACE_ROUGHNESS_SWEEP, code: furnaceWgsl })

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
            writeFileSync(join(outDir, 'furnace.json'), JSON.stringify({ samples }, null, 2) + '\n')
            furnace = evaluateWhiteFurnace(samples, { maxGainTolerance: 0.05 })
            failures.push(...furnace.failures)
          } finally {
            await context.close()
          }
        }

        const needsSf = checksSet.has('exposure') || checksSet.has('temporal') || checksSet.has('seams')
        if (needsSf) {
          const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
          try {
            await mirrorPage(context)
            const page = await context.newPage()
            const basePreset = QA_LIGHTING_PRESETS[0]
            const [sx, sy, sz] = basePreset.at
            const query = new URLSearchParams({
              at: [sx, sy ?? 120, sz].join(','), look: basePreset.look.join(','),
              walk: '0', first: '0', arrival: '0', intro: '0', street: '0', boards: '0',
              people: '0', rest: '0', hour: String(basePreset.hour), rain: '0', scale: '1', sound: '0',
            })
            await page.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
            await page.goto(`${site.url}/sf/index.html?${query}`, { waitUntil: 'domcontentloaded', timeout: 120000 })
            await page.waitForFunction(() => document.documentElement.dataset.failed === '1' || Boolean(globalThis.engine?.seen?.whole), null, { timeout: 120000 })
            await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' })

            if (checksSet.has('exposure')) {
              const expDir = join(outDir, 'exposure')
              mkdirSync(expDir, { recursive: true })
              const exposureFrames: ExposureFrameInput[] = []
              for (const preset of QA_LIGHTING_PRESETS) {
                await page.evaluate((p: LightingPreset) => {
                  const e = globalThis.engine
                  const [x, y, z] = p.at
                  e.realmControls?.fold(true)
                  e.me.walk(false)
                  Object.assign(e.pose, { x, y: y ?? e.ground(x, z) + 3, z, yaw: p.look[0] * Math.PI / 180, pitch: p.look[1] * Math.PI / 180 })
                  e.world?.noteTeleport()
                  e.hour = p.hour
                  e.rain = p.weather === 'rain' ? 1 : 0
                  e.fog = p.fog
                  e.scale = 1
                }, preset)
                await settleStreet(page, 24)
                const png = await shotBuffer(page, { requireCanvas: true })
                writeFileSync(join(expDir, `${preset.condition}.png`), png)
                const decoded = decodePng(png)
                exposureFrames.push({ condition: preset.condition, label: preset.condition, width: decoded.width, height: decoded.height, rgba: decoded.rgba })
              }
              exposure = evaluateExposureHistogram(exposureFrames)
              failures.push(...exposure.failures)
            }

            if (checksSet.has('temporal')) {
              const stillDir = join(outDir, 'temporal', 'still')
              const panDir = join(outDir, 'temporal', 'pan')
              mkdirSync(stillDir, { recursive: true })
              mkdirSync(panDir, { recursive: true })
              await page.evaluate(() => {
                const e = globalThis.engine
                e.hour = 12; e.rain = 0; e.fog = 0; e.tempo.rate = 0
              })
              await settleStreet(page, 24)
              const stillFrames: SrgbFrame[] = []
              for (let i = 0; i < 6; i++) {
                await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(undefined))))
                const png = await shotBuffer(page, { requireCanvas: true })
                const name = `still-${String(i).padStart(2, '0')}`
                writeFileSync(join(stillDir, `${name}.png`), png)
                const decoded = decodePng(png)
                stillFrames.push({ ...decoded, label: name })
              }
              const panFrames: SrgbFrame[] = []
              for (let i = 0; i < 6; i++) {
                await page.evaluate(() => {
                  globalThis.engine.pose.yaw += 0.008
                  return new Promise((r) => requestAnimationFrame(() => r(undefined)))
                })
                const png = await shotBuffer(page, { requireCanvas: true })
                const name = `pan-${String(i).padStart(2, '0')}`
                writeFileSync(join(panDir, `${name}.png`), png)
                const decoded = decodePng(png)
                panFrames.push({ ...decoded, label: name })
              }
              temporal = evaluateTemporalStability({ still: stillFrames, pan: panFrames })
              failures.push(...temporal.failures)
            }

            if (checksSet.has('seams')) {
              await page.evaluate(() => {
                const e = globalThis.engine
                e.hour = 12; e.rain = 0; e.fog = 0
              })
              await settleStreet(page, 20)
              const png = await shotBuffer(page, { requireCanvas: true })
              const seamImgPath = join(outDir, 'seams-frame.png')
              writeFileSync(seamImgPath, png)
              const decoded = decodePng(png)
              const defaultSeams: SeamSpec[] = [
                { name: 'horizon-band', orientation: 'horizontal', position: Math.floor(decoded.height * 0.45), bandWidth: 4 },
                { name: 'near-far-transition', orientation: 'horizontal', position: Math.floor(decoded.height * 0.62), bandWidth: 4 },
              ]
              writeFileSync(join(outDir, 'seams.json'), JSON.stringify({ image: 'seams-frame.png', seams: defaultSeams }, null, 2) + '\n')
              seams = evaluateBoundaryContinuity({ ...decoded, label: 'seams-frame' }, defaultSeams)
              failures.push(...seams.failures)
            }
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
  writeFileSync(metaPath, JSON.stringify({ dist, overlay, commit: captureCommit(dist, overlay), checks }, null, 2) + '\n')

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
  furnace   White-furnace BRDF energy conservation + NaN/Inf/negative check
  exposure  Rec.709 luminance histogram & plaster/night exposure bounds
  temporal  Still-camera boil, edge/specular shimmer (2nd diff), and TAA ghost trail
  seams     Luminance & Lab ΔE gradient continuity across declared seam bands

Exit codes:
  0  Pass (or non-strict report)
  1  Check failure under --strict
  2  Invalid flags, missing inputs, or malformed JSON`

function prepareOutputFile(path: string, inputFiles: ReadonlySet<string>): void {
  const abs = resolve(path)
  if (inputFiles.has(abs)) throw Error('Output path would overwrite input file: ' + path)
  if (existsSync(path) && !statSync(path).isFile()) throw Error('Expected output file path: ' + path)
  mkdirSync(dirname(path), { recursive: true })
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
        `furnace: maxGainTolerance=${DEFAULT_FURNACE_THRESHOLDS.maxGainTolerance} minMeanRadiance=${DEFAULT_FURNACE_THRESHOLDS.minMeanRadiance}`,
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
    const report = await runLiveCapture(resolve(opts.dist), checks, outDir, Boolean(opts.overlay))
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
    seams = evaluateBoundaryContinuity(loaded.image, loaded.seams)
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

// @ts-check
import { measureBufferDelta } from '../page/buffer-qa.ts'

export type BufferCapture = import('../page/buffer-qa.ts').BufferCapture
export type BufferDelta = import('../page/buffer-qa.ts').BufferDelta
export type Signal = 'geometry' | 'lighting' | 'temporal-flicker'
export type Limits = { rmse: number; p99: number} 

/** Default linear-signal tolerances for QA triage. Override for a calibrated scene. */
const DEFAULT_LIMITS = {
  geometry: { rmse: 0.01, p99: 0.05 },
  lighting: { rmse: 0.02, p99: 0.1 },
  'temporal-flicker': { rmse: 0.01, p99: 0.05 },
}

/**
 * Compare synchronized PR captures by default. Supply each capture's `previous` frame to
 * compare temporal residuals between runs. Use adjacent mode for consecutive frames of one run.
 * In adjacent mode the irradiance delta is diagnostic: a single residual cannot establish
 * whether the illumination change persists or flickers.
 *
 * @param {BufferCapture} baseline
 * @param {BufferCapture} candidate
 * @param {{ mode?: BufferDelta['mode'], limits?: Partial<Record<Signal, Partial<Limits>>> }} [options]
 */
export function diffBufferCaptures(baseline: BufferCapture, candidate: BufferCapture, { mode = 'comparison', limits = {} }: { mode?: BufferDelta['mode']; limits?: Partial<Record<Signal, Partial<Limits>>> } = {}) {
  const delta = measureBufferDelta(baseline, candidate, mode)
  if (!delta.geometry) throw new RangeError('Buffer QA found no overlapping pixels')
  /** @type {Record<Signal, import('../page/buffer-qa.ts').BufferMetric | null>} */
  const metrics: Record<Signal, import('../page/buffer-qa.ts').BufferMetric | null> = { geometry: delta.geometry, lighting: delta.lighting, 'temporal-flicker': delta.temporalFlicker }
  /** @type {Signal[]} */
  const signals: Signal[] = ['geometry', 'lighting', 'temporal-flicker']
  /** @type {Signal[]} */
  const changes: Signal[] = []
  const assessments = signals.map(signal => {
    const thresholds = { ...DEFAULT_LIMITS[signal], ...limits[signal] }
    if (![thresholds.rmse, thresholds.p99].every(value => Number.isFinite(value) && value >= 0)) {
      throw new RangeError(`Buffer QA limits for ${signal} must be finite and non-negative`)
    }
    const metric = metrics[signal]
    if (!metric) return { signal, thresholds, status: 'unavailable' }
    if (mode === 'adjacent' && signal === 'lighting') return { signal, thresholds, status: 'diagnostic' }
    const changed = metric.rmse > thresholds.rmse || metric.p99 > thresholds.p99
    if (changed) changes.push(signal)
    return { signal, thresholds, status: changed ? 'changed' : 'within-limits' }
  })

  return {
    classification: changes.length > 1 ? 'mixed' : changes[0] ?? 'clean',
    changes,
    assessments,
    ...delta,
  }
}

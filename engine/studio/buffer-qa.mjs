// @ts-check
import { measureBufferDelta } from '../page/buffer-qa.ts'

/** @typedef {import('../page/buffer-qa.ts').BufferCapture} BufferCapture */
/** @typedef {import('../page/buffer-qa.ts').BufferDelta} BufferDelta */
/** @typedef {'geometry' | 'lighting' | 'temporal-flicker'} Signal */
/** @typedef {{ rmse: number, p99: number }} Limits */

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
export function diffBufferCaptures(baseline, candidate, { mode = 'comparison', limits = {} } = {}) {
  const delta = measureBufferDelta(baseline, candidate, mode)
  if (!delta.geometry) throw new RangeError('Buffer QA found no overlapping pixels')
  /** @type {Record<Signal, import('../page/buffer-qa.ts').BufferMetric | null>} */
  const metrics = { geometry: delta.geometry, lighting: delta.lighting, 'temporal-flicker': delta.temporalFlicker }
  /** @type {Signal[]} */
  const signals = ['geometry', 'lighting', 'temporal-flicker']
  /** @type {Signal[]} */
  const changes = []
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

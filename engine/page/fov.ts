// Field of view (#1739): the player's vertical FOV, and the cap that keeps a wide window from fish-eyeing.
// Strictly erasable TypeScript; runs in Node tests without a browser DOM.
import { save, type StorageLike } from './save.ts'

export const FOV_PREF_KEY = 'vw.fov.v1'
export const FOV_MIN = 50
export const FOV_MAX = 90
/** The widest horizontal angle a window wider than 16:9 shows (degrees). */
export const HFOV_CAP_DEG = 95
/** Up to this aspect the vertical FOV is held as asked. */
export const FOV_HOLD_ASPECT = 16 / 9

/** A slider value kept to a whole degree inside the slider's range; `null` for anything else. */
export function sanitizeFov(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  return Math.max(FOV_MIN, Math.min(FOV_MAX, Math.round(n)))
}

export function loadSavedFov(storage: StorageLike | null = save.prefs): number | null {
  try { return sanitizeFov(storage?.getItem(FOV_PREF_KEY)) } catch { return null }
}

export function saveFov(deg: number, storage: StorageLike | null = save.prefs): number {
  const clean = sanitizeFov(deg) ?? FOV_MIN
  try { storage?.setItem(FOV_PREF_KEY, String(clean)) } catch { /* this visit only */ }
  return clean
}

/**
 * tan(half vertical angle) after the wide-window cap. Up to 16:9 the vertical angle is kept as asked. Wider, the
 * horizontal angle may not pass `HFOV_CAP_DEG` (or what 16:9 already showed at this vertical angle, so there is no jump
 * at 16:9), and the vertical angle narrows to hold it.
 */
export function cappedTanHalf(tanHalfV: number, aspect: number): number {
  if (!(aspect > FOV_HOLD_ASPECT) || !(tanHalfV > 0)) return tanHalfV
  const tanHalfH = Math.max(Math.tan((HFOV_CAP_DEG * Math.PI) / 360), tanHalfV * FOV_HOLD_ASPECT)
  return Math.min(tanHalfV, tanHalfH / aspect)
}

/** The vertical FOV in degrees after the cap. */
export function cappedVerticalFovDeg(vDeg: number, aspect: number): number {
  const t = cappedTanHalf(Math.tan((vDeg * Math.PI) / 360), aspect)
  return (2 * Math.atan(t) * 180) / Math.PI
}

/** The horizontal FOV in degrees a window of `aspect` shows for a vertical `vDeg`, after the cap. */
export function effectiveHorizontalFovDeg(vDeg: number, aspect: number): number {
  const t = cappedTanHalf(Math.tan((vDeg * Math.PI) / 360), aspect)
  return (2 * Math.atan(t * aspect) * 180) / Math.PI
}

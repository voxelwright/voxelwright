// Persisted Master, SFX, and Music volume sliders plus quick Mute toggle (#1085).
// Strictly erasable TypeScript; runs in Node tests without a browser DOM.
import { save, type StorageLike } from '../save.ts'

export const AUDIO_PREFS_KEY = 'vw.audioPrefs.v1'

export interface AudioPrefs {
  readonly master: number
  readonly sfx: number
  readonly music: number
  readonly muted: boolean
}

export type AudioPrefsPatch = {
  master?: number
  sfx?: number
  music?: number
  muted?: boolean
}

export const DEFAULT_AUDIO_PREFS: AudioPrefs = {
  master: 1,
  sfx: 1,
  music: 1,
  muted: false,
}

/** Clamps a volume scalar to [0, 1] at 1% precision; invalid inputs fall back safely. */
export function clampAudioGain(v: unknown, fallback = 1): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  return Math.max(0, Math.min(1, Math.round(v * 100) / 100))
}

/** Normalizes partial or untrusted saved audio preferences against `base`. */
export function sanitizeAudioPrefs(raw: unknown, base: AudioPrefs = DEFAULT_AUDIO_PREFS): AudioPrefs {
  if (!raw || typeof raw !== 'object') return base
  const r = raw as Record<string, unknown>
  return {
    master: clampAudioGain(r.master, base.master),
    sfx: clampAudioGain(r.sfx, base.sfx),
    music: clampAudioGain(r.music, base.music),
    muted: typeof r.muted === 'boolean' ? r.muted : base.muted,
  }
}

export function loadAudioPrefs(storage: StorageLike | null = save.prefs): AudioPrefs {
  if (!storage) return { ...DEFAULT_AUDIO_PREFS }
  try {
    const raw = storage.getItem(AUDIO_PREFS_KEY)
    if (!raw) return { ...DEFAULT_AUDIO_PREFS }
    return sanitizeAudioPrefs(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_AUDIO_PREFS }
  }
}

const prefsListeners = new Set<(prefs: AudioPrefs) => void>()

export function subscribeAudioPrefs(fn: (prefs: AudioPrefs) => void): () => void {
  prefsListeners.add(fn)
  return () => { prefsListeners.delete(fn) }
}

export function saveAudioPrefs(prefs: AudioPrefs, storage: StorageLike | null = save.prefs): AudioPrefs {
  const clean = sanitizeAudioPrefs(prefs)
  try {
    storage?.setItem(AUDIO_PREFS_KEY, JSON.stringify(clean))
  } catch {
    /* private mode / storage full */
  }
  for (const fn of prefsListeners) fn(clean)
  return clean
}

// Plays the opening's own clips (clips.ts) through the engine's mix: under its ceiling, its mute and the player's
// volumes. Nothing here makes a sound of its own: a clip that has not come is silence.
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import type { IntroClip } from './clips.ts'

export interface ClipBus {
  /** Where clips are played into; its gain is the player's volume. */
  readonly input: GainNode
  /** Asks for a clip ahead of its moment. */
  fetch(clip: IntroClip): void
  /** A clip that has come, or null (and it is asked for). */
  ready(clip: IntroClip): AudioBuffer | null
  drop(clip: IntroClip): void
  close(): void
}

/** A bus at the player's `kind` volume, or null while the page has no sound that can play samples. */
export function clipBus(sound: Sound | null, kind: 'sfx' | 'music'): ClipBus | null {
  const ai = sound?.ai, base = ai?.enabled ? ai.stats.manifestUrl : null
  if (!sound || !ai || !base) return null
  const { context } = sound, input = context.createGain()
  const buffers = new Map<string, AudioBuffer>(), asked = new Set<string>()
  const volume = () => {
    const v = sound.getVolume?.()
    input.gain.setTargetAtTime(v ? (v.muted ? 0 : v.master * v[kind]) : 1, context.currentTime, 0.02)
  }
  volume()
  const unsubscribe = sound.subscribeVolume?.(volume)
  input.connect(ai.out)
  let closed = false
  const load = (clip: IntroClip) => {
    if (asked.has(clip.file) || closed) return
    asked.add(clip.file)
    void fetch(new URL(`${clip.file}?v=${clip.version}`, base).href)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer() })
      .then((bytes) => context.decodeAudioData(bytes))
      .then((buffer) => { if (!closed && asked.has(clip.file)) buffers.set(clip.file, buffer) })
      // Left in `asked`: a clip that is missing is not asked for on every frame of the chase.
      .catch((e) => console.warn('intro clip', clip.file, e))
  }
  return {
    input,
    fetch: load,
    ready(clip) {
      const buffer = buffers.get(clip.file) ?? null
      if (!buffer) load(clip)
      return buffer
    },
    drop(clip) { buffers.delete(clip.file); asked.delete(clip.file) },
    close() {
      closed = true
      unsubscribe?.()
      buffers.clear()
      input.disconnect()
    },
  }
}

// Master, effects and music, including the console’s own switch clicks.
import { loadAudioPrefs, saveAudioPrefs, sanitizeAudioPrefs, type AudioPrefs, type AudioPrefsPatch } from "../sound/audio-prefs.ts"
import { sound as kitSound, volume as soundVolume } from "../../kit/src/core/sound.js"
import { syncSliderVisual, type RealmPage } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function initialAudio(page: Pick<RealmPage, 'audio'>) {
  let fallbackAudio: AudioPrefs = page.audio ? page.audio.get() : loadAudioPrefs()
  const audioApi = page.audio ?? {
    get: () => fallbackAudio,
    set: (patch: AudioPrefsPatch) => {
      fallbackAudio = saveAudioPrefs(sanitizeAudioPrefs({ ...fallbackAudio, ...patch }, fallbackAudio))
      return fallbackAudio
    },
  }
  const initAudio = audioApi.get()
  return { audioApi, initAudio }
}

export function bindAudio(
  { root, $ }: RealmDom, { audioApi, initAudio }: ReturnType<typeof initialAudio>,
  plainOnly: boolean, clickSfx: () => boolean,
) {
  const audioMuteIn = $<HTMLInputElement>('input.audio-mute')
  const audioMasterIn = $<HTMLInputElement>('input.audio-master')
  const audioMasterOut = $<HTMLOutputElement>('output.audio-master-out')
  const audioSfxIn = $<HTMLInputElement>('input.audio-sfx')
  const audioSfxOut = $<HTMLOutputElement>('output.audio-sfx-out')
  const audioMusicIn = $<HTMLInputElement>('input.audio-music')
  const audioMusicOut = $<HTMLOutputElement>('output.audio-music-out')
  const syncKitSound = (a: AudioPrefs = audioApi.get()) => {
    if (plainOnly) return
    kitSound(clickSfx() && !a.muted)
    soundVolume(a.muted ? 0 : a.master * a.sfx)
  }
  const syncAudioControls = (a: AudioPrefs) => {
    audioMuteIn.checked = a.muted
    const mPct = Math.round(a.master * 100)
    const sPct = Math.round(a.sfx * 100)
    const muPct = Math.round(a.music * 100)
    if (audioMasterIn.value !== String(mPct)) audioMasterIn.value = String(mPct)
    if (audioSfxIn.value !== String(sPct)) audioSfxIn.value = String(sPct)
    if (audioMusicIn.value !== String(muPct)) audioMusicIn.value = String(muPct)
    audioMasterOut.value = a.muted ? 'Muted' : `${mPct}%`
    audioSfxOut.value = `${sPct}%`
    audioMusicOut.value = `${muPct}%`
    syncSliderVisual(audioMasterIn)
    syncSliderVisual(audioSfxIn)
    syncSliderVisual(audioMusicIn)
    syncKitSound(a)
  }
  syncAudioControls(initAudio)
  audioApi.subscribe?.(syncAudioControls)
  audioMuteIn.addEventListener('change', () => syncAudioControls(audioApi.set({ muted: audioMuteIn.checked })))
  audioMasterIn.addEventListener('input', () => syncAudioControls(audioApi.set({ master: Number(audioMasterIn.value) / 100 })))
  audioSfxIn.addEventListener('input', () => syncAudioControls(audioApi.set({ sfx: Number(audioSfxIn.value) / 100 })))
  audioMusicIn.addEventListener('input', () => syncAudioControls(audioApi.set({ music: Number(audioMusicIn.value) / 100 })))

  return { syncKitSound }
}

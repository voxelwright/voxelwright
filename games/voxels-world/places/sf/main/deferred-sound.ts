// The deferred sound of a place (#708, #1271): audio preferences, the lazy AudioContext and what it hears of the
// world, the engine-sound setting and the radio tuners. No sound code is downloaded until `startSound()`.
import { behind } from './behind-loader.ts'
import { ON as BAY_ON, place } from '../../../../../engine/page/bay.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import { glow } from '../../../../../engine/page/glow.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { readPlaceAtmosphereExt } from '../../../../../engine/runtime/place-loader.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import { createQuickRadioTuner, type QuickRadioTuner } from '../../../../../engine/page/radio-tuner.ts'
import type { RadioPicker } from '../../../../../engine/page/radio-ui.ts'
import type { EngineSound } from '../../../../../engine/page/realm-ui.ts'
import { save } from '../../../../../engine/page/save.ts'
import type { ProviderId } from '../../../../../engine/page/sound/radio.ts'
import { loadAudioPrefs, saveAudioPrefs, sanitizeAudioPrefs, type AudioPrefs, type AudioPrefsPatch } from '../../../../../engine/page/sound/audio-prefs.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { PipelinesController, PipelinesDeps, SharedAudioOwner } from './pipelines.ts'

export interface DeferredSoundContext {
  readonly deps: PipelinesDeps
  readonly march: Marcher
  readonly atmosphereExt: ReturnType<typeof readPlaceAtmosphereExt>
  readonly afterLoaderGone: Promise<void>
}

export function createDeferredSound({ deps, march, atmosphereExt, afterLoaderGone }: DeferredSoundContext) {
  const {
    core,
    controls,
    over,
    query,
    canvas,
    pwa,
    podiumHost,
  } = deps
  // Bound once, as soon as the controller exists; the tuner and the sound only read it when used.
  let ctrl!: PipelinesController

  // The world is heard once the loader has gone (#1271): the arrival sets the sound up behind the held loader, and a tap
  // there started the city's beds, birds and all, before there was anything to see.
  let loaderGone = false
  void afterLoaderGone.then(() => { loaderGone = true })

  const vehicleAcoustics = query.get('acoustics') !== '0'
  // Settings -> Engine sound (#715): the shared engine beds, or each combustion car's own simulated engine.
  // `?engines=sim` starts on Simulated for this visit; a choice made in Settings is kept.
  const ENGINE_SOUNDS: readonly EngineSound[] = ['shared', 'sim']
  const initialEngineSound: EngineSound = (() => {
    if (query.get('engines') === 'sim') return 'sim'
    try { return save.prefs.getItem('vw.engineSound') === 'sim' ? 'sim' : 'shared' } catch { return 'shared' }
  })()
  const soundEnabled = query.get('sound') !== '0'
  const soundQuery = new URLSearchParams(query)
  if (podiumHost) soundQuery.set('radio_providers', 'fm')
  let audioPrefs: AudioPrefs = loadAudioPrefs()
  const audioListeners = new Set<(prefs: AudioPrefs) => void>()
  const setAudioPrefs = (patch: AudioPrefsPatch): AudioPrefs => {
    const next = sanitizeAudioPrefs({ ...audioPrefs, ...patch }, audioPrefs)
    audioPrefs = ctrl.soundVoice?.setVolume ? ctrl.soundVoice.setVolume(next) : saveAudioPrefs(next)
    for (const fn of audioListeners) fn(audioPrefs)
    return audioPrefs
  }
  const audio = {
    get: () => audioPrefs,
    set: setAudioPrefs,
    subscribe: (fn: (prefs: AudioPrefs) => void) => { audioListeners.add(fn); return () => { audioListeners.delete(fn) } },
  }
  let radioPickerPromise: Promise<RadioPicker> | null = null
  const audioOwner: SharedAudioOwner = deps.sharedAudio ?? {
    ears: null,
    soundVoice: null,
    soundPromise: null,
    silenceAudioFn: null,
  }

  const setEngineSound = (m: EngineSound) => {
    if (!ENGINE_SOUNDS.includes(m)) return
    ctrl.engineSound = m
    try { save.prefs.setItem('vw.engineSound', m) } catch { /* this visit only */ }
    if (ctrl.soundVoice?.ai) ctrl.soundVoice.ai.simEngines = m === 'sim'
  }

  const startSound = (): Promise<ReturnType<typeof rawHearingFn> | null> => {
    if (!soundEnabled) return Promise.resolve(null)
    if (audioOwner.soundPromise) return audioOwner.soundPromise
    audioOwner.soundPromise = Promise.all([import('../../../../../engine/page/sound/sound.ts'), import('../../../../../engine/page/sound/world.ts')])
      .then(async ([{ sound }, { hearing: rawHearing }]) => {
        const voice = await sound({ vehicleAcoustics, simEngines: ctrl.engineSound === 'sim', audioPrefs })
        voice.setVolume?.(audioPrefs)
        audioOwner.soundVoice = voice
        const silence = () => { voice.silence?.() }
        audioOwner.silenceAudioFn = silence
        deps.setSilenceAudio?.(silence)
        if (deps.getLost()) voice.silence?.()
        const cabinSeal = () => {
          const aliveNow = deps.getPlayHooks()?.alive
          const car = aliveNow?.riding
          if (!aliveNow?.inside || !car?.cabin?.enclosed) return 0
          const glass = aliveNow.damage(car)?.glassCrack
          return glass ? 1 - Math.max(...glass) : 1
        }
        const driveNearby: [number, number, number][] = []
        const driveSnap = {
          at: [0, 0, 0] as readonly [number, number, number],
          yaw: 0,
          kmh: 0,
          nearby: driveNearby,
          carId: 0,
          ambient: false,
        }
        const marinePiers: readonly (readonly [number, number, number])[] = BAY_ON
          ? atmosphereExt.marinePiers.map(([lat, lon]) => {
              const p = place(lat, lon)
              return [p.x, 25, p.z] as const
            })
          : []
        const h = rawHearing(voice, {
          // (Read live: on the arrival the sound starts behind the held loader, before the pillars that probe the room may be up.)
          get acoustics() { return deps.getPillars()?.acoustics ?? null },
          ground: core.ground_at,
          top: core.top_at,
          afoot: () => deps.getPlayHooks()?.me.on === true,
          entered: () => loaderGone && deps.getFirst()?.engaged !== false,
          falls: () => (deps.getLiveWater ? deps.getLiveWater() : ctrl.water)?.landings ?? [],
          piers: () => marinePiers,
          crowd: (at) => {
            const folk = deps.getStreetLife?.()?.people
            if (!folk?.length) return 0
            let n = 0
            for (let i = 0; i < folk.length; i++) {
              const p = folk[i].at
              const dx = p[0] - at[0], dz = p[2] - at[2]
              if (dx * dx + dz * dz <= 450 * 450) n++
            }
            return n
          },
          paving: core.paving_at,
          roadStep: (x, z, y) => core.world_road_step?.(x, z, y, (deps.getLiveMarch ? deps.getLiveMarch() : march).rain) ?? 0,
          rain: () => (deps.getLiveMarch ? deps.getLiveMarch() : march).rain,
          under: () => (deps.getLiveMarch ? deps.getLiveMarch() : march).under,
          flames: deps.getFlames,
          bodies: deps.getBodies,
          hour: () => deps.getHour() ?? 12,
          making: () => (deps.getPlayHooks()?.getWishes().busy ?? 0) > 0,
          kind: core.world_kind,
          axisHit: (sx, sy, sz, axis, step, maxCells) => {
            const fn = core.world_axis_hit
            return fn ? fn(sx, sy, sz, axis, step, maxCells) : -1
          },
          riding: () => !!deps.getPlayHooks()?.alive.riding,
          inside: () => !!deps.getPlayHooks()?.alive.inside,
          cabinSeal,
          person: (id) => id !== 0 && id === deps.getPlayHooks()?.me.id,
          driving: () => {
            const aliveNow = deps.getPlayHooks()?.alive
            const r = aliveNow?.riding
            if (!aliveNow || !r || (r.controls ?? 'drive') !== 'drive') return null
            const w = aliveNow.where(r)
            if (!w) return null
            driveNearby.length = 0
            for (let i = 0; i < aliveNow.things.length; i++) {
              const t = aliveNow.things[i]
              if (t === r || !t.alive) continue
              const tw = aliveNow.where(t)
              if (tw) driveNearby.push(tw.at)
            }
            driveSnap.at = w.at
            driveSnap.yaw = Math.atan2(w.front[0], -w.front[2])
            driveSnap.kmh = aliveNow.telemetry?.kmh ?? 0
            driveSnap.carId = r.id
            driveSnap.ambient = !!r.ambient
            return driveSnap
          },
          seam: () => ({ things: deps.getPlayHooks()!.getMade(), hud: over, input: controls }),
          who: (id) => {
            const playHooks = deps.getPlayHooks()
            const f = playHooks?.getFar()
            if (f && id === f.me) return 'here'
            const o = playHooks?.getOthers()?.where(id)
            if (o) return [o[0], o[1] + 12, o[2]]
            const aliveNow = playHooks?.alive
            const t = aliveNow?.things.find((item) => item.alive && item.ref === id)
            const w = t && aliveNow?.where(t)
            return w ? w.at : null
          },
        }, { music: query.get('music') === '1', query: soundQuery, defaultStation: podiumHost ? 'baydrive' : undefined })
        ctrl.ears = h
        h.radio.setDriving(radioDriving)
        h.radio.onOpenPicker((tab) => openRadioPicker(tab))
        h.radio.subscribe((st) => {
          deps.getFirst()?.syncRadio(st)
          deps.getSyncRadioTriggers()?.(st)
          quickTuner?.syncState(st)
        })
        deps.getFirst()?.syncRadio(h.radio.state)
        deps.getSyncRadioTriggers()?.(h.radio.state)
        quickTuner?.syncState(h.radio.state)
        pwa.bindRadio(h.radio)
        deps.getPillars()?.onSoundReady(h)
        return h
      })
      .catch(() => { audioOwner.soundPromise = null; return null })
    return audioOwner.soundPromise
  }

  let radioDriving = false

  const openRadioPicker = (tab?: ProviderId) => {
    if (!soundEnabled) return
    if (quickTuner?.isOpen()) quickTuner.close({ commit: false, restorePointerLock: false })
    const run = (h: ReturnType<typeof rawHearingFn> | null) => {
      if (!h) return
      const radio = h.radio
      void (radioPickerPromise ??= import('../../../../../engine/page/radio-ui.ts').then(
        ({ createRadioPicker }) => createRadioPicker({ radio, input: controls }),
        (e) => { radioPickerPromise = null; throw e },
      )).then((p) => p.open(tab)).catch(() => {})
    }
    if (ctrl.ears) run(ctrl.ears)
    else void startSound().then(run)
  }

  const quickTuner: QuickRadioTuner | null = deps.existingQuickTuner ?? (soundEnabled && !deps.skipSound ? createQuickRadioTuner({
    input: controls,
    getRadio: () => ctrl.ears?.radio ?? null,
    ensureRadio: async () => (await startSound())?.radio ?? null,
    openFullPicker: (tab) => openRadioPicker(tab),
    isDriving: () => radioDriving,
    mount: () => document.body,
    getPointerLockTarget: () => canvas,
  }) : null)
  if (quickTuner && !deps.existingQuickTuner) controls.setRadio?.(quickTuner.gamepadHooks())

  return {
    bind: (controller: PipelinesController) => { ctrl = controller },
    soundEnabled,
    ENGINE_SOUNDS,
    initialEngineSound,
    setEngineSound,
    audio,
    audioOwner,
    startSound,
    openRadioPicker,
    quickTuner,
    setRadioDriving: (on: boolean) => {
      radioDriving = on
      if (quickTuner?.isOpen()) quickTuner.refreshLegends()
    },
    silenceAudio: () => { audioOwner.silenceAudioFn?.() },
  }
}

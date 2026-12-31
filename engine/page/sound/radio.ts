// Procedural & Connected Radio + High-Speed Doppler Pass-By Audio (#31):
// Unifies Voxelwright's offline FM stations (`Bay Drive FM`, `Twin Peaks Chill`, `Fillmore Funk`, plus custom
// workbench stations) with pluggable YouTube Music (IFrame API), Spotify (OAuth PKCE + Web Playback SDK), and
// Apple Music (MusicKit JS v3) providers. Available everywhere — main landing page, on foot, and while driving —
// remembering the last station used and resuming from the exact moment where playback stopped, with smooth
// horn/collision volume ducking, ambient music suppression, auto-fading `[data-panel="radio-toast"]` pills,
// and driving-only stereo-panned Doppler pass-by whooshes.
import { BUS, SET, TIER, type Sound } from './sound.ts'
import type { Patch } from './patch.ts'
import { tagCues } from './ai.ts'
import { conductor } from './music/conductor.ts'
import { sceneMusic } from './scene-music.ts'
import type { Hud } from '../hud.ts'
import {
  CURATED_PLAYLISTS,
  ENABLED_STREAMING_PROVIDERS,
  createAppleMusicProvider,
  createSpotifyProvider,
  createYouTubeProvider,
  enabledProviders,
  type ExternalProviderId,
  type MusicProvider,
  type PlaybackPosition,
  type PlaylistItem,
  type ProviderId,
  type ProviderSnapshot,
  type StorageLike,
  type TrackInfo,
  type YouTubeProvider,
} from './radio-providers.ts'
import { save } from '../save.ts'

export {
  CURATED_PLAYLISTS,
  ENABLED_STREAMING_PROVIDERS,
  createAppleMusicProvider,
  createSpotifyProvider,
  createYouTubeProvider,
  enabledProviders,
  type ExternalProviderId,
  type MusicProvider,
  type PlaybackPosition,
  type PlaylistItem,
  type ProviderId,
  type ProviderSnapshot,
  type StorageLike,
  type TrackInfo,
  type YouTubeProvider,
} from './radio-providers.ts'

export interface Station {
  readonly id: string
  readonly name: string
  readonly freq: string
  readonly mood: string | null
  readonly accent: string
  readonly subtitle?: string
  readonly trackCount?: number
}

/** Built-in offline procedural FM stations in cycle order: Radio Off, Bay Drive FM, Twin Peaks Chill, Fillmore Funk. */
export const STATIONS: readonly Station[] = [
  { id: 'off', name: 'Radio Off', freq: '', mood: null, accent: '#9aa5b1' },
  { id: 'baydrive', name: 'Bay Drive FM', freq: '104.7', mood: 'baydrive', accent: '#ff4fa0' },
  { id: 'twinpeaks', name: 'Twin Peaks Chill', freq: '91.3', mood: 'twinpeaks', accent: '#ffae34' },
  { id: 'fillmore', name: 'Fillmore Funk', freq: '98.5', mood: 'fillmore', accent: '#35d0ba' },
] as const

/** Strictly-validated procedural patches for car radio tactile tuning and high-speed Doppler pass-by whooshes. */
export const RADIO_PATCHES: Record<'click' | 'static' | 'whoosh' | 'whooshTail', Patch> = {
  // Crisp mechanical dash dial detent click.
  click: { how: 'struck', hard: 1, rough: 0.25, shape: 'lump', pitch: 2650, ring: 0.014, damp: 0.85, gain: 0.55 },
  // Short FM receiver static sweep when locking onto a new frequency.
  static: { how: 'struck', hard: 0.22, rough: 1, modes: [[1, 0.03]], pitch: 1850, ring: 0.016, damp: 1, air: { from: 4600, to: 1500, for: 0.14, gain: 0.65, q: 0.65 }, gain: 0.42 },
  // Primary stereo-panned Doppler air whoosh: resonant bandpass sweeping sharply down in pitch as an object passes.
  whoosh: { how: 'struck', hard: 0.08, rough: 1, modes: [[1, 0.025]], pitch: 130, ring: 0.03, damp: 1, air: { from: 2800, to: 260, for: 0.36, gain: 1, q: 1.4 }, gain: 0.98 },
  // Receding low-mid pressure wake that sweeps slightly inward after the peak pass.
  whooshTail: { how: 'struck', hard: 0.12, rough: 0.9, shape: 'hollow', pitch: 76, ring: 0.06, damp: 0.95, bend: -0.65, air: { from: 920, to: 130, for: 0.38, gain: 1, q: 0.95 }, gain: 0.85 },
}

tagCues(RADIO_PATCHES, (k) => `radio_${k.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`)}`)

export interface NearMissDetail {
  side?: number
  pan?: number
  kmh?: number
  speedKmh?: number
  speed?: number
  closeness?: number
  clearance?: number
  distance?: number
  at?: readonly [number, number, number]
}

export interface CityBulletin {
  readonly eventId: string
  readonly origin: string
  readonly district: string
  readonly hops: number
  readonly headline: string
  readonly cue: string
}

export interface RadioState {
  readonly cityNews: readonly CityBulletin[]
  readonly djCue: CityBulletin | null
  readonly station: Station
  readonly lastStation: Station | null
  readonly stations: readonly Station[]
  readonly index: number
  readonly driving: boolean
  readonly active: boolean
  readonly playing: boolean
  readonly provider: ProviderId
  readonly playlist: PlaylistItem | null
  readonly track: TrackInfo | null
  readonly positionSec: number
  readonly volume: number
  readonly ducking: number
  readonly whooshes: number
  readonly lastWhoosh: { side: number; kmh: number; at: number } | null
  readonly providers: Readonly<Record<ExternalProviderId, ProviderSnapshot>>
  readonly enabled: Readonly<Record<ExternalProviderId, boolean>>
}

export interface Radio {
  receiveBulletin(item: CityBulletin): void
  readonly state: RadioState
  /** Cycle to the next station or active provider's playlist (FM: Off -> Bay Drive -> Twin Peaks -> Fillmore -> Off). */
  cycle(step?: 1 | -1): Station
  /** Tune directly to a built-in FM station by id or index. */
  tune(target: Station['id'] | number, silent?: boolean): Station
  /** Select and play a curated or user playlist from FM, Spotify, or Apple Music. */
  selectPlaylist(playlist: PlaylistItem, opts?: { playSfx?: boolean; showUi?: boolean }): Promise<boolean>
  /** Toggle play/pause on the current radio source. */
  togglePlay(): Promise<void>
  /** Skip to next track (streaming) or next FM station. */
  nextTrack(): Promise<boolean>
  /** Skip to previous track (streaming) or previous FM station. */
  prevTrack(): Promise<boolean>
  /** Set base radio volume (0..1), applied smoothly alongside horn/collision ducking. */
  setVolume(v: number): void
  /** Called when entering or exiting a driven car (remembers last station/playlist across trips). */
  setDriving(on: boolean, car?: { carId?: number; ambient?: boolean }): void
  /** What plays on the car's own set, for whoever else is in the car (#2447): the station, which of its tracks and how far in. Null when a streaming account plays, which is its owner's alone. */
  playing(): { station: string; track: number; sec: number } | null
  /** Plays what someone else's set plays, from where theirs is; null gives this player's own choice back, off if it was off. */
  follow(set: { station: string; track: number; sec: number } | null): void
  /** Smoothly ducks radio volume briefly (e.g. loud collisions). */
  duck(strength: number, holdSec?: number): void
  /** Smoothly ducks radio while the car horn is held. */
  setHorn(on: boolean): void
  /** Triggers a stereo-panned Doppler pass-by whoosh at 70+ km/h. */
  whoosh(side: number, kmh: number, closeness?: number): boolean
  /** Per-frame update: ticks radio conductor, smooth duck recovery, and high-speed pass-by detection. */
  frame(at: readonly [number, number, number], yaw: number, dt: number, speedKmh: number, kind?: (x: number, y: number, z: number) => number, nearby?: readonly (readonly [number, number, number])[]): void
  /** Attaches the HUD layer so the auto-fading station & now-playing toast pill can render. */
  attachHud(hud: Hud): void
  /** Registers a callback to open the in-car Waymo-style media picker UI. */
  onOpenPicker(fn: ((tab?: ProviderId) => void) | null): void
  /** Opens the in-car media picker UI if attached. */
  openPicker(tab?: ProviderId): void
  /** Registers or replaces a streaming music provider (YouTube, Spotify, Apple Music, or mocked test providers). */
  registerProvider(provider: MusicProvider): void
  /** Returns a registered streaming provider by id. */
  getProvider(id: ExternalProviderId): MusicProvider
  /** Subscribes to live radio state updates (station, track, provider, ducking changes). */
  subscribe(fn: (state: RadioState) => void): () => void
  /** Cleans up global event listeners, providers, and timers. */
  dispose(): void
}

const M = 10
const MIN_WHOOSH_KMH = 70
const WHOOSH_LATERALS = [26, 46] as const
const TOAST_MS = 2500
const POSITION_SAVE_SEC = 1.5
const PREF_STORAGE_KEY = 'voxelwright.radio.pref'

interface SavedSource {
  provider: ProviderId
  stationId?: string
  stationIndex: number
  playlist?: PlaylistItem | null
  playing?: boolean
  volume?: number
  positions?: Record<string, PlaybackPosition>
}

/** Plays a stereo-panned high-speed Doppler pass-by whoosh through the AudioWorklet synth. */
export function playDopplerWhoosh(voice: Sound, side: number, kmh: number, closeness = 0.8): boolean {
  if (!voice.running || !Number.isFinite(kmh) || kmh < MIN_WHOOSH_KMH) return false
  const s = Math.max(-1, Math.min(1, Number.isFinite(side) ? side : 0))
  const pan = Math.abs(s) < 0.08 ? (Math.random() < 0.5 ? -0.88 : 0.88) : s * 0.95
  const speedFrac = Math.min(1, Math.max(0, (kmh - MIN_WHOOSH_KMH) / 140))
  const close = Math.min(1, Math.max(0.25, closeness))
  // Faster pass = smaller `size` -> higher starting bandpass pitch and tighter, punchier Doppler sweep.
  const size = Math.max(0.62, 1.08 - speedFrac * 0.42)
  const force = Math.min(1, (0.72 + speedFrac * 0.28) * (0.75 + close * 0.25))
  const gain = Math.min(1, (0.78 + speedFrac * 0.22) * (0.78 + close * 0.22))
  voice.play(RADIO_PATCHES.whoosh, { bus: BUS.impact, pan, size, force, gain, room: 0.05 })
  // Receding wake ~55 ms later, drifting slightly toward center for stereo movement across the ears.
  voice.play(RADIO_PATCHES.whooshTail, { bus: BUS.impact, pan: pan * 0.62, size: size * 1.08, force: force * 0.88, gain: gain * 0.82, after: 0.055, room: 0.07 })
  if (typeof voice.flush === 'function') voice.flush()
  return true
}

export function createRadio(
  voice: Sound,
  opts: {
    /** Ambient place/realm music conductor if `?music=1` is enabled (paused while radio plays). */
    ambient?: ReturnType<typeof conductor> | null
    /** Initial station preference from query params (`?radio=0|1|baydrive|twinpeaks|fillmore`). */
    query?: URLSearchParams
    defaultStation?: string
    /** Optional pre-configured streaming providers (for dependency injection / tests). */
    providers?: Partial<Record<ExternalProviderId, MusicProvider>>
    /** Optional storage adapter for deterministic persistence tests (defaults to the save's `save.prefs`). */
    storage?: StorageLike | null
  } = {},
): Radio {
  // Default station & resume policy:
  // - `?radio=0`: Radio Off
  // - `?radio=<id>` or `?radio=1`: that station (or Bay Drive FM), ready to play immediately on audio unlock
  // - Without a query override or saved preference: Radio Off, including on first car entry.
  // - A saved preference restores the last station/playlist and playback position.
  //   FM resumes if left playing. Paused sources stand ready at the saved position.
  const qRadio = opts.query?.get('radio')
  const qSoundOff = opts.query?.get('sound') === '0'
  const isWebdriver = typeof navigator !== 'undefined' && navigator.webdriver === true
  const store: StorageLike | null = opts.storage !== undefined
    ? opts.storage
    : (!isWebdriver && typeof window !== 'undefined' ? save.prefs : null)
  let fmStations: Station[] = [...STATIONS]

  const parseStation = (raw: string | null | undefined): number => {
    if (!raw || raw === '0' || raw === 'off') return 0
    if (raw === '1' || raw === 'on') return 1
    const found = fmStations.findIndex((s) => s.id === raw.toLowerCase())
    return found >= 0 ? found : 1
  }

  const enabled = enabledProviders(opts.query)
  const isExternalProvider = (id: string): id is ExternalProviderId => id === 'youtube' || id === 'spotify' || id === 'apple'
  const sourceKey = (provider: ProviderId, id: string): string => `${provider}:${id}`

  const savedPositions = new Map<string, PlaybackPosition>()
  const seedAiPositions = (onlyIfNotActive = false) => {
    if (!voice.ai) return
    const activeMoods = onlyIfNotActive ? new Set(voice.ai.stats.activeTracks) : null
    for (const [key, pos] of savedPositions) {
      if (!key.startsWith('fm:')) continue
      const mood = key.slice(3)
      if (activeMoods?.has(mood)) continue
      voice.ai.setTrackPosition(mood, pos.trackIndex ?? 0, pos.offsetSec)
    }
  }

  const findStationIndex = (stationId?: string, fallbackIndex = 1): number => {
    if (stationId) {
      if (stationId === 'off') return 0
      const byId = fmStations.findIndex((s) => s.id === stationId)
      if (byId >= 0) return byId
    }
    if (fallbackIndex <= 0) return 0
    return fallbackIndex < fmStations.length ? fallbackIndex : 1
  }

  const initialStation = parseStation(qRadio)
  // Remember the last tuned source so Play resumes it after the radio is turned off.
  let lastSource: { provider: ProviderId; stationId?: string; stationIndex: number; playlist: PlaylistItem | null } = {
    provider: 'fm',
    stationId: fmStations[initialStation]?.id,
    stationIndex: initialStation,
    playlist: null,
  }

  let cityNews: readonly CityBulletin[] = []
  let driving = false
  let current = 0
  let activeProvider: ProviderId = 'fm'
  let activePlaylist: PlaylistItem | null = null
  let pausedByUser = false
  let pausedByHide = false
  let pendingExternalStart = false
  let explicitlyOff = initialStation === 0
  let pendingAutoStart = false
  let autoStartDelay = 0
  let radioConductor: ReturnType<typeof conductor> | null = null
  let ambientWasOn = false
  let baseVolume = 1
  let hadSavedPref = false
  let posSaveAcc = 0
  type CarRadioMemory =
    | { kind: 'fm'; stationId: string; stationIndex: number }
    | { kind: 'external'; playlist: PlaylistItem }
    | { kind: 'off' }
  let activeCarId: number | null = null
  const carMemories = new Map<number, CarRadioMemory>()
  const saveActiveCarMemory = () => {
    if (!driving || activeCarId === null) return
    if (activeProvider === 'fm') {
      if (current > 0 && !pausedByUser) {
        const st = fmStations[current]
        if (st) carMemories.set(activeCarId, { kind: 'fm', stationId: st.id, stationIndex: current })
      } else if (pendingAutoStart && lastSource.provider === 'fm' && lastSource.stationIndex > 0) {
        carMemories.set(activeCarId, {
          kind: 'fm',
          stationId: lastSource.stationId ?? fmStations[lastSource.stationIndex]?.id ?? 'baydrive',
          stationIndex: lastSource.stationIndex,
        })
      } else {
        carMemories.set(activeCarId, { kind: 'off' })
      }
    } else if (activePlaylist && !pausedByUser) {
      carMemories.set(activeCarId, { kind: 'external', playlist: activePlaylist })
    } else {
      carMemories.set(activeCarId, { kind: 'off' })
    }
  }

  // Restore last saved human preference & playback moments (never overrides explicit `?radio=`).
  if (qRadio !== null && qRadio !== undefined) {
    if (initialStation > 0) {
      current = initialStation
      pendingAutoStart = !qSoundOff
      autoStartDelay = 0.05
    }
  } else if (store && !qSoundOff) {
    try {
      const raw = store.getItem(PREF_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SavedSource>
        hadSavedPref = true
        if (typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)) {
          baseVolume = Math.max(0, Math.min(1, parsed.volume))
        }
        if (parsed.positions && typeof parsed.positions === 'object') {
          for (const [k, v] of Object.entries(parsed.positions)) {
            if (!v || typeof v !== 'object') continue
            const off = typeof v.offsetSec === 'number' && Number.isFinite(v.offsetSec) && v.offsetSec >= 0 ? v.offsetSec : 0
            const ti = typeof v.trackIndex === 'number' && Number.isFinite(v.trackIndex) && v.trackIndex >= 0 ? Math.floor(v.trackIndex) : undefined
            savedPositions.set(k, { ...(ti !== undefined ? { trackIndex: ti } : {}), offsetSec: off })
          }
          seedAiPositions(false)
        }
        if (parsed.provider === 'fm') {
          const idx = findStationIndex(parsed.stationId, typeof parsed.stationIndex === 'number' ? parsed.stationIndex : 1)
          const stId = parsed.stationId && parsed.stationId !== 'off' ? parsed.stationId : (fmStations[idx]?.id ?? 'baydrive')
          if (idx > 0 || (parsed.stationId && parsed.stationId !== 'off')) {
            lastSource = { provider: 'fm', stationId: stId, stationIndex: idx > 0 ? idx : 1, playlist: null }
            activeProvider = 'fm'
            activePlaylist = null
            current = idx > 0 ? idx : 1
            if (parsed.playing === false) {
              pausedByUser = true
              explicitlyOff = false
            } else {
              pausedByHide = false
              pausedByUser = false
              explicitlyOff = false
              pendingAutoStart = true
              autoStartDelay = 0.05
            }
          } else {
            current = 0
            explicitlyOff = true
          }
        } else if (parsed.provider && isExternalProvider(parsed.provider) && enabled[parsed.provider] && parsed.playlist?.uri) {
          lastSource = { provider: parsed.provider, stationId: undefined, stationIndex: 1, playlist: parsed.playlist }
          activeProvider = parsed.provider
          activePlaylist = parsed.playlist
          current = 0
          // Never auto-load external streaming SDKs on cold page load (YouTube ToS / privacy rule);
          // stand ready on the user's last playlist & saved moment so one tap on Play resumes cleanly.
          pausedByUser = true
          explicitlyOff = parsed.playing === false
        }
      }
    } catch { /* ignore storage errors */ }
  }

  if (qRadio == null && !hadSavedPref && !qSoundOff && opts.defaultStation) {
    current = parseStation(opts.defaultStation)
    explicitlyOff = current === 0
    pendingAutoStart = !explicitlyOff
    lastSource = { provider: 'fm', stationId: fmStations[current].id, stationIndex: current, playlist: null }
  }

  const snapshotCurrentPosition = () => {
    if (activeProvider === 'fm' && current > 0) {
      const st = fmStations[current]
      if (st?.mood) {
        const pos = voice.ai?.getTrackPosition(st.mood)
        if (pos) {
          savedPositions.set(sourceKey('fm', st.id), {
            trackIndex: pos.trackIndex,
            offsetSec: Math.round(pos.offsetSec * 100) / 100,
          })
        }
      }
    } else if (isExternalProvider(activeProvider) && activePlaylist) {
      const pos = providerMap[activeProvider].getPosition?.()
      if (pos) {
        savedPositions.set(sourceKey(activeProvider, activePlaylist.id), {
          ...(pos.trackIndex !== undefined ? { trackIndex: pos.trackIndex } : {}),
          offsetSec: Math.round(pos.offsetSec * 100) / 100,
        })
      }
    }
  }

  const persistPref = () => {
    if (!store) return
    const positionsObj: Record<string, PlaybackPosition> = {}
    for (const [k, v] of savedPositions) positionsObj[k] = v
    const wantPlaying = !explicitlyOff && !pausedByUser && (
      (activeProvider === 'fm' && current > 0) ||
      (isExternalProvider(activeProvider) && activePlaylist !== null)
    )
    const payload: SavedSource = {
      provider: lastSource.provider,
      stationId: lastSource.stationId,
      stationIndex: lastSource.stationIndex,
      playlist: lastSource.playlist,
      playing: wantPlaying,
      volume: Math.round(baseVolume * 1000) / 1000,
      positions: positionsObj,
    }
    try { store.setItem(PREF_STORAGE_KEY, JSON.stringify(payload)) } catch { /* ignore */ }
  }

  const syncStationsFromAi = () => {
    const aiStations = voice.ai?.stations
    if (!aiStations || !aiStations.length) return
    const next: Station[] = [STATIONS[0]]
    const seen = new Set<string>(['off'])
    for (const s of aiStations) {
      if (!s?.id || seen.has(s.id)) continue
      seen.add(s.id)
      next.push({
        id: s.id,
        name: s.name,
        freq: s.freq,
        mood: s.id,
        accent: s.accent,
        subtitle: s.subtitle,
        trackCount: s.tracks?.length ?? 0,
      })
    }
    if (next.length > 1) {
      fmStations = next
      if (lastSource.provider === 'fm' && lastSource.stationId) {
        const resolved = findStationIndex(lastSource.stationId, lastSource.stationIndex)
        if (resolved > 0) {
          lastSource.stationIndex = resolved
          if (activeProvider === 'fm' && current > 0) current = resolved
        }
      }
      if (current >= fmStations.length) current = 0
      if (lastSource.stationIndex >= fmStations.length) lastSource.stationIndex = 1
      seedAiPositions(true)
      notify()
    }
  }
  if (voice.ai?.ready) {
    void voice.ai.ready.then((ok) => { if (ok) syncStationsFromAi() })
  }

  // Ducking state: horn + loud collision transient ducking, smoothed cleanly on BOTH procedural `SET.music` and external provider volume.
  let hornHeld = false
  let impactDuck = 0
  let impactHold = 0
  let musicGain = 1
  let musicGainTouched = false
  /** The racing mix's radio gain last given to an external stream (the synthesiser and the sample layer take theirs from `sound.ts`). */
  let tierSent = 1

  // Doppler pass-by state (rising-edge per side + cooldown so geometry/cars trigger clean individual whooshes).
  let whooshCount = 0
  let lastWhoosh: { side: number; kmh: number; at: number } | null = null
  let whooshCoolL = 0
  let whooshCoolR = 0
  let scanAcc = 0
  let wasSolidL = false
  let wasSolidR = false
  let lastSpeedKmh = 0
  const nearCarCool = new Map<number, number>()

  // Streaming music providers (YouTube Music active by default; Spotify & Apple Music feature-gated for later).
  const youtubeDefault = createYouTubeProvider()
  const spotifyDefault = createSpotifyProvider({
    clientId: opts.query?.get('spotify_client_id') ?? undefined,
  })
  const appleDefault = createAppleMusicProvider({
    developerToken: opts.query?.get('apple_music_token') ?? undefined,
  })
  const providerMap: Record<ExternalProviderId, MusicProvider> = {
    youtube: opts.providers?.youtube ?? youtubeDefault,
    spotify: opts.providers?.spotify ?? spotifyDefault,
    apple: opts.providers?.apple ?? appleDefault,
  }
  const providerUnsubs = new Map<ExternalProviderId, () => void>()
  let lastToastTrackKey = ''

  // Complete Spotify PKCE redirect callback cleanly if Spotify is enabled and returning from OAuth.
  if (enabled.spotify && !isWebdriver && typeof location !== 'undefined' && location.search.includes('code=') && location.search.includes('state=')) {
    void spotifyDefault.completeRedirectIfPresent().catch(() => false)
  }

  // Reactive state subscribers (for the Waymo-style Media Picker UI).
  const stateListeners = new Set<(s: RadioState) => void>()
  let openPickerFn: ((tab?: ProviderId) => void) | null = null

  // Upgraded auto-fading toast pill via hud.panel('radio-toast') + visible YouTube mini-player (`radio-yt`).
  let toastEl: HTMLElement | null = null
  let toastArtEl: HTMLImageElement | null = null
  let toastBadgeEl: HTMLElement | null = null
  let toastNameEl: HTMLElement | null = null
  let toastFreqEl: HTMLElement | null = null
  let toastTrackEl: HTMLElement | null = null
  let toastBarsEl: HTMLElement | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let toastHideTimer: ReturnType<typeof setTimeout> | null = null
  let ytPanelEl: HTMLElement | null = null
  let ytFrameEl: HTMLElement | null = null
  let ytLabelEl: HTMLElement | null = null

  const syncYouTubePanel = () => {
    const showYt = activeProvider === 'youtube' && activePlaylist !== null && !pausedByUser
    if (ytPanelEl) {
      ytPanelEl.hidden = !showYt
      if (ytLabelEl && showYt) ytLabelEl.textContent = activePlaylist?.name ?? 'YouTube Music'
    }
    if (typeof document !== 'undefined') document.documentElement.classList.toggle('yt-mini', showYt)
  }

  const currentStationView = (): Station => {
    if (activeProvider === 'fm') return fmStations[current] ?? STATIONS[0]
    const pl = activePlaylist
    const p = providerMap[activeProvider]
    return {
      id: activeProvider,
      name: pl?.name ?? p.name,
      freq: '',
      mood: null,
      accent: pl?.accent ?? p.accent,
    }
  }

  const lastStationView = (): Station | null => {
    if (lastSource.provider === 'fm') {
      const idx = findStationIndex(lastSource.stationId, lastSource.stationIndex)
      return idx > 0 ? (fmStations[idx] ?? null) : null
    }
    if (isExternalProvider(lastSource.provider) && lastSource.playlist) {
      const pl = lastSource.playlist
      const p = providerMap[lastSource.provider]
      return { id: lastSource.provider, name: pl.name, freq: '', mood: null, accent: pl.accent ?? p.accent }
    }
    return null
  }

  const currentPositionSec = (): number => {
    if (activeProvider === 'fm' && current > 0) {
      const st = fmStations[current]
      if (st?.mood) {
        const live = voice.ai?.getTrackPosition(st.mood)
        if (live) return live.offsetSec
        return savedPositions.get(sourceKey('fm', st.id))?.offsetSec ?? 0
      }
      return 0
    }
    if (isExternalProvider(activeProvider) && activePlaylist) {
      const live = providerMap[activeProvider].getPosition?.()
      if (live && live.offsetSec > 0) return live.offsetSec
      return savedPositions.get(sourceKey(activeProvider, activePlaylist.id))?.offsetSec ?? 0
    }
    if (lastSource.provider === 'fm' && lastSource.stationId) {
      return savedPositions.get(sourceKey('fm', lastSource.stationId))?.offsetSec ?? 0
    }
    if (isExternalProvider(lastSource.provider) && lastSource.playlist) {
      return savedPositions.get(sourceKey(lastSource.provider, lastSource.playlist.id))?.offsetSec ?? 0
    }
    return 0
  }

  const currentTrackView = (): TrackInfo | null => {
    if (activeProvider === 'fm') {
      if (current <= 0) return null
      const st = fmStations[current] ?? STATIONS[0]
      const curated = CURATED_PLAYLISTS.fm.find((c) => c.id === st.id)
      const aiTrack = voice.ai?.currentRadioTrack(st.id) ?? null
      if (aiTrack?.title) {
        return {
          id: aiTrack.id,
          title: aiTrack.title,
          artist: `${st.name}${st.freq ? ` · ${st.freq} FM` : ''}`,
        }
      }
      return {
        title: st.name,
        artist: st.subtitle ?? curated?.subtitle ?? `${st.freq} FM`,
      }
    }
    const snap = providerMap[activeProvider].snapshot()
    if (snap.track) return snap.track
    if (activePlaylist) return { title: activePlaylist.name, artist: activePlaylist.subtitle ?? providerMap[activeProvider].name }
    return null
  }

  const isSourceActive = (): boolean => {
    if (activeProvider === 'fm') return current > 0 && !pausedByUser
    return activePlaylist !== null && !pausedByUser
  }

  const getState = (): RadioState => ({
    cityNews,
    djCue: driving && isSourceActive() ? cityNews.at(-1) ?? null : null,
    station: currentStationView(),
    lastStation: lastStationView(),
    stations: fmStations,
    index: activeProvider === 'fm' ? current : -1,
    driving,
    active: isSourceActive(),
    playing: isSourceActive() && (activeProvider === 'fm' ? !pendingAutoStart : providerMap[activeProvider].snapshot().playing),
    provider: activeProvider,
    playlist: activeProvider === 'fm'
      ? (CURATED_PLAYLISTS.fm.find((c) => c.id === (fmStations[current]?.id ?? '')) ?? (current > 0 ? {
          id: fmStations[current].id,
          provider: 'fm',
          name: fmStations[current].name,
          subtitle: fmStations[current].subtitle,
          uri: `fm:${fmStations[current].id}`,
          accent: fmStations[current].accent,
          freq: fmStations[current].freq,
          mood: fmStations[current].mood,
          trackCount: fmStations[current].trackCount,
          curated: true,
        } : null))
      : activePlaylist,
    track: currentTrackView(),
    positionSec: currentPositionSec(),
    volume: baseVolume,
    ducking: 1 - musicGain,
    whooshes: whooshCount,
    lastWhoosh,
    providers: {
      youtube: providerMap.youtube.snapshot(),
      spotify: providerMap.spotify.snapshot(),
      apple: providerMap.apple.snapshot(),
    },
    enabled,
  })

  const notify = () => {
    syncYouTubePanel()
    const st = getState()
    for (const fn of stateListeners) fn(st)
  }

  const hideToast = () => {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
    if (toastHideTimer) { clearTimeout(toastHideTimer); toastHideTimer = null }
    if (!toastEl) return
    toastEl.classList.remove('show')
    toastEl.hidden = true
  }

  const showToast = (optsShow?: { station?: Station; provider?: ProviderId; track?: TrackInfo | null }) => {
    if (!toastEl || !toastNameEl || !toastFreqEl || !toastBarsEl) return
    if (toastTimer) clearTimeout(toastTimer)
    if (toastHideTimer) clearTimeout(toastHideTimer)
    const provider = optsShow?.provider ?? activeProvider
    const station = optsShow?.station ?? currentStationView()
    const track = optsShow?.track !== undefined ? optsShow.track : (provider === 'fm' ? null : currentTrackView())
    const isOff = provider === 'fm' && station.mood === null
    toastNameEl.textContent = station.name.toUpperCase()
    toastFreqEl.textContent = station.freq ? `${station.freq} FM` : ''
    toastFreqEl.hidden = !station.freq
    if (toastBadgeEl) {
      toastBadgeEl.textContent = provider === 'youtube' ? 'YOUTUBE' : provider === 'spotify' ? 'SPOTIFY' : provider === 'apple' ? 'APPLE' : 'FM'
      toastBadgeEl.dataset.provider = provider
      toastBadgeEl.hidden = isOff
    }
    if (toastTrackEl) {
      const line = track && !isOff && (track.title !== station.name || provider !== 'fm')
        ? `${track.title}${track.artist ? ` — ${track.artist}` : ''}`
        : ''
      toastTrackEl.textContent = line
      toastTrackEl.hidden = !line
    }
    if (toastArtEl) {
      const art = !isOff ? (track?.artwork ?? activePlaylist?.artwork) : undefined
      if (art) { toastArtEl.src = art; toastArtEl.hidden = false }
      else { toastArtEl.removeAttribute('src'); toastArtEl.hidden = true }
    }
    toastBarsEl.hidden = isOff || pausedByUser
    toastEl.style.setProperty('--radio-accent', station.accent)
    toastEl.classList.toggle('is-off', isOff)
    toastEl.classList.toggle('has-track', !!toastTrackEl && !toastTrackEl.hidden)
    toastEl.hidden = false
    // Trigger CSS opacity transition cleanly on next frame.
    void toastEl.offsetWidth
    toastEl.classList.add('show')
    toastTimer = setTimeout(() => {
      toastTimer = null
      if (!toastEl) return
      toastEl.classList.remove('show')
      toastHideTimer = setTimeout(() => {
        toastHideTimer = null
        if (toastEl && !toastEl.classList.contains('show')) toastEl.hidden = true
      }, 260)
    }, TOAST_MS)
  }

  const bindProvider = (id: ExternalProviderId, provider: MusicProvider) => {
    providerUnsubs.get(id)?.()
    providerMap[id] = provider
    if (id === 'youtube' && ytFrameEl && 'mountHost' in provider && typeof (provider as YouTubeProvider).mountHost === 'function') {
      (provider as YouTubeProvider).mountHost(ytFrameEl)
    }
    const unsub = provider.subscribe((snap) => {
      // Whenever an external streaming provider reports active playback, ensure procedural music is hushed.
      if (snap.playing && activeProvider === id) {
        suppressProcedural()
        syncAmbient(true)
        const tk = snap.track ? `${snap.track.id ?? ''}|${snap.track.title}|${snap.track.artist}` : ''
        if (isSourceActive() && tk && tk !== lastToastTrackKey) {
          lastToastTrackKey = tk
          showToast({ provider: id, track: snap.track })
        }
      }
      notify()
    })
    providerUnsubs.set(id, unsub)
  }

  bindProvider('youtube', providerMap.youtube)
  bindProvider('spotify', providerMap.spotify)
  bindProvider('apple', providerMap.apple)

  const ensureConductor = () => {
    if (typeof Worker === 'undefined') return null
    if (!radioConductor) {
      radioConductor = conductor(voice)
      radioConductor.steady = true
      // Start with an immediately full groove (bass + drums + keys/arp) so tuning feels alive right away.
      radioConductor.drive = 0.72
    }
    return radioConductor
  }

  const syncAmbient = (radioPlaying: boolean) => {
    const amb = opts.ambient
    if (!amb) return
    if (radioPlaying) {
      if (amb.on) { ambientWasOn = true; amb.on = false }
    } else if (ambientWasOn) {
      ambientWasOn = false
      amb.on = true
    }
  }

  const suppressProcedural = () => {
    if (radioConductor) {
      radioConductor.cut(null)
      radioConductor.on = false
    } else {
      voice.hush(BUS.music)
    }
  }

  const pauseAllExternal = (except?: ExternalProviderId) => {
    pendingExternalStart = false
    for (const id of ['youtube', 'spotify', 'apple'] as const) {
      if (id === except) continue
      const p = providerMap[id]
      if (activeProvider === id || p.snapshot().playing) void p.pause()
    }
  }

  const userMusicScale = () => {
    const v = voice.getVolume?.()
    return v ? (v.muted ? 0 : v.master * v.music) : 1
  }
  const applyVolumeNow = () => {
    const effective = Math.max(0, Math.min(1, baseVolume * musicGain))
    if (activeProvider === 'fm') {
      if (!isSourceActive()) {
        if (musicGainTouched && effective === 1) {
          voice.set(SET.music, 1)
          musicGainTouched = false
        }
        return
      }
      voice.set(SET.music, effective)
      musicGainTouched = effective !== 1
    } else {
      // An external stream is outside the audio graph: scale by the user's Master * Music (and Mute) plus the racing tier.
      const tier = voice.mixer?.gain[TIER.radio] ?? 1
      tierSent = tier
      providerMap[activeProvider].setVolume(effective * tier * userMusicScale())
    }
  }
  const unsubVoiceVol = voice.subscribeVolume?.(() => applyVolumeNow())

  const playTuneClick = (withStatic: boolean) => {
    if (!voice.running) return
    voice.play(RADIO_PATCHES.click, { bus: BUS.world, force: 0.78, gain: 0.65, pan: 0.08, room: 0.05 })
    if (withStatic) {
      voice.play(RADIO_PATCHES.static, { bus: BUS.world, force: 0.72, gain: 0.58, after: 0.012, room: 0.06 })
    }
  }

  /** The station came back by itself, not by the player's hand: a scene with its own score holds it silent (scene-music.ts). */
  let cameBack = false

  const applyStation = (idx: number, optsTune: { playSfx: boolean; showUi: boolean }) => {
    cameBack = false
    const clamped = ((idx % fmStations.length) + fmStations.length) % fmStations.length
    snapshotCurrentPosition()
    pauseAllExternal()
    activeProvider = 'fm'
    activePlaylist = null
    pausedByHide = false
    pausedByUser = false
    pendingAutoStart = false
    current = clamped
    lastToastTrackKey = ''
    const st = fmStations[clamped]
    if (clamped > 0) {
      lastSource = { provider: 'fm', stationId: st.id, stationIndex: clamped, playlist: null }
      explicitlyOff = false
      hadSavedPref = true
    } else {
      explicitlyOff = true
    }
    saveActiveCarMemory()
    persistPref()
    if (optsTune.playSfx) playTuneClick(!!st.mood)
    if (st.mood) {
      const saved = savedPositions.get(sourceKey('fm', st.id))
      if (saved) voice.ai?.setTrackPosition(st.id, saved.trackIndex ?? 0, saved.offsetSec)
      syncAmbient(true)
      const c = ensureConductor()
      if (c) {
        c.on = true
        c.steady = true
        c.drive = 0.72
        c.cut(st.mood, optsTune.playSfx ? 0.11 : 0.05, saved)
      }
      applyVolumeNow()
    } else {
      suppressProcedural()
      syncAmbient(false)
    }
    if (optsTune.showUi) showToast({ station: st, provider: 'fm', track: null })
    else if (clamped === 0) hideToast()
    notify()
    return st
  }

  const selectPlaylist = async (playlist: PlaylistItem, optsSel: { playSfx?: boolean; showUi?: boolean } = {}): Promise<boolean> => {
    cameBack = false
    pausedByHide = false
    pendingAutoStart = false
    const playSfx = optsSel.playSfx ?? true
    const showUi = optsSel.showUi ?? true

    if (playlist.provider === 'fm') {
      const idx = fmStations.findIndex((s) => s.id === playlist.id || s.mood === playlist.mood)
      const target = idx >= 0 ? idx : 1
      if (activeProvider === 'fm' && current === target && !pausedByUser && !pendingAutoStart) {
        if (showUi) showToast({ station: fmStations[target], provider: 'fm', track: null })
        notify()
        return true
      }
      applyStation(target, { playSfx, showUi })
      return true
    }

    const provider = providerMap[playlist.provider]
    if (qSoundOff || !enabled[playlist.provider]) return false

    snapshotCurrentPosition()
    if (playSfx) playTuneClick(false)
    // Suppress Voxelwright's procedural music bus & ambient music BEFORE starting external audio so they never clash.
    suppressProcedural()
    syncAmbient(true)
    pauseAllExternal(playlist.provider)

    activeProvider = playlist.provider
    activePlaylist = playlist
    current = 0
    pausedByHide = false
    pausedByUser = false
    explicitlyOff = false
    hadSavedPref = true
    lastSource = { provider: playlist.provider, stationId: undefined, stationIndex: lastSource.stationIndex, playlist }
    saveActiveCarMemory()
    persistPref()

    applyVolumeNow()
    notify()
    if (typeof document !== 'undefined' && document.hidden) {
      pausedByHide = true
      syncAmbient(false)
      notify()
      return false
    }
    const saved = savedPositions.get(sourceKey(playlist.provider, playlist.id))
    pendingExternalStart = true
    let ok = false
    try {
      ok = await provider.playPlaylist(playlist, saved)
    } finally {
      if (activePlaylist === playlist) pendingExternalStart = false
    }
    if (activeProvider !== playlist.provider || activePlaylist !== playlist || pausedByUser || pausedByHide) return false
    if (!ok) {
      // Failed to stream (e.g. disconnected or Dev Mode restriction): release ambient music if nothing plays.
      if (!provider.snapshot().playing) syncAmbient(false)
      notify()
      return false
    }
    const snap = provider.snapshot()
    lastToastTrackKey = snap.track ? `${snap.track.id ?? ''}|${snap.track.title}|${snap.track.artist}` : ''
    if (showUi) showToast({ provider: playlist.provider, track: snap.track })
    notify()
    return true
  }

  const setDriving = (on: boolean, car?: { carId?: number; ambient?: boolean }) => {
    const nextCarId = on && car?.carId !== undefined ? car.carId : null
    if (on === driving && (!on || nextCarId === activeCarId || nextCarId === null)) return
    if (driving && !on) {
      saveActiveCarMemory()
      activeCarId = null
    } else if (driving && on && nextCarId !== activeCarId) {
      saveActiveCarMemory()
      activeCarId = nextCarId
    } else if (on) {
      activeCarId = nextCarId
    }
    driving = on
    wasSolidL = false
    wasSolidR = false
    whooshCoolL = 0
    whooshCoolR = 0
    nearCarCool.clear()
    if (!on) {
      hornHeld = false
      // Cancel an unstarted car-entry auto-start if radio wasn't actually playing yet.
      if (pendingAutoStart && current === 0 && !activePlaylist) {
        pendingAutoStart = false
        autoStartDelay = 0
      }
      // Keep playing seamlessly on foot! Snapshot current playback moment so reloads resume here too.
      snapshotCurrentPosition()
      persistPref()
      notify()
      return
    }
    // Entering an NPC (ambient) car: play a random station on first entry, or the last station used in that car on re-entry.
    if (car?.ambient && car.carId !== undefined && !qSoundOff && qRadio !== '0') {
      let remembered = carMemories.get(car.carId)
      if (!remembered) {
        const candidates = fmStations.slice(1)
        if (candidates.length > 0) {
          const picked = candidates[Math.floor(Math.random() * candidates.length)]
          const pickedIdx = fmStations.indexOf(picked)
          remembered = { kind: 'fm', stationId: picked.id, stationIndex: pickedIdx }
          carMemories.set(car.carId, remembered)
        }
      }
      if (remembered?.kind === 'off') {
        pendingAutoStart = false
        autoStartDelay = 0
        if (isSourceActive()) applyStation(0, { playSfx: false, showUi: false })
        else notify()
        return
      }
      if (remembered?.kind === 'fm') {
        const idx = findStationIndex(remembered.stationId, remembered.stationIndex)
        if (activeProvider === 'fm' && current === idx && !pausedByUser && !pendingAutoStart) {
          notify()
          return
        }
        if (isSourceActive()) {
          snapshotCurrentPosition()
          suppressProcedural()
          pauseAllExternal()
          activeProvider = 'fm'
          activePlaylist = null
          current = 0
        }
        lastSource = { provider: 'fm', stationId: remembered.stationId, stationIndex: idx, playlist: null }
        pausedByHide = false
        pausedByUser = false
        explicitlyOff = false
        hadSavedPref = true
        pendingAutoStart = true
        autoStartDelay = 0.42
        notify()
        return
      }
      if (remembered?.kind === 'external' && isExternalProvider(remembered.playlist.provider)) {
        const pl = remembered.playlist
        const extProvider = pl.provider
        if (!isExternalProvider(extProvider)) return
        if (activeProvider === extProvider && activePlaylist?.id === pl.id && !pausedByUser && !pendingAutoStart) {
          notify()
          return
        }
        if (isSourceActive()) {
          snapshotCurrentPosition()
          suppressProcedural()
          pauseAllExternal()
          activeProvider = 'fm'
          activePlaylist = null
          current = 0
        }
        const snap = providerMap[extProvider].snapshot()
        if (snap.status === 'ready' || snap.status === 'connected') {
          lastSource = { provider: pl.provider, stationId: undefined, stationIndex: lastSource.stationIndex, playlist: pl }
        } else {
          lastSource = { provider: 'fm', stationId: 'baydrive', stationIndex: 1, playlist: null }
        }
        pausedByHide = false
        pausedByUser = false
        explicitlyOff = false
        hadSavedPref = true
        pendingAutoStart = true
        autoStartDelay = 0.42
        notify()
        return
      }
    }
    // Entering car: if already playing on foot, continue seamlessly with zero interruption!
    if (isSourceActive() && !pendingAutoStart) {
      notify()
      return
    }
    // Otherwise, if not paused or explicitly turned off, auto-start the last used station from where it stopped
    // (slight delay lets door thump & ignition breathe first).
    if (!pausedByUser && !explicitlyOff) {
      if (lastSource.provider === 'fm' && lastSource.stationIndex > 0) {
        pendingAutoStart = true
        autoStartDelay = 0.42
      } else if (isExternalProvider(lastSource.provider) && lastSource.playlist) {
        const snap = providerMap[lastSource.provider].snapshot()
        if ((snap.status === 'ready' || snap.status === 'connected') && !qSoundOff) {
          pendingAutoStart = true
          autoStartDelay = 0.42
        } else if (!isWebdriver && !qSoundOff) {
          // Seamless offline fallback to Bay Drive FM if streaming account is disconnected on car entry.
          lastSource = { provider: 'fm', stationId: 'baydrive', stationIndex: 1, playlist: null }
          pendingAutoStart = true
          autoStartDelay = 0.42
        }
      }
    }
    notify()
  }

  const playing = (): { station: string; track: number; sec: number } | null => {
    if (activeProvider !== 'fm') return null
    const st = fmStations[current]
    if (!st?.mood || pausedByUser) return { station: 'off', track: 0, sec: 0 }
    const live = voice.ai?.getTrackPosition(st.mood)
    return { station: st.id, track: live?.trackIndex ?? 0, sec: live?.offsetSec ?? 0 }
  }
  /** What this player had chosen before they followed someone else's set. */
  let own: { last: typeof lastSource; off: boolean; on: boolean } | null = null
  const follow = (set: { station: string; track: number; sec: number } | null) => {
    if (!set) {
      if (!own) return
      const { last, off, on } = own
      own = null
      const mine = on && last.provider === 'fm' ? findStationIndex(last.stationId, last.stationIndex) : 0
      if (mine !== current || activeProvider !== 'fm') applyStation(mine, { playSfx: false, showUi: false })
      lastSource = last; explicitlyOff = off
      persistPref()
      return
    }
    const idx = set.station === 'off' ? 0 : fmStations.findIndex((s) => s.id === set.station)
    if (idx < 0) return
    own ??= { last: { ...lastSource }, off: explicitlyOff, on: isSourceActive() }
    if (idx) savedPositions.set(sourceKey('fm', fmStations[idx].id), { trackIndex: set.track, offsetSec: Math.max(0, set.sec) })
    // (Put on the station it is on already, a set goes by where it was: off first, and it goes by where theirs is.)
    if (idx && idx === current) { suppressProcedural(); current = 0 }
    applyStation(idx, { playSfx: false, showUi: idx > 0 })
  }

  const cycle = (step: 1 | -1 = 1): Station => {
    pendingAutoStart = false
    // If streaming on an external provider, N cycles through that provider's playlists before turning Radio Off.
    if (activeProvider !== 'fm' && activePlaylist) {
      const snap = providerMap[activeProvider].snapshot()
      const list = [...CURATED_PLAYLISTS[activeProvider], ...snap.playlists]
      const pos = list.findIndex((p) => p.id === activePlaylist?.id)
      const nextPos = pos + step
      if (nextPos >= 0 && nextPos < list.length) {
        void selectPlaylist(list[nextPos], { playSfx: true, showUi: true })
        return currentStationView()
      }
      // Wrapped past end of provider playlists -> turn Radio Off cleanly.
      return applyStation(0, { playSfx: true, showUi: true })
    }
    // FM cycle order: Off -> built-in & custom stations -> Off
    return applyStation(current + step, { playSfx: true, showUi: true })
  }

  const tune = (target: Station['id'] | number, silent = false): Station => {
    pendingAutoStart = false
    const idx = typeof target === 'number' ? target : fmStations.findIndex((s) => s.id === target)
    if (idx < 0) return currentStationView()
    return applyStation(idx, { playSfx: !silent, showUi: !silent })
  }

  const togglePlay = async (): Promise<void> => {
    cameBack = false
    if (pendingAutoStart) {
      pendingAutoStart = false
      if (lastSource.provider === 'fm') {
        const target = findStationIndex(lastSource.stationId, lastSource.stationIndex)
        applyStation(target > 0 ? target : 1, { playSfx: true, showUi: true })
        return
      }
      if (isExternalProvider(lastSource.provider) && lastSource.playlist) {
        await selectPlaylist(lastSource.playlist, { playSfx: true, showUi: true })
        return
      }
    }
    if (activeProvider === 'fm') {
      if (current === 0) {
        // Resume the last used station (FM or streaming) from the exact moment where playback stopped.
        if (isExternalProvider(lastSource.provider) && lastSource.playlist && enabled[lastSource.provider] && !qSoundOff) {
          await selectPlaylist(lastSource.playlist, { playSfx: true, showUi: true })
          return
        }
        const target = findStationIndex(lastSource.stationId, lastSource.stationIndex)
        applyStation(target > 0 ? target : 1, { playSfx: true, showUi: true })
        return
      }
      pausedByUser = !pausedByUser
      if (pausedByUser) {
        snapshotCurrentPosition()
        suppressProcedural()
        syncAmbient(false)
        saveActiveCarMemory()
        persistPref()
      } else {
        explicitlyOff = false
        const st = fmStations[current]
        if (st?.mood) {
          const saved = savedPositions.get(sourceKey('fm', st.id))
          if (saved) voice.ai?.setTrackPosition(st.id, saved.trackIndex ?? 0, saved.offsetSec)
          syncAmbient(true)
          const c = ensureConductor()
          if (c) { c.on = true; c.steady = true; c.drive = 0.72; c.cut(st.mood, 0.05, saved) }
          applyVolumeNow()
        }
        saveActiveCarMemory()
        persistPref()
      }
      notify()
      return
    }
    const provider = providerMap[activeProvider]
    if (pausedByUser) {
      pausedByHide = false
      pausedByUser = false
      explicitlyOff = false
      suppressProcedural()
      syncAmbient(true)
      applyVolumeNow()
      if (activePlaylist && provider.snapshot().activePlaylistId !== activePlaylist.id) {
        await resumeExternalProvider(provider)
      } else {
        await provider.resume()
      }
      saveActiveCarMemory()
      persistPref()
    } else {
      snapshotCurrentPosition()
      pausedByHide = false
      pausedByUser = true
      await provider.pause()
      snapshotCurrentPosition()
      syncAmbient(false)
      saveActiveCarMemory()
      persistPref()
    }
    notify()
  }

  const nextTrack = async (): Promise<boolean> => {
    cameBack = false
    if (activeProvider === 'fm') {
      const st = fmStations[current]
      if (st?.mood && voice.ai?.stepStationTrack(st.mood, 1)) {
        snapshotCurrentPosition()
        persistPref()
        showToast({ station: st, provider: 'fm', track: currentTrackView() })
        notify()
        return true
      }
      cycle(1)
      return true
    }
    const ok = await providerMap[activeProvider].nextTrack()
    if (ok) {
      snapshotCurrentPosition()
      persistPref()
      showToast({ provider: activeProvider, track: providerMap[activeProvider].snapshot().track })
    }
    notify()
    return ok
  }

  const prevTrack = async (): Promise<boolean> => {
    cameBack = false
    if (activeProvider === 'fm') {
      const st = fmStations[current]
      if (st?.mood && voice.ai?.stepStationTrack(st.mood, -1)) {
        snapshotCurrentPosition()
        persistPref()
        showToast({ station: st, provider: 'fm', track: currentTrackView() })
        notify()
        return true
      }
      cycle(-1)
      return true
    }
    const ok = await providerMap[activeProvider].prevTrack()
    if (ok) {
      snapshotCurrentPosition()
      persistPref()
      showToast({ provider: activeProvider, track: providerMap[activeProvider].snapshot().track })
    }
    notify()
    return ok
  }

  const setVolume = (v: number) => {
    baseVolume = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1
    applyVolumeNow()
    persistPref()
    notify()
  }

  const duck = (strength: number, holdSec = 0.25) => {
    if (!isSourceActive()) return
    const amt = Math.min(0.7, Math.max(0.15, strength * 0.65))
    impactDuck = Math.max(impactDuck, amt)
    impactHold = Math.max(impactHold, holdSec)
  }

  const setHorn = (on: boolean) => {
    hornHeld = on
  }

  const whoosh = (side: number, kmh: number, closeness = 0.85): boolean => {
    const s = Math.max(-1, Math.min(1, Number.isFinite(side) ? side : 0))
    if (s < 0 && whooshCoolL > 0) return false
    if (s > 0 && whooshCoolR > 0) return false
    if (!playDopplerWhoosh(voice, s, kmh, closeness)) return false
    if (s < 0) whooshCoolL = 0.36
    else if (s > 0) whooshCoolR = 0.36
    else { whooshCoolL = 0.28; whooshCoolR = 0.28 }
    whooshCount++
    lastWhoosh = { side: s, kmh, at: performance.now() }
    return true
  }

  // Listen for `voxelwright:nearmiss` events from traffic/stunt lanes or scripts.
  const onNearMiss = (e: Event) => {
    if (!driving) return
    const d = (e as CustomEvent<NearMissDetail | null>).detail ?? {}
    const kmh = typeof d.kmh === 'number' && Number.isFinite(d.kmh)
      ? d.kmh
      : typeof d.speedKmh === 'number' && Number.isFinite(d.speedKmh)
        ? d.speedKmh
        : typeof d.speed === 'number' && Number.isFinite(d.speed)
          ? d.speed
          : lastSpeedKmh
    let side = typeof d.side === 'number' && Number.isFinite(d.side)
      ? d.side
      : typeof d.pan === 'number' && Number.isFinite(d.pan)
        ? d.pan
        : 0
    if (!side && Array.isArray(d.at) && d.at.length === 3) {
      side = voice.hear(d.at).pan
    }
    const closeness = typeof d.closeness === 'number'
      ? d.closeness
      : typeof d.clearance === 'number'
        ? Math.max(0.3, Math.min(1, 1 - d.clearance / 4.5))
        : typeof d.distance === 'number'
          ? Math.max(0.25, Math.min(1, 1 - d.distance / 12))
          : 0.9
    whoosh(side, kmh, closeness)
  }
  const saveOnLeave = () => {
    if (!isSourceActive() && !pausedByUser) return
    snapshotCurrentPosition()
    persistPref()
  }
  const resumeExternalProvider = async (provider: MusicProvider): Promise<void> => {
    if (activePlaylist && provider.snapshot().activePlaylistId !== activePlaylist.id) {
      const saved = savedPositions.get(sourceKey(activeProvider, activePlaylist.id))
      await provider.playPlaylist(activePlaylist, saved)
    } else {
      await provider.resume()
    }
  }

  const onBackground = () => {
    saveOnLeave()
    if (activeProvider !== 'fm') {
      const p = providerMap[activeProvider]
      if ((p.snapshot().playing || pendingExternalStart) && !pausedByUser) {
        pausedByHide = true
        void p.pause()
      }
    }
  }
  const onForeground = () => {
    if (!pausedByHide) return
    pausedByHide = false
    if (activeProvider !== 'fm' && !pausedByUser && !qSoundOff) {
      applyVolumeNow()
      void resumeExternalProvider(providerMap[activeProvider])
    }
  }
  const onVisChange = () => {
    if (typeof document === 'undefined') return
    if (document.hidden) onBackground()
    else onForeground()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('voxelwright:nearmiss', onNearMiss)
    window.addEventListener('pagehide', onBackground)
    window.addEventListener('pageshow', onForeground)
    window.addEventListener('beforeunload', saveOnLeave)
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisChange)

  const frame = (
    at: readonly [number, number, number],
    yaw: number,
    dt: number,
    speedKmh: number,
    kind?: (x: number, y: number, z: number) => number,
    nearby?: readonly (readonly [number, number, number])[],
  ) => {
    lastSpeedKmh = speedKmh
    if (whooshCoolL > 0) whooshCoolL = Math.max(0, whooshCoolL - dt)
    if (whooshCoolR > 0) whooshCoolR = Math.max(0, whooshCoolR - dt)

    // Resume remembered station from its saved playback moment once audio unlocks (or shortly after hopping into a car).
    if (pendingAutoStart && !sceneMusic.scored && (voice.running || lastSource.provider !== 'fm')) {
      autoStartDelay -= dt
      if (autoStartDelay <= 0) {
        pendingAutoStart = false
        if (lastSource.provider === 'fm') {
          const target = findStationIndex(lastSource.stationId, lastSource.stationIndex)
          if (target > 0) applyStation(target, { playSfx: driving, showUi: true })
        } else if (isExternalProvider(lastSource.provider) && lastSource.playlist) {
          void selectPlaylist(lastSource.playlist, { playSfx: driving, showUi: true })
        }
        cameBack = true
      }
    }

    // Tick radio conductor if tuned to an active procedural FM station.
    if (activeProvider === 'fm' && current > 0 && !pausedByUser && radioConductor) {
      radioConductor.tick()
    }

    // Periodically persist exact playback position so reloads/crashes resume from the moment stopped.
    const active = isSourceActive()
    if (active && !pendingAutoStart) {
      posSaveAcc += dt
      if (posSaveAcc >= POSITION_SAVE_SEC) {
        posSaveAcc = 0
        snapshotCurrentPosition()
        persistPref()
      }
    } else {
      posSaveAcc = 0
    }

    // Smooth radio ducking on horn & loud impacts — applied identically to procedural FM and external streaming!
    if (impactHold > 0) impactHold = Math.max(0, impactHold - dt)
    else if (impactDuck > 0) impactDuck = Math.max(0, impactDuck - dt * 1.45)
    sceneMusic.picked = sceneMusic.scored && active && !cameBack && !pendingAutoStart
    const targetGain = !active ? 1 : sceneMusic.scored && cameBack ? 0
      : Math.max(0.32, 1 - Math.max(hornHeld ? 0.6 : 0, sceneMusic.talking ? 0.6 : 0, impactDuck))
    if (active && activeProvider !== 'fm' && Math.abs((voice.mixer?.gain[TIER.radio] ?? 1) - tierSent) > 0.01) applyVolumeNow()
    if (Math.abs(targetGain - musicGain) > 0.004) {
      const rate = targetGain < musicGain ? 14 : 3.5
      musicGain += (targetGain - musicGain) * Math.min(1, dt * rate)
      if (Math.abs(1 - musicGain) < 0.005 && targetGain === 1) musicGain = 1
      applyVolumeNow()
    } else if (musicGainTouched && targetGain === 1 && musicGain !== 1) {
      musicGain = 1
      applyVolumeNow()
    }

    // High-speed Doppler pass-by detector (driving only) for close buildings, poles, trees, and other cars at 70+ km/h.
    if (!driving || speedKmh < MIN_WHOOSH_KMH || !voice.running) {
      wasSolidL = false
      wasSolidR = false
      return
    }
    scanAcc += dt
    if (scanAcc < 0.055) return
    scanAcc = 0

    const rx = Math.cos(yaw), rz = Math.sin(yaw)
    const fx = Math.sin(yaw), fz = -Math.cos(yaw)
    const baseY = Math.round(at[1] + 6)

    // 1) Nearby world geometry (buildings, bridge pillars, lamp posts, parked cars) on left & right.
    if (kind) {
      let solidL = false, closeL = 0
      let solidR = false, closeR = 0
      for (const lateral of WHOOSH_LATERALS) {
        const lx = Math.round(at[0] - rx * lateral + fx * 10)
        const lz = Math.round(at[2] - rz * lateral + fz * 10)
        if ((kind(lx, baseY, lz) & 15) > 0 || (kind(lx, baseY + 12, lz) & 15) > 0) {
          solidL = true
          closeL = Math.max(closeL, lateral < 34 ? 1 : 0.65)
        }
        const rxp = Math.round(at[0] + rx * lateral + fx * 10)
        const rzp = Math.round(at[2] + rz * lateral + fz * 10)
        if ((kind(rxp, baseY, rzp) & 15) > 0 || (kind(rxp, baseY + 12, rzp) & 15) > 0) {
          solidR = true
          closeR = Math.max(closeR, lateral < 34 ? 1 : 0.65)
        }
      }
      if (solidL && !wasSolidL && whooshCoolL <= 0) whoosh(-0.88, speedKmh, closeL)
      if (solidR && !wasSolidR && whooshCoolR <= 0) whoosh(0.88, speedKmh, closeR)
      wasSolidL = solidL
      wasSolidR = solidR
    }

    // 2) Fast-passing other living vehicles within 7 m laterally.
    if (nearby && nearby.length) {
      const now = performance.now()
      for (let i = 0; i < nearby.length; i++) {
        const p = nearby[i]
        const dx = (p[0] - at[0]) / M, dy = (p[1] - at[1]) / M, dz = (p[2] - at[2]) / M
        if (Math.abs(dy) > 4.5) continue
        const ahead = dx * fx + dz * fz
        const side = dx * rx + dz * rz
        const absSide = Math.abs(side)
        if (absSide > 1.4 && absSide < 7.5 && Math.abs(ahead) < 5.5) {
          const until = nearCarCool.get(i) ?? 0
          if (now >= until) {
            nearCarCool.set(i, now + 900)
            whoosh(side < 0 ? -0.92 : 0.92, speedKmh, Math.max(0.4, 1 - absSide / 8.5))
          }
        }
      }
    }
  }

  const attachHud = (hud: Hud) => {
    if (toastEl) return
    const el = hud.panel('radio-toast')
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    el.hidden = true
    el.innerHTML =
      '<img class="rt-art" alt="" hidden>' +
      '<span class="rt-note" aria-hidden="true">&#9835;</span>' +
      '<span class="rt-copy">' +
        '<span class="rt-top">' +
          '<span class="rt-badge" hidden></span>' +
          '<span class="rt-name"></span>' +
          '<span class="rt-freq"></span>' +
        '</span>' +
        '<span class="rt-track" hidden></span>' +
      '</span>' +
      '<span class="rt-bars" aria-hidden="true"><i></i><i></i><i></i></span>'
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation()
    })
    el.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (openPickerFn) openPickerFn()
      else cycle(1)
    })
    toastEl = el
    toastArtEl = el.querySelector<HTMLImageElement>('.rt-art')
    toastBadgeEl = el.querySelector<HTMLElement>('.rt-badge')
    toastNameEl = el.querySelector<HTMLElement>('.rt-name')
    toastFreqEl = el.querySelector<HTMLElement>('.rt-freq')
    toastTrackEl = el.querySelector<HTMLElement>('.rt-track')
    toastBarsEl = el.querySelector<HTMLElement>('.rt-bars')

    // Visible YouTube Music mini-player (>=200x200 px per YouTube ToS), strictly hidden when idle or on FM.
    const yt = hud.panel('radio-yt')
    yt.hidden = true
    yt.setAttribute('aria-label', 'YouTube Music player')
    yt.innerHTML =
      '<div class="ryt-bar">' +
        '<span class="ryt-lbl" title="Open Radio">YouTube Music</span>' +
        '<button class="ryt-stop" type="button" aria-label="Stop YouTube Music">&times;</button>' +
      '</div>' +
      '<div class="ryt-frame"></div>'
    ytPanelEl = yt
    ytLabelEl = yt.querySelector<HTMLElement>('.ryt-lbl')
    ytFrameEl = yt.querySelector<HTMLElement>('.ryt-frame')
    ytLabelEl?.addEventListener('click', () => openPickerFn?.())
    yt.querySelector<HTMLButtonElement>('.ryt-stop')?.addEventListener('click', () => {
      applyStation(0, { playSfx: true, showUi: true })
    })
    if (ytFrameEl && 'mountHost' in providerMap.youtube && typeof (providerMap.youtube as YouTubeProvider).mountHost === 'function') {
      (providerMap.youtube as YouTubeProvider).mountHost(ytFrameEl)
    }
    syncYouTubePanel()
  }

  const dispose = () => {
    saveOnLeave()
    unsubVoiceVol?.()
    hideToast()
    if (ytPanelEl) ytPanelEl.hidden = true
    if (typeof document !== 'undefined') {
      document.documentElement.classList.remove('yt-mini')
      document.removeEventListener('visibilitychange', onVisChange)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('voxelwright:nearmiss', onNearMiss)
      window.removeEventListener('pagehide', onBackground)
      window.removeEventListener('pageshow', onForeground)
      window.removeEventListener('beforeunload', saveOnLeave)
    }
    suppressProcedural()
    for (const unsub of providerUnsubs.values()) unsub()
    providerUnsubs.clear()
    providerMap.youtube.dispose()
    providerMap.spotify.dispose()
    providerMap.apple.dispose()
    stateListeners.clear()
  }

  return {
    receiveBulletin(item) {
      if (cityNews.some(n => n.eventId === item.eventId && n.district === item.district && n.hops === item.hops)) return
      cityNews = Object.freeze([...cityNews.slice(-15), Object.freeze({ ...item })])
      notify()
    },
    get state(): RadioState { return getState() },
    cycle,
    playing,
    follow,
    tune,
    selectPlaylist,
    togglePlay,
    nextTrack,
    prevTrack,
    setVolume,
    setDriving,
    duck,
    setHorn,
    whoosh,
    frame,
    attachHud,
    onOpenPicker(fn) { openPickerFn = fn },
    openPicker(tab) { openPickerFn?.(tab) },
    registerProvider(provider) {
      if (isExternalProvider(provider.id)) {
        bindProvider(provider.id, provider)
        notify()
      }
    },
    getProvider(id) { return providerMap[id] },
    subscribe(fn) { stateListeners.add(fn); return () => { stateListeners.delete(fn) } },
    dispose,
  }
}

// Google AI (Lyria 3 / Flow Music) audio playback layer for Voxelwright's Web Audio engine.
//
// Loads `ai/manifest.json` lazily without ever blocking rendering. When generated MP3 assets are present
// (and `?audio=synth` is not set), replaces procedural place music, car radio FM stations, ambient/vehicle
// loop beds, and built-in world/combat/vehicle/UI SFX while preserving:
//   - exact spatialization (distance attenuation, stereo pan, distance low-pass, speed-of-sound delay)
//   - underwater & car cabin muffle (SET.muffle, SET.cover), Cleave/Time world hush & ear muffle
//   - music bus volume & world-to-music ducking
//   - strict -1 dBFS master ceiling (CEILING = 0.89) on the combined output (`voice.out`)
//   - automatic fallback to AudioWorklet synthesis (`dsp.ts`) for playable instruments, custom realm-rule
//     patches (`plugins/sound`, `kept/`), custom realm-rule musical modes, and any ungenerated cue.

import { BUDGET, DEVICE } from '../bay.ts'
import { BUS, CEILING, SET } from './dsp.ts'
import type { Patch } from './patch.ts'
import { createLiveEngine, LIVE_ENGINES, liveEngineFor, type EngineEvent } from './live-engine.ts'

export const CORE_WARMUP_CONCURRENCY = 2
export const PHONE_WARMUP_BATCH_DELAY_MS = 16

/**
 * Processes `items` through a bounded-concurrency queue (`max` concurrent workers) with an optional
 * inter-batch delay so audio unlock / warmup never dumps dozens of concurrent `fetch` + `decodeAudioData` jobs.
 */
export async function runLimitedQueue<T>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<unknown>,
  batchDelayMs = 0,
  shouldStop?: () => boolean,
): Promise<void> {
  if (!items.length) return
  const limit = Math.max(1, Math.floor(concurrency))
  let idx = 0
  let finished = 0
  const worker = async () => {
    while (idx < items.length && !shouldStop?.()) {
      const item = items[idx++]
      try { await run(item) } catch { /* handled by caller */ }
      finished++
      if (batchDelayMs > 0 && idx < items.length && !shouldStop?.() && finished % limit === 0) {
        await new Promise<void>((r) => setTimeout(r, batchDelayMs))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
}

export interface AiRadioTrack {
  id: string
  title?: string
  artist?: string
  file: string
  duration: number
  bpm?: number
  loop?: boolean
  source?: string
  sha256?: string
}

export interface AiRadioStation {
  id: string
  name: string
  freq: string
  accent: string
  subtitle?: string
  bpm?: number
  builtin?: boolean
  tracks: AiRadioTrack[]
}

export interface AiTrackEntry {
  file: string
  duration: number
  bpm?: number
  loop?: boolean
  source?: string
  sha256?: string
  tracks?: AiRadioTrack[]
}

export interface AiSfxEntry {
  files: string[]
  duration: number
  /** Seconds into the clip that repeat while the cue is held (`holdSfx`): only a sustained cue, such as a horn, has them. */
  loop?: [number, number]
  source?: string
}

export interface AiManifest {
  version: 1
  generatedAt?: string
  music: Record<string, AiTrackEntry>
  radio: Record<string, AiTrackEntry>
  stations?: AiRadioStation[]
  beds: Record<string, AiTrackEntry>
  sfx: Record<string, AiSfxEntry>
  /** Encoded recordings packaged with the game. Clips are byte offsets and lengths within the bundle. */
  recordedBank?: { file: string; clips: Record<string, readonly [number, number]> }
}

export interface AiSfxPlay {
  gain: number
  pan: number
  lp: number
  when: number
  bus: number
  size: number
  force: number
  dur?: number
  /** Seconds at the end of it (`dur`, or its own end if that comes first) over which it dies away, evenly in dB. Left out: what `dur` cuts is let go in 0.04, straight down. */
  fade?: number
  pitch?: number
  basePitch?: number
}

export interface AiAudioStats {
  mode: 'ai' | 'synth'
  ready: boolean
  manifestUrl: string | null
  tracksAvailable: number
  bedsAvailable: number
  sfxAvailable: number
  decodedBuffers: number
  sfxPlayed: number
  activeTracks: string[]
  activeBeds: string[]
}

export interface AiAudio {
  /** Output node feeding the shared master ceiling stage in `sound.ts`. */
  readonly out: AudioNode
  /** Current mode: 'ai' (use Google AI assets when available) or 'synth' (force procedural AudioWorklet). */
  mode: 'ai' | 'synth'
  /** Resolves once the manifest check completes (never rejects). */
  readonly ready: Promise<boolean>
  /** Returns true when a manifest with at least one asset was loaded and mode === 'ai'. */
  readonly enabled: boolean
  /** Snapshot of loaded counts and playback telemetry for `/page/sound/lab.html` and checks. */
  readonly stats: AiAudioStats
  /** FM radio stations (built-in + custom) loaded from `manifest.json`, if present. */
  readonly stations: readonly AiRadioStation[]
  /** Returns true if a Google AI music or radio track exists for `mood` in the loaded manifest. */
  hasTrack(mood: string): boolean
  /** Returns true if a sampled loop bed exists and is ready to play in `ai` mode. */
  hasBed(name: BedName): boolean
  /** Returns metadata for a music or radio track, if present. */
  trackInfo(mood: string): AiTrackEntry | null
  /** Returns the currently playing or selected track metadata for a radio station mood, if multi-track. */
  currentRadioTrack(mood: string): AiRadioTrack | null
  /** Returns the current or last saved playback position (track index + seconds) for a radio station mood. */
  getTrackPosition(mood: string): { trackIndex: number; offsetSec: number } | null
  /** Seeds the saved playback position (track index + seconds) for a radio station mood before playback starts. */
  setTrackPosition(mood: string, trackIndex: number, offsetSec: number): void
  /** Steps to the next (+1) or previous (-1) track on a multi-track radio station. Returns false if station has <= 1 track. */
  stepStationTrack(mood: string, step?: 1 | -1): boolean
  /** Crossfades a named music channel ('ambient' | 'radio' | unique id) to `mood`, or stops it when null. */
  playTrack(channel: string, mood: string | null, opts?: { fadeSec?: number; pace?: number; drive?: number | null; delaySec?: number; trackIndex?: number; offsetSec?: number }): boolean
  /** Updates live playback pace/drive on a playing AI music channel without restarting it. */
  updateTrack(channel: string, opts: { pace?: number; drive?: number | null }): void
  /** Immediately hushes/stops all active AI music tracks (used by `voice.hush(BUS.music)`). */
  hushMusic(fadeSec?: number): void
  /** Fade the recorded environment beds towards the listener's current surroundings. */
  setAmbience(levels: Partial<Readonly<Record<AmbienceBed, number>>>): void
  ambienceGain(gain: number): void
  /** The player's jetpack: how hard it burns, how much of the boost is in use, and the speed over cruise's (0 to 1, the boost's is more). Null is out. */
  jet(flight: { readonly throttle: number; readonly boost: number; readonly speed: number } | null): void
  /** Whether a sample is ready. An available sample is prefetched when first needed. */
  hasSample(cue: string): boolean
  /** Whether the manifest has a sample for this exact cue, independent of decoding. */
  hasCue(cue: string): boolean
  /** Returns true if a Google AI SFX cue exists in the manifest AND its buffer is ready (starts lazy decode if not yet decoded). */
  playSfx(cue: string, opts: AiSfxPlay): boolean
  /** Starts a sustained cue looping on the world bus and returns what lets it go, or null when it has no loaded loop. */
  holdSfx(cue: string, opts: { gain: number; force: number }): (() => void) | null
  /** Updates a `SET.*` parameter. Returns true when `ai` owns that bed and `dsp.ts` should receive 0 for it. */
  set(which: number, value: number): boolean
  /** The racing mix's low-pass (Hz) for a lower tier: the radio's music bus, or the city's ambience beds (rain, wind, fire, surf, robotaxi hum). 20000 is open. The player's beds and every one-shot are left alone. */
  lowpass(tier: 'radio' | 'ambience', hz: number): void
  /** Preloads core SFX and beds in the background without blocking startup. */
  warmup(cues?: string[]): void
  /** The driven car by name (null when nobody drives): picks its simulated engine, which then replaces the shared engine beds. */
  engineCar(name: string | null): void
  /** A gear change or an exhaust pop, for the simulated engine to sound itself. False when it cannot, and the caller plays its own. */
  engineEvent(kind: EngineEvent): boolean
  /** The simulated engine chosen and whether it sounds yet. */
  readonly liveEngine: { id: string | null; live: boolean }
}

/** Non-mutating Patch -> AI SFX cue registry (keeps Patch objects strict-schema valid for patch.ts). */
const PATCH_CUES = new WeakMap<Patch, string>()

/** Associates a built-in Patch object with its Google AI SFX cue ID without mutating the Patch. */
export function tagCue(patch: Patch, cue: string): void {
  PATCH_CUES.set(patch, cue)
}

/** Registers every Patch in a record with `<prefix><key>` (or a custom mapper). */
export function tagCues(record: Record<string, Patch>, prefixOrMap: string | ((key: string) => string)): void {
  for (const [k, p] of Object.entries(record)) {
    const cue = typeof prefixOrMap === 'function' ? prefixOrMap(k) : `${prefixOrMap}${k}`
    PATCH_CUES.set(p, cue)
  }
}

/** Looks up the Google AI SFX cue ID for a Patch object, if registered. */
export function cueOf(patch: Patch): string | undefined {
  return PATCH_CUES.get(patch)
}

/** Builds a smooth soft-knee limiting WaveShaper curve that is strictly linear up to 0.85 and never exceeds CEILING (0.89). */
export function makeCeilingCurve(samples = 4097, ceiling = CEILING): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4))
  const knee = Math.max(0.5, ceiling - 0.04)
  const headroom = Math.max(0.005, ceiling - knee)
  const mid = (samples - 1) / 2
  for (let i = 0; i < samples; i++) {
    const x = (i - mid) / mid
    const ax = Math.abs(x)
    if (ax <= knee) {
      curve[i] = x
    } else {
      const y = knee + headroom * Math.tanh((ax - knee) / headroom)
      curve[i] = x < 0 ? -Math.min(ceiling, y) : Math.min(ceiling, y)
    }
  }
  curve[mid] = 0
  return curve
}

const AMBIENCE = ['amb_city', 'amb_city_night', 'amb_park', 'amb_night', 'amb_water', 'amb_crowd', 'amb_playground', 'amb_boat'] as const
type AmbienceBed = typeof AMBIENCE[number]
const ambienceBeds: ReadonlySet<string> = new Set(AMBIENCE)
const isAmbience = (name: BedName): name is AmbienceBed => ambienceBeds.has(name)

/** The jetpack's own (#2451), told all at once by `jet` and let go once it is quiet. */
const JET_BEDS = ['jet_burn', 'jet_whine', 'jet_wind'] as const
type JetBed = typeof JET_BEDS[number]
const jetBeds: ReadonlySet<string> = new Set(JET_BEDS)

type BedName =
  | 'rain'
  | 'wind'
  | 'fire'
  | 'surf'
  | 'under'
  | 'rumble'
  | 'engine'
  | 'engine_high'
  | 'turbo'
  | 'tire'
  | 'tire_gravel'
  | 'road'
  | 'ev_hum'
  | 'ev_motor'
  | 'waymo_avas'
  | 'police_wail'
  | 'police_yelp'
  | 'scooter_motor'
  | 'scooter_roll'
  | JetBed
  | AmbienceBed

const ALL_BEDS: readonly BedName[] = [
  'rain',
  'wind',
  'fire',
  'surf',
  'under',
  'rumble',
  'engine',
  'engine_high',
  'turbo',
  'tire',
  'tire_gravel',
  'road',
  'ev_hum',
  'ev_motor',
  'waymo_avas',
  'police_wail',
  'police_yelp',
  'scooter_motor',
  'scooter_roll',
  ...JET_BEDS,
  ...AMBIENCE,
]

const BED_SET_INDEX: Record<number, BedName> = {
  [SET.rain]: 'rain',
  [SET.wind]: 'wind',
  [SET.fire]: 'fire',
  [SET.surf]: 'surf',
  [SET.under]: 'under',
  [SET.rumble]: 'rumble',
  [SET.engineRpm]: 'engine',
  [SET.turboBoost]: 'turbo',
  [SET.tireSlip]: 'tire',
  [SET.roadRoll]: 'road',
  [SET.waymoAvas]: 'waymo_avas',
  [SET.policeSiren]: 'police_wail',
}

interface ActiveBed {
  source: AudioBufferSourceNode
  gain: GainNode
  panner: StereoPannerNode
  filter: BiquadFilterNode
  lastGain: number
  lastPan: number
  lastRate: number
  lastFreq: number
  release?: ReturnType<typeof setTimeout>
}

interface ActiveTrack {
  mood: string
  trackIndex: number
  source: AudioBufferSourceNode
  gain: GainNode
  filter: BiquadFilterNode
  baseBpm: number
  startedAt: number
  startOffset: number
  duration: number
  loop: boolean
  playbackRate: number
}

function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo
}

function resolveDefaultManifestUrl(): string {
  // Rewritten by sf/build.ts when bundled into assets/, and works directly under serve.ts.
  return new URL('./ai/manifest.json', import.meta.url).href
}

export interface AudioBufferLike {
  readonly length: number
  readonly numberOfChannels: number
}

export const audioBufferBytes = (buf: AudioBufferLike): number =>
  buf.length * Math.max(1, buf.numberOfChannels) * 4

/**
 * LRU decoded-PCM cache bounded by `capBytes` (#255).
 * Never evicts the entry being admitted (`protectKey`) or any buffer currently playing (`isInUse`);
 * evicts idle entries oldest-first and temporarily exceeds `capBytes` rather than dropping active audio.
 */
export function createAudioBufferCache<T extends AudioBufferLike>(
  capBytes: number,
  isInUse: (buf: T) => boolean,
) {
  const map = new Map<string, T>()
  let totalBytes = 0

  const evict = (protectKey?: string) => {
    if (totalBytes <= capBytes) return
    for (const [key, buf] of map) {
      if (totalBytes <= capBytes) break
      if (key === protectKey || isInUse(buf)) continue
      map.delete(key)
      totalBytes = Math.max(0, totalBytes - audioBufferBytes(buf))
    }
  }

  return {
    get cap() { return capBytes },
    get size() { return map.size },
    get bytes() { return totalBytes },
    has(key: string): boolean { return map.has(key) },
    get(key: string): T | undefined {
      const cached = map.get(key)
      if (cached) { map.delete(key); map.set(key, cached) }
      return cached
    },
    admit(key: string, buf: T) {
      const prev = map.get(key)
      if (prev) totalBytes = Math.max(0, totalBytes - audioBufferBytes(prev))
      map.delete(key)
      map.set(key, buf)
      totalBytes += audioBufferBytes(buf)
      evict(key)
    },
    evict,
    inUseBytes(): number {
      let used = 0
      for (const buf of map.values()) if (isInUse(buf)) used += audioBufferBytes(buf)
      return used
    },
  }
}

export function createAiAudio(
  context: AudioContext,
  opts: {
    vehicleInput?: AudioNode
    manifestUrl?: string
    initialMode?: 'ai' | 'synth'
    cacheCapBytes?: number
    sfxCacheCapBytes?: number
  } = {},
): AiAudio {
  const queryMode = (() => {
    try {
      const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('audio') : null
      if (q === 'synth' || q === '0') return 'synth' as const
      if (q === 'ai' || q === '1') return 'ai' as const
    } catch {
      // Ignore in non-browser contexts.
    }
    return null
  })()

  let mode: 'ai' | 'synth' = opts.initialMode ?? queryMode ?? 'ai'
  let manifest: AiManifest | null = null
  let manifestBaseUrl: string | null = null
  let manifestLoaded = false

  // Shared bus hierarchy mirroring dsp.ts:
  //   world -> earMuffle -> worldHush -> muffleA -> muffleB -> worldGain -> masterGain -> out
  //   music -> musicDuck -> musicGain -> musicMuffle -> masterGain -> out
  //   play  -> playGain -> masterGain -> out
  //   head  -> headGain -> masterGain -> out  (immune to worldHush / earMuffle / muffle)
  const out = context.createGain()
  out.gain.value = 1

  const masterGain = context.createGain()
  masterGain.gain.value = 1
  masterGain.connect(out)

  const worldInput = context.createGain()
  const worldEarMuffle = context.createBiquadFilter()
  worldEarMuffle.type = 'lowpass'
  worldEarMuffle.frequency.value = 20000
  worldEarMuffle.Q.value = 0.707

  const worldHushGain = context.createGain()
  worldHushGain.gain.value = 1

  // Two cascaded lowpass filters match dsp.ts's steep underwater attenuation (<2% energy above 3 kHz at 650 Hz).
  const worldMuffleA = context.createBiquadFilter()
  worldMuffleA.type = 'lowpass'
  worldMuffleA.frequency.value = 20000
  worldMuffleA.Q.value = 0.707
  const worldMuffleB = context.createBiquadFilter()
  worldMuffleB.type = 'lowpass'
  worldMuffleB.frequency.value = 20000
  worldMuffleB.Q.value = 0.707

  const worldBusGain = context.createGain()
  worldBusGain.gain.value = 1

  worldInput.connect(worldEarMuffle)
  worldEarMuffle.connect(worldHushGain)
  worldHushGain.connect(worldMuffleA)
  worldMuffleA.connect(worldMuffleB)
  worldMuffleB.connect(worldBusGain)
  worldBusGain.connect(masterGain)

  const musicInput = context.createGain()
  const musicDuckGain = context.createGain()
  musicDuckGain.gain.value = 1
  const musicBusGain = context.createGain()
  musicBusGain.gain.value = 0.95
  const musicMuffle = context.createBiquadFilter()
  musicMuffle.type = 'lowpass'
  musicMuffle.frequency.value = 20000
  musicMuffle.Q.value = 0.707

  // The racing mix's low-pass for the radio and the place's music: one filter at the head of the music bus.
  const musicTierLp = context.createBiquadFilter()
  musicTierLp.type = 'lowpass'
  musicTierLp.frequency.value = 20000
  musicTierLp.Q.value = 0.707
  musicInput.connect(musicTierLp)
  musicTierLp.connect(musicDuckGain)
  musicDuckGain.connect(musicBusGain)
  musicBusGain.connect(musicMuffle)
  musicMuffle.connect(masterGain)

  const playBusGain = context.createGain()
  playBusGain.gain.value = 1
  playBusGain.connect(masterGain)

  const headBusGain = context.createGain()
  headBusGain.gain.value = 1
  headBusGain.connect(masterGain)

  // Decoded buffer cache (LRU-bounded by BUDGET.audioCacheBytes so phones never pin hundreds of MB of PCM),
  // failed-asset memory & in-flight promises (dedupes fetches).
  const loading = new Map<string, Promise<AudioBuffer | null>>()
  const failed = new Set<string>()
  const lastVarIndex = new Map<string, number>()

  // Live beds & tracks.
  const activeBeds = new Map<BedName, ActiveBed>()
  const activeTracks = new Map<string, ActiveTrack>()
  const wantedTracks = new Map<string, { mood: string | null; trackIndex: number; offsetSec?: number; token: number; pace: number; drive: number | null; fadeSec: number }>()
  const stationTrackIndices = new Map<string, number>()
  const stationPositions = new Map<string, { trackIndex: number; offsetSec: number }>()
  let trackToken = 0
  let sfxPlayed = 0

  const isBufferInUse = (buf: AudioBuffer): boolean => {
    for (const b of activeBeds.values()) if (b.source.buffer === buf) return true
    for (const t of activeTracks.values()) if (t.source.buffer === buf) return true
    return false
  }
  // Dedicated bounded pool for short SFX one-shots outside the beds/music/radio cache (#255):
  // playing music, radio, or weather/vehicle beds above the stream cap can never squeeze or thrash SFX.
  const sfxFiles = new Set<string>()
  const sfxInUseUntil = new WeakMap<AudioBuffer, number>()
  /** Recordings being held (`holdSfx`), each by what lets it go. A one-shot of the same clip has its own deadline. */
  const holds = new Map<() => void, AudioBuffer>()
  const isSfxBufferInUse = (buf: AudioBuffer): boolean => {
    for (const held of holds.values()) if (held === buf) return true
    return (sfxInUseUntil.get(buf) ?? 0) > performance.now()
  }
  const cacheCapBytes = opts.cacheCapBytes ?? BUDGET.audioCacheBytes
  const sfxCacheCapBytes = opts.sfxCacheCapBytes ?? Math.min(32 << 20, Math.max(4 << 20, Math.floor(cacheCapBytes / 4)))
  const cache = createAudioBufferCache<AudioBuffer>(cacheCapBytes, isBufferInUse)
  const sfxCache = createAudioBufferCache<AudioBuffer>(sfxCacheCapBytes, isSfxBufferInUse)
  const poolFor = (relFile: string) => (sfxFiles.has(relFile) ? sfxCache : cache)
  const touchBuffer = (relFile: string): AudioBuffer | undefined => poolFor(relFile).get(relFile)
  const evictBuffers = (protectKey?: string) => {
    cache.evict(protectKey)
    sfxCache.evict(protectKey)
  }

  // Cached SET parameter values for smooth cross-parameter beds (cover, engine kind/load/boost, waymo AVAS, fire pan/lp, etc.).
  const setVals = new Float32Array(54)
  const setSeen = new Uint8Array(54)
  const setHandled = new Uint8Array(54)
  setVals[SET.muffle] = 20000
  setVals[SET.earMuffle] = 20000
  setVals[SET.fireLp] = 20000
  setVals[SET.world] = 1
  setVals[SET.music] = 0.95
  setVals[SET.play] = 1
  setVals[SET.head] = 1
  setVals[SET.master] = 1
  let lastEngineRpm = NaN, lastEngineLoad = NaN, lastEngineLevel = NaN
  const surroundings: Record<AmbienceBed, number> = {
    amb_city: 0, amb_city_night: 0, amb_park: 0, amb_night: 0, amb_water: 0, amb_crowd: 0, amb_playground: 0, amb_boat: 0,
  }
  let ambienceDuck = 1
  let jetOn = 0, jetThrottle = 0, jetBoost = 0, jetSpeed = 0
  let bedsDirty = false
  let bedsFlushQueued = false
  let recordedBytes: Promise<ArrayBuffer | null> | undefined
  let recordedRetryAt = 0
  const clipRetryAt = new Map<string, number>()

  const loadBuffer = (relFile: string): Promise<AudioBuffer | null> => {
    const base = manifestBaseUrl
    if (!base || failed.has(relFile)) return Promise.resolve(null)
    const retry = clipRetryAt.get(relFile)
    if (retry !== undefined && performance.now() < retry) return Promise.resolve(null)
    clipRetryAt.delete(relFile)
    const cached = touchBuffer(relFile)
    if (cached) return Promise.resolve(cached)
    const inflight = loading.get(relFile)
    if (inflight) return inflight

    const read = (file: string) => fetch(new URL(file, base).href)
      .then((res) => {
        if (res.status >= 500 || res.status === 408 || res.status === 429) throw new Error('Audio download failed temporarily')
        return res.ok ? res.arrayBuffer() : null
      })
    const bank = manifest?.recordedBank
    const clip = bank?.clips[relFile]
    if (clip && performance.now() < recordedRetryAt) return Promise.resolve(null)
    const encoded = bank && clip
      ? (recordedBytes ??= read(bank.file).catch(() => null).then((bytes) => {
        if (!bytes) {
          recordedBytes = undefined
          recordedRetryAt = performance.now() + 1000
        }
        return bytes
      })).then((bytes) => {
        const [offset, length] = clip
        return bytes && offset >= 0 && length > 0 && offset + length <= bytes.byteLength
          ? bytes.slice(offset, offset + length) : null
      })
      : read(relFile).catch(() => {
        clipRetryAt.set(relFile, performance.now() + 1000)
        return null
      })
    const p = encoded
      .then((ab) => (ab ? context.decodeAudioData(ab) : null))
      .then((decoded) => {
        if (decoded) {
          poolFor(relFile).admit(relFile, decoded)
        } else if (clip ? recordedBytes : !clipRetryAt.has(relFile)) failed.add(relFile)
        loading.delete(relFile)
        return decoded
      })
      .catch(() => {
        failed.add(relFile)
        loading.delete(relFile)
        return null
      })
    loading.set(relFile, p)
    return p
  }

  // The driven car's own engine, simulated in the audio thread (#2503); the car is told by name before or after the
  // manifest arrives. Until it runs, and where it cannot, the shared `engine` beds play.
  const liveEngine = createLiveEngine(context, opts.vehicleInput ?? worldInput, (why) => {
    console.warn('the live engine sound will not run here; playing the shared engine beds', why)
    scheduleRefreshBeds()
  })
  let engineCarName: string | null = null
  const chooseEngine = () => {
    const name = mode === 'ai' && manifest ? engineCarName : null
    liveEngine.choose(name === null ? null : LIVE_ENGINES[liveEngineFor(name)].id)
    lastEngineLevel = -1
    updateEngine()
  }
  /** Sets the engine against the other beds. */
  const ENGINE_LEVEL = 0.5
  const updateEngine = () => {
    const combustion = Math.round(clamp(setVals[SET.engineKind], 0, 2)) === 0
    const rpm = clamp(setVals[SET.engineRpm], 0, 1)
    const load = clamp(setVals[SET.engineLoad], 0, 1)
    const level = combustion && mode === 'ai' ? ENGINE_LEVEL : 0
    if (Math.abs(rpm - lastEngineRpm) <= 1e-4 && Math.abs(load - lastEngineLoad) <= 1e-4 && level === lastEngineLevel) return
    lastEngineRpm = rpm; lastEngineLoad = load; lastEngineLevel = level
    liveEngine.update(rpm, load, level)
  }

  const hasAnyAssets = (m: AiManifest | null): boolean =>
    !!m && (
      Object.keys(m.music).length > 0 ||
      Object.keys(m.radio).length > 0 ||
      Object.keys(m.beds).length > 0 ||
      Object.keys(m.sfx).length > 0
    )

  const CORE_WARMUP = [
    'world_step',
    'world_step_soft',
    'world_run',
    'world_grab',
    'world_scuff',
    'world_land',
    'world_landing_voice',
    'world_npc_laugh',
    'world_splash',
    'world_crack',
    'world_boom',
    'hit_brick',
    'hit_concrete',
    'break_brick',
    'radio_click',
    'radio_whoosh',
    'world_car_door',
    'world_car_start',
    'world_car_stop',
    'world_car_handbrake',
    'world_car_window',
    'world_car_seatbelt',
    'world_car_trunk',
    'world_car_wiper',
    'world_car_horn',
    'world_pass_tram',
    'world_pass_train',
    'world_pass_truck',
    'world_dog_bark',
    'world_alarm',
    'world_phone_ring',
    'world_ev_door',
    'world_ev_start',
    'world_ev_boost',
    'world_waymo_stuck_chime',
    'world_waymo_hazard_tick',
    'world_waymo_lidar_scan',
    'world_waymo_brake_sigh',
    'world_waymo_support_beep',
    'world_waymo_reverse',
    'world_waymo_yield',
    'world_scooter_unlock',
    'world_scooter_lock',
    'world_scooter_bell',
    'world_scooter_boost',
    'world_scooter_thump',
    'weapon_reload',
    'weapon_dryfire',
    'weapon_bolt',
    'weapon_boom',
    'headshot_dink',
    'impact_steel',
    'impact_concrete',
    'impact_brick',
    'impact_wood',
    'impact_glass',
    'impact_water',
    'impact_flesh',
    'npc_hit_male',
    'npc_hit_female',
    'npc_pain_male',
    'npc_pain_female',
    'police_shots_fired',
  ]
  const SFX_POOL_MAX = 24
  interface SfxVoiceSlot {
    filter: BiquadFilterNode
    panner: StereoPannerNode
    gain: GainNode
    active: boolean
    freeAt: number
    src: AudioBufferSourceNode | null
  }
  const sfxPools = new Map<AudioNode, SfxVoiceSlot[]>()
  const makeSfxSlot = (dest: AudioNode): SfxVoiceSlot => {
    const filter = context.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.value = 20000
    filter.Q.value = 0.707
    const panner = context.createStereoPanner()
    const gain = context.createGain()
    filter.connect(panner)
    panner.connect(gain)
    gain.connect(dest)
    return { filter, panner, gain, active: false, freeAt: 0, src: null }
  }
  const acquireSfxSlot = (dest: AudioNode, now: number): SfxVoiceSlot | null => {
    let pool = sfxPools.get(dest)
    if (!pool) { pool = []; sfxPools.set(dest, pool) }
    for (let i = 0; i < pool.length; i++) {
      const slot = pool[i]
      if (!slot.active || now >= slot.freeAt) {
        slot.active = true
        return slot
      }
    }
    if (pool.length < SFX_POOL_MAX) {
      const slot = makeSfxSlot(dest)
      slot.active = true
      pool.push(slot)
      return slot
    }
    return null
  }
  let sfxPoolWarmed = false
  const warmSfxPool = () => {
    if (sfxPoolWarmed || context.state !== 'running') return
    sfxPoolWarmed = true
    let pool = sfxPools.get(worldInput)
    if (!pool) { pool = []; sfxPools.set(worldInput, pool) }
    const target = Math.min(16, SFX_POOL_MAX)
    while (pool.length < target) pool.push(makeSfxSlot(worldInput))
  }

  let warmed = false
  const maybeWarmup = () => {
    if (warmed || !manifestLoaded || mode !== 'ai' || context.state !== 'running') return
    warmed = true
    warmup(CORE_WARMUP)
    if (typeof setTimeout === 'function') setTimeout(warmSfxPool, 0)
  }
  context.addEventListener('statechange', maybeWarmup)

  const manifestUrl = opts.manifestUrl ?? resolveDefaultManifestUrl()
  const ready: Promise<boolean> = fetch(manifestUrl, { cache: 'no-cache' })
    .then((res) => (res.ok ? res.json() : null))
    .then((json: AiManifest | null) => {
      if (json && json.version === 1) {
        manifest = {
          version: 1,
          generatedAt: json.generatedAt,
          music: json.music ?? {},
          radio: json.radio ?? {},
          stations: Array.isArray(json.stations) ? json.stations : undefined,
          beds: json.beds ?? {},
          sfx: json.sfx ?? {},
          recordedBank: json.recordedBank,
        }
        manifestBaseUrl = manifestUrl
        sfxFiles.clear()
        for (const entry of Object.values(manifest.sfx)) {
          for (const f of entry.files) sfxFiles.add(f)
        }
        manifestLoaded = hasAnyAssets(manifest)
        chooseEngine()
        // Defer MP3 warmup until audio is actually unlocked (`running`) so cold page load stays under the wire budget.
        maybeWarmup()
      }
      return manifestLoaded
    })
    .catch(() => false)

  const stationPlaylist = (mood: string): AiRadioTrack[] => {
    if (!manifest || mode !== 'ai') return []
    const st = manifest.stations?.find((s) => s.id === mood)
    if (st && st.tracks.length > 0) return st.tracks
    const r = manifest.radio[mood]
    if (r?.tracks && r.tracks.length > 0) return r.tracks
    return []
  }

  const trackEntry = (mood: string): AiTrackEntry | null => {
    if (!manifest || mode !== 'ai') return null
    if (manifest.music[mood]) return manifest.music[mood]
    if (manifest.radio[mood]) return manifest.radio[mood]
    const st = manifest.stations?.find((s) => s.id === mood)
    if (st && st.tracks.length > 0) {
      const first = st.tracks[0]
      return {
        file: first.file,
        duration: first.duration,
        bpm: first.bpm ?? st.bpm,
        loop: st.tracks.length === 1 ? first.loop !== false : false,
        source: first.source,
        sha256: first.sha256,
        tracks: st.tracks,
      }
    }
    return null
  }

  const currentRadioTrack = (mood: string): AiRadioTrack | null => {
    const list = stationPlaylist(mood)
    if (!list.length) return null
    const idx = ((stationTrackIndices.get(mood) ?? 0) % list.length + list.length) % list.length
    return list[idx] ?? null
  }

  const trackPositionSec = (track: ActiveTrack): number => {
    const elapsed = Math.max(0, context.currentTime - track.startedAt) * track.playbackRate
    const raw = track.startOffset + elapsed
    if (track.duration <= 0) return 0
    return track.loop ? ((raw % track.duration) + track.duration) % track.duration : Math.max(0, Math.min(track.duration, raw))
  }

  const recordTrackPosition = (track: ActiveTrack) => {
    const pos = trackPositionSec(track)
    stationTrackIndices.set(track.mood, track.trackIndex)
    stationPositions.set(track.mood, { trackIndex: track.trackIndex, offsetSec: pos })
  }

  const getTrackPosition = (mood: string): { trackIndex: number; offsetSec: number } | null => {
    for (const track of activeTracks.values()) {
      if (track.mood === mood) {
        return { trackIndex: track.trackIndex, offsetSec: trackPositionSec(track) }
      }
    }
    const saved = stationPositions.get(mood)
    if (saved) return { trackIndex: saved.trackIndex, offsetSec: saved.offsetSec }
    const idx = stationTrackIndices.get(mood)
    return idx !== undefined ? { trackIndex: idx, offsetSec: 0 } : null
  }

  const setTrackPosition = (mood: string, trackIndex: number, offsetSec: number) => {
    const idx = Number.isFinite(trackIndex) ? Math.max(0, Math.floor(trackIndex)) : 0
    const off = Number.isFinite(offsetSec) ? Math.max(0, offsetSec) : 0
    stationTrackIndices.set(mood, idx)
    stationPositions.set(mood, { trackIndex: idx, offsetSec: off })
  }

  const stopTrackNode = (track: ActiveTrack, fadeSec = 0.6, rememberPosition = true) => {
    if (rememberPosition) recordTrackPosition(track)
    const now = context.currentTime
    const fade = Math.max(0.02, fadeSec)
    track.source.onended = null
    try {
      track.gain.gain.cancelScheduledValues(now)
      track.gain.gain.setValueAtTime(Math.max(0.0001, track.gain.gain.value), now)
      track.gain.gain.linearRampToValueAtTime(0.0001, now + fade)
      track.source.stop(now + fade + 0.03)
    } catch {
      try { track.source.stop() } catch { /* already stopped */ }
    }
  }

  const applyTrackControls = (track: ActiveTrack, pace: number, drive: number | null) => {
    const now = context.currentTime
    const nextRate = pace > 0 && track.baseBpm > 0 ? clamp(pace / track.baseBpm, 0.72, 1.38) : 1
    if (Math.abs(nextRate - track.playbackRate) > 1e-4) {
      if (now > track.startedAt) {
        track.startOffset = trackPositionSec(track)
        track.startedAt = now
      }
      track.playbackRate = nextRate
    }
    track.source.playbackRate.setTargetAtTime(nextRate, now, 0.12)
    // Drive shapes intensity smoothly: higher drive opens brightness & presence slightly.
    const d = drive === null ? 0.75 : clamp(drive, 0, 1)
    const cut = 2600 + 17400 * (0.25 + 0.75 * d)
    track.filter.frequency.setTargetAtTime(cut, now, 0.25)
  }

  const playTrack = (
    channel: string,
    mood: string | null,
    o: { fadeSec?: number; pace?: number; drive?: number | null; delaySec?: number; trackIndex?: number; offsetSec?: number } = {},
  ): boolean => {
    const fadeSec = o.fadeSec ?? 1.1
    const pace = o.pace ?? 0
    const drive = o.drive ?? null
    const delaySec = o.delaySec ?? 0

    if (!mood || mode !== 'ai') {
      wantedTracks.set(channel, { mood: null, trackIndex: 0, token: ++trackToken, pace: 0, drive: null, fadeSec })
      const cur = activeTracks.get(channel)
      if (cur) {
        stopTrackNode(cur, fadeSec)
        activeTracks.delete(channel)
      }
      return false
    }

    const entry = trackEntry(mood)
    if (!entry) {
      wantedTracks.set(channel, { mood: null, trackIndex: 0, token: ++trackToken, pace: 0, drive: null, fadeSec })
      const cur = activeTracks.get(channel)
      if (cur) {
        stopTrackNode(cur, fadeSec)
        activeTracks.delete(channel)
      }
      return false
    }

    const playlist = stationPlaylist(mood)
    const multiTrack = playlist.length > 1
    const savedPos = stationPositions.get(mood)
    const desiredIdx = multiTrack
      ? (((o.trackIndex ?? savedPos?.trackIndex ?? stationTrackIndices.get(mood) ?? 0) % playlist.length) + playlist.length) % playlist.length
      : 0
    const explicitTrackJump = o.trackIndex !== undefined && o.offsetSec === undefined
    const desiredOffset = o.offsetSec !== undefined
      ? Math.max(0, o.offsetSec)
      : explicitTrackJump
        ? 0
        : (savedPos && (!multiTrack || savedPos.trackIndex === desiredIdx) ? Math.max(0, savedPos.offsetSec) : 0)
    if (multiTrack) stationTrackIndices.set(mood, desiredIdx)
    stationPositions.set(mood, { trackIndex: desiredIdx, offsetSec: desiredOffset })
    const activeItem = multiTrack ? playlist[desiredIdx] : null
    const fileToPlay = activeItem?.file ?? entry.file
    const baseBpm = activeItem?.bpm ?? entry.bpm ?? 0

    const cur = activeTracks.get(channel)
    const want = wantedTracks.get(channel)
    if (cur && cur.mood === mood && cur.trackIndex === desiredIdx && o.trackIndex === undefined && o.offsetSec === undefined) {
      applyTrackControls(cur, pace, drive)
      return true
    }
    if (want && want.mood === mood && want.trackIndex === desiredIdx && o.trackIndex === undefined && o.offsetSec === undefined) {
      want.pace = pace
      want.drive = drive
      return true
    }

    const myToken = ++trackToken
    wantedTracks.set(channel, { mood, trackIndex: desiredIdx, offsetSec: desiredOffset, token: myToken, pace, drive, fadeSec })

    const startWithBuffer = (buf: AudioBuffer) => {
      const latest = wantedTracks.get(channel)
      if (!latest || latest.token !== myToken || mode !== 'ai') return
      const prev = activeTracks.get(channel)
      if (prev) {
        // A skip within one station already selected the incoming song and its offset.
        stopTrackNode(prev, fadeSec, prev.mood !== mood)
        activeTracks.delete(channel)
      }
      const src = context.createBufferSource()
      src.buffer = buf
      const loop = multiTrack ? false : entry.loop !== false
      src.loop = loop
      const filter = context.createBiquadFilter()
      filter.type = 'lowpass'
      filter.frequency.value = 20000
      filter.Q.value = 0.707
      const gain = context.createGain()
      const now = context.currentTime + Math.max(0, delaySec)
      const targetGain = 0.72
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(targetGain, now + Math.max(0.04, fadeSec))

      src.connect(filter)
      filter.connect(gain)
      gain.connect(musicInput)

      const duration = Math.max(0.01, buf.duration)
      const reqOffset = Math.max(0, latest.offsetSec ?? 0)
      const startOffset = loop
        ? ((reqOffset % duration) + duration) % duration
        : (reqOffset >= duration - 0.15 ? 0 : reqOffset)

      const nextIdx = multiTrack ? (desiredIdx + 1) % playlist.length : -1
      if (multiTrack) {
        src.onended = () => {
          const still = wantedTracks.get(channel)
          if (!still || still.token !== myToken || mode !== 'ai') return
          stationTrackIndices.set(mood, nextIdx)
          stationPositions.set(mood, { trackIndex: nextIdx, offsetSec: 0 })
          playTrack(channel, mood, { fadeSec: 0.35, pace: still.pace, drive: still.drive, trackIndex: nextIdx, offsetSec: 0 })
        }
      }

      src.start(now, startOffset)

      const active: ActiveTrack = { mood, trackIndex: desiredIdx, source: src, gain, filter, baseBpm, startedAt: now, startOffset, duration, loop, playbackRate: 1 }
      applyTrackControls(active, latest.pace, latest.drive)
      activeTracks.set(channel, active)
      evictBuffers()
      // Preload the next track in the station playlist only if its decoded PCM fits in the budget alongside what is playing (#255).
      if (multiTrack) {
        const nextItem = playlist[nextIdx]
        if (nextItem?.file) {
          const estBytes = Math.ceil(Math.max(1, nextItem.duration || 0) * (context.sampleRate || 48000) * 2 * 4)
          if (cache.inUseBytes() + estBytes <= cache.cap) void loadBuffer(nextItem.file)
        }
      }
    }

    const cached = touchBuffer(fileToPlay)
    if (cached) {
      startWithBuffer(cached)
    } else {
      void loadBuffer(fileToPlay).then((buf) => {
        if (buf) startWithBuffer(buf)
      })
    }
    return true
  }

  const stepStationTrack = (mood: string, step: 1 | -1 = 1): boolean => {
    const playlist = stationPlaylist(mood)
    if (playlist.length <= 1) return false
    const curIdx = stationTrackIndices.get(mood) ?? 0
    const nextIdx = ((curIdx + step) % playlist.length + playlist.length) % playlist.length
    stationTrackIndices.set(mood, nextIdx)
    stationPositions.set(mood, { trackIndex: nextIdx, offsetSec: 0 })
    for (const [channel, want] of wantedTracks) {
      if (want.mood === mood) {
        playTrack(channel, mood, { fadeSec: 0.2, pace: want.pace, drive: want.drive, trackIndex: nextIdx, offsetSec: 0 })
      }
    }
    return true
  }

  const updateTrack = (channel: string, o: { pace?: number; drive?: number | null }) => {
    const want = wantedTracks.get(channel)
    if (want) {
      if (o.pace !== undefined) want.pace = o.pace
      if (o.drive !== undefined) want.drive = o.drive
    }
    const cur = activeTracks.get(channel)
    if (cur) applyTrackControls(cur, o.pace ?? want?.pace ?? 0, o.drive !== undefined ? o.drive : want?.drive ?? null)
  }

  const hushMusic = (fadeSec = 0.08) => {
    for (const [channel, track] of activeTracks) {
      stopTrackNode(track, fadeSec)
      activeTracks.delete(channel)
      wantedTracks.set(channel, { mood: null, trackIndex: 0, token: ++trackToken, pace: 0, drive: null, fadeSec })
    }
    evictBuffers()
  }

  /** Where the racing mix has dulled the city's beds to (Hz); the cabin, the sea and the fire's own distance dull them further. */
  let ambienceCut = 20000
  const AMBIENCE_BEDS: ReadonlySet<string> = new Set([...AMBIENCE, 'rain', 'wind', 'fire', 'surf', 'waymo_avas', 'police_wail', 'police_yelp'])
  const ensureBed = (name: BedName): ActiveBed | null => {
    if (mode !== 'ai' || !manifest || context.state === 'closed') return null
    const entry = manifest.beds[name]
    if (!entry) return null
    const existing = activeBeds.get(name)
    if (existing) return existing

    const buf = touchBuffer(entry.file)
    if (!buf) {
      if (context.state === 'running') void loadBuffer(entry.file).then((decoded) => { if (decoded) refreshBeds() })
      return null
    }

    // A cached source can be scheduled while suspended. Its audio clock starts on resume.
    const src = context.createBufferSource()
    src.buffer = buf
    src.loop = true
    const filter = context.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.value = 20000
    filter.Q.value = 0.707
    const panner = context.createStereoPanner()
    panner.pan.value = 0
    const gain = context.createGain()
    gain.gain.value = 0

    src.connect(filter)
    filter.connect(panner)
    panner.connect(gain)
    const driven = name === 'engine' || name === 'engine_high' || name === 'turbo' || name === 'tire' || name === 'tire_gravel' || name === 'road' ||
      name === 'ev_hum' || name === 'ev_motor' || name === 'scooter_motor' || name === 'scooter_roll'
    gain.connect(driven && opts.vehicleInput ? opts.vehicleInput : worldInput)
    src.start(context.currentTime, Math.random() * Math.max(0.01, buf.duration * 0.5))

    if (AMBIENCE_BEDS.has(name)) filter.frequency.value = ambienceCut
    const bed: ActiveBed = { source: src, gain, panner, filter, lastGain: 0, lastPan: 0, lastRate: 1, lastFreq: filter.frequency.value }
    activeBeds.set(name, bed)
    return bed
  }

  const bedMixGain = (name: BedName): number => {
    if (isAmbience(name)) return surroundings[name] * ambienceDuck * 0.36
    const cover = clamp(setVals[SET.cover], 0, 1)
    const ext = 1 - 0.55 * cover
    const engineKind = Math.round(clamp(setVals[SET.engineKind], 0, 2))
    switch (name) {
      case 'rain': return clamp(setVals[SET.rain], 0, 1) * 0.36 * ext
      case 'wind': return clamp(setVals[SET.wind], 0, 1) * 0.28 * ext
      case 'fire': return clamp(setVals[SET.fire], 0, 1) * 0.38
      case 'jet_burn': return jetOn * (0.2 + 0.14 * jetThrottle + 0.16 * jetBoost)
      case 'jet_whine': return jetOn * (0.13 + 0.05 * jetThrottle)
      case 'jet_wind': return clamp(jetSpeed, 0, 1.4) ** 2 * 0.26
      case 'surf': return clamp(setVals[SET.surf], 0, 1) * 0.34 * ext
      case 'under': return clamp(setVals[SET.under], 0, 1) * 0.32
      case 'rumble': return clamp(setVals[SET.rumble], 0, 1) * 0.42
      case 'engine': {
        if (engineKind !== 0 || liveEngine.live) return 0
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        if (rpm <= 0.005) return 0
        // If `engine_high` is loaded, equal-power crossfade low cruise out above 0.35 RPM so neither layer stretches > 1.7x.
        const hasHigh = !!(manifest?.beds.engine_high && cache.has(manifest.beds.engine_high.file))
        const cross = hasHigh ? Math.cos(clamp((rpm - 0.32) / 0.48, 0, 1) * Math.PI * 0.5) : 1
        return (0.16 + 0.26 * rpm + 0.14 * load) * 0.72 * Math.max(0.18, cross)
      }
      case 'engine_high': {
        if (engineKind !== 0 || liveEngine.live) return 0
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        if (rpm <= 0.2) return 0
        const blend = Math.sin(clamp((rpm - 0.24) / 0.52, 0, 1) * Math.PI * 0.5)
        return blend * (0.24 + 0.28 * rpm + 0.22 * load + 0.12 * boost) * 0.72
      }
      case 'turbo': {
        // A live engine's turbo whistles by itself.
        if (engineKind !== 0 || liveEngine.live) return 0
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        return rpm > 0.05 && boost > 0.03 ? boost * (0.18 + 0.22 * rpm) : 0
      }
      case 'ev_hum': {
        if (engineKind !== 1) return 0
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        if (rpm <= 0.004) return 0
        // Legal AVAS pedestrian-alert chord: prominent from idle/creep up to ~45 km/h, fading gently into traction whine at highway speed.
        const avasFade = Math.cos(clamp((rpm - 0.34) / 0.48, 0, 1) * Math.PI * 0.5)
        return (0.14 + 0.22 * Math.min(1, rpm * 3.2)) * Math.max(0.12, avasFade) * 0.76
      }
      case 'ev_motor': {
        if (engineKind !== 1) return 0
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        if (rpm <= 0.025 && load <= 0.15) return 0
        return clamp(rpm * 0.85 + load * 0.32 + boost * 0.35, 0, 1.25) * 0.28
      }
      case 'waymo_avas': {
        return clamp(setVals[SET.waymoAvas], 0, 1) * 0.32 * ext
      }
      case 'police_wail': {
        if (setVals[SET.policeSirenYelp] >= 0.5) return 0
        return clamp(setVals[SET.policeSiren], 0, 1) * 0.55 * ext
      }
      case 'police_yelp': {
        if (setVals[SET.policeSirenYelp] < 0.5) return 0
        return clamp(setVals[SET.policeSiren], 0, 1) * 0.55 * ext
      }
      case 'scooter_motor': {
        if (engineKind !== 2) return 0
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        if (rpm <= 0.015 && load <= 0.15) return 0
        return clamp(0.12 + 0.52 * rpm + 0.26 * load + 0.2 * boost, 0, 1.1) * 0.29
      }
      case 'scooter_roll': {
        if (engineKind !== 2) return 0
        return clamp(setVals[SET.roadRoll], 0, 1) * 0.28
      }
      case 'tire': {
        const slip = clamp(setVals[SET.tireSlip], 0, 1)
        const rough = clamp(setVals[SET.roadRough], 0, 1)
        const hasGravel = !!(manifest?.beds.tire_gravel && cache.has(manifest.beds.tire_gravel.file))
        // rollingOn sets shallow water to rough=0.50 and loose dirt/grass/leaves to 0.90; clear water cleanly.
        const gravel = hasGravel ? clamp((rough - 0.58) / 0.24, 0, 1) : 0
        return slip * (1 - gravel) * (engineKind === 2 ? 0.18 : 0.36)
      }
      case 'tire_gravel': {
        const slip = clamp(setVals[SET.tireSlip], 0, 1)
        const rough = clamp(setVals[SET.roadRough], 0, 1)
        const gravel = clamp((rough - 0.58) / 0.24, 0, 1)
        return slip * gravel * (engineKind === 2 ? 0.2 : 0.4)
      }
      case 'road': return engineKind === 2 ? 0 : clamp(setVals[SET.roadRoll], 0, 1) * 0.24
    }
  }

  const scheduleRefreshBeds = () => {
    bedsDirty = true
    if (bedsFlushQueued) return
    bedsFlushQueued = true
    queueMicrotask(() => {
      bedsFlushQueued = false
      if (bedsDirty) refreshBeds()
    })
  }

  const refreshBeds = () => {
    bedsDirty = false
    const now = context.currentTime
    const isAi = mode === 'ai'
    const setGain = (bed: ActiveBed, v: number, tau = 0.06) => {
      if (!(Math.abs(v - bed.lastGain) <= 2e-4) || (v === 0 && bed.lastGain !== 0)) {
        bed.lastGain = v
        bed.gain.gain.setTargetAtTime(v, now, tau)
      }
    }
    const setPan = (bed: ActiveBed, v: number, tau: number) => {
      if (!(Math.abs(v - bed.lastPan) <= 5e-4)) {
        bed.lastPan = v
        bed.panner.pan.setTargetAtTime(v, now, tau)
      }
    }
    const setRate = (bed: ActiveBed, v: number, tau: number) => {
      if (!(Math.abs(v - bed.lastRate) <= 5e-4)) {
        bed.lastRate = v
        bed.source.playbackRate.setTargetAtTime(v, now, tau)
      }
    }
    const setFreq = (bed: ActiveBed, v: number, tau: number) => {
      if (!(Math.abs(v - bed.lastFreq) <= 1.0)) {
        bed.lastFreq = v
        bed.filter.frequency.setTargetAtTime(v, now, tau)
      }
    }
    for (let i = 0; i < ALL_BEDS.length; i++) {
      const name = ALL_BEDS[i]
      const target = bedMixGain(name)
      const bed = activeBeds.get(name) ?? (isAi && target > 0.001 ? ensureBed(name) : null)
      if (!bed) continue
      if (isAmbience(name) || jetBeds.has(name)) {
        const volume = isAi && target > 0.001 ? target : 0
        setGain(bed, volume, isAmbience(name) ? 0.45 : 0.09)
        // Its fans wind up and down over an octave; the burner deepens as it idles and tears in the boost.
        if (name === 'jet_burn') { setRate(bed, 0.8 + 0.2 * jetThrottle + 0.22 * jetBoost, 0.12); setFreq(bed, 1500 + 5000 * jetThrottle + 9000 * jetBoost, 0.1) }
        else if (name === 'jet_whine') setRate(bed, jetOn ? 0.72 + 0.4 * jetThrottle + 0.2 * jetBoost : 0.45, jetOn ? 0.25 : 0.6)
        else if (name === 'jet_wind') { setRate(bed, 0.8 + 0.4 * clamp(jetSpeed, 0, 1.4), 0.2); setFreq(bed, 600 + 7000 * clamp(jetSpeed, 0, 1.4), 0.15) }
        if (volume > 0) {
          clearTimeout(bed.release)
          bed.release = undefined
        } else if (bed.release === undefined) {
          bed.release = setTimeout(() => {
            bed.source.stop()
            bed.source.disconnect()
            bed.filter.disconnect()
            bed.panner.disconnect()
            bed.gain.disconnect()
            activeBeds.delete(name)
            evictBuffers()
          }, 3000)
        }
        continue
      }
      setGain(bed, isAi ? target : 0)
      if (name === 'fire') {
        setPan(bed, clamp(setVals[SET.firePan], -1, 1), 0.08)
        setFreq(bed, Math.min(clamp(setVals[SET.fireLp], 40, 20000), ambienceCut), 0.08)
      } else if (name === 'surf') {
        setPan(bed, clamp(setVals[SET.surfPan], -1, 1), 0.08)
      } else if (name === 'rumble') {
        setPan(bed, clamp(setVals[SET.rumblePan], -1, 1), 0.08)
      } else if (name === 'waymo_avas') {
        const level = clamp(setVals[SET.waymoAvas], 0, 1)
        setPan(bed, clamp(setVals[SET.waymoAvasPan], -1, 1), 0.07)
        setRate(bed, 0.92 + 0.22 * level, 0.08)
        setFreq(bed, Math.min(1400 + 6800 * level, ambienceCut), 0.08)
      } else if (name === 'police_wail' || name === 'police_yelp') {
        const level = clamp(setVals[SET.policeSiren], 0, 1)
        setPan(bed, clamp(setVals[SET.policeSirenPan], -1, 1), 0.07)
        setFreq(bed, Math.min(1800 + 8200 * level, ambienceCut), 0.08)
      } else if (name === 'engine') {
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const tone = clamp(setVals[SET.engineTone], 0, 1)
        const hasHigh = !!(manifest?.beds.engine_high && cache.has(manifest.beds.engine_high.file))
        // Stay within natural 0.78x..1.38x pitch range when dual-RPM layering is active.
        const rate = hasHigh
          ? 0.78 + 0.58 * clamp(rpm / 0.75, 0, 1) + 0.08 * tone
          : 0.72 + 0.92 * rpm + 0.1 * tone
        setRate(bed, rate, 0.045)
        setFreq(bed, 850 + 5200 * (0.25 + 0.55 * rpm + 0.2 * load), 0.06)
      } else if (name === 'engine_high') {
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        const tone = clamp(setVals[SET.engineTone], 0, 1)
        const hiNorm = clamp((rpm - 0.25) / 0.75, 0, 1)
        setRate(bed, 0.74 + 0.62 * hiNorm + 0.1 * boost + 0.08 * tone, 0.045)
        setFreq(bed, 1600 + 9500 * (0.3 + 0.5 * hiNorm + 0.2 * load), 0.06)
      } else if (name === 'turbo') {
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        setRate(bed, 0.85 + 0.35 * boost + 0.2 * rpm, 0.05)
      } else if (name === 'ev_hum') {
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        setRate(bed, 0.86 + 0.34 * Math.min(1, rpm * 1.4), 0.06)
        setFreq(bed, 1600 + 4800 * Math.min(1, rpm * 1.6), 0.08)
      } else if (name === 'ev_motor') {
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        setRate(bed, 0.72 + 0.72 * rpm + 0.14 * boost, 0.045)
        setFreq(bed, 1800 + 10000 * (0.25 + 0.55 * rpm + 0.2 * load), 0.06)
      } else if (name === 'scooter_motor') {
        const rpm = clamp(setVals[SET.engineRpm], 0, 1)
        const load = clamp(setVals[SET.engineLoad], 0, 1)
        const boost = clamp(setVals[SET.turboBoost], 0, 1)
        setRate(bed, 0.78 + 0.76 * rpm + 0.14 * boost, 0.04)
        setFreq(bed, 2200 + 9500 * (0.3 + 0.5 * rpm + 0.2 * load), 0.05)
      } else if (name === 'scooter_roll') {
        const rough = clamp(setVals[SET.roadRough], 0, 1)
        const roll = clamp(setVals[SET.roadRoll], 0, 1)
        setRate(bed, 0.84 + 0.42 * roll, 0.06)
        setFreq(bed, 1400 + 4800 * rough, 0.07)
      } else if (name === 'tire' || name === 'tire_gravel') {
        const slip = clamp(setVals[SET.tireSlip], 0, 1)
        setRate(bed, 0.92 + 0.18 * slip, 0.05)
      } else if (name === 'road') {
        const rough = clamp(setVals[SET.roadRough], 0, 1)
        setFreq(bed, 600 + 2800 * rough, 0.08)
      }
    }
  }

  const duckMusic = (strength: number) => {
    const s = clamp(strength, 0, 1)
    if (s < 0.2) return
    const now = context.currentTime
    const floor = Math.max(0.28, 1 - 0.65 * s)
    musicDuckGain.gain.cancelScheduledValues(now)
    musicDuckGain.gain.setTargetAtTime(floor, now, 0.025)
    musicDuckGain.gain.setTargetAtTime(1, now + 0.16, 0.35)
  }

  const rampFreq = (param: AudioParam, hz: number, now: number, sec = 0.06) => {
    const target = clamp(hz, 40, 20000)
    const cur = clamp(param.value, 40, 20000)
    param.cancelScheduledValues(now)
    param.setValueAtTime(cur, now)
    param.exponentialRampToValueAtTime(target, now + sec)
  }

  const set = (which: number, value: number): boolean => {
    const inRange = which >= 0 && which < setVals.length
    const isScalar =
      which === SET.muffle || which === SET.earMuffle || which === SET.worldHush ||
      which === SET.world || which === SET.music || which === SET.play || which === SET.head || which === SET.master
    if (inRange) {
      const prev = setVals[which]
      const same = setSeen[which] === 1 && (prev === value || (Math.abs(prev - value) <= (isScalar ? 1e-4 : 1e-5) && (value !== 0 || prev === 0)))
      if (same && (isScalar || which === SET.cover || which === SET.firePan || which === SET.fireLp || which === SET.surfPan || which === SET.rumblePan || which === SET.engineTone || which === SET.roadRough || which === SET.waymoAvasPan || which === SET.policeSirenPan || which === SET.policeSirenYelp)) {
        return setHandled[which] === 1
      }
      setVals[which] = value
      setSeen[which] = 1
    }
    const now = context.currentTime
    if (which === SET.engineRpm || which === SET.engineLoad || which === SET.engineKind) {
      updateEngine()
      // A sounding simulated engine owns the combustion engine: the synthesiser's own stays silent.
      if (which === SET.engineRpm && liveEngine.live && Math.round(clamp(setVals[SET.engineKind], 0, 2)) === 0) {
        scheduleRefreshBeds()
        if (inRange) setHandled[which] = 1
        return true
      }
    }

    if (which === SET.muffle) {
      const f = clamp(value, 40, 20000)
      rampFreq(worldMuffleA.frequency, f, now, 0.06)
      rampFreq(worldMuffleB.frequency, f, now, 0.06)
      rampFreq(musicMuffle.frequency, f, now, 0.06)
      return false
    }
    if (which === SET.earMuffle) {
      rampFreq(worldEarMuffle.frequency, value, now, 0.06)
      return false
    }
    if (which === SET.worldHush) {
      worldHushGain.gain.setTargetAtTime(1 - clamp(value, 0, 1), now, 0.03)
      return false
    }
    if (which === SET.world) {
      worldBusGain.gain.setTargetAtTime(clamp(value, 0, 1.5), now, 0.04)
      return false
    }
    if (which === SET.music) {
      musicBusGain.gain.setTargetAtTime(clamp(value, 0, 1.5), now, 0.04)
      return false
    }
    if (which === SET.play) {
      playBusGain.gain.setTargetAtTime(clamp(value, 0, 1.5), now, 0.04)
      return false
    }
    if (which === SET.head) {
      headBusGain.gain.setTargetAtTime(clamp(value, 0, 1.5), now, 0.04)
      return false
    }
    if (which === SET.master) {
      masterGain.gain.setTargetAtTime(clamp(value, 0, 1), now, 0.04)
      return false
    }
    if (
      which === SET.cover ||
      which === SET.firePan ||
      which === SET.fireLp ||
      which === SET.surfPan ||
      which === SET.rumblePan ||
      which === SET.engineLoad ||
      which === SET.engineTone ||
      which === SET.engineKind ||
      which === SET.roadRough ||
      which === SET.waymoAvasPan ||
      which === SET.policeSirenPan ||
      which === SET.policeSirenYelp
    ) {
      scheduleRefreshBeds()
      return false
    }

    const engineKind = Math.round(clamp(setVals[SET.engineKind], 0, 2))
    let bedName: BedName | undefined = BED_SET_INDEX[which]
    if (which === SET.engineRpm) {
      bedName = engineKind === 1 ? 'ev_hum' : engineKind === 2 ? 'scooter_motor' : 'engine'
    } else if (which === SET.roadRoll && engineKind === 2) {
      bedName = 'scooter_roll'
    } else if (which === SET.policeSiren) {
      bedName = setVals[SET.policeSirenYelp] >= 0.5 ? 'police_yelp' : 'police_wail'
    }
    if (!bedName) return false
    if (mode !== 'ai' || !manifest?.beds[bedName]) { if (inRange) setHandled[which] = 0; return false }

    // Pre-decode companion layered beds on first drive tick so transitions stay seamless.
    if (which === SET.engineRpm && value > 0.005 && context.state === 'running') {
      const companion: BedName | null = engineKind === 0 ? 'engine_high' : engineKind === 1 ? 'ev_motor' : 'scooter_roll'
      const comp = companion ? manifest.beds[companion] : undefined
      if (comp && !cache.has(comp.file)) void loadBuffer(comp.file).then((decoded) => { if (decoded) refreshBeds() })
    } else if (which === SET.policeSiren && value > 0.005 && context.state === 'running') {
      const companion: BedName = bedName === 'police_yelp' ? 'police_wail' : 'police_yelp'
      const comp = manifest.beds[companion]
      if (comp && !cache.has(comp.file)) void loadBuffer(comp.file).then((decoded) => { if (decoded) refreshBeds() })
    } else if (which === SET.tireSlip && value > 0.005 && setVals[SET.roadRough] >= 0.35 && context.state === 'running') {
      const comp = manifest.beds.tire_gravel
      if (comp && !cache.has(comp.file)) void loadBuffer(comp.file).then((decoded) => { if (decoded) refreshBeds() })
    }

    const entry = manifest.beds[bedName]
    if (!cache.has(entry.file)) {
      if (value > 0.005 && context.state === 'running') void loadBuffer(entry.file).then((decoded) => { if (decoded) refreshBeds() })
      if (inRange) setHandled[which] = 0
      return false
    }

    if (value > 0.001 && !activeBeds.has(bedName)) ensureBed(bedName)
    scheduleRefreshBeds()
    if (inRange) setHandled[which] = 1
    return true
  }

  const startSfxBuffer = (buf: AudioBuffer, o: AiSfxPlay) => {
    const src = context.createBufferSource()
    src.buffer = buf

    // Pitch / playbackRate shaping: micro-variation + physical size scaling + optional explicit pitch ratio.
    let rate = 0.96 + 0.08 * Math.random()
    if (o.size > 0 && o.size !== 1) rate *= Math.pow(clamp(o.size, 0.25, 6), -0.38)
    if (o.pitch && o.pitch > 0 && o.basePitch && o.basePitch > 0) rate *= clamp(o.pitch / o.basePitch, 0.5, 2.0)
    const clampedRate = clamp(rate, 0.45, 2.2)
    src.playbackRate.value = clampedRate

    const dest =
      o.bus === BUS.vehicle && opts.vehicleInput ? opts.vehicleInput
      : o.bus === BUS.head ? headBusGain
      : o.bus === BUS.play ? playBusGain
      : o.bus === BUS.music ? musicInput
      : worldInput

    const forceScale = Math.pow(clamp(o.force, 0.02, 1), 1.15)
    const level = clamp(o.gain * forceScale * 0.95, 0, 1.35)
    const now = context.currentTime
    const startAt = Math.max(now, o.when)
    const naturalDur = (buf.duration || 0.5) / clampedRate
    const trimmedDur = o.dur && o.dur > 0.03 && o.dur < naturalDur ? o.dur : 0
    const trimmed = trimmedDur > 0
    const stopAt = trimmed ? startAt + trimmedDur : startAt + naturalDur

    // Reuse pre-wired (filter -> panner -> gain -> dest) chains so blast/rubble bursts avoid creating
    // dozens of BiquadFilterNode + StereoPannerNode graphs synchronously inside mover.onmessage (#2855).
    const slot = acquireSfxSlot(dest, now)
    let gain: GainNode
    if (slot) {
      slot.filter.frequency.value = o.lp > 0 && o.lp < 19500 ? clamp(o.lp, 80, 20000) : 20000
      slot.panner.pan.value = clamp(o.pan, -1, 1)
      gain = slot.gain
      gain.gain.cancelScheduledValues?.(now)
      gain.gain.value = level
      src.connect(slot.filter)
      slot.freeAt = stopAt + 0.05
      slot.src = src
      src.onended = () => {
        try { src.disconnect() } catch {}
        if (slot.src === src) { slot.active = false; slot.src = null }
      }
    } else {
      let tail: AudioNode = src
      if (o.lp > 0 && o.lp < 19500) {
        const filter = context.createBiquadFilter()
        filter.type = 'lowpass'
        filter.frequency.value = clamp(o.lp, 80, 20000)
        filter.Q.value = 0.707
        tail.connect(filter)
        tail = filter
      }
      const panner = context.createStereoPanner()
      panner.pan.value = clamp(o.pan, -1, 1)
      tail.connect(panner)
      gain = context.createGain()
      gain.gain.value = level
      panner.connect(gain)
      gain.connect(dest)
    }

    src.start(startAt)
    if (o.fade) {
      // (What is already as quiet as the end of the ramp is left as it is: the ramp would go up, and from 0 there is none.)
      if (level > 0.0001) {
        gain.gain.setValueAtTime(level, Math.max(startAt, stopAt - o.fade))
        gain.gain.exponentialRampToValueAtTime(0.0001, stopAt)
      }
    } else if (trimmed) {
      gain.gain.setValueAtTime(level, Math.max(startAt, stopAt - 0.04))
      gain.gain.linearRampToValueAtTime(0.0001, stopAt)
    }
    if (trimmed) src.stop(stopAt + 0.02)

    // Keep recently played SFX protected in the SFX pool for a short window after playback.
    const holdMs = Math.max(1500, Math.min(8000, (buf.duration || 0.5) * 1000 + 1000))
    sfxInUseUntil.set(buf, performance.now() + holdMs)

    if (o.bus === BUS.world && level > 0.35) duckMusic(level)
    sfxPlayed++
  }

  const resolveSfxEntry = (cue: string): { key: string; entry: AiSfxEntry } | null => {
    if (!manifest) return null
    const direct = manifest.sfx[cue]
    if (direct && direct.files.length) return { key: cue, entry: direct }
    const alt = cue.startsWith('sfx/') ? cue.slice(4) : `sfx/${cue}`
    const fallback = manifest.sfx[alt]
    return fallback && fallback.files.length ? { key: alt, entry: fallback } : null
  }

  const playSfx = (cue: string, o: AiSfxPlay): boolean => {
    if (mode !== 'ai' || !manifest) return false
    const resolved = resolveSfxEntry(cue)
    if (!resolved) return false
    const { key, entry } = resolved

    // Pick a variation different from the previous hit when multiple variations exist.
    let idx = 0
    if (entry.files.length > 1) {
      const prev = lastVarIndex.get(key) ?? -1
      idx = Math.floor(Math.random() * entry.files.length)
      if (idx === prev) idx = (idx + 1) % entry.files.length
    }
    lastVarIndex.set(key, idx)

    const file = entry.files[idx]
    let buf = touchBuffer(file)
    if (!buf) {
      // A warmed variant covers the hit immediately while the selected variant loads for later playback.
      if (context.state === 'running') void loadBuffer(file)
      for (const f of entry.files) {
        const alt = touchBuffer(f)
        if (alt) { buf = alt; break }
      }
      if (!buf) {
        if (context.state === 'running' && DEVICE !== 'phone') {
          for (const f of entry.files) if (f !== file) void loadBuffer(f)
        }
        return false
      }
    }

    startSfxBuffer(buf, o)
    return true
  }

  const holdSfx = (cue: string, o: { gain: number; force: number }): (() => void) | null => {
    if (mode !== 'ai' || context.state !== 'running') return null
    const entry = resolveSfxEntry(cue)?.entry
    if (!entry?.loop) return null
    const file = entry.files[0]
    const buf = touchBuffer(file)
    if (!buf) { void loadBuffer(file); return null }
    const src = context.createBufferSource()
    src.buffer = buf
    src.loop = true
    src.loopStart = entry.loop[0]
    src.loopEnd = entry.loop[1]
    const gain = context.createGain()
    const level = clamp(o.gain * Math.pow(clamp(o.force, 0.02, 1), 1.15) * 0.95, 0, 1.35)
    gain.gain.value = level
    src.connect(gain)
    gain.connect(worldInput)
    src.start()
    if (level > 0.35) duckMusic(level)
    sfxPlayed++
    const release = () => {
      if (!holds.delete(release)) return
      const now = context.currentTime
      gain.gain.setValueAtTime(level, now)
      gain.gain.linearRampToValueAtTime(0.0001, now + 0.05)
      src.stop(now + 0.06)
      sfxInUseUntil.set(buf, performance.now() + 1500)
    }
    holds.set(release, buf)
    return release
  }

  const warmupQueue: string[] = []
  const warmupQueued = new Set<string>()
  let warmupDraining = false

  const drainWarmup = async () => {
    if (warmupDraining) return
    warmupDraining = true
    try {
      const delayMs = DEVICE === 'phone' ? PHONE_WARMUP_BATCH_DELAY_MS : 0
      while (warmupQueue.length && mode === 'ai') {
        const batch = warmupQueue.splice(0, warmupQueue.length)
        await runLimitedQueue(batch, CORE_WARMUP_CONCURRENCY, (file) => loadBuffer(file), delayMs, () => mode !== 'ai')
      }
    } finally {
      warmupDraining = false
      if (mode !== 'ai') {
        warmupQueue.length = 0
        warmupQueued.clear()
      }
    }
  }

  const enqueueWarmup = (relFile: string) => {
    if (!relFile || failed.has(relFile) || touchBuffer(relFile) || warmupQueued.has(relFile)) return
    warmupQueued.add(relFile)
    warmupQueue.push(relFile)
  }

  const warmup = (cues: string[] = []) => {
    if (!manifest || mode !== 'ai') return
    // On phones skip eager decode of all ~16 ambient beds (~56 MB uncompressed stereo float32 PCM at boot);
    // `set()` lazy-loads each bed on demand the moment its level rises above 0.005 (#255).
    if (DEVICE !== 'phone') {
      for (const [name, bed] of Object.entries(manifest.beds)) {
        if (!ambienceBeds.has(name)) enqueueWarmup(bed.file)
      }
    }
    for (const cue of cues) {
      const resolved = resolveSfxEntry(cue)
      if (resolved?.entry.files[0]) enqueueWarmup(resolved.entry.files[0])
    }
    if (warmupQueue.length) void drainWarmup()
  }

  return {
    out,
    ready,
    get mode() { return mode },
    set mode(v: 'ai' | 'synth') {
      if (v === mode) return
      mode = v
      if (v === 'synth') {
        for (const release of [...holds.keys()]) release()
        hushMusic(0.15)
        refreshBeds()
      } else if (manifestLoaded) {
        refreshBeds()
      }
      chooseEngine()
    },
    lowpass(tier, hz) {
      const f = clamp(hz, 40, 20000), now = context.currentTime
      if (tier === 'radio') { rampFreq(musicTierLp.frequency, f, now, 0.05); return }
      ambienceCut = f
      // The fire's and the robotaxi's filters follow their own distance and speed: they take the cut in `refreshBeds`.
      for (const [name, bed] of activeBeds) if (AMBIENCE_BEDS.has(name) && name !== 'fire' && name !== 'waymo_avas' && name !== 'police_wail' && name !== 'police_yelp') rampFreq(bed.filter.frequency, f, now, 0.05)
      if (activeBeds.has('fire') || activeBeds.has('waymo_avas') || activeBeds.has('police_wail') || activeBeds.has('police_yelp')) refreshBeds()
    },
    setAmbience(levels) {
      for (const name of AMBIENCE) surroundings[name] = clamp(levels[name] ?? 0, 0, 1)
      scheduleRefreshBeds()
    },
    ambienceGain(gain) {
      ambienceDuck = clamp(gain, 0, 1)
      scheduleRefreshBeds()
    },
    jet(flight) {
      jetOn = flight ? 1 : 0
      jetThrottle = clamp(flight?.throttle ?? 0, 0, 1); jetBoost = clamp(flight?.boost ?? 0, 0, 1); jetSpeed = clamp(flight?.speed ?? 0, 0, 1.4)
      if (flight || JET_BEDS.some((name) => (activeBeds.get(name)?.lastGain ?? 0) > 0)) scheduleRefreshBeds()
    },
    hasCue(cue) { return mode === 'ai' && Boolean(manifest?.sfx[cue]?.files.length) },
    hasSample(cue) {
      if (mode !== 'ai' || context.state !== 'running') return false
      const resolved = resolveSfxEntry(cue)
      if (!resolved) return false
      for (const file of resolved.entry.files) if (touchBuffer(file)) return true
      const file = resolved.entry.files.find((path) => !failed.has(path))
      if (file) void loadBuffer(file)
      return false
    },
    get enabled() { return mode === 'ai' && manifestLoaded },
    get stats(): AiAudioStats {
      return {
        mode,
        ready: manifestLoaded,
        manifestUrl: manifestBaseUrl,
        tracksAvailable: manifest ? Object.keys(manifest.music).length + Object.keys(manifest.radio).length : 0,
        bedsAvailable: manifest ? Object.keys(manifest.beds).length : 0,
        sfxAvailable: manifest ? Object.keys(manifest.sfx).length : 0,
        decodedBuffers: cache.size + sfxCache.size,
        sfxPlayed,
        activeTracks: [...activeTracks.values()].map((t) => t.mood),
        activeBeds: [...activeBeds.keys()],
      }
    },
    get stations(): readonly AiRadioStation[] {
      return manifest?.stations ?? []
    },
    hasTrack: (mood) => trackEntry(mood) !== null,
    hasBed: (name) => mode === 'ai' && !!(manifest?.beds[name] && cache.has(manifest.beds[name].file)),
    trackInfo: (mood) => trackEntry(mood),
    currentRadioTrack,
    getTrackPosition,
    setTrackPosition,
    stepStationTrack,
    playTrack,
    updateTrack,
    hushMusic,
    playSfx,
    holdSfx,
    set,
    warmup,
    engineCar(name) {
      if (name === engineCarName) return
      engineCarName = name
      chooseEngine()
    },
    engineEvent: (kind) => liveEngine.event(kind),
    get liveEngine() { return { id: liveEngine.id, live: liveEngine.live } },
  }
}

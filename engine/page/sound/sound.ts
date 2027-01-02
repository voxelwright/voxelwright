// The page's end of sound (#247): one audio context, the synthesiser on its thread (dsp.ts), and where things are
// heard from. Whoever has something to be heard gives a patch, a place and a force; this says how loud, how late,
// how dull and on which side it arrives, and sends it on. Nothing here makes a sample.
//
// Sound may only start after a touch or a key. The context is made at once (that costs nothing to hear) and resumed
// by the first pointer-up, touch-end, click or key anywhere: a touch going down is not enough for a browser, its
// coming up is. On an iPhone the ringer switch silences a page's sound unless the page says it is playing something
// (navigator.audioSession), so it says so.
import { ACOUSTIC, DUCK, NOTE, SET, BUS, TIER } from './dsp.ts'
import { mixer, OPEN_HZ, type Mixer } from './mixer.ts'
import { compile, type Patch } from './patch.ts'
import { createAiAudio, cueOf, makeCeilingCurve, type AiAudio } from './ai.ts'
import { applyPathToHear, type AcousticProbe, type PathAcoustics, type RoomAcoustics } from './acoustics.ts'
import { createKeptPaths } from './kept-paths.ts'
import { loadAudioPrefs, saveAudioPrefs, sanitizeAudioPrefs, type AudioPrefs, type AudioPrefsPatch } from './audio-prefs.ts'

export { ACOUSTIC, DUCK, SET, BUS, TIER }
/** Metres a second. */
const SPEED = 343
/** Cells in a metre. */
const M = 10

export interface Play {
  /** Where, in the world's finest cells; left out, it is heard in the head (music, an instrument in the hand). */
  at?: readonly [number, number, number]
  /** 0 to 1: how hard. */
  force?: number
  /** How big against the patch's own size (1). */
  size?: number
  /** Hz, in place of the patch's own pitch. */
  pitch?: number
  /** Seconds held, for what is held. */
  dur?: number
  /** Seconds at the end of a recording (`dur`, or its own end if that comes first) over which it dies away, evenly in dB. Left out, what `dur` cuts is let go in 0.04. */
  fade?: number
  /** Seconds from now. */
  after?: number
  /** Or the moment itself, on the context's clock (music keeps time by it). */
  when?: number
  /** How loud against its own loudness (1), for what is heard in the head. */
  gain?: number
  /** How much of it goes to the room, for what is heard in the head. */
  room?: number
  /** Metres at which it is half as loud as close to: a hammer blow 4, a charge 40. */
  reach?: number
  /** Which bus (BUS): the world's unless said. `BUS.head` is for a spell's own sounds: the world's hush and the ears' dullness (SET.worldHush, SET.earMuffle) do not reach it. `BUS.impact` is the player's tier of the racing mix (crashes, horns, pass-bys: never ducked) and `BUS.ambient` the city's (ducked first). */
  bus?: number
  /** -1 to 1, for what is heard in the head. */
  pan?: number
  /** Whether it waits for sound to cross the distance (a blast does; default yes). */
  travels?: boolean
  /** Force AudioWorklet synthesis instead of AI SFX sample playback (e.g. to match a held synth patch). */
  synth?: boolean
  /** Play a sample or leave this event quiet while it loads. */
  sampleOnly?: boolean
}
export interface Told { voices: number; stolen: number; peak: number; held: number; dropped: number; reset: number; ms: number; worst: number; blocks: number; frame: number; /** The names of the held tones that sound now. */ named?: number[] }

/** A closed room can hush the street without cancelling a louder effect or unmuting a paused game. */
export function worldHushControl(send: (which: number, value: number) => void) {
  let floor = 0, world = 0
  return {
    set(which: number, value: number) {
      if (which === SET.worldHush) {
        world = value
        value = Math.max(floor, value)
      }
      send(which, value)
    },
    setWorldHushFloor(value: number) {
      if (floor === value) return
      floor = value
      send(SET.worldHush, Math.max(floor, world))
    },
  }
}

export interface Sound {
  readonly context: AudioContext
  /** Whether it can be heard yet: a touch or a key has started it. */
  readonly running: boolean
  /** Plays a patch. Returns false if it was too far off to hear. */
  play(patch: Patch, how?: Play): boolean
  /** Where the ears are (cells) and which way they face (radians from north towards east), once a frame. Sends what was asked since. */
  listen(eye: readonly [number, number, number], yaw: number): void
  /** Sets a bed's level, the room or a bus (SET). */
  set(which: number, value: number): void
  setWorldHushFloor(value: number): void
  /** Plays a patch inside the head, on `BUS.head`: as it is, whatever the world's bus is hushed or dulled to. */
  head(patch: Patch, how?: Play): boolean
  /** A place as the ears have it: how loud (0 to 1), which side (-1 to 1), how dull (Hz), how late (s). A sound that goes on and is placed every frame gives its name (`goesOn`): its way through the walls is then kept between askings (kept-paths.ts). */
  hear(at: readonly [number, number, number], reach?: number, goesOn?: string): { gain: number; pan: number; lp: number; late: number; far: number }
  /** Stops what is held on a bus. */
  hush(bus: number): void
  /** A patch that will not be played again gives its place in the synthesiser back (what a stranger sends is endless; the places are not). */
  forget(patch: Patch): void
  /** Starts a note that sounds until it is let go, played by hand (it does not wait for the frame). Returns its name, or 0 if sound is not running. */
  hold(patch: Patch, how?: Play): number
  /** Holds a patch's recording, looping until `release`: 0 when it has none loaded, so the caller can hold the synth. */
  holdSample?(patch: Patch, how?: { gain?: number; force?: number }): number
  /** Lets a held note go. */
  release(id: number): void
  /** Bends a held tone to a pitch (Hz) and a loudness (0 to 1 of its own; -1 leaves it). */
  glide(id: number, hz: number, level?: number): void
  /** Moves a held tone to a place while it sounds, and sets how loud it is against how it began (0 to 2; -1 leaves it). Says how loud the place is heard (0 if too far to hear). */
  place(id: number, at: readonly [number, number, number], reach?: number, level?: number): number
  /** What the audio thread last said of itself, once a second. */
  readonly told: Told | null
  /** What this thread has spent on sound, ms a frame, smoothed. */
  readonly spent: number
  /** The racing mix: set what the race is doing (`racing`) and the tiers duck and dull as `mixer.ts` says. Optional for offline test doubles. */
  readonly mixer?: Mixer
  /** A node everything passes, for a meter or a recorder. */
  readonly out: AudioNode
  /** Google AI (Lyria 3 / Flow Music) audio playback layer (optional for offline test doubles). */
  readonly ai?: AiAudio
  /** Attaches or clears a live voxel-acoustics probe used by `hear()` for wall occlusion and breach diffraction. */
  vehicleAcoustics?(packet: Float32Array, dt: number): void
  setAcoustics?(probe: AcousticProbe | null): void
  /** Applies a 20-float Rust `RoomSignature` buffer atomically to the synthesiser's room FDN and early-reflection taps. */
  acoustics?(room: RoomAcoustics | Float32Array): void
  /** Permanently silences and suspends audio for this session (e.g. after fatal GPU loss) so visibility/touch never wakes it. */
  silence?(): void
  /** Reads persisted Master / SFX / Music volume levels and quick Mute flag (#1085). */
  getVolume?(): AudioPrefs
  /** Updates one or more volume sliders or Mute state, applying cleanly to all buses & external streams. */
  setVolume?(patch: AudioPrefsPatch): AudioPrefs
  /** Subscribes to volume or mute changes (used by external radio providers and UI sync). */
  subscribeVolume?(fn: (prefs: AudioPrefs) => void): () => void
  flush(): void
}

export interface SoundOpts {
  vehicleAcoustics?: boolean
  /** Override URL for `ai/manifest.json` (used by tests). */
  aiManifestUrl?: string
  /** Initial playback mode ('ai' uses Google AI assets when present; 'synth' forces procedural AudioWorklet). */
  aiMode?: 'ai' | 'synth'
  /** Optional live voxel-acoustics probe for real-time wall occlusion and breach diffraction. */
  acoustics?: AcousticProbe | null
  /** Optional initial Master/SFX/Music/Mute override (tests). */
  audioPrefs?: AudioPrefsPatch
  /** Set false in tests to avoid persisting volume changes to `save.prefs`. */
  persistVolumes?: boolean
}

export async function sound(opts: SoundOpts = {}): Promise<Sound> {
  // The page says it plays sound, as a player would: otherwise an iPhone's ringer switch silences it (WebKit bug 237322).
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
  if (session) try { session.type = 'playback' } catch { /* an older Safari: the switch decides */ }
  const context = new AudioContext({ latencyHint: 'interactive' })
  await context.audioWorklet.addModule(new URL('./dsp.ts', import.meta.url))
  const vehicle = opts.vehicleAcoustics === true
  const node = new AudioWorkletNode(context, 'village-voice', { processorOptions: { vehicle }, numberOfInputs: vehicle ? 1 : 0, numberOfOutputs: 1, outputChannelCount: [2] })
  const ai = createAiAudio(context, { vehicleInput: vehicle ? node : undefined, manifestUrl: opts.aiManifestUrl, initialMode: opts.aiMode })
  // Merge AudioWorklet synth and Google AI sample/music buses into one master ceiling stage (-1 dBFS) -> out -> destination.
  const mix = context.createGain()
  const limiter = context.createWaveShaper()
  limiter.curve = makeCeilingCurve()
  limiter.oversample = 'none'
  const out = context.createGain()
  node.connect(mix)
  ai.out.connect(mix)
  mix.connect(limiter)
  limiter.connect(out)
  out.connect(context.destination)
  let told: Told | null = null
  // Bound the control queue to one in-flight update and the latest frame.
  let vehicleBusy = false, latestVehicle: Float32Array | null = null, latestDt = 0
  const sendVehicle = (packet: Float32Array, dt: number) => {
    if (vehicleBusy) { latestVehicle = packet; latestDt = dt; return }
    vehicleBusy = true
    node.port.postMessage({ vehicle: packet, dt })
  }
  node.port.onmessage = (e: MessageEvent<Told | 'stats-ready' | 'vehicle-ready'>) => {
    if (e.data === 'vehicle-ready') {
      vehicleBusy = false
      if (latestVehicle) { sendVehicle(latestVehicle, latestDt); latestVehicle = null }
      return
    }
    if (e.data === 'stats-ready') node.port.postMessage('stats')
    else told = e.data
  }

  // Any touch or key starts it, and starts it again after a call, a lock or a switch of apps has stopped it.
  // Tab backgrounding (`visibilitychange` hidden, `pagehide`, `freeze`) suspends cleanly without mutating saved mute prefs.
  let volumePrefs: AudioPrefs = opts.audioPrefs ? sanitizeAudioPrefs(opts.audioPrefs, loadAudioPrefs()) : loadAudioPrefs()
  const persistVolumes = opts.persistVolumes !== false
  const volumeListeners = new Set<(prefs: AudioPrefs) => void>()
  let hidden = typeof document !== 'undefined' ? Boolean(document.hidden) : false
  let silenced = false
  const targetOutGain = () => (silenced || hidden || volumePrefs.muted ? 0 : 1)
  out.gain.setValueAtTime(targetOutGain(), context.currentTime)
  const wake = () => {
    if (silenced || hidden) return
    if (session) try { if (session.type !== 'playback') session.type = 'playback' } catch { /* an older Safari: the switch decides */ }
    if ((context.state as string) !== 'running') void context.resume().catch(() => {})
  }
  const wakeTypes = ['pointerup', 'touchend', 'click', 'keydown'] as const
  const lifecycleAbort = typeof AbortController === 'function' ? new AbortController() : null
  const listenOpts = lifecycleAbort ? { capture: true, passive: true, signal: lifecycleAbort.signal } : { capture: true, passive: true }
  for (const type of wakeTypes) addEventListener(type, wake, listenOpts)
  // If audio init was deferred past first picture and the visitor already interacted meanwhile, resume right away.
  if (navigator.userActivation?.hasBeenActive) wake()
  const syncVisibility = (isHidden: boolean) => {
    hidden = isHidden
    try { out.gain.setTargetAtTime(targetOutGain(), context.currentTime, 0.008) } catch { /* context closed */ }
    if (hidden || silenced) void context.suspend().catch(() => {})
    else if (navigator.userActivation?.hasBeenActive ?? true) wake()
  }
  const onVis = () => syncVisibility(typeof document !== 'undefined' ? Boolean(document.hidden) : false)
  const onPageHide = () => syncVisibility(true)
  const onPageShow = () => syncVisibility(typeof document !== 'undefined' ? Boolean(document.hidden) : false)
  const onStateChange = () => {
    if (!silenced && !hidden && (context.state as string) === 'suspended' && (navigator.userActivation?.hasBeenActive ?? false)) {
      wake()
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVis, lifecycleAbort ? { signal: lifecycleAbort.signal } : undefined)
    document.addEventListener('freeze', onPageHide, lifecycleAbort ? { signal: lifecycleAbort.signal } : undefined)
    document.addEventListener('resume', onPageShow, lifecycleAbort ? { signal: lifecycleAbort.signal } : undefined)
  }
  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', onPageHide, lifecycleAbort ? { signal: lifecycleAbort.signal } : undefined)
    addEventListener('pageshow', onPageShow, lifecycleAbort ? { signal: lifecycleAbort.signal } : undefined)
  }
  context.addEventListener?.('statechange', onStateChange)
  const silence = () => {
    if (silenced) return
    silenced = true
    lifecycleAbort?.abort()
    for (const type of wakeTypes) removeEventListener(type, wake, { capture: true })
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVis)
      document.removeEventListener('freeze', onPageHide)
      document.removeEventListener('resume', onPageShow)
    }
    if (typeof removeEventListener === 'function') {
      removeEventListener('pagehide', onPageHide)
      removeEventListener('pageshow', onPageShow)
    }
    context.removeEventListener?.('statechange', onStateChange)
    try { out.gain.setValueAtTime(0, context.currentTime) } catch { /* context closed */ }
    void context.suspend().catch(() => {})
  }

  const ids = new Map<Patch, number>(), spare: number[] = []
  let last = 0
  const id = (p: Patch) => {
    let n = ids.get(p)
    if (n === undefined) { n = spare.pop() ?? ++last; ids.set(p, n); node.port.postMessage({ define: [n, compile(p)] }) }
    return n
  }
  const ear = { at: [0, 0, 0] as [number, number, number], right: [1, 0] as [number, number], ahead: [0, -1] as [number, number] }
  let probe: AcousticProbe | null = opts.acoustics ?? null
  let roomEnclosure = 0
  // Multi-entry 2.4 m spatial cache for one-shot acoustic paths so demolition rubble/impact bursts share a single
  // diffraction probe per crater instead of running synchronous 40-opening probes for every bounce (#2855).
  const PATH_CELL = 24
  const PATH_CACHE_MAX = 64
  const PATH_CACHE_TTL_S = 0.30
  const PATH_DIRECT_CACHE_TTL_S = 0.15
  const PATH_EAR_MOVE_CELLS = 16
  const MAX_FULL_ONESHOT_PROBES_PER_FRAME = 1
  const MAX_ONESHOT_SEARCHES_PER_FRAME = 3
  const MAX_EXTRA_ONESHOT_PROBES_PER_FRAME = 0
  interface OneShotPath {
    qx: number; qy: number; qz: number
    atSec: number
    transmission: number; occlusion: number; diffraction: number; cutoffHz: number; directTransmission: number
    dirX: number; dirY: number; dirZ: number
    full: boolean
  }
  const pathCache = new Map<string, OneShotPath>()
  let pathCacheEarX = NaN, pathCacheEarY = NaN, pathCacheEarZ = NaN
  let lastEarX = NaN, lastEarY = NaN, lastEarZ = NaN, lastEarMs = NaN
  let earMovingFrames = 0
  let oneShotProbesThisFrame = 0
  let oneShotSearchesThisFrame = 0
  let oneShotExtraProbesThisFrame = 0
  const oneShotDir: [number, number, number] = [0, 0, -1]
  let notes: number[] = [], sets: number[] = [], spent = 0, held = 1
  /** Held notes that are recordings, by name: each with what lets it go. */
  const sampled = new Map<number, () => void>()
  // The racing mix. The synthesiser ducks its own tiers from `DUCK` (before the room); the sample layer is told the same
  // gains by scaling the levels it was asked for, so one mixer rules both and neither is ducked twice (the synthesiser is
  // given what was asked, the samples what was asked times the tier's gain).
  const racing = mixer()
  // The sample layer starts its music bus at 0.95 and nothing may ask for it before the radio does, so the duck starts from there.
  const raw = new Float32Array(54), seen = Float32Array.of(1, 1, 1, OPEN_HZ, OPEN_HZ, OPEN_HZ), sent = new Float32Array(54)
  const workletSent = new Float32Array(54).fill(NaN)
  raw[SET.master] = 1
  raw[SET.world] = 1
  raw[SET.play] = 1
  raw[SET.head] = 1
  raw[SET.music] = 0.95
  const userGainOf = (which: number): number => {
    if (which === SET.master) return volumePrefs.muted ? 0 : volumePrefs.master
    if (which === SET.world || which === SET.play || which === SET.head) return volumePrefs.sfx
    if (which === SET.music) return volumePrefs.music
    return 1
  }
  sent[SET.music] = raw[SET.music] * userGainOf(SET.music)
  const tierOf = new Int8Array(54).fill(-1)
  for (const w of [SET.rain, SET.wind, SET.fire, SET.surf, SET.waymoAvas, SET.policeSiren]) tierOf[w] = TIER.ambience
  tierOf[SET.rumble] = TIER.world; tierOf[SET.music] = TIER.radio
  let mixAt = context.currentTime
  const duckTargets = [DUCK.world, DUCK.radio, DUCK.ambience, DUCK.worldLp, DUCK.radioLp, DUCK.ambienceLp]
  const mixStep = () => {
    const t = context.currentTime, dt = t - mixAt
    mixAt = t
    if (!(dt > 0)) return
    racing.step(dt)
    const g = racing.gain, c = racing.cutoff
    for (let k = 0; k < 6; k++) {
      const v = k < 3 ? g[k + 1] : c[k - 2]
      if (Math.abs(v - seen[k]) > (k < 3 ? 0.002 : 4) || (v === (k < 3 ? 1 : OPEN_HZ) && seen[k] !== v)) {
        seen[k] = v; sets.push(duckTargets[k], v)
        if (k === 2) ai.ambienceGain(v)
        // The sample layer is dulled by the same cutoffs: the music bus for the radio, the city's own beds for the ambience.
        if (k === 4) ai.lowpass('radio', v); else if (k === 5) ai.lowpass('ambience', v)
      }
    }
    // What the sample layer plays is scaled the same way, when the scale moved.
    for (let w = 0; w < raw.length; w++) {
      const tier = tierOf[w]
      if (tier < 0) continue
      const u = userGainOf(w)
      const v = raw[w] * g[tier] * u
      if (Math.abs(v - sent[w]) > 0.002 * Math.max(1, raw[w] * u)) { sent[w] = v; ai.set(w, v) }
    }
  }

  const clearPathCache = () => {
    pathCache.clear()
    pathCacheEarX = NaN
    lastEarX = NaN; lastEarY = NaN; lastEarZ = NaN; lastEarMs = NaN
    earMovingFrames = 0
    oneShotProbesThisFrame = 0
    oneShotSearchesThisFrame = 0
    oneShotExtraProbesThisFrame = 0
  }
  const kept = createKeptPaths()
  const hear = (at: readonly [number, number, number], reach = 4, goesOn = '') => {
    const dx = (at[0] - ear.at[0]) / M, dy = (at[1] - ear.at[1]) / M, dz = (at[2] - ear.at[2]) / M, far = Math.hypot(dx, dy, dz), flat = Math.hypot(dx, dz) || 1
    // Half as loud at its reach, and so on outward; nothing at all past sixty times that, faded so that nothing switches off.
    const most = reach * 60, gain = far >= most ? 0 : (reach / (reach + far)) * Math.min(1, (most - far) / (most * 0.2))
    // A thing close by is all round the head: it goes to one side only as it gets some way off. Behind is a little duller.
    const side = ((dx * ear.right[0] + dz * ear.right[1]) / flat) * Math.min(1, far / 1.5) * 0.9, front = (dx * ear.ahead[0] + dz * ear.ahead[1]) / flat
    // Air and the ground between take the top off what is far: half of it by 60 m, nearly all by half a kilometre.
    const base = { gain, pan: side, lp: (400 + 19600 * Math.exp(-far / 90)) * (front < 0 ? 0.75 + 0.25 * (1 + front) : 1), late: far / SPEED, far }
    if (probe && base.gain >= 0.002 && far > 0.35) {
      const through = probe
      const nowSec = performance.now() / 1000
      if (goesOn) return applyPathToHear(base, kept.path(goesOn, at, nowSec, () => through.searchPath?.(at, ear.at, Math.min(most * M, 1200)) ?? { path: through.probePath(at, ear.at, Math.min(most * M, 1200)), done: true, step() {} }), ear.right)
      if (!Number.isFinite(pathCacheEarX)
        || Math.abs(ear.at[0] - pathCacheEarX) + Math.abs(ear.at[1] - pathCacheEarY) + Math.abs(ear.at[2] - pathCacheEarZ) > PATH_EAR_MOVE_CELLS) {
        pathCache.clear()
        pathCacheEarX = ear.at[0]; pathCacheEarY = ear.at[1]; pathCacheEarZ = ear.at[2]
      }
      const qx = Math.floor(at[0] / PATH_CELL), qy = Math.floor(at[1] / PATH_CELL), qz = Math.floor(at[2] / PATH_CELL)
      const key = `${qx},${qy},${qz}`
      let entry = pathCache.get(key)
      if (entry && nowSec - entry.atSec > (entry.full ? PATH_CACHE_TTL_S : PATH_DIRECT_CACHE_TTL_S)) {
        pathCache.delete(key)
        entry = undefined
      }
      if (!entry) {
        const fastMoving = earMovingFrames >= 3
        const overFullCap = oneShotProbesThisFrame >= MAX_FULL_ONESHOT_PROBES_PER_FRAME
        const overSearchCap = oneShotSearchesThisFrame >= MAX_ONESHOT_SEARCHES_PER_FRAME
        // Under heavy burst load, first check if a fresh neighboring cell (within ~4.8 m) already resolved a path.
        if (overFullCap || overSearchCap || fastMoving || far > 18) {
          let best: OneShotPath | undefined
          let bestD2 = 10 // <= 3 quantized cells (~4.8 m)
          for (const e of pathCache.values()) {
            const ttl = e.full ? PATH_CACHE_TTL_S : PATH_DIRECT_CACHE_TTL_S
            if (nowSec - e.atSec > ttl) continue
            if (!overSearchCap && !e.full) continue
            const d2 = (e.qx - qx) ** 2 + (e.qy - qy) ** 2 + (e.qz - qz) ** 2
            if (d2 < bestD2) { bestD2 = d2; best = e }
          }
          if (best) entry = best
        }
        if (!entry) {
          if (overSearchCap && (overFullCap || fastMoving || far > 18)) {
            return base
          }
          const maxDist = Math.min(most * M, 1200)
          let p: PathAcoustics
          let full = true
          // While driving/moving fast (earMovingFrames >= 3), for distant one-shots (> 18 m),
          // or on burst overflow, start with fast direct-line `searchPath` (~0.05 ms) instead of a synchronous
          // 40-opening diffraction search (~5.9 ms), stepping at most one 8-opening ring for nearby occluded bursts (#2855).
          if (through.searchPath && (overFullCap || fastMoving || far > 18)) {
            oneShotSearchesThisFrame++
            const direct = through.searchPath(at, ear.at, maxDist)
            if ((fastMoving || far > 18) && !direct.done && !overFullCap && far <= 25 && base.gain >= 0.08) {
              direct.step()
              oneShotProbesThisFrame++
              full = true
            } else {
              full = direct.done
            }
            p = direct.path
            if (!full && base.gain * p.transmission < 0.003 && oneShotExtraProbesThisFrame < MAX_EXTRA_ONESHOT_PROBES_PER_FRAME) {
              p = through.probePath(at, ear.at, maxDist)
              oneShotExtraProbesThisFrame++
              full = true
            }
          } else {
            p = through.probePath(at, ear.at, maxDist)
            oneShotProbesThisFrame++
          }
          if (pathCache.size >= PATH_CACHE_MAX) {
            const oldest = pathCache.keys().next().value
            if (oldest !== undefined) pathCache.delete(oldest)
          }
          entry = {
            qx, qy, qz, atSec: nowSec,
            transmission: p.transmission, occlusion: p.occlusion, diffraction: p.diffraction,
            cutoffHz: p.cutoffHz, directTransmission: p.directTransmission,
            dirX: p.apparentDir[0], dirY: p.apparentDir[1], dirZ: p.apparentDir[2],
            full,
          }
          pathCache.set(key, entry)
        }
      }
      oneShotDir[0] = entry.dirX; oneShotDir[1] = entry.dirY; oneShotDir[2] = entry.dirZ
      return applyPathToHear(base, {
        transmission: entry.transmission,
        occlusion: entry.occlusion,
        diffraction: entry.diffraction,
        cutoffHz: entry.cutoffHz,
        directTransmission: entry.directTransmission,
        apparentDir: oneShotDir,
      }, ear.right)
    }
    return base
  }
  const flush = () => {
    if (notes.length) { node.port.postMessage({ notes: Float64Array.from(notes) }); notes = [] }
    if (sets.length) { node.port.postMessage({ set: sets }); sets = [] }
  }
  const play = (patch: Patch, how: Play = {}, name = 0) => {
    if (context.state !== 'running') return false
    const t0 = performance.now()
    let gain = how.gain ?? 1, pan = how.pan ?? 0, lp = 0, late = 0, send = how.room ?? 0
    if (how.at) {
      const h = hear(how.at, how.reach)
      if (h.gain < 0.002) return false
      gain = h.gain; pan = h.pan; lp = h.lp; late = how.travels === false ? 0 : h.late
      // What is far is heard more off the town than straight; enclosed spaces feed more into early reflections and FDN.
      send = Math.min(0.65, 0.08 + h.far / 120 + roomEnclosure * 0.22)
    }
    const busId = how.bus ?? BUS.world
    const whenSec = (how.when ?? context.currentTime + (how.after ?? 0)) + late
    // One-shot built-in cues use Google AI generated/sliced audio when available; held notes, playable instruments,
    // custom realm-rule patches, explicit synth-forced calls, and ungenerated cues fall back seamlessly to AudioWorklet synthesis.
    if (name === 0 && (!how.synth || how.sampleOnly)) {
      const cue = cueOf(patch)
      const tier = busId === BUS.world ? TIER.world : busId === BUS.ambient ? TIER.ambience : -1
      const dull = tier < 0 ? OPEN_HZ : racing.cutoff[tier]
      if (cue && ai.playSfx(cue, {
        gain: tier < 0 ? gain : gain * racing.gain[tier],
        pan,
        lp: dull < OPEN_HZ ? (lp > 0 ? Math.min(lp, dull) : dull) : lp,
        when: whenSec,
        bus: busId === BUS.impact || busId === BUS.ambient ? BUS.world : busId,
        size: how.size ?? 1,
        force: how.force ?? 0.7,
        dur: how.dur,
        fade: how.fade,
        pitch: how.pitch,
        basePitch: patch.pitch,
      })) {
        spent += (performance.now() - t0 - spent) * 0.05
        return true
      }
      if (how.sampleOnly || ((cue === 'hit_concrete' || cue === 'hit_steel' || cue === 'break_glass') && ai.hasCue(cue))) return false
    }
    const when = whenSec * context.sampleRate
    notes.push(when, id(patch), how.pitch ?? 0, how.size ?? 1, how.force ?? 0.7, how.dur ?? 0, gain * Math.sqrt(0.5 * (1 - pan)) * 1.25, gain * Math.sqrt(0.5 * (1 + pan)) * 1.25, lp, send, how.bus ?? BUS.world, name)
    // What is played by hand does not wait for the frame, nor does what is heard in the head (a spell's own sounds).
    if (how.bus === BUS.play || how.bus === BUS.head) flush()
    spent += (performance.now() - t0 - spent) * 0.05
    return true
  }
  const applyBus = (which: number, value = which >= 0 && which < raw.length ? raw[which] : 1) => {
    const u = userGainOf(which)
    const tier = which >= 0 && which < tierOf.length ? tierOf[which] : -1
    const aiVal = (tier < 0 ? value : value * racing.gain[tier]) * u
    if (tier >= 0 && which >= 0 && which < sent.length) sent[which] = aiVal
    const handledByAi = ai.set(which, aiVal)
    const outVal = handledByAi ? 0 : value * u
    if (which < 0 || which >= workletSent.length || workletSent[which] !== outVal) {
      if (which >= 0 && which < workletSent.length) workletSent[which] = outVal
      sets.push(which, outVal)
    }
  }
  const applyUserVolumes = (doFlush: boolean) => {
    try { out.gain.setTargetAtTime(targetOutGain(), context.currentTime, 0.012) } catch { /* context closed */ }
    for (const w of [SET.master, SET.world, SET.play, SET.head, SET.music]) applyBus(w)
    if (doFlush) flush()
  }
  applyUserVolumes(true)
  return {
    context, out, ai, mixer: racing,
    get running() { return context.state === 'running' },
    get told() { return told },
    get spent() { return spent },
    hear, flush,
    play,
    head: (patch, how = {}) => play(patch, { ...how, at: undefined, bus: BUS.head }),
    forget(patch) { const n = ids.get(patch); if (n !== undefined) { ids.delete(patch); spare.push(n) } },
    hold(patch, how = {}) { const name = ++held + 1; return play(patch, { bus: BUS.play, ...how }, name) ? name : 0 },
    holdSample(patch, how = {}) {
      const cue = cueOf(patch)
      const stop = cue ? ai.holdSfx(cue, { gain: how.gain ?? 1, force: how.force ?? 0.7 }) : null
      if (!stop) return 0
      const name = ++held + 1
      sampled.set(name, stop)
      return name
    },
    release(id) {
      const stop = sampled.get(id)
      if (stop) { sampled.delete(id); stop() }
      else if (id) node.port.postMessage({ release: id })
    },
    glide(id, hz, level = -1) { if (id) node.port.postMessage({ glide: [id, hz, level] }) },
    place(id, at, reach, level = -1) {
      const h = hear(at, reach, id ? `held ${id}` : '')
      if (id) node.port.postMessage({ place: [id, h.gain * Math.sqrt(0.5 * (1 - h.pan)) * 1.25, h.gain * Math.sqrt(0.5 * (1 + h.pan)) * 1.25, h.lp, Math.min(0.5, 0.08 + h.far / 120), level] })
      return h.gain
    },
    listen(eye, yaw) {
      const nowMs = performance.now()
      if (Number.isFinite(lastEarX)) {
        const dtSec = (nowMs - lastEarMs) / 1000
        if (dtSec >= 0.004 && dtSec <= 0.25) {
          const speedCells = Math.hypot(eye[0] - lastEarX, eye[1] - lastEarY, eye[2] - lastEarZ) / dtSec
          if (speedCells > 40) earMovingFrames = Math.min(earMovingFrames + 1, 8)
          else earMovingFrames = Math.max(0, earMovingFrames - 1)
        } else if (dtSec > 0.25) {
          earMovingFrames = 0
        }
      }
      lastEarX = eye[0]; lastEarY = eye[1]; lastEarZ = eye[2]; lastEarMs = nowMs
      ear.at = [eye[0], eye[1], eye[2]]
      ear.right = [Math.cos(yaw), Math.sin(yaw)]
      ear.ahead = [Math.sin(yaw), -Math.cos(yaw)]
      oneShotProbesThisFrame = 0
      oneShotSearchesThisFrame = 0
      oneShotExtraProbesThisFrame = 0
      if (Number.isFinite(pathCacheEarX)
        && Math.abs(eye[0] - pathCacheEarX) + Math.abs(eye[1] - pathCacheEarY) + Math.abs(eye[2] - pathCacheEarZ) > PATH_EAR_MOVE_CELLS) {
        pathCache.clear()
        pathCacheEarX = NaN
      }
      kept.frame(nowMs / 1000)
      mixStep()
      flush()
    },
    setAcoustics(next) {
      probe = next
      clearPathCache()
      kept.clear()
    },
    vehicleAcoustics: vehicle ? sendVehicle : undefined,
    acoustics(room) {
      const raw = room instanceof Float32Array ? room : room.raw
      if (raw.length >= 1 && Number.isFinite(raw[0])) roomEnclosure = Math.max(0, Math.min(1, raw[0]))
      node.port.postMessage({ acoustics: raw })
    },
    ...worldHushControl((which, value) => {
      if (which === ACOUSTIC.enclosure && Number.isFinite(value)) roomEnclosure = Math.max(0, Math.min(1, value))
      if (which >= 0 && which < raw.length) raw[which] = value
      applyBus(which, value)
    }),
    getVolume() { return { ...volumePrefs } },
    setVolume(patch) {
      volumePrefs = sanitizeAudioPrefs({ ...volumePrefs, ...patch }, volumePrefs)
      if (persistVolumes) saveAudioPrefs(volumePrefs)
      applyUserVolumes(true)
      for (const fn of volumeListeners) fn(volumePrefs)
      return { ...volumePrefs }
    },
    subscribeVolume(fn) {
      volumeListeners.add(fn)
      return () => { volumeListeners.delete(fn) }
    },
    hush(bus) {
      if (bus === BUS.music) ai.hushMusic(0.08)
      node.port.postMessage({ hush: bus })
    },
    silence,
  }
}

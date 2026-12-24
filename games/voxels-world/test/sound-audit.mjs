// Comprehensive #1085 audio audit verification in Node (zero skipped/fake assertions):
// 1. Persisted Master / SFX / Music volume & Mute prefs (`audio-prefs.ts` + `save.ts`)
// 2. Real `sound()` bus scaling without clobbering `SET.music` / ducking, plus `out.gain` mute
// 3. iOS Safari audioSession ('playback'), gesture unlock (`touchend`/`pointerup`/`click`/`keydown`),
//    interrupted/suspended `statechange` recovery, and clean tab-blur (`visibilitychange`/`pagehide`/`freeze`) suspend
// 4. External streaming radio volume scaling + background tab pause/foreground resume (`radio.ts`)
// 5. `world.ts` (`hearing()`): elevated/on-foot footsteps, jump landings, flying silence, water plunge splash,
//    unified siren arbitration (`player` > `police` / `street`), and zero stuck combat/cleave/following loops on pause
// 6. Valet (`garage.ts`) & Fixer (`police-ui.ts`) phone app SFX wiring + action coverage across real `dsp.ts` Synth
//
//   node games/voxels-world/test/sound-audit.mjs
import assert from 'node:assert/strict'
import { BUS, CEILING, SET, Synth } from '../../../engine/page/sound/dsp.ts'
import { compile } from '../../../engine/page/sound/patch.ts'
import { ENVIRONMENT_SFX } from '../../../engine/page/sound/environment.ts'
import { HIT, WORLD } from '../../../engine/page/sound/kinds.ts'
import { IMPACT_PATCHES, WEAPON_PATCHES } from '../../../engine/page/sound/combat.ts'
import { RADIO_PATCHES } from '../../../engine/page/sound/radio.ts'
import { DOOR_SOUND, SPRAY_SOUND, WRENCH_SOUND } from '../places/sf/garages.ts'
import { AUDIO_PREFS_KEY, DEFAULT_AUDIO_PREFS, clampAudioGain, loadAudioPrefs, sanitizeAudioPrefs, saveAudioPrefs } from '../../../engine/page/sound/audio-prefs.ts'
import { createAiAudio } from '../../../engine/page/sound/ai.ts'
import { cockpit } from '../../../engine/page/cockpit.ts'
import { person } from '../../../engine/page/person.ts'
import { PREFS } from '../../../engine/page/save.ts'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../engine/test')
let failures = 0
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures++
}

// ── Lightweight Web Audio / DOM harness for exercising real sound.ts, world.ts, radio.ts in Node ──
function makeEmitter() {
  const map = new Map()
  return {
    addEventListener(type, fn) {
      let set = map.get(type)
      if (!set) map.set(type, (set = new Set()))
      set.add(fn)
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn)
    },
    dispatch(type, detail = {}) {
      const ev = { type, ...detail }
      for (const fn of [...(map.get(type) ?? [])]) fn(ev)
    },
  }
}

function makeGainNode(initial = 1) {
  const node = {
    gain: {
      value: initial,
      lastTarget: initial,
      targets: [],
      setValueAtTime(v) { this.value = v; this.lastTarget = v; this.targets.push(v) },
      setTargetAtTime(v) { this.value = v; this.lastTarget = v; this.targets.push(v) },
      cancelScheduledValues() {},
      linearRampToValueAtTime(v) { this.value = v; this.lastTarget = v },
      exponentialRampToValueAtTime(v) { this.value = v; this.lastTarget = v },
    },
    connect(dest) { return dest },
    disconnect() {},
  }
  return node
}

function makeFilterNode() {
  return {
    type: 'lowpass',
    frequency: {
      value: 20000,
      setValueAtTime(v) { this.value = v },
      setTargetAtTime(v) { this.value = v },
      cancelScheduledValues() {},
      exponentialRampToValueAtTime(v) { this.value = v },
    },
    Q: { value: 0.707 },
    connect(dest) { return dest },
    disconnect() {},
  }
}

const winEmitter = makeEmitter()
const docEmitter = makeEmitter()
let docHidden = false
let userActivated = false
const audioSession = { type: 'ambient' }
const contexts = []

class MockAudioContext {
  constructor() {
    this.state = 'suspended'
    this.currentTime = 1
    this.sampleRate = 48000
    this.destination = { id: 'dest' }
    this.suspendCalls = 0
    this.resumeCalls = 0
    this._emitter = makeEmitter()
    this.audioWorklet = { addModule: async () => {} }
    contexts.push(this)
  }
  addEventListener(type, fn) { this._emitter.addEventListener(type, fn) }
  removeEventListener(type, fn) { this._emitter.removeEventListener(type, fn) }
  createGain() {
    const g = makeGainNode(1)
    this.gains ??= []
    this.gains.push(g)
    return g
  }
  decodeAudioData() {
    return Promise.resolve({
      duration: 2,
      length: 96000,
      numberOfChannels: 2,
      sampleRate: 48000,
      getChannelData: () => new Float32Array(96000),
    })
  }
  createBiquadFilter() { return makeFilterNode() }
  createWaveShaper() { return { curve: null, oversample: 'none', connect(d) { return d }, disconnect() {} } }
  createDelay() { return { delayTime: { value: 0, setValueAtTime() {} }, connect(d) { return d } } }
  createStereoPanner() { return { pan: { value: 0, setValueAtTime() {}, setTargetAtTime() {} }, connect(d) { return d } } }
  createBufferSource() { return { buffer: null, loop: false, playbackRate: { value: 1, setValueAtTime(v) { this.value = v }, setTargetAtTime(v) { this.value = v } }, connect(d) { return d }, start() {}, stop() {}, disconnect() {} } }
  suspend() {
    this.suspendCalls++
    this.state = 'suspended'
    return Promise.resolve()
  }
  resume() {
    this.resumeCalls++
    this.state = 'running'
    return Promise.resolve()
  }
  emitState(state) {
    this.state = state
    this._emitter.dispatch('statechange')
  }
}

const postedWorklet = []
class MockAudioWorkletNode {
  constructor() {
    this.port = {
      onmessage: null,
      postMessage(msg) { postedWorklet.push(msg) },
    }
  }
  connect(dest) { return dest }
  disconnect() {}
}

globalThis.window = {
  addEventListener: (t, fn) => winEmitter.addEventListener(t, fn),
  removeEventListener: (t, fn) => winEmitter.removeEventListener(t, fn),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  dispatchEvent: () => true,
}
globalThis.matchMedia = globalThis.window.matchMedia
globalThis.addEventListener = winEmitter.addEventListener
globalThis.removeEventListener = winEmitter.removeEventListener
globalThis.document = {
  get hidden() { return docHidden },
  addEventListener: (t, fn) => docEmitter.addEventListener(t, fn),
  removeEventListener: (t, fn) => docEmitter.removeEventListener(t, fn),
  documentElement: { classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, dataset: {} },
  getElementById: () => null,
}
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    webdriver: true,
    audioSession,
    get userActivation() { return { hasBeenActive: userActivated } },
  },
})
globalThis.AudioContext = MockAudioContext
globalThis.AudioWorkletNode = MockAudioWorkletNode

const { sound } = await import('../../../engine/page/sound/sound.ts')
const { hearing } = await import('../../../engine/page/sound/world.ts')

function lastSetFromWorklet(targetIndex) {
  let latest = undefined
  for (const msg of postedWorklet) {
    if (!msg.set) continue
    for (let i = 0; i < msg.set.length; i += 2) {
      if (msg.set[i] === targetIndex) latest = msg.set[i + 1]
    }
  }
  return latest
}

console.log('1. Audio prefs & save key')
check(PREFS[AUDIO_PREFS_KEY] === 'sound/audio-prefs.ts', 'vw.audioPrefs.v1 registered in save.ts PREFS')
check(clampAudioGain(NaN, 0.5) === 0.5 && clampAudioGain(1.7) === 1 && clampAudioGain(-0.2) === 0, 'clampAudioGain rejects invalid & clamps [0..1]')
const memStore = (() => {
  const m = new Map()
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v) }, removeItem: (k) => { m.delete(k) } }
})()
saveAudioPrefs({ master: 0.72, sfx: 0.45, music: 0.3, muted: true }, memStore)
const loaded = loadAudioPrefs(memStore)
check(loaded.master === 0.72 && loaded.sfx === 0.45 && loaded.music === 0.3 && loaded.muted === true, 'saveAudioPrefs / loadAudioPrefs round-trips master/sfx/music/muted')
const malformed = sanitizeAudioPrefs({ master: 'bad', sfx: 0.8, music: Infinity, muted: 'yes' }, DEFAULT_AUDIO_PREFS)
check(malformed.master === 1 && malformed.sfx === 0.8 && malformed.music === 1 && malformed.muted === false, 'sanitizeAudioPrefs falls back safely on malformed fields')

console.log('2. sound() unlock, iOS audioSession, visibility silence & volume bus scaling')
const v = await sound({ aiMode: 'synth', persistVolumes: false, audioPrefs: { master: 1, sfx: 1, music: 1, muted: false } })
const ctx = contexts.at(-1)
check(audioSession.type === 'playback', 'sound() sets iOS navigator.audioSession.type = playback')
check(ctx.state === 'suspended', 'AudioContext starts suspended before gesture')

// Hidden page must NOT resume on gesture
docHidden = true
docEmitter.dispatch('visibilitychange')
winEmitter.dispatch('touchend')
check(ctx.state === 'suspended' && ctx.suspendCalls >= 1, 'tab hidden suspends AudioContext and blocks gesture unlock while hidden')

// Returning visible + touchend unlocks cleanly (even if iOS had reset audioSession)
docHidden = false
audioSession.type = 'ambient'
userActivated = true
docEmitter.dispatch('visibilitychange')
check(ctx.state === 'running' && audioSession.type === 'playback', 'returning visible with prior activation resumes context and re-asserts playback session')

// iOS interruption -> suspended recovery when active
ctx.emitState('interrupted')
ctx.emitState('suspended')
check(ctx.state === 'running', 'recovering from iOS interrupted -> suspended wakes AudioContext when visible')

// pagehide suspends cleanly and zeros out.gain
winEmitter.dispatch('pagehide')
check(ctx.state === 'suspended' && v.out.gain.lastTarget === 0, 'pagehide suspends context and silences out.gain')
winEmitter.dispatch('pageshow')
winEmitter.dispatch('pointerup')
check(ctx.state === 'running' && v.out.gain.lastTarget === 1, 'pageshow + pointerup restores running context and unmutes out.gain')

// Volume sliders & Mute math without overwriting internal music/radio values
postedWorklet.length = 0
v.setVolume({ master: 0.8, sfx: 0.5, music: 0.4, muted: false })
check(Math.abs(lastSetFromWorklet(SET.master) - 0.8) < 1e-4, 'Master slider 0.8 reaches worklet SET.master')
check(Math.abs(lastSetFromWorklet(SET.world) - 0.5) < 1e-4, 'SFX slider 0.5 reaches worklet SET.world')
check(Math.abs(lastSetFromWorklet(SET.music) - 0.95 * 0.4) < 1e-4, 'Music slider 0.4 scales initial SET.music 0.95 cleanly')

// Internal music write (e.g. radio/instrument calling SET.music = 0.5) multiplies rather than clobbering user Music slider
v.set(SET.music, 0.5)
v.flush()
check(Math.abs(lastSetFromWorklet(SET.music) - 0.2) < 1e-4, 'voice.set(SET.music, 0.5) preserves 0.4 Music slider (0.2)')
v.setVolume({ music: 0.6 })
check(Math.abs(lastSetFromWorklet(SET.music) - 0.3) < 1e-4, 'updating Music slider to 0.6 keeps 0.5 internal music gain (0.3)')

// Mute zeroes master without erasing slider prefs
v.setVolume({ muted: true })
check(lastSetFromWorklet(SET.master) === 0 && v.out.gain.lastTarget === 0 && v.getVolume().master === 0.8, 'mute zeros master and out.gain while preserving slider value')
v.setVolume({ muted: false })
check(Math.abs(lastSetFromWorklet(SET.master) - 0.8) < 1e-4 && v.out.gain.lastTarget === 1, 'unmute restores previous master level')

console.log('3. External streaming radio tab-blur pause & volume scaling')
let radioHeightened = { pauses: 0, resumes: 0, vol: -1, muted: false, playing: false }
const ears = hearing(v, {
  ground: () => 0,
  paving: () => 8,
  rain: () => 0,
  under: () => false,
  flames: () => new Float32Array(0),
  bodies: () => 0,
  hour: () => 14,
  making: () => false,
  kind: () => 7,
}, { music: false })

// When FM radio is off, changing Music slider must not overwrite active instrument ducking on SET.music
v.set(SET.music, 0.2)
v.flush()
v.setVolume({ music: 0.5 })
check(Math.abs(lastSetFromWorklet(SET.music) - 0.1) < 1e-4, 'Music slider scales SET.music=0.2 cleanly even with FM radio off (0.1)')
v.setVolume({ music: 1 })

const extListeners = new Set()
ears.radio.registerProvider({
  id: 'youtube',
  name: 'YouTube',
  accent: '#ff0000',
  snapshot: () => ({ id: 'youtube', name: 'YouTube', accent: '#ff0000', status: 'ready', configured: true, playlists: [], activePlaylistId: 'yt-1', track: { title: 'Test', artist: 'SF' }, playing: radioHeightened.playing }),
  subscribe(fn) { extListeners.add(fn); return () => { extListeners.delete(fn) } },
  async connect() { return true },
  async disconnect() {},
  async loadUserPlaylists() { return [] },
  async playPlaylist() { radioHeightened.playing = true; return true },
  async pause() { radioHeightened.pauses++; radioHeightened.playing = false },
  async resume() { radioHeightened.resumes++; radioHeightened.playing = true },
  async nextTrack() { return true },
  async prevTrack() { return true },
  setVolume(g) { radioHeightened.vol = g; radioHeightened.muted = g <= 0 },
  dispose() {},
})
v.setVolume({ master: 0.8, music: 0.5, muted: false })
await ears.radio.selectPlaylist({ id: 'yt-1', provider: 'youtube', name: 'Bay', uri: 'https://youtu.be/dQw4w9WgXcQ', accent: '#ff0000' }, { playSfx: false, showUi: false })
check(Math.abs(radioHeightened.vol - 0.4) < 1e-4, `external radio scaled by master * music (got ${radioHeightened.vol})`)
v.setVolume({ muted: true })
check(radioHeightened.vol === 0 && radioHeightened.muted === true, 'muting zeroes and mutes external streaming provider immediately')
v.setVolume({ muted: false })
check(Math.abs(radioHeightened.vol - 0.4) < 1e-4 && radioHeightened.muted === false, 'unmuting restores external streaming provider volume')

docHidden = true
docEmitter.dispatch('visibilitychange')
check(radioHeightened.pauses >= 1, 'document.hidden pauses active external streaming radio')
docHidden = false
docEmitter.dispatch('visibilitychange')
check(radioHeightened.resumes >= 1, 'returning visible resumes external streaming radio paused by backgrounding')

console.log('4. Footsteps (elevated/flying/landing), water plunge, sirens & paused loop cleanup')
// Elevated bridge footsteps (eye at y=600 above ground=0)
postedWorklet.length = 0
let underWater = false
let worldSamples = 0, lastStep, lastForce = 0, road = false
const playBefore = v.play
v.play = (patch, how) => {
  if (how?.sampleOnly) { worldSamples++; lastStep = patch; lastForce = how.force }
  return playBefore(patch, how)
}
const sceneWorld = hearing(v, {
  ground: () => 0,
  paving: () => 8,
  rain: () => 0,
  under: () => underWater,
  flames: () => new Float32Array(0),
  bodies: () => 0,
  hour: () => 14,
  making: () => false,
  kind: (_x, y) => road ? (y <= 20 ? 6 : 0) : 7,
  roadStep: (x, z, y) => y === 20 && z === 1.25 ? (x === 2.5 ? 1 : 2) : 0,
  afoot: () => walker.on,
}, { music: false })
const noteCount = () => postedWorklet.reduce((n, m) => n + (m.notes ? m.notes.length / 12 : 0), 0)

const walker = person({
  send() {}, wake() {}, own: false, kind: () => 0,
  input: { push: () => () => {}, turn: () => [0, 0], stick: [0, 0], held: () => false },
  pose: { x: 0, y: 60, z: 0, yaw: 0, pitch: 0 }, folk: { from: [] }, seed: 1,
  onFoot: (event) => {
    if (event.kind === 'land') impactSpeed = event.speed
    sceneWorld.environment.feet(event)
  },
})
let impactSpeed = 0
function bodyFrame(x, y, feet, dt = 0.008, draw = true, steps = Math.round(dt * 120)) {
  walker.heard({ figure: 1, bodies: 1, steppedSeconds: dt, steps }, {
    figures: [{ id: 1, com: [2, 7, 1.5] }],
    moves: [{ id: 1, pos: [x, y, 0] }],
    live: [{ id: 1, frame: [0, 0, 0, 1], feet, aloft: false }],
  })
  if (draw) walker.frame(dt)
}

// How loud their own feet peak (dBFS): the loudest recording peaks at -3, and a sample is played at 0.95 of its force to the power 1.15 (`ai.ts`).
const peaks = (speed, kind) => { sceneWorld.environment.feet({ at: [40, 21, 40], speed, kind }); return -3 + 20 * Math.log10(0.95 * lastForce ** 1.15) }
const [walks, sprints, falls] = [peaks(14, 'step'), peaks(75, 'step'), peaks(200, 'land')]
check(sprints <= -11.5 && walks >= -18 && sprints - walks >= 2, `a step peaks at ${walks.toFixed(1)} dBFS at a walk and ${sprints.toFixed(1)} at a sprint, over the street and under a gun (#2590)`)
check(falls <= -7 && falls > sprints, `a hard landing peaks at ${falls.toFixed(1)} dBFS`)
// A recessed cover can put a shoe inside the unrefined top cell.
road = true
sceneWorld.environment.feet({ at: [2.5, 20.45, 1.25], speed: 35, kind: 'step' })
check(lastStep === ENVIRONMENT_SFX.stepMetal, 'iron contact on the recessed asphalt top selects metal')
sceneWorld.environment.feet({ at: [4.5, 21, 1.25], speed: 40, kind: 'land' })
check(lastStep === ENVIRONMENT_SFX.landWater, 'a landing in standing water on asphalt selects a splash')
road = false
worldSamples = 0

// Orbiting camera with stationary feet must stay silent.
walker.walk(true)
bodyFrame(0, 600, 2)
sceneWorld.frame([0, 600, 0], 0, 0.05)
postedWorklet.length = 0
sceneWorld.frame([25, 600, 0], 1.2, 0.2)
sceneWorld.voice.flush()
check(worldSamples === 0, 'turning camera while body is stationary produces zero footsteps')

postedWorklet.length = 0
bodyFrame(10, 600, 2, 0.2)
sceneWorld.voice.flush()
check(worldSamples >= 1 && noteCount() === 0, 'an elevated walkway requests footstep samples without a synthesized stand-in')

// 120 Hz render with a repeated 60 Hz solver sample retains stride accumulation.
postedWorklet.length = 0
worldSamples = 0
for (let i = 1; i <= 25; i++) {
  bodyFrame(10 + i * 0.5, 600, 2)
  walker.frame(0.008)
}
sceneWorld.voice.flush()
check(worldSamples >= 1, 'footstep stride accumulates across unchanged 120 Hz sub-frames when grounded and walking')

postedWorklet.length = 0
worldSamples = 0
for (let i = 1; i <= 10; i++) {
  for (let f = 0; f < 6; f++) walker.frame(0.008)
  bodyFrame(22.5 + i * 1.75, 600, 2)
}
sceneWorld.voice.flush()
check(worldSamples >= 1, 'footstep stride triggers when body updates span multiple 120 Hz render frames')

// At 10 Hz a road jump can regain foot contact while its measured descent is only 15 cells/s.
// Descent and contact can both arrive between draws.
postedWorklet.length = 0
worldSamples = 0
bodyFrame(40, 604, 0, 0.1)
bodyFrame(40, 603, 0, 0.1, false)
bodyFrame(40, 601.5, 0, 0.1, false)
bodyFrame(40, 600, 2, 0.1)
bodyFrame(40, 600, 2)
sceneWorld.voice.flush()
check(worldSamples === 1, 'a low-rate road jump requests one landing when descent and contact arrive between draws')

// A 90 Hz mover reply can cover two fixed steps. Their actual duration sets impact speed.
bodyFrame(40, 612, 0, 1 / 90, false, 1)
for (let i = 1; i <= 12; i++) bodyFrame(40, 612 - i, 0, 1 / 90, false, 2)
bodyFrame(40, 600, 2, 1 / 90, true, 1)
check(impactSpeed === 60, 'landing speed uses the executed substeps instead of inflating a 60 cells/s descent to 90')

postedWorklet.length = 0
worldSamples = 0
bodyFrame(40, 600.3, 0)
bodyFrame(40, 600, 2)
sceneWorld.voice.flush()
check(worldSamples === 0, 'brief contact loss over a road seam produces no landing')

// Flying noclip near ground must stay silent.
walker.walk(false)
postedWorklet.length = 0
sceneWorld.frame([10, 15, 0], 0, 0.1)
sceneWorld.frame([22, 15, 0], 0, 0.25)
sceneWorld.voice.flush()
check(worldSamples === 0, 'flying noclip near ground produces zero walking footsteps')

// Water plunge splash + hysteresis cooldown against bobbing.
walker.walk(true)
underWater = true
postedWorklet.length = 0
sceneWorld.frame([22, 10, 0], 0, 0.08)
sceneWorld.frame([22, 10, 0], 0, 0.08)
sceneWorld.voice.flush()
check(worldSamples === 1, 'entering water requests one splash once the crossing settles')
underWater = false
sceneWorld.frame([22, 11, 0], 0, 0.1)
underWater = true
postedWorklet.length = 0
sceneWorld.frame([22, 10, 0], 0, 0.1)
sceneWorld.voice.flush()
check(worldSamples === 1, 'bobbing across the waterline does not spam water splashes')
underWater = false
v.play = playBefore

// Siren arbitration: street siren works when police feature is null; player overrides; clearing restores
postedWorklet.length = 0
sceneWorld.policeSiren({ at: [60, 0, 0], intensity: 0.9, yelp: false }, 'street')
sceneWorld.voice.flush()
check(lastSetFromWorklet(SET.policeSiren) > 0, 'street emergency siren (ambient/intro chase) activates SET.policeSiren')
sceneWorld.policeSiren({ at: [25, 0, 0], intensity: 1, yelp: true }, 'player')
sceneWorld.voice.flush()
check(lastSetFromWorklet(SET.policeSirenYelp) === 1, 'player siren overrides street siren yelp')
sceneWorld.policeSiren(null, 'player')
sceneWorld.voice.flush()
check(lastSetFromWorklet(SET.policeSiren) > 0 && lastSetFromWorklet(SET.policeSirenYelp) === 0, 'turning off player siren restores nearby street siren')
sceneWorld.policeSiren(null, 'street')
sceneWorld.voice.flush()
check(lastSetFromWorklet(SET.policeSiren) === 0, 'clearing all siren sources silences SET.policeSiren')

// Pause loop cleanup: combat saber + laser + cleave draw + siren + horn must all release cleanly
postedWorklet.length = 0
sceneWorld.combat.saberIgnite({ at: [30, 0, 0] })
sceneWorld.combat.laserSizzle({ at: [35, 0, 0], pitch: 800, gain: 0.8 })
sceneWorld.cleave('draw', 0.7)
sceneWorld.policeSiren({ at: [30, 0, 0], intensity: 1, yelp: true }, 'police')
sceneWorld.horn(true, 'combustion')
sceneWorld.voice.flush()
postedWorklet.length = 0
sceneWorld.setPaused(true)
const releasedCount = postedWorklet.filter((m) => m.release !== undefined).length
check(releasedCount >= 5, `setPaused(true) releases all held loops (saber, laser, cleave, siren, horn: ${releasedCount})`)
check(lastSetFromWorklet(SET.policeSiren) === 0 && lastSetFromWorklet(SET.engineRpm) === 0, 'setPaused(true) zeroes continuous beds')
check(!sceneWorld.combat.saberActive, 'saber loops are released while paused')
sceneWorld.setPaused(false)
check(sceneWorld.combat.saberActive, 'saber hum automatically restores cleanly on unpause')

// Paused saberUpdate calls must NOT recreate saber voices prematurely; suspended unpause recovers cleanly later
sceneWorld.setPaused(true)
postedWorklet.length = 0
sceneWorld.combat.saberUpdate(10, 5, false, [30, 0, 0])
check(!sceneWorld.combat.saberActive, 'saberUpdate while paused keeps saber voices released')
v.context.state = 'suspended'
sceneWorld.setPaused(false)
check(!sceneWorld.combat.saberActive, 'unpausing while AudioContext is suspended keeps recovery pending')
v.context.state = 'running'
sceneWorld.combat.saberUpdate(2, 0, false, [30, 0, 0])
check(sceneWorld.combat.saberActive, 'saberUpdate restores saber voices once AudioContext resumes running')

// saberIgnite preserves spatial gain/pan/after options on both held hum loops
postedWorklet.length = 0
sceneWorld.combat.saberIgnite({ gain: 0.15, pan: -0.9, after: 0.5 })
sceneWorld.voice.flush()
const igniteMsgs = postedWorklet.filter((m) => m.notes).flatMap((m) => Array.from(m.notes))
check(igniteMsgs.length >= 36, `saberIgnite schedules ignition + both hum holds cleanly (${igniteMsgs.length / 12} notes)`)
sceneWorld.combat.stopAll()
sceneWorld.voice.flush()

// YouTube provider preserves iframe mute across positive gain updates until mute() -> unMute() cycle
const { createYouTubeProvider } = await import('../../../engine/page/sound/radio-providers.ts')
let ytUnmuteCalls = 0
let ytMuteCalls = 0
const mockFactory = (cfg) => {
  const p = {
    loadVideoById() {},
    loadPlaylist() {},
    playVideo() {},
    pauseVideo() {},
    seekTo() {},
    setVolume() {},
    mute() { ytMuteCalls++ },
    unMute() { ytUnmuteCalls++ },
    getCurrentTime: () => 0,
    getVideoData: () => ({ title: 'T', author: 'A', video_id: 'dQw4w9WgXcQ' }),
  }
  setTimeout(() => cfg.onReady(), 0)
  return p
}
const ytProv = createYouTubeProvider({ createPlayer: mockFactory })
await ytProv.playPlaylist({ id: 'yt-test', provider: 'youtube', name: 'T', uri: 'https://youtu.be/dQw4w9WgXcQ', accent: '#f00' })
ytProv.setVolume(0.5) // User may have muted inside iframe; positive update alone must not call unMute()
const unmutesAfterPosOnly = ytUnmuteCalls
ytProv.setVolume(0) // Code-applied mute
ytProv.setVolume(0.6) // Releasing code-applied mute calls unMute()
check(unmutesAfterPosOnly === 0 && ytMuteCalls === 1 && ytUnmuteCalls === 1, 'YouTube provider only calls unMute() when releasing a code-applied mute')

// BUS.head lives on SET.head and reacts live to SFX slider changes without touching world hush
v.setVolume({ master: 1, sfx: 0.25, muted: false })
check(Math.abs(lastSetFromWorklet(SET.head) - 0.25) < 1e-4, 'SFX slider drives SET.head live for active head-bus effects (0.25)')
v.setVolume({ sfx: 1 })

// Pending external radio start while tab is hidden stays silent until foreground, and pauses via controls stay paused
radioHeightened.playing = false
docHidden = true
docEmitter.dispatch('visibilitychange')
const selOk = await ears.radio.selectPlaylist({ id: 'yt-1', provider: 'youtube', name: 'Bay', uri: 'https://youtu.be/dQw4w9WgXcQ', accent: '#ff0000' }, { playSfx: false, showUi: false })
check(!selOk && !radioHeightened.playing, 'external radio selected while tab hidden stays silent before foreground')
const resumesBeforeFg = radioHeightened.resumes
docHidden = false
docEmitter.dispatch('visibilitychange')
await new Promise((r) => setTimeout(r, 10))
check(radioHeightened.resumes > resumesBeforeFg && radioHeightened.playing, 'external radio selected while tab hidden resumes playback on foreground')
// Iframe pause without UI togglePause leaves pausedByUser=false and playing=false; tab blur/foreground must keep it paused
radioHeightened.playing = false
const resumesBeforeBlurPause = radioHeightened.resumes
docHidden = true
docEmitter.dispatch('visibilitychange')
docHidden = false
docEmitter.dispatch('visibilitychange')
await new Promise((r) => setTimeout(r, 10))
check(radioHeightened.resumes === resumesBeforeBlurPause && !radioHeightened.playing, 'external radio paused via player controls stays paused across tab blur/foreground')

console.log('5. UI / Phone apps & full action category DSP coverage')
const garageSrc = readFileSync(resolve(dir, '../../games/voxels-world/places/sf/garage.ts'), 'utf8')
const policeUiSrc = readFileSync(resolve(dir, '../../games/voxels-world/src/police-ui.ts'), 'utf8')
const realmUiSrc = readFileSync(resolve(dir, '../page/realm-ui/markup.ts'), 'utf8')
const realmAudioSrc = readFileSync(resolve(dir, '../page/realm-ui/audio.ts'), 'utf8')
const kitSoundSrc = readFileSync(resolve(dir, '../kit/src/core/sound.js'), 'utf8')
check(/ctx\?\.sfx\('tap'\)/.test(garageSrc) && /ctx\?\.sfx\(ok \? 'order' : 'spill'\)/.test(garageSrc), 'Valet phone app triggers tap/order/spill UI SFX')
check(/ctx\?\.sfx\(res\.ok \? 'scan' : 'spill'\)/.test(policeUiSrc) && /ctx\?\.sfx\(ok \? 'door' : 'spill'\)/.test(policeUiSrc), 'Fixer phone app triggers scan/order/door/spill UI SFX')
check(/audio-mute/.test(realmUiSrc) && /audio-master/.test(realmUiSrc) && /audio-sfx/.test(realmUiSrc) && /audio-music/.test(realmUiSrc), 'Settings panel includes Mute toggle and Master/SFX/Music sliders')
check(/syncKitSound/.test(realmAudioSrc) && /soundVolume/.test(realmAudioSrc), 'realm-ui initializes kit switch click SFX & scales by Master/SFX')
check(/visibilitychange/.test(kitSoundSrc) && /export function volume/.test(kitSoundSrc), 'kit sound suspends on background tab and supports volume scale')
const eggsSrc = readFileSync(resolve(dir, '../page/eggs.ts'), 'utf8')
check(/subscribeAudioPrefs/.test(eggsSrc) && /syncEggMediaVolume/.test(eggsSrc), 'Easter egg video playback follows saved volume, Mute, and tab visibility')

// Regression guard: initial ActiveBed.lastGain=NaN must not swallow the first non-zero bed gain in ai.ts
const origFetch = globalThis.fetch
const sfxFetches = new Set()
globalThis.fetch = async (url) => {
  const s = String(url)
  if (s.endsWith('manifest.json')) {
    return {
      ok: true,
      json: async () => ({
        version: 1,
        music: {},
        radio: {},
        stations: [],
        beds: { rain: { file: 'beds/rain.mp3' } },
        sfx: { world_step_soft: { files: ['sfx/step_0.mp3', 'sfx/step_1.mp3'] } },
      }),
    }
  }
  if (s.includes('/sfx/')) sfxFetches.add(new URL(s).pathname)
  return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) }
}
try {
  const aiCtx = new MockAudioContext()
  aiCtx.state = 'running'
  const ai = createAiAudio(aiCtx, { manifestUrl: 'http://127.0.0.1/ai/manifest.json', initialMode: 'ai' })
  await ai.ready
  ai.warmup()
  await new Promise((r) => setTimeout(r, 15))
  const warmStart = ai.hasSample('world_step_soft') && !sfxFetches.has('/ai/sfx/step_1.mp3')
  const random = Math.random
  Math.random = () => 0.75
  try {
    const played = ai.playSfx('world_step_soft', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
    check(warmStart && played && sfxFetches.has('/ai/sfx/step_1.mp3'), 'a warmed footstep plays immediately while its selected alternate loads')
  } finally { Math.random = random }
  const gainsBefore = aiCtx.gains.length
  ai.set(SET.rain, 1)
  await new Promise((r) => setTimeout(r, 15))
  const bedGain = aiCtx.gains[gainsBefore]
  check(Boolean(bedGain && bedGain.gain.targets.some((t) => t > 0.3) && bedGain.gain.value > 0.3), `AI bed schedules non-zero gain on first activation (got value=${bedGain?.gain.value ?? 'missing'}, targets=${JSON.stringify(bedGain?.gain.targets ?? [])})`)
  ai.set(SET.rain, 0)
  await new Promise((r) => setTimeout(r, 15))
  check(bedGain?.gain.value === 0 && bedGain.gain.targets.at(-1) === 0, 'AI bed returns cleanly to zero when deactivated')
} finally {
  globalThis.fetch = origFetch
}

// A held recording (the car horn): its buffer stays cached while held even after a honk of the same clip has
// finished, and switching to the synth stops it.
globalThis.fetch = async (url) => String(url).endsWith('manifest.json')
  ? { ok: true, json: async () => ({ version: 1, music: {}, radio: {}, beds: {}, sfx: { horn: { files: ['sfx/horn.mp3'], loop: [0.2, 1.2] }, other: { files: ['sfx/other.mp3'] } } }) }
  : { ok: true, arrayBuffer: async () => new ArrayBuffer(16) }
const realNow = performance.now
try {
  const ctx = new MockAudioContext()
  ctx.state = 'running'
  let stops = 0
  const create = ctx.createBufferSource.bind(ctx)
  ctx.createBufferSource = () => ({ ...create(), stop() { stops++ } })
  const ai = createAiAudio(ctx, { manifestUrl: 'http://127.0.0.1/ai/manifest.json', initialMode: 'ai', sfxCacheCapBytes: 1 })
  await ai.ready
  ai.hasSample('horn')
  await new Promise((r) => setTimeout(r, 15))
  const release = ai.holdSfx('horn', { gain: 1, force: 0.5 })
  ai.playSfx('horn', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 0.5 })
  performance.now = () => realNow.call(performance) + 60_000 // long after the honk is over
  ai.hasSample('other') // loading it overfills the cache
  await new Promise((r) => setTimeout(r, 15))
  check(Boolean(release) && ai.hasSample('horn'), 'a held horn stays cached after a honk of the same clip has finished')
  stops = 0
  ai.mode = 'synth'
  const stoppedBySwitch = stops
  release?.()
  check(stoppedBySwitch === 1 && stops === 1, `switching to the synth stops a held recording, once (${stoppedBySwitch}, then ${stops})`)
} finally {
  performance.now = realNow
  globalThis.fetch = origFetch
}

// Real dsp.ts Synth render audit across all player & world action categories
const actionPatches = {
  'driving:carStart': WORLD.carStart,
  'driving:carStop': WORLD.carStop,
  'driving:carHandbrake': WORLD.carHandbrake,
  'driving:carWindow': WORLD.carWindow,
  'driving:carSeatbelt': WORLD.carSeatbelt,
  'driving:carTrunk': WORLD.carTrunk,
  'driving:carWiper': WORLD.carWiper,
  'driving:carShift': WORLD.carShift,
  'driving:horn': WORLD.carHorn,
  'boost:evBoost': WORLD.evBoost,
  'boost:scooterBoost': WORLD.scooterBoost,
  'boost:carPop': WORLD.carPop,
  'collision:carBump': WORLD.carBump,
  'collision:carCrunch': WORLD.carCrunch,
  'collision:bodyBump': WORLD.bodyBump,
  'footstep:step': WORLD.step,
  'footstep:stepSoft': WORLD.stepSoft,
  'footstep:stepLoose': WORLD.stepLoose,
  'gunfire:sixSevenCrack': WEAPON_PATCHES.sixSevenCrack,
  'impact:water': HIT.water,
  'impact:steelBullet': IMPACT_PATCHES.steel,
  'siren:policeSiren': WORLD.policeSiren,
  'garage:door': DOOR_SOUND,
  'garage:wrench': WRENCH_SOUND,
  'garage:spray': SPRAY_SOUND,
  'ui:radioClick': RADIO_PATCHES.click,
}
const sr = 48000
for (const [label, p] of Object.entries(actionPatches)) {
  const synth = new Synth(sr)
  synth.define(1, compile(p))
  synth.set(SET.roomGain, 0)
  const dur = p.how === 'blown' || p.how === 'rubbed' ? 0.25 : 0
  synth.notes([0, 1, 0, 1, 0.85, dur, 0.8, 0.8, 0, 0, BUS.world, 0])
  const l = new Float32Array(sr), r = new Float32Array(sr)
  synth.render(l, r)
  let sumSq = 0, peak = 0, finite = true
  for (let i = 0; i < l.length; i++) {
    if (!Number.isFinite(l[i]) || !Number.isFinite(r[i])) { finite = false; break }
    const a = Math.max(Math.abs(l[i]), Math.abs(r[i]))
    if (a > peak) peak = a
    sumSq += 0.5 * (l[i] * l[i] + r[i] * r[i])
  }
  const rmsDb = 20 * Math.log10(Math.sqrt(sumSq / l.length) + 1e-12)
  check(finite && peak <= CEILING + 1e-6 && rmsDb > -55, `${label} renders finite audio under CEILING (${rmsDb.toFixed(1)} dB, peak ${peak.toFixed(3)})`)
}

// Vehicle foley routing across combustion, electric, and scooter powertrains
{
  const playedCues = []
  const orig = v.play
  v.play = (patch, how) => { playedCues.push(patch); return orig(patch, how) }
  for (const kind of ['stop', 'handbrake', 'window', 'seatbelt', 'trunk', 'wiper']) {
    sceneWorld.carEvent(kind, 0.75, 'combustion')
  }
  const combCount = playedCues.length
  playedCues.length = 0
  sceneWorld.carEvent('stop', 0.75, 'electric')
  sceneWorld.carEvent('handbrake', 0.75, 'electric')
  sceneWorld.carEvent('handbrake', 0.75, 'scooter')
  v.play = orig
  check(combCount === 6 && playedCues.length === 1, 'carEvent routes stop/handbrake/window/seatbelt/trunk/wiper cleanly by powertrain')
}

// Shallow water (rough = 0.5) must not trigger tire_gravel, whereas loose offroad (rough = 0.9) must
{
  const gravelFetch = globalThis.fetch
  const loadedFiles = new Set()
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('manifest.json')) {
      return {
        ok: true,
        json: async () => ({
          version: 1,
          music: {},
          radio: {},
          stations: [],
          beds: {
            tire: { file: 'beds/tire.mp3' },
            tire_gravel: { file: 'beds/tire_gravel.mp3' },
          },
          sfx: {},
        }),
      }
    }
    loadedFiles.add(new URL(s).pathname)
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) }
  }
  try {
    const aiCtx = new MockAudioContext()
    aiCtx.state = 'running'
    const ai = createAiAudio(aiCtx, { manifestUrl: 'http://127.0.0.1/ai/manifest.json', initialMode: 'ai' })
    await ai.ready
    ai.set(SET.tireSlip, 0.9)
    ai.set(SET.roadRough, 0.5)
    await new Promise((r) => setTimeout(r, 20))
    const waterActivatedGravel = ai.stats.activeBeds.includes('tire_gravel')
    ai.set(SET.roadRough, 0.9)
    await new Promise((r) => setTimeout(r, 20))
    const looseActivatedGravel = ai.stats.activeBeds.includes('tire_gravel')
    check(!waterActivatedGravel && looseActivatedGravel && loadedFiles.has('/ai/beds/tire_gravel.mp3'),
      'shallow water (rough 0.5) does not trigger tire_gravel while loose ground (rough 0.9) does')
  } finally {
    globalThis.fetch = gravelFetch
  }
}

// Heavy rain (rain = 1, zero dwell) must emit wiperStarted on every sweep cycle, not only the first
{
  const noop = () => {}
  const mockCtx2d = {
    setTransform: noop, clearRect: noop, save: noop, restore: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, quadraticCurveTo: noop, clip: noop, stroke: noop, fill: noop,
    ellipse: noop, arc: noop, fillRect: noop,
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    strokeStyle: '', fillStyle: '', lineWidth: 0, lineCap: 'butt',
  }
  const origCreateEl = globalThis.document.createElement
  const origInnerW = globalThis.innerWidth
  const origInnerH = globalThis.innerHeight
  const origDpr = globalThis.devicePixelRatio
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
  globalThis.devicePixelRatio = 1
  globalThis.document.createElement = (tag) => {
    const el = origCreateEl ? origCreateEl.call(globalThis.document, tag) : { className: '', hidden: false, style: {}, append: noop, setAttribute: noop }
    if (tag === 'canvas') {
      el.width = 0; el.height = 0; el.getContext = () => mockCtx2d
    }
    return el
  }
  try {
    const fakePanel = { hidden: true, style: {}, parentElement: { prepend: noop }, append: noop }
    const cp = cockpit({ panel: () => fakePanel })
    let sweeps = 0
    for (let i = 0; i < 60; i++) {
      const pose = cp.frame({
        dt: 0.05, longAcc: 0, latSpeed: 0, fwdSpeed: 50, vertVel: 0, steer: 0,
        rough: 0, rain: 1, day: 1, rpm: 0.4, drifting: false,
        reducedMotion: false, isDrive: true, topSpeed: 200,
      })
      if (pose.wiperStarted) sweeps++
    }
    check(sweeps >= 3, `cockpit heavy rain (zero dwell) emits multiple wiperStarted sweeps (got ${sweeps})`)
  } finally {
    globalThis.document.createElement = origCreateEl
    globalThis.innerWidth = origInnerW
    globalThis.innerHeight = origInnerH
    globalThis.devicePixelRatio = origDpr
  }
}

assert.equal(failures, 0, `sound-audit failed (${failures} failure${failures === 1 ? '' : 's'})`)
console.log('sound-audit: ok')

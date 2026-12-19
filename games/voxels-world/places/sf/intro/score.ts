// The score of Act 0 (#1972): it follows what happens (`introBeats`), never a clock of its own. Sections are in one key
// at one tempo and hand over on a beat or a bar. At a big moment the music gets out of the way and leaves the hit.
import { sceneMusic } from '../../../../../engine/page/sound/scene-music.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import { introBeats, type Beat } from './beats.ts'
import { clipBus, type ClipBus } from './clip-bus.ts'
import { INTRO_CLIPS } from './clips.ts'
import { coreTrial } from './trial.ts'

const BEAT = 0.5, BAR = 2 // seconds, at 120
type Section = 'bridge' | 'downtown' | 'hide' | 'clear'
type Hit = 'smash' | 'resolve' | 'print'

export interface Move {
  /** The section to be in, how loud and how open (Hz). null is no music; none given keeps the one playing. */
  section?: Section | null
  level?: number
  open?: number
  /** When the new section comes in: on the next beat, the next bar, or after this many seconds of nothing. */
  on?: 'beat' | 'bar' | number
  hit?: Hit
  hitLevel?: number
  /** The music drops to `to` for `seconds`, or until a beat in `until` comes first. */
  drop?: { to: number; seconds: number; until?: readonly string[] }
  /** The world is hushed this much (0 to 1) for as long as the drop. */
  hush?: number
  /** Stops at once. */
  cut?: boolean
}

/** What the music does at a beat of the chase, or null for nothing. All of the score's taste is in this table. */
export function moveFor({ kind, note }: Pick<Beat, 'kind' | 'note'>): Move | null {
  switch (kind) {
    // Start or beat-checkpoint retry (`again()` emits `retry` with the beat id, never `begun`).
    case 'begun':
    case 'retry': return note === 'downtown' ? { section: 'downtown', level: 0.75, open: 2600, on: 0 }
      : note === 'hide' ? { section: 'hide', level: 0.5, open: 5000, on: 0 } : { section: 'bridge', level: 0.7, open: 9000, on: 0 }
    case 'flank':
    case 'pincer': return { level: 1, open: 20000 }
    case 'broke': return { level: 0.7, open: 9000 }
    case 'smash': return { hit: 'smash', drop: { to: 0.04, seconds: 0.95 } }
    case 'cutoff':
    case 'downtown': return { section: 'downtown', level: 0.75, open: 2600, on: 'beat' }
    case 'boost': return { section: 'downtown', level: 1, open: 20000, on: 'beat' }
    case 'creak': return { drop: { to: 0.15, seconds: 2.5, until: ['drop'] } }
    case 'drop': return { hit: 'smash', hitLevel: note === 'behind' ? 0.75 : 1, drop: { to: 0.04, seconds: 0.8 } }
    // Often in the same tick as the drop, whose hit it adds weight to: not a second full one.
    case 'caught': return { hit: 'smash', hitLevel: 0.25 }
    case 'through': return { hit: 'smash', hitLevel: 0.75, drop: { to: 0.04, seconds: 0.95 } }
    case 'air': return { drop: { to: 0, seconds: 4, until: ['land'] } }
    case 'land': return { hit: 'smash', hitLevel: 0.6 }
    case 'print': return { hit: 'print', drop: { to: 0, seconds: 3, until: ['printed'] }, hush: 0.85 }
    case 'hide':
    case 'lost': return { section: 'hide', level: 0.5, open: 5000, on: 'bar' }
    case 'hot': return { section: 'bridge', level: 0.8, open: 9000, on: 'beat' }
    case 'clear': return { section: 'clear', level: 0.7, open: 20000, on: 1 }
    case 'delivered': return { section: null, hit: 'resolve' }
    case 'boxed':
    case 'wreck':
    case 'failed': return { section: null, cut: true }
  }
  return null
}

interface Playing { section: Section; source: AudioBufferSourceNode; gain: GainNode; tone: BiquadFilterNode; at: number }

export function createScore(sound: () => Sound | null) {
  let bus: ClipBus | null = null, voice: Sound | null = null
  let ride: GainNode | null = null, talk: GainNode | null = null
  let playing: Playing | null = null
  let want: Move | null = null, dueAt = -1
  let drop: { until: readonly string[]; at: number } | null = null
  let place: string | undefined
  let hush = 0, hushed = 0, talking = false, ending = false, gone = false
  sceneMusic.scored = true
  sceneMusic.picked = false

  const clip = (id: Section | Hit) => INTRO_CLIPS.score[id]
  const now = () => voice?.context.currentTime ?? 0
  const glide = (p: AudioParam, to: number, over: number) => p.setTargetAtTime(to, now(), Math.max(0.004, over / 3))

  function open(): boolean {
    if (bus) return true
    if (gone) return false
    const s = sound()
    bus = clipBus(s, 'music')
    if (!bus || !s) return false
    voice = s
    ride = s.context.createGain()
    talk = s.context.createGain()
    ride.connect(talk)
    talk.connect(bus.input)
    for (const id of ['bridge', 'smash', 'downtown', 'hide'] as const) bus.fetch(clip(id))
    if (coreTrial()) bus.fetch(clip('print'))
    return true
  }

  function stop(over: number) {
    const was = playing
    playing = null
    if (!was) return
    glide(was.gain.gain, 0, over)
    was.source.stop(now() + over * 2 + 0.05)
    was.source.onended = () => { was.gain.disconnect() }
  }

  function strike(hit: Hit, level: number) {
    if (!bus || !voice || !voice.running || sceneMusic.picked) return
    const buffer = bus.ready(clip(hit))
    if (!buffer) return
    const source = voice.context.createBufferSource(), gain = voice.context.createGain()
    source.buffer = buffer
    gain.gain.value = level
    source.connect(gain)
    gain.connect(bus.input)
    source.onended = () => { gain.disconnect(); if (ending) close() }
    source.start()
    return source
  }

  /** Brings the wanted section in, once its clip has come and its moment is here. */
  function settle() {
    if (!want?.section || !bus || !voice?.running || sceneMusic.picked) return
    const t = now(), { section, level = 0.7, open: hz = 20000, on } = want
    if (playing?.section === section) {
      glide(playing.gain.gain, level, 0.5)
      glide(playing.tone.frequency, hz, 0.4)
      want = null
      return
    }
    const buffer = bus.ready(clip(section))
    if (!buffer) return
    if (dueAt < 0) {
      const grid = on === 'bar' ? BAR : BEAT
      if (typeof on === 'number') { dueAt = t + on; if (on > 0) stop(0.25) }
      else dueAt = playing ? playing.at + Math.ceil((t - playing.at + 0.03) / grid) * grid : t
    }
    if (dueAt > t + 0.1) return // Given to the audio clock within a tenth of a second of its moment.
    const at = Math.max(t, dueAt), was = playing
    const source = voice.context.createBufferSource(), gain = voice.context.createGain(), tone = voice.context.createBiquadFilter()
    source.buffer = buffer
    source.loop = true
    source.loopEnd = clip(section).loop ?? buffer.duration
    tone.type = 'lowpass'
    tone.frequency.value = hz
    gain.gain.setValueAtTime(0, at)
    gain.gain.linearRampToValueAtTime(level, at + (was ? 0.12 : 0.6))
    source.connect(tone)
    tone.connect(gain)
    gain.connect(ride!)
    source.start(at)
    if (was) stop(section === 'hide' ? 1.2 : 0.2)
    if (was) for (const id of ['bridge', 'downtown', 'hide', 'clear'] as const) {
      // Half a minute of music is 8 MB decoded. A section already past is let go; a retry asks for it again.
      if (id === was.section && id !== section) bus.drop(clip(id))
    }
    playing = { section, source, gain, tone, at }
    if (section === 'hide') { bus.fetch(clip('clear')); bus.fetch(clip('resolve')) }
    want = null
    dueAt = -1
  }

  function ease() {
    if (drop && now() >= drop.at) {
      drop = null
      hush = 0
      if (ride) glide(ride.gain, 1, 0.35)
    }
    const floor = Math.max(hush, talking ? 0.35 : 0)
    if (voice && floor !== hushed) { hushed = floor; voice.setWorldHushFloor(floor) }
  }

  function hear(beat: Beat) {
    if (beat.kind === 'retry') place = beat.note
    const move = moveFor(beat.kind === 'begun' ? { kind: 'begun', note: beat.note ?? place } : beat)
    const able = open()
    if (drop?.until.includes(beat.kind)) drop.at = now()
    if (able) ease()
    if (!move) return
    if (move.section) { want = move; dueAt = -1 }
    // A change of weight within the bridge's music: not once the run has gone on to another section.
    else if (move.level !== undefined && playing?.section === 'bridge' && !want) want = { ...move, section: 'bridge' }
    if (move.section === null) {
      want = null
      if (able) stop(move.cut ? 0.06 : 0.5)
    }
    if (!able) return
    if (move.drop) {
      drop = { until: move.drop.until ?? [], at: now() + move.drop.seconds }
      hush = move.hush ?? 0
      glide(ride!.gain, move.drop.to, 0.06)
    }
    const struck = move.hit ? strike(move.hit, move.hitLevel ?? 1) : undefined
    if (beat.kind === 'delivered') finish(!!struck)
    else { settle(); ease() }
  }

  /** The radio is the car's again once Mack's scene is over: a station must not come back over him. */
  function release() {
    if (typeof document !== 'undefined' && document.documentElement.classList.contains('mack-scene')) { setTimeout(release, 1000); return }
    sceneMusic.scored = sceneMusic.talking = false
  }
  function close() {
    bus?.close()
    bus = null
  }
  function finish(ringing: boolean) {
    if (gone) return
    gone = true
    unhear()
    hush = 0
    talking = false
    if (voice && hushed) { hushed = 0; voice.setWorldHushFloor(0) }
    ending = ringing
    if (!ringing) setTimeout(close, 400)
    setTimeout(release, 2500)
  }
  const unhear = introBeats.on(hear)

  return {
    /** A frame of the chase: what was asked for comes in when it can. */
    frame() {
      if (gone || !open()) return
      if (sceneMusic.picked && playing) { want ??= { section: playing.section }; dueAt = -1; stop(0.4) }
      settle()
      ease()
    },
    /** Someone is speaking: the score, the engine and any station step back. */
    talk(on: boolean) {
      if (gone || on === talking) return
      talking = on
      sceneMusic.talking = on
      if (talk) glide(talk.gain, on ? 0.5 : 1, on ? 0.12 : 0.5)
      ease()
    },
    /** The chase is over, skipped or could not start. */
    end() {
      if (gone) return
      stop(0.3)
      finish(false)
    },
    get section() { return playing?.section ?? null },
  }
}

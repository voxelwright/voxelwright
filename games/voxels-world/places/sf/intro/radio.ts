// What the mission's people say. A line with a clip (clips.ts) is heard as that clip and its caption stays for as long as
// the clip lasts. A line without one is a caption only: the browser's own voice never speaks for Dispatch, the units or
// Mack (#1972). It still reads North Beach's station reports, whose words are not known ahead, on the player's device.
import type { Cue } from './act-zero.ts'
import { introBeats } from './beats.ts'
import { clipBus, type ClipBus } from './clip-bus.ts'
import { INTRO_CLIPS, type IntroClip } from './clips.ts'
import { createScore } from './score.ts'
import { BUS } from '../../../../../engine/page/sound/dsp.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'

type Part = 'Dispatch' | 'Unit 14' | 'Unit 22' | 'Mack'
type Line = readonly [Part, string]
/** Said only when that is where the retry starts. */
const FROM_THE_BRIDGE = 'Let’s run that back from the bridge.'
export const LINES: Record<Cue, Line[]> = {
  opening: [
    ['Dispatch', 'All units, priority containment. Unregistered asset just cleared the East Bay span.'],
    ['Dispatch', 'Pearl-orange exotic, no plates. Seal the bridge approaches. Do not let it go dark.'],
    ['Unit 14', 'Dispatch, confirm—you want a full bridge lockdown over a single boosted coupe?'],
    ['Dispatch', 'Negative on grand theft. Vehicle is carrying a flagged Core signature from Oakland Sector 4.'],
    ['Dispatch', 'Authorized force. Box it in.'],
  ],
  call: [
    ['Mack', 'Hey—tell me that’s you lighting up my scanner.'],
    ['Mack', 'Why is half the SFPD locking down both bridges over one Toro?'],
    ['Mack', 'Never mind—don’t answer, just drive. Hit the boost on the straightaway'],
    ['Mack', 'and get off the main grid before the cops pin you in.'],
  ],
  boost: [
    ['Unit 22', 'Suspect just blew through the Financial District at one-forty!'],
    ['Unit 22', 'Requesting additional units on Russian Hill—it’s flying!'],
  ],
  hide: [
    ['Mack', 'Alright, you’ve got room—don’t bring that circus to my door.'],
    ['Mack', 'Duck into an alley, kill your speed, wait for the sweep to pass.'],
    ['Mack', 'My bay’s shielded, but if they see you roll in, we’re both cooked.'],
  ],
  lost: [
    ['Dispatch', 'Visual lost on target signature. Expanding search grid.'],
    ['Dispatch', 'Maintain perimeter on Golden Gate and Bay Bridge checkpoints—ID scan mandatory on all outbound lanes.'],
  ],
  hot: [['Mack', 'You’re still hot! Cut a hard turn—use the hills and alleys, break their sightlines!']],
  clear: [['Mack', 'Clean. Scanner’s quiet. Roll straight into Bay 2—I’ve got the shutter cracked for you.']],
  boxed: [
    ['Dispatch', 'Target asset contained. Resetting sector perimeter.'],
    ['Mack', '…Nope. That didn’t happen.'],
    ['Mack', FROM_THE_BRIDGE],
  ],
  wreck: [['Mack', 'Hey, the buyer wants that Core in one piece—try keeping it on four wheels this time.']],
}

/** The name of a cue's line: its clip's, and its entry's in clips.ts. */
export const lineId = (cue: string, i: number) => cue + '-' + i

/** What is said aloud for a caption. Mack's greeting has the player's own name in it, which no clip made ahead can say. */
export const spoken = (words: string) => words.replace(/^Nice to meet you, .*?\. (?=Bad news:)/s, 'Nice to meet you. ')

const byWords = new Map(Object.values(INTRO_CLIPS.voice).map((clip) => [clip.words, clip]))
/** A line's clip, found by its words, so that a line since rewritten has none instead of saying the old words. */
export const clipFor = (words: string): IntroClip | null => byWords.get(spoken(words)) ?? null

const GAP = 0.25 // seconds of quiet after a line
const readingTime = (words: string) => Math.max(2.4, words.split(/\s+/).length * 0.30 + 0.40)

/** Speaks the mission's lines from their clips. */
function clipSpeech() {
  let bus: ClipBus | null = null, from: Sound | null = null
  let source: AudioBufferSourceNode | null = null, endsAt = 0
  const open = (sound: Sound | null) => {
    if (bus && from !== sound) { bus.close(); bus = null }
    if (!bus) { bus = clipBus(sound, 'sfx'); from = sound }
    return bus
  }
  function stop() {
    const was = source
    source = null
    if (was) try { was.stop() } catch { /* it had not started */ }
  }
  return {
    stop,
    get speaking() { return source !== null },
    /** Seconds until the line being said is over. */
    get left() { return source && from ? Math.max(0, endsAt - from.context.currentTime) : 0 },
    fetch(sound: Sound | null, all: readonly string[]) {
      const b = open(sound)
      if (b) for (const words of all) { const clip = clipFor(words); if (clip) b.fetch(clip) }
    },
    check(sound: Sound | null) { if (source && (!sound?.running || document.hidden || sound.getVolume?.().muted)) stop() },
    /** Says a line. False when there is nothing to hear: no clip, one that has not come, or no sound. */
    say(sound: Sound | null, _name: string, words: string) {
      stop()
      if (!sound?.running || document.hidden || sound.getVolume?.().muted) return false
      const clip = clipFor(words), b = open(sound), buffer = clip && b?.ready(clip)
      if (!clip || !b || !buffer) {
        // The recorded static says that somebody came on the air.
        sound.ai?.playSfx('radio_static', { gain: 0.22, pan: 0, lp: 0, when: sound.context.currentTime, bus: BUS.play, size: 1, force: 0.7 })
        return false
      }
      const node = sound.context.createBufferSource()
      node.buffer = buffer
      node.connect(b.input)
      node.onended = () => { node.disconnect(); if (source === node) source = null }
      node.start()
      source = node
      endsAt = sound.context.currentTime + buffer.duration
      return true
    },
    close() { stop(); bus?.close(); bus = null; from = null },
  }
}

/** A voice for lines of words: the mission's own people from their clips, or (given a station's volume) the browser's
 * local voice for the local station. An unavailable voice has no effect on play or captions. */
export function localSpeech(stationVolume?: () => number) {
  return stationVolume ? stationSpeech(stationVolume) : clipSpeech()
}

function stationSpeech(stationVolume: () => number) {
  let speaking: SpeechSynthesisUtterance | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  let token = 0
  let cachedVoices: SpeechSynthesisVoice[] | null = null
  let watchedSynth: SpeechSynthesis | null = null
  const inBrowser = typeof requestAnimationFrame === 'function'

  function englishLocalVoices(synth: SpeechSynthesis): SpeechSynthesisVoice[] {
    if (watchedSynth !== synth) {
      watchedSynth = synth
      cachedVoices = null
      if (typeof synth.addEventListener === 'function') {
        synth.addEventListener('voiceschanged', () => { cachedVoices = null })
      }
    }
    if (cachedVoices && cachedVoices.length > 0) return cachedVoices
    const found = synth.getVoices().filter(v => v.localService && /^en(-|_)/i.test(v.lang))
    if (found.length > 0) cachedVoices = found
    return found
  }

  function clearPending() {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
  }

  function stop() {
    token++
    clearPending()
    if (!speaking) return
    speaking = null
    const synth = window.speechSynthesis
    if (!synth) return
    if (inBrowser) {
      setTimeout(() => {
        try { synth.cancel() } catch {}
      }, 0)
    } else {
      synth.cancel()
    }
  }

  function volume(sound: Sound | null) {
    if (!sound?.running || document.hidden) return 0
    const prefs = sound.getVolume?.()
    if (prefs?.muted) return 0
    return Math.min(1, (prefs?.master ?? 1) * (prefs?.music ?? 1) * stationVolume())
  }

  function dispatchSpeak(myToken: number, synth: SpeechSynthesis, text: string, level: number) {
    if (myToken !== token) return
    if (synth.speaking || typeof SpeechSynthesisUtterance === 'undefined') return
    const voices = englishLocalVoices(synth)
    if (!voices.length) return
    const voice = new SpeechSynthesisUtterance(text)
    voice.voice = voices[0]
    voice.volume = level * 0.84
    voice.pitch = 0.92
    voice.rate = 1.14
    voice.onend = voice.onerror = () => { if (speaking === voice) speaking = null }
    speaking = voice
    synth.speak(voice)
  }

  return {
    stop,
    get speaking() { return speaking !== null || pendingTimer !== null },
    check(sound: Sound | null) { if ((speaking || pendingTimer !== null) && !volume(sound)) stop() },
    say(sound: Sound | null, _name: string, text: string) {
      stop()
      const level = volume(sound)
      if (!level || !sound) return
      const synth = window.speechSynthesis
      if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return
      const myToken = token
      if (inBrowser) {
        // Defer WebKit SpeechServices XPC (`getVoices` / `speak` / `cancel`) off the rAF `steer` critical path (#1595).
        pendingTimer = setTimeout(() => {
          pendingTimer = null
          dispatchSpeak(myToken, synth, text, level)
        }, 0)
      } else {
        dispatchSpeak(myToken, synth, text, level)
      }
    },
  }
}

/** The first line waits until the picture is there ('open') and its title has been read. */
const AFTER_OPEN = 1.4, WITHOUT_OPEN = 4

export function createScanner(sound: () => Sound | null, caption: (who: string, words: string) => void) {
  const speaker = clipSpeech()
  const queue: Line[] = []
  const score = createScore(sound)
  let remaining = 0, wait = 0, showing = false, heard = false, active: Cue | null = null
  const unhear = introBeats.on(({ kind, note }) => {
    if (kind === 'open' && active === 'opening' && wait > AFTER_OPEN) wait = AFTER_OPEN
    if (kind === 'retry' && (note === 'downtown' || note === 'hide')) {
      const i = queue.findIndex(([, words]) => words === FROM_THE_BRIDGE)
      if (i >= 0) queue.splice(i, 1)
    }
  })
  function clear() {
    speaker.stop()
    remaining = wait = 0
    showing = heard = false
    active = null
    queue.length = 0
    caption('', '')
  }
  return {
    reset() {
      clear()
      unhear()
      score.end()
      speaker.close()
    },
    get onAir() { return showing || queue.length > 0 },
    cue(cue: Cue) {
      if (cue !== 'boost' && cue !== 'lost') clear()
      active = cue
      if (cue === 'opening') wait = WITHOUT_OPEN
      queue.push(...LINES[cue])
      speaker.fetch(sound(), LINES[cue].map(([, words]) => words))
    },
    frame(dt: number, seen = false) {
      score.frame()
      if (seen && active === 'lost') clear()
      speaker.check(sound())
      if (dt > 0) {
        if (wait > 0) wait -= dt
        else {
          // A line being heard ends when its clip does, whatever the world's clock does meanwhile (slow motion).
          if (heard) {
            if (speaker.speaking) remaining = speaker.left + GAP
            else { heard = false; remaining = Math.min(remaining, GAP) }
          }
          if (!heard) remaining -= dt
          if (remaining <= 0) {
            const line = queue.shift()
            if (line) {
              const [who, words] = line
              caption(who, words)
              showing = true
              heard = speaker.say(sound(), who, words)
              remaining = (clipFor(words)?.seconds ?? readingTime(words) - GAP) + GAP
            } else if (showing) { showing = false; caption('', '') }
          }
        }
      }
      score.talk(heard && speaker.speaking)
    },
  }
}

// Captions own the timing. The optional local voice never queues behind a
// more recent instruction and never sends the player's words off device.
import type { Cue } from './act-zero.ts'
import type { Patch } from '../../../../../engine/page/sound/patch.ts'
import { BUS, type Sound } from '../../../../../engine/page/sound/sound.ts'

type Part = 'Dispatch' | 'Unit 14' | 'Unit 22' | 'Mack'
type Line = readonly [Part, string]
const lines: Record<Cue, Line[]> = {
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
    ['Mack', 'and get off the main grid before the Hawks pin you in.'],
  ],
  boost: [
    ['Unit 22', 'Suspect just blew through the Financial District at one-forty!'],
    ['Unit 22', 'Requesting additional Hawks on Russian Hill—it’s flying!'],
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
    ['Mack', '…Nope. That didn’t happen. Let’s run that back from the bridge.'],
  ],
  wreck: [['Mack', 'Hey, the buyer wants that Core in one piece—try keeping it on four wheels this time.']],
}

const click: Patch = { how: 'struck', shape: 'bar', hard: 0.9, rough: 0.98, pitch: 1260, ring: 0.095, damp: 0.91, gain: 0.28 }

/** Narration shared with the local station's reports. An unavailable voice
 * (including browsers without speech) has no effect on play or captions. */
export function localSpeech(stationVolume?: () => number) {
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
    const gain = stationVolume ? (prefs?.music ?? 1) * stationVolume() : prefs?.sfx ?? 1
    return Math.min(1, (prefs?.master ?? 1) * gain)
  }

  function dispatchSpeak(myToken: number, synth: SpeechSynthesis, name: string, text: string, level: number) {
    if (myToken !== token) return
    if (synth.speaking || typeof SpeechSynthesisUtterance === 'undefined') return
    const voices = englishLocalVoices(synth)
    if (!voices.length) return
    const voice = new SpeechSynthesisUtterance(text)
    voice.voice = voices[(name === 'Mack' ? 1 : name === 'Unit 14' ? 2 : name === 'Unit 22' ? 3 : 0) % voices.length]
    voice.volume = level * 0.84
    voice.pitch = name === 'Mack' ? 0.8 : name === 'Dispatch' ? 1 : 0.92
    voice.rate = name === 'Mack' ? 1.04 : 1.14
    voice.onend = voice.onerror = () => { if (speaking === voice) speaking = null }
    speaking = voice
    synth.speak(voice)
  }

  return {
    stop,
    get speaking() { return speaking !== null || pendingTimer !== null },
    check(sound: Sound | null) { if ((speaking || pendingTimer !== null) && !volume(sound)) stop() },
    say(sound: Sound | null, name: string, text: string) {
      stop()
      const level = volume(sound)
      if (!level || !sound) return
      if (!stationVolume) sound.play(click, { bus: BUS.play, gain: 0.3, pitch: name === 'Mack' ? 720 : 1290 })
      const synth = window.speechSynthesis
      if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return
      const myToken = token
      if (inBrowser) {
        // Defer WebKit SpeechServices XPC (`getVoices` / `speak` / `cancel`) off the rAF `steer` critical path (#1595).
        pendingTimer = setTimeout(() => {
          pendingTimer = null
          dispatchSpeak(myToken, synth, name, text, level)
        }, 0)
      } else {
        dispatchSpeak(myToken, synth, name, text, level)
      }
    },
  }
}

export function createScanner(sound: () => Sound | null, caption: (who: string, words: string) => void) {
  const speaker = localSpeech()
  const queue: Line[] = []
  let remaining = 0, active: Cue | null = null
  function reset() {
    speaker.stop()
    remaining = 0
    active = null
    queue.length = 0
    caption('', '')
  }
  return {
    reset,
    get onAir() { return remaining > 0 || queue.length > 0 },
    cue(cue: Cue) {
      if (cue !== 'boost' && cue !== 'lost') reset()
      active = cue
      queue.push(...lines[cue])
    },
    frame(dt: number, seen = false) {
      if (seen && active === 'lost') return reset()
      speaker.check(sound())
      if (dt <= 0) return
      remaining -= dt
      if (remaining > 0) return
      const line = queue.shift()
      if (!line) {
        if (remaining >= -dt) caption('', '')
        return
      }
      const [who, words] = line
      caption(who, words)
      remaining = Math.max(2.4, words.split(/\s+/).length * 0.30 + 0.40)
      speaker.say(sound(), who, words)
    },
  }
}

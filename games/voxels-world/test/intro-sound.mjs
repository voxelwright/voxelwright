// The opening's voices and score (#1972), with nobody listening: every clip is there and under the peak ceiling as it
// decodes, a line never reaches the browser's own voice, captions last as long as their clip, and the score is where
// the chase is. A stand-in audio clock: nothing is heard, and no speech model is asked for anything.
//   node games/voxels-world/test/intro-sound.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { createRadio } from '../../../engine/page/sound/radio.ts'
import { sceneMusic } from '../../../engine/page/sound/scene-music.ts'
import { PEAK_DB, introLines, measure } from '../sound/intro-audio.mjs'
import { INTRO_CAST, MACK_LINES } from '../sound/intro-catalog.mjs'
import { STARTERS } from '../../../engine/page/driver.ts'
import { introBeats } from '../places/sf/intro/beats.ts'
import { INTRO_CLIPS } from '../places/sf/intro/clips.ts'
import { LINES, clipFor, createScanner, lineId, localSpeech, spoken } from '../places/sf/intro/radio.ts'
import { createScore, moveFor } from '../places/sf/intro/score.ts'

const pack = new URL('../../../engine/page/sound/ai/', import.meta.url)
const turn = () => new Promise((r) => setTimeout(r, 0))

class Param {
  constructor(v) { this.value = v }
  setTargetAtTime(v) { this.value = v }
  setValueAtTime(v) { this.value = v }
  linearRampToValueAtTime(v) { this.value = v }
}
/** A page with sound whose clock the test moves. Clips "decode" to the length the table gives them. */
function page() {
  const started = [], said = [], asked = []
  const node = (more) => ({ connect() {}, disconnect() {}, ...more })
  const context = {
    currentTime: 10,
    createGain: () => node({ gain: new Param(1) }),
    createBiquadFilter: () => node({ frequency: new Param(350) }),
    createBufferSource: () => node({
      start(at = context.currentTime) { this.at = at; started.push(this) },
      stop(at = context.currentTime) { this.ends = Math.min(this.ends ?? Infinity, at) },
    }),
    decodeAudioData: async (file) => ({ file, duration: [...Object.values(INTRO_CLIPS.score), ...Object.values(INTRO_CLIPS.voice)].find((c) => c.file === file).seconds }),
  }
  const floors = []
  const sound = {
    running: true, context, floors, play: () => assert.fail('a synthesised sound was played'),
    getVolume: () => ({ master: 1, sfx: 1, music: 1, muted: false }), setWorldHushFloor: (v) => floors.push(v),
    ai: { enabled: true, out: node(), stats: { manifestUrl: 'http://x/page/sound/ai/manifest.json' }, playSfx: () => true },
  }
  const globals = {
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    fetch: async (url) => { const file = new URL(url).pathname.replace('/page/sound/ai/', ''); asked.push(file); return { ok: true, arrayBuffer: async () => file } },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text } },
    window: { speechSynthesis: { getVoices: () => [{ localService: true, lang: 'en-US' }], speak: (l) => said.push(l.text), cancel() {} } },
  }
  const was = Object.fromEntries(Object.keys(globals).map((k) => [k, globalThis[k]]))
  Object.assign(globalThis, globals)
  const advance = (seconds) => {
    context.currentTime += seconds
    for (const s of started) {
      const over = s.ends ?? (s.loop ? Infinity : s.at + s.buffer.duration)
      if (!s.over && context.currentTime >= over) { s.over = true; s.onended?.() }
    }
  }
  return {
    sound, started, said, asked, advance,
    live: () => started.filter((s) => !s.over).map((s) => s.buffer.file.slice(6, -4)),
    done() { for (const [k, v] of Object.entries(was)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v },
  }
}
/** A voice made up for the length of a test, so that the path is proved whether or not the pack has voices yet. */
async function withVoice(words, seconds, fn) {
  const id = 'stand-in-' + Math.random(), clip = { file: `intro/${id}.mp3`, version: '0', seconds, peak: -20, lufs: -30, source: 'test', words }
  const had = clipFor(words)
  INTRO_CLIPS.voice[id] = clip
  // radio.ts reads the table once, at import: a second copy of the module reads it with the stand-in.
  const fresh = await import('../places/sf/intro/radio.ts?' + id)
  try { await fn(fresh, clip) } finally { delete INTRO_CLIPS.voice[id]; assert.equal(clipFor(words), had) }
}

test('every clip in the table is in the pack and under the ceiling as it decodes', () => {
  const all = [...Object.entries(INTRO_CLIPS.score), ...Object.entries(INTRO_CLIPS.voice)]
  assert.ok(all.length >= 7)
  for (const [id, clip] of all) {
    const file = new URL(clip.file, pack)
    assert.ok(existsSync(file), `${id}: ${clip.file} is missing`)
    const { peak } = measure(file.pathname)
    assert.ok(peak <= PEAK_DB, `${id} peaks at ${peak} dBFS, over ${PEAK_DB}`)
    assert.ok(Math.abs(peak - clip.peak) < 0.2, `${id}: the table says ${clip.peak} dBFS, the file ${peak}`)
  }
})

test('every clip the score can ask for at any beat exists, and loops are whole bars', () => {
  const kinds = ['begun', 'retry', 'smash', 'cutoff', 'downtown', 'boost', 'creak', 'drop', 'caught', 'through', 'air', 'land', 'print', 'hide', 'lost', 'hot', 'clear', 'delivered', 'boxed', 'wreck', 'failed', 'flank', 'pincer', 'broke']
  for (const kind of kinds) {
    const move = moveFor({ kind })
    assert.ok(move, `nothing happens at ${kind}`)
    if (move.section) assert.equal(INTRO_CLIPS.score[move.section].loop % 2, 0, `${move.section} is not whole bars`)
    if (move.hit) assert.ok(INTRO_CLIPS.score[move.hit])
  }
  const behind = moveFor({ kind: 'drop', note: 'behind' }).hitLevel
  assert.ok(behind < moveFor({ kind: 'drop', note: 'ahead' }).hitLevel)
  assert.ok(behind + moveFor({ kind: 'caught' }).hitLevel <= 1, 'a cruiser caught as the load lands is one full hit, not two')
  assert.equal(moveFor({ kind: 'jump' }), null, 'a car put back on the road is not a car in the air')
})

test('every voice says the words its line has now, and the catalogue has every line', async () => {
  const lines = await introLines()
  for (const [cue, all] of Object.entries(LINES)) all.forEach((_, i) => assert.ok(lines.some((l) => l.id === lineId(cue, i))))
  for (const l of lines) assert.ok(INTRO_CAST[l.who], `${l.who} has no voice`)
  const words = new Map(lines.map((l) => [l.id, l.words]))
  for (const [id, clip] of Object.entries(INTRO_CLIPS.voice)) assert.equal(clip.words, words.get(id), `${id} says something else now`)
  const missing = lines.filter((l) => !clipFor(l.words)).length
  if (missing) console.log(`# ${missing} of ${lines.length} lines have no voice yet and are captions only`)
  // Mack's lines are kept beside his scene. The catalogue's copy must be the same words.
  const mack = readFileSync(new URL('../places/sf/intro/mack.ts', import.meta.url), 'utf8')
  const barks = Object.values(STARTERS).map((s) => s.bark)
  for (const [id, text] of Object.entries(MACK_LINES)) {
    if (id === 'hash') assert.ok(mack.includes(text.replace('Nice to meet you.', 'Nice to meet you, ${name}.')))
    else assert.ok(mack.includes(text) || barks.includes(text), `mack-${id} is not a line of Mack's`)
  }
  assert.equal(spoken(`Nice to meet you, J. Doe. ${MACK_LINES.hash.slice(18)}`), MACK_LINES.hash)
})

test('no line of the mission reaches the browser’s voice, with a clip or without', async () => {
  const p = page()
  try {
    const mack = localSpeech()
    for (const l of await introLines()) { mack.say(p.sound, l.who, l.words); await turn() }
    await withVoice(MACK_LINES.core, 6, async (radio) => {
      const speaker = radio.localSpeech()
      assert.equal(speaker.say(p.sound, 'Mack', MACK_LINES.core), false) // asked for, not here yet
      await turn()
      assert.equal(speaker.say(p.sound, 'Mack', MACK_LINES.core), true)
      assert.equal(speaker.speaking, true)
      p.advance(6.1)
      assert.equal(speaker.speaking, false)
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(p.said, [])
    // The station's reports are not the mission's: their words are not known ahead.
    localSpeech(() => 1).say(p.sound, 'Bay', 'Shortcut open.')
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(p.said, ['Shortcut open.'])
  } finally { p.done() }
})

test('a caption lasts as long as its clip, whatever the world’s clock does, and the mix steps back under it', async () => {
  const p = page()
  try {
    const [, first] = LINES.clear[0]
    await withVoice(first, 5, async (radio) => {
      let text = ''
      const scanner = radio.createScanner(() => p.sound, (_, words) => { text = words })
      introBeats.emit({ t: 0, kind: 'begun', s: 0 })
      scanner.cue('clear')
      await turn()
      scanner.frame(0.1)
      assert.equal(text, first)
      scanner.frame(0.01)
      assert.equal(sceneMusic.talking, true)
      assert.equal(p.sound.floors.at(-1), 0.35)
      for (let i = 0; i < 48; i++) { p.advance(0.1); scanner.frame(0.03) } // slow motion: 4.8 s heard, 1.4 s of the world
      assert.equal(text, first)
      p.advance(0.3)
      for (let i = 0; i < 8; i++) scanner.frame(0.05)
      assert.equal(text, '')
      assert.equal(scanner.onAir, false)
      assert.equal(sceneMusic.talking, false)
      assert.equal(p.sound.floors.at(-1), 0)
      scanner.reset()
    })
  } finally { p.done() }
})

test('the score is where the chase is, one section at a time, and lets go of the radio at the end', async () => {
  const p = page()
  try {
    let heard = []
    const scanner = createScanner(() => p.sound, (_, words) => { if (words) heard.push(words) })
    const beat = (kind, note) => introBeats.emit({ t: 0, kind, s: 0, note })
    const run = async (seconds) => { for (let i = 0; i < seconds * 20; i++) { p.advance(0.05); scanner.frame(0); if (i % 4 === 0) await turn() } }
    assert.equal(sceneMusic.scored, true)
    beat('begun'); await turn(); await run(1)
    assert.deepEqual(p.live(), ['bridge'])
    beat('smash'); await run(0.5)
    assert.deepEqual(p.live().sort(), ['bridge', 'smash'])
    beat('downtown'); beat('boost'); await run(3)
    assert.deepEqual(p.live(), ['downtown'])
    beat('hide'); await run(6)
    assert.deepEqual(p.live(), ['hide'])
    beat('clear'); await run(0.8)
    assert.deepEqual(p.live(), [], 'a second of nothing says that they got away')
    await run(1.5)
    assert.deepEqual(p.live(), ['clear'])
    beat('wreck'); await run(1)
    assert.deepEqual(p.live(), [])
    // Beat-checkpoint retries (`again()` in features/intro.ts) emit `retry` with the beat id and no `begun`.
    beat('retry', 'downtown'); await turn(); await run(1)
    assert.deepEqual(p.live(), ['downtown'], 'retry alone resumes the score for that beat')
    beat('boxed'); await run(1)
    assert.deepEqual(p.live(), [])
    beat('retry', 'hide'); await turn(); await run(1)
    assert.deepEqual(p.live(), ['hide'])
    beat('wreck'); await run(1)
    beat('retry', 'downtown'); await turn(); await run(1)
    assert.deepEqual(p.live(), ['downtown'])
    sceneMusic.picked = true; await run(2)
    assert.deepEqual(p.live(), [], 'a station the player picks wins')
    sceneMusic.picked = false; await run(2)
    assert.deepEqual(p.live(), ['downtown'])
    beat('print'); await run(0.3)
    assert.equal(p.sound.floors.at(-1), 0.85)
    beat('printed'); await run(0.2)
    assert.equal(p.sound.floors.at(-1), 0)
    beat('delivered'); await run(2)
    assert.deepEqual(p.live(), ['resolve'])
    scanner.reset()
    await run(3)
    assert.deepEqual(p.live(), [])
    await new Promise((r) => setTimeout(r, 2600))
    assert.equal(sceneMusic.scored, false)
    const after = p.started.length
    beat('begun'); await run(0.5)
    assert.equal(p.started.length, after, 'an ended score does not start again')
  } finally { p.done() }
})

test('the Core trial has its first cue in hand before the Core prints, and nobody else fetches it', async () => {
  const had = globalThis.location
  try {
    for (const [search, wanted] of [['?introTrial=core', true], ['', false]]) {
      globalThis.location = { search }
      const p = page()
      try {
        const score = createScore(() => p.sound)
        introBeats.emit({ t: 0, kind: 'begun', s: 0 }); await turn(); await turn()
        assert.equal(p.asked.includes(INTRO_CLIPS.score.print.file), wanted, `asked for with "${search}"`)
        if (wanted) { introBeats.emit({ t: 1, kind: 'print', s: 0 }); assert.ok(p.live().includes('print'), 'its first print is heard') }
        score.end()
      } finally { p.done() }
    }
  } finally { if (had === undefined) delete globalThis.location; else globalThis.location = had }
})

test('a station left on last visit waits for the score to end; one the player tunes in meanwhile wins', () => {
  const kept = new Map(), storage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) }, removeItem: (k) => { kept.delete(k) } }
  const voice = { running: true, context: { currentTime: 0 }, play: () => true, set() {}, hush() {}, flush() {}, hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 0 }) }
  const frames = (radio) => { for (let i = 0; i < 20; i++) radio.frame([0, 0, 0], 0, 0.03, 0) }
  const was = { ...sceneMusic }
  Object.assign(sceneMusic, { scored: false, picked: false, talking: false })
  try {
    const before = createRadio(voice, { storage })
    before.setDriving(true); before.tune('baydrive'); frames(before); before.dispose()
    // The page loads again for the replay, and the score is there first.
    sceneMusic.scored = true
    const radio = createRadio(voice, { storage })
    radio.setDriving(true); frames(radio)
    assert.equal(sceneMusic.picked, false, 'a station that has not come back yet was not picked: the score plays')
    radio.tune('fillmore'); frames(radio)
    assert.equal(sceneMusic.picked, true, 'tuned by the player')
    radio.dispose()
    sceneMusic.picked = false
    const late = createRadio(voice, { storage })
    late.setDriving(true); frames(late)
    sceneMusic.scored = false; frames(late)
    assert.ok(late.state.playing, 'it comes back once the score is over')
    late.dispose()
  } finally { Object.assign(sceneMusic, was) }
})

test('the first line waits for the picture, and a retry downtown does not speak of the bridge', () => {
  let text = ''
  const said = []
  const scanner = createScanner(() => null, (_, words) => { text = words; if (words) said.push(words) })
  scanner.cue('opening')
  for (let i = 0; i < 10; i++) scanner.frame(0.1)
  assert.equal(text, '')
  introBeats.emit({ t: 1, kind: 'open', s: 0 })
  for (let i = 0; i < 12; i++) scanner.frame(0.1)
  assert.equal(text, '')
  for (let i = 0; i < 5; i++) scanner.frame(0.1)
  assert.equal(text, LINES.opening[0][1])
  const boxed = (note) => {
    said.length = 0
    scanner.cue('boxed')
    for (let i = 0; i < 15; i++) scanner.frame(0.1)
    introBeats.emit({ t: 2, kind: 'retry', s: 0, note })
    for (let i = 0; i < 120; i++) scanner.frame(0.1)
    return said.some((w) => /from the bridge/.test(w))
  }
  assert.equal(boxed('downtown'), false)
  assert.equal(boxed('bridge'), true)
  scanner.reset()
})

test('nothing in the pack’s intro folder that the table names is louder than it says, and no synth patch is left in the score', () => {
  const files = new Set(readdirSync(new URL('intro/', pack)))
  for (const clip of [...Object.values(INTRO_CLIPS.score), ...Object.values(INTRO_CLIPS.voice)]) assert.ok(files.has(clip.file.slice(6)))
  for (const f of ['radio.ts', 'score.ts', 'clip-bus.ts']) assert.doesNotMatch(readFileSync(new URL('../places/sf/intro/' + f, import.meta.url), 'utf8'), /sound\/patch\.ts|createOscillator/)
})

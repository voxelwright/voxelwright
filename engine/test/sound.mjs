// The synthesiser, measured (#247): the same file the page's audio thread runs (page/sound/dsp.ts), rendered here in
// Node, where nobody can hear it, and judged by numbers: where a sound's pitches are, how long it rings, how bright
// it is, how loud. No browser, no model.
//
// What these stand in for: that a patch does what its words say (steel rings longer than brick, a hard blow is
// brighter than a soft one, a big thing is lower than a small one, a string is in tune), that the form refuses what
// is not a patch, that nothing a patch can say gets past the ceiling, and what it all costs.
// What they cannot say: whether any of it sounds like the thing, or is pleasant. That takes ears.
//
//   node test/sound.mjs [--out dir]    with --out, a WAV and a picture of each sound are kept there
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CEILING, NOTE, SET, Synth } from '../page/sound/dsp.ts'
import { compile, patch, sounds } from '../page/sound/patch.ts'
import { BREAK, HIT, MATERIALS, WORLD } from '../page/sound/kinds.ts'
import { sound, worldHushControl } from '../page/sound/sound.ts'
import { hearing } from '../page/sound/world.ts'
import { createAiAudio } from '../page/sound/ai.ts'
import { preflightRecordedOverlay, requiredRecordedOverlayCues, resolveOverlayDir } from '../sound/packs/overlay.ts'
import * as ears from './ears.mjs'
import { arg } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const out = arg('out', '')
if (out) mkdirSync(out, { recursive: true })

/** One patch played once, by itself with no room: left, right, and the synthesiser after. */
function play(p, { sr = 48000, secs = 3, force = 0.8, size = 1, dur = 0, pitch = 0, room = 0 } = {}) {
  const s = new Synth(sr)
  s.define(1, compile(p)); s.set(SET.roomGain, room)
  s.notes([0, 1, pitch, size, force, dur, 0.7, 0.7, 0, room ? 0.3 : 0, 0, 0])
  const l = new Float32Array(Math.round(sr * secs)), r = new Float32Array(l.length)
  s.render(l, r)
  return { l, r, sr, s }
}
const keep = (name, { l, r, sr }) => { if (out) { ears.wav(join(out, `${name}.wav`), l, r, sr); ears.spectrogram(join(out, `${name}.png`), l, sr, { tick: 0.5 }) } }

console.log('The form')
{
  const good = { how: 'struck', hard: 0.5, rough: 0.2, shape: 'bar', pitch: 300, ring: 0.5, damp: 0.5, gain: 0.7 }
  check('patch' in patch(good), 'a plain patch is taken')
  const bad = [
    ['not an object', 'x'], ['an array', [good]], ['a key it has not', { ...good, script: 'alert(1)' }], ['a how it has not', { ...good, how: 'exploded' }],
    ['a number out of range', { ...good, gain: 4 }], ['a number that is not one', { ...good, pitch: NaN }], ['a number as text', { ...good, ring: '0.5' }], ['infinity', { ...good, ring: Infinity }],
    ['a shape and modes both', { ...good, modes: [[1, 1]] }], ['neither shape nor modes', { ...good, shape: undefined }], ['a shape it has not', { ...good, shape: 'constructor' }],
    ['too many modes', { ...good, shape: undefined, modes: Array(13).fill([1, 1]) }], ['a mode out of range', { ...good, shape: undefined, modes: [[0.5, 1]] }], ['modes all silent', { ...good, shape: undefined, modes: [[1, 0]] }],
    ['pieces with a stray key', { ...good, pieces: { count: 3, over: 0.2, spread: 0.1, each: {} } }], ['too many pieces', { ...good, pieces: { count: 400, over: 0.2, spread: 0.1 } }], ['half a piece', { ...good, pieces: { count: 2.5, over: 0.2, spread: 0.1 } }],
    ['air out of range', { ...good, air: { from: 10, to: 100, for: 1, gain: 1 } }], ['a patch with a prototype', Object.assign(Object.create({ how: 'struck' }), good)],
  ]
  for (const [name, v] of bad) { const read = patch(v !== undefined && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)).constructor === Object && Object.getPrototypeOf(v) !== Object.prototype ? v : Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) : v); check('refused' in read, `refused: ${name}${'refused' in read ? ` ("${read.refused}")` : ''}`) }
  check('refused' in sounds({ hit: good, explode: good }) && 'sounds' in sounds({ hit: good, break: good }), 'a thing’s sounds go by the names of what happens to it, and no other')
  const all = [...Object.values(HIT), ...Object.values(BREAK), ...Object.values(WORLD)]
  check(all.every((p) => 'patch' in patch(JSON.parse(JSON.stringify(p)))), `every sound the world has is a patch in that form (${all.length} of them, read back from JSON)`)
  check(MATERIALS.slice(1).every((m) => HIT[m] && BREAK[m]), 'every material of the core has a sound struck and a sound breaking')
}

console.log('True to what it says')
{
  const ring = Object.fromEntries(['steel', 'glass', 'wood', 'brick', 'earth'].map((m) => { const o = play(HIT[m]); keep(`hit-${m}`, o); return [m, ears.decay(o.l, o.sr, 40)] }))
  check(ring.steel > ring.glass && ring.glass > ring.wood && ring.wood > ring.brick, `steel rings longer than glass, glass than wood, wood than brick (${Object.entries(ring).map(([m, t]) => `${m} ${t.toFixed(2)} s`).join(', ')}, to 40 dB down)`)
  const bright = (m, o) => ears.centroid(play(HIT[m], o).l, 48000, 0, 4096)
  check(bright('glass') > bright('wood') && bright('wood') > bright('earth') * 0.5 && bright('rock') > bright('earth'), `glass is brighter than wood, rock than earth (${['glass', 'rock', 'wood', 'earth'].map((m) => `${m} ${bright(m).toFixed(0)} Hz`).join(', ')})`)
  const soft = play(HIT.steel, { force: 0.08 }), hard = play(HIT.steel, { force: 1 })
  check(ears.centroid(hard.l, 48000, 0, 4096) > ears.centroid(soft.l, 48000, 0, 4096) * 1.15 && ears.peak(hard.l) > ears.peak(soft.l) * 8, `struck harder it is louder and brighter (steel: ${ears.db(ears.peak(soft.l)).toFixed(0)} dB at ${ears.centroid(soft.l, 48000, 0, 4096).toFixed(0)} Hz, then ${ears.db(ears.peak(hard.l)).toFixed(0)} dB at ${ears.centroid(hard.l, 48000, 0, 4096).toFixed(0)} Hz)`)
  const felt = play({ ...HIT.steel, hard: 0.1 }), nail = play({ ...HIT.steel, hard: 1 })
  check(ears.centroid(nail.l, 48000, 0, 4096) > ears.centroid(felt.l, 48000, 0, 4096) * 1.3, `the same plate struck with something soft is duller than with something hard (${ears.centroid(felt.l, 48000, 0, 4096).toFixed(0)} against ${ears.centroid(nail.l, 48000, 0, 4096).toFixed(0)} Hz)`)
  const small = ears.peaks(play(HIT.wood, { size: 0.5 }).l, 48000, { most: 1 })[0].hz, big = ears.peaks(play(HIT.wood, { size: 2 }).l, 48000, { most: 1 })[0].hz
  check(Math.abs(small / big - 4) < 0.2, `a thing four times the size is two octaves lower (${small.toFixed(0)} and ${big.toFixed(0)} Hz)`)
  const one = play({ how: 'struck', hard: 0.9, rough: 0, modes: [[1, 1]], pitch: 440, ring: 1.5, damp: 0.5, gain: 0.8 }, { secs: 3 })
  const hz = ears.peaks(one.l, 48000, { most: 1, size: 32768 })[0].hz, t60 = ears.decay(one.l, 48000, 60, 5)
  check(Math.abs(1200 * Math.log2(hz / 440)) < 3 && Math.abs(t60 / 1.5 - 1) < 0.1, `one mode at 440 Hz said to ring 1.5 s is at ${hz.toFixed(1)} Hz and rings ${t60.toFixed(2)} s`)
  const bar = ears.peaks(play({ ...HIT.steel, shape: 'bar', pitch: 400 }).l, 48000, { most: 3, size: 32768 }).map((p) => p.hz).sort((a, b) => a - b)
  check(Math.abs(bar[1] / bar[0] - 2.756) < 0.03, `a bar's second mode is 2.756 times its first (${(bar[1] / bar[0]).toFixed(3)})`)
  const tine = ears.peaks(play({ how: 'plucked', hard: 0.7, rough: 0.05, shape: 'bar', pitch: 300, ring: 2, damp: 0.3, gain: 0.7 }).l, 48000, { most: 3, size: 32768 }).map((p) => p.hz).sort((a, b) => a - b)
  check(Math.abs(tine[1] / tine[0] - 2.756) < 0.03, `a bar that is plucked (a kalimba's tine) rings as a bar, not as a string (its second mode is ${(tine[1] / tine[0]).toFixed(3)} times its first)`)
  const shatter = play(BREAK.glass, { secs: 2 }), knock = play(HIT.glass, { secs: 2 })
  keep('break-glass', shatter); keep('break-brick', play(BREAK.brick)); keep('boom', play(WORLD.boom, { secs: 4 })); keep('crack', play(WORLD.crack))
  const events = (x) => { const e = ears.envelope(x, 48000, 5); let n = 0; for (let i = 2; i < e.length; i++) if (e[i] > e[i - 1] * 1.8 && e[i] > 0.004) n++; return n }
  check(events(shatter.l) >= events(knock.l) + 6, `glass breaking goes on in pieces after the blow (${events(shatter.l)} rises in loudness against ${events(knock.l)} for a knock)`)
  const again = play(BREAK.glass, { secs: 2 })
  check(shatter.l.every((v, i) => v === again.l[i]), 'the same patch from the same start renders the same samples (the checks can be trusted twice)')
  const a = new Synth(48000); a.define(1, compile(HIT.brick)); a.set(SET.roomGain, 0)
  a.notes([0, 1, 0, 1, 0.8, 0, 0.7, 0.7, 0, 0, 0, 0, 24000, 1, 0, 1, 0.8, 0, 0.7, 0.7, 0, 0, 0, 0])
  const al = new Float32Array(48000), ar = new Float32Array(48000); a.render(al, ar)
  check(al.slice(0, 12000).some((v, i) => Math.abs(v - al[24000 + i]) > 1e-3), 'two blows on the same brick are not the same sound (the grit in each differs)')
}

console.log('Vehicle and body bumps do not ring like a bell')
{
  const bumpDecay = Object.fromEntries(['bodyBump', 'carBump', 'carCrunch'].map((name) => {
    const o = play(WORLD[name], { force: 0.75, secs: 2 })
    keep(`world-${name}`, o)
    return [name, ears.decay(o.l, o.sr, 40)]
  }))
  check(bumpDecay.bodyBump < 0.2 && bumpDecay.carBump < 0.3 && bumpDecay.carCrunch < 0.5, `body and vehicle impacts are short and damped, never ringing like a bell (bodyBump ${bumpDecay.bodyBump.toFixed(2)} s, carBump ${bumpDecay.carBump.toFixed(2)} s, carCrunch ${bumpDecay.carCrunch.toFixed(2)} s to -40 dB)`)
  const played = []
  const fakeVoice = {
    context: { currentTime: 0 },
    play(p, how) { played.push({ p, how }); return true },
    set() {},
    hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 2 }),
    listen() {},
    flush() {},
    hold: () => 0,
    release() {},
    glide() {},
    place: () => 0,
    forget() {},
    hush() {},
    running: true,
    told: null,
    spent: 0,
    out: null,
  }
  const fakeScene = { ground: () => 0, paving: () => 8, rain: () => 0, under: () => false, flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0, person: (id) => id === 10 }
  const h = hearing(fakeVoice, fakeScene, { music: false })
  const empty = { edits: [], born: [], gone: [], dust: [], moves: [], broke: [], bursts: [], fire: [], flow: [], live: [], figures: [], struck: [] }
  // Player walking gently into a steel car (1.5 m/s): silent.
  h.told({ ...empty, struck: [{ a: 10, b: 20, at: [0, 0, 0], speed: 15, push: 50, kindA: 10, kindB: 12, flags: 3, took: [0, 0], way: [-1, 0, 0] }] }, new Map())
  check(played.length === 0, `a person brushing a car at walking speed makes no impact sound (${played.length} played)`)
  // Player running into a steel car (3.5 m/s): only soft bodyBump, never HIT.steel.
  played.length = 0
  h.told({ ...empty, struck: [{ a: 10, b: 20, at: [0, 0, 0], speed: 35, push: 200, kindA: 10, kindB: 12, flags: 3, took: [0, 0], way: [-1, 0, 0] }] }, new Map())
  check(played.length === 1 && played[0].p === WORLD.bodyBump && !played.some((x) => x.p === HIT.steel), 'a person running into a steel car plays a soft muted bodyBump, never ringing HIT.steel')
  // Low-speed car-to-car bump (2.5 m/s): damped carBump, never HIT.steel.
  played.length = 0
  h.told({ ...empty, struck: [{ a: 30, b: 40, at: [0, 0, 0], speed: 25, push: 600, kindA: 12, kindB: 12, flags: 3, took: [25, 25], way: [-1, 0, 0] }] }, new Map())
  check(played.some((x) => x.p === WORLD.carBump) && !played.some((x) => x.p === HIT.steel || x.p === BREAK.steel), 'a low-speed car bump plays damped carBump, never ringing HIT.steel')
  // High-speed car-to-car crash (8.0 m/s): carBump + carCrunch + glass shatter, never HIT.steel or BREAK.steel.
  played.length = 0
  h.told({ ...empty, struck: [{ a: 50, b: 60, at: [0, 0, 0], speed: 80, push: 5000, kindA: 12, kindB: 12, flags: 7, took: [80, 80], way: [-1, 0, 0] }] }, new Map())
  check(played.some((x) => x.p === WORLD.carBump) && played.some((x) => x.p === WORLD.carCrunch) && played.some((x) => x.p === BREAK.glass) && !played.some((x) => x.p === HIT.steel || x.p === BREAK.steel), 'a high-speed car crash layers carBump, carCrunch and glass shatter without ringing steel')
}

console.log('What a powered runner breaks is heard as what it is made of (#2969)')
{
  // The rows the core told on one saved run through a house, in three live takes alike: ms, kindB, speed, push.
  const PLASTER = MATERIALS.indexOf('plaster'), WOOD = MATERIALS.indexOf('wood'), GLASS = MATERIALS.indexOf('glass'), STEEL = MATERIALS.indexOf('steel')
  const blow = (kindB, speed, push, more = {}) => ({ a: 10, b: 0, at: [5, 10, -5], speed, push, kindA: STEEL, kindB, flags: 13, took: [0, 0], way: [0, 0, 1], ...more })
  const pane = { kind: GLASS, at: [7, 10, -5], amount: 12 }
  const run = [[1234, blow(PLASTER, 46.5, 1785)], [1250, blow(WOOD, 24.8, 568)], [4202, blow(PLASTER, 36.9, 1063)], [4832, blow(WOOD, 12.9, 120)], [5687, blow(WOOD, 30.1, 689), pane], [6185, blow(STEEL, 30, 800, { b: 11, flags: 11 })]]
  const empty = { edits: [], born: [], gone: [], dust: [], moves: [], broke: [], bursts: [], fire: [], flow: [], live: [], figures: [], struck: [] }
  const names = new Map([...Object.entries(WORLD).map(([k, p]) => [p, k]), ...Object.entries(HIT).map(([k, p]) => [p, `hit ${k}`]), ...['glass', 'brick', 'concrete', 'rock', 'wood', 'plaster', 'steel', 'earth', 'leaves'].map((k) => [BREAK[k], `break ${k}`])])
  /** What each telling plays, with the clock and chance held still. */
  const heard = (rows, scene = {}, more = {}, after) => {
    const clock = performance.now, chance = Math.random
    let t = 0, out = []
    const all = []
    performance.now = () => 1e6 + t
    Math.random = () => 0.5
    try {
      const voice = { context: { currentTime: 0 }, play(p, how) { out.push({ name: names.get(p), ...how }); return true }, set() {}, hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 2 }), listen() {}, flush() {}, hold: () => 0, release() {}, glide() {}, place: () => 0, forget() {}, hush() {}, running: true, told: null, spent: 0, out: null, ...more }
      const h = hearing(voice, { ground: () => 0, paving: () => 8, rain: () => 0, under: () => false, flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0, person: (id) => id === 10, ...scene }, { music: false })
      for (const [ms, s, dust] of rows) { t = ms; out = []; h.told({ ...empty, struck: s ? [s] : [], dust: dust ? [dust].flat() : [] }, new Map()); all.push(out) }
      after?.(h)
    } finally { performance.now = clock; Math.random = chance }
    return all
  }
  const on = { breaksHeard: () => true }, said = (all) => all.map((one) => one.map((p) => p.name).join(' + ') || 'nothing').join(' | ')
  const broken = (all) => all.map((one) => one.filter((p) => p.name.startsWith('break ')))
  const today = heard(run), off = heard(run, { breaksHeard: () => false }), now = heard(run, on), own = broken(now).map((one) => one.find((p) => p.name !== 'break glass'))
  // Today's sounds, written out: names, and how hard.
  const bump = (v) => Math.min(0.65, ((v - 18) / 70) ** 0.85), is = (p, name, force) => p?.name === name && Math.abs(p.force - force) < 1e-9
  check(said(today) === 'bodyBump + carBump | nothing | bodyBump | nothing | break glass + bodyBump | bodyBump' && is(today[0][0], 'bodyBump', bump(46.5)) && is(today[0][1], 'carBump', 6.5 / 90) && is(today[2][0], 'bodyBump', bump(36.9)) && is(today[4][0], 'break glass', 0.72) && is(today[4][1], 'bodyBump', bump(30.1)) && is(today[5][0], 'bodyBump', bump(30)), `left out, it is as it was: ${said(today)}`)
  check(JSON.stringify(off) === JSON.stringify(today), 'and switched off it is the same, sound for sound')
  check(own.slice(0, 5).map((p) => p?.name).join() === 'break plaster,break wood,break plaster,break wood,break wood' && own.slice(0, 5).every((p) => p.at[0] === 5 && p.at[2] === -5), `each of the five is heard breaking as its own stuff, where it broke: ${said(now)}`)
  check(own.slice(0, 5).every(Boolean) && own[0].force > own[2].force && own[4].force > own[1].force && own[1].force > own[3].force && own[3].force > 0.4, `the back wall breaks harder than the partition, the shopfront than the boards, and the table least and not lost (${own.slice(0, 5).map((p) => p?.force.toFixed(2)).join(', ')})`)
  const weight = (all) => all.map((one) => one.find((p) => p.name === 'boom')), heavy = weight(now)
  check(heavy[0]?.force > 1.5 * heavy[2]?.force && heavy[2].force > 0.2 && [1, 3, 4, 5].every((i) => !heavy[i]), `a wall has a low layer under it, far more the back wall than the partition, and wood, the table and the car have none (${heavy.map((p) => p?.force.toFixed(2) ?? '-').join(', ')})`)
  check(heavy.filter(Boolean).length === 2 && !now.flat().some((p) => p.name === 'crack'), 'and with it no crack of a blast')
  // How that layer goes: the real sample player's own gain over the recording's level under 120 Hz, kept here in steps
  // of 25 ms (dBFS RMS) for each take, since Node does not decode an MP3. Another recording asks for new numbers.
  const TAKES = {
    'sfx/world_boom_0.mp3': { sha: '4bf82f439d182e72', low: [-14, -9, -6, -13, -22, -16, -14, -15, -11, -14, -17, -17, -16, -16, -17, -16, -15, -21, -20, -24, -24, -30, -21, -20, -20, -23, -29, -28] },
    'sfx/world_boom_1.mp3': { sha: '185290856aafb90a', low: [-11, -20, -13, -14, -12, -12, -10, -10, -10, -11, -12, -9, -14, -12, -8, -13, -10, -14, -12, -19, -15, -13, -14, -12, -17, -12, -12, -13] },
  }
  const page = new URL('../page/sound/ai/', import.meta.url), boom = JSON.parse(readFileSync(new URL('manifest.json', page), 'utf8')).sfx.world_boom
  check(boom.files.length === 2 && boom.files.every((f) => createHash('sha256').update(readFileSync(new URL(f, page))).digest('hex').startsWith(TAKES[f]?.sha ?? '-')), 'the boom’s recordings are the two measured here')
  /** A page's audio context that plays nothing and keeps what was asked of it, with recordings of `seconds`, for `use`. */
  const onPage = async (file, seconds, use) => {
    const param = () => ({ value: 1, events: [], setValueAtTime(v, t) { this.events.push({ v, t }) }, linearRampToValueAtTime(v, t) { this.events.push({ v, t, ramp: 'line' }) }, exponentialRampToValueAtTime(v, t) { this.events.push({ v, t, ramp: 'dB' }) }, setTargetAtTime() {}, cancelScheduledValues() { this.events.length = 0 } })
    const made = { gains: [], sources: [] }, node = () => ({ connect() {}, disconnect() {}, gain: param(), pan: param(), frequency: param(), Q: param() })
    const context = { state: 'running', sampleRate: 48000, currentTime: 0, destination: node(), addEventListener() {}, removeEventListener() {}, createGain() { const n = node(); made.gains.push(n); return n }, createBiquadFilter: node, createStereoPanner: node, createWaveShaper: node, audioWorklet: { addModule: async () => {} }, resume: async () => {}, createDynamicsCompressor: () => ({ ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }), createBufferSource() { const n = { ...node(), playbackRate: param(), start() {}, stop() {} }; made.sources.push(n); return n }, decodeAudioData: async () => ({ duration: seconds, length: Math.round(seconds * 44100), numberOfChannels: 2, sampleRate: 44100 }) }
    const get = globalThis.fetch
    globalThis.fetch = async (url) => String(url).endsWith('manifest.json')
      ? { ok: true, status: 200, json: async () => ({ version: 1, music: {}, radio: {}, beds: {}, sfx: { world_boom: { ...boom, files: [file] } } }) }
      : { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }
    try { return await use(context, made) } finally { globalThis.fetch = get }
  }
  /** One sound through the sample player: what its gain is told to do, and its speed. */
  const asked = (how, file = boom.files[0], seconds = 2.2) => onPage(file, seconds, async (context, made) => {
    const player = createAiAudio(context, { manifestUrl: 'http://here/manifest.json', initialMode: 'ai' })
    await player.ready
    const had = made.gains.length
    let played = false
    for (let i = 0; i < 100 && !played; i++) { played = player.playSfx('world_boom', { gain: 0.88, pan: 0, lp: 0, when: 0, bus: 0, size: 1, force: 1, ...how }); if (!played) await new Promise((done) => setTimeout(done, 1)) }
    const rate = made.sources.at(-1).playbackRate.value
    return { played, rate, level: made.gains.find((g, i) => i >= had && g.gain.value !== 1)?.gain.value ?? 1, ends: seconds / rate, events: made.gains.map((g) => g.gain.events).find((e) => e.length) ?? [] }
  })
  const through = async ({ size, force, dur, fade }, file) => {
    const { rate, events: [from, to] } = await asked({ size, force, dur, fade }, file)
    return { rate, gain: (t) => { const k = Math.min(1, Math.max(0, (t - from.t) / (to.t - from.t))); return to.ramp === 'dB' ? from.v * (to.v / from.v) ** k : from.v + (to.v - from.v) * k } }
  }
  for (const [i, what] of [[0, 'back wall'], [2, 'partition']]) for (const file of boom.files) {
    const { rate, gain } = await through(heavy[i], file), fine = 200
    const steps = Array.from({ length: 9 }, (_, n) => { let e = 0; for (let k = 0; k < fine; k++) { const t = (n + (k + 0.5) / fine) * 0.05; e += gain(t) ** 2 * 10 ** ((TAKES[file].low[Math.floor((t * rate) / 0.025)] ?? -99) / 10) } return 10 * Math.log10(e / fine + 1e-12) })
    const top = Math.max(...steps), at = steps.indexOf(top)
    let steep = 0
    for (let n = at + 1; n < steps.length && steps[n - 1] > top - 25; n++) steep = Math.max(steep, steps[n - 1] - steps[n])
    check(at < 2 && top - steps[5] >= 10 && steep <= 15, `the ${what}'s low layer hits and falls away, never swells and is cut (${file.slice(4, -4)}, 50 ms steps: ${steps.map((v) => v.toFixed(0)).join(', ')} dB; loudest in step ${at + 1}, ${(top - steps[5]).toFixed(0)} dB down at 0.25 s, at most ${steep.toFixed(0)} in a step)`)
  }
  // What comes down after the hit, which runs on into the landings of the pieces: the recording's level in steps of 25 ms
  // (dBFS RMS) in what is heard as 150 to 1500 Hz at the speed it is played at, kept here as above.
  const FALLS = {
    'sfx/break_plaster_0.mp3': { sha: '1e06b01f1b2fa50b', mid: [-13, -22, -18, -27, -33, -41, -43, -43, -49, -48, -56, -53, -60, -62, -62, -46, -58, -55, -49, -62, -68, -68, -70, -70] },
    'sfx/break_rock_0.mp3': { sha: '8bd2cac1da5aef0e', mid: [-16, -14, -15, -20, -23, -17, -26, -31, -38, -25, -39, -40, -35, -28, -31, -35, -40, -32, -37, -42, -43, -51, -51, -50] },
    'sfx/break_concrete_0.mp3': { sha: '68bed7aca482a7dd', mid: [-14, -12, -13, -16, -20, -25, -29, -32, -33, -31, -35, -38, -41, -37, -38, -41, -47, -45, -49, -53, -59, -57, -58, -49] },
    'sfx/break_concrete_1.mp3': { sha: 'ff0ed460eb63e8eb', mid: [-18, -14, -13, -16, -17, -19, -21, -24, -27, -30, -26, -20, -25, -25, -28, -29, -29, -36, -39, -37, -39, -42, -37, -41] },
  }
  const cues = JSON.parse(readFileSync(new URL('manifest.json', page), 'utf8')).sfx, takes = (name) => cues[name.replace('break ', 'break_')].files
  check(['break plaster', 'break rock', 'break concrete'].flatMap(takes).sort().join() === Object.keys(FALLS).sort().join() && Object.entries(FALLS).every(([f, { sha }]) => createHash('sha256').update(readFileSync(new URL(f, page))).digest('hex').startsWith(sha)), 'the recordings of plaster, rock and concrete breaking are those measured here')
  const falling = (one) => one.filter((p) => p.name.startsWith('break ') && p.name !== 'break glass' && p.name !== 'break wood')
  /** How loud a wall's break is in each 50 ms from the hit on, by its quietest takes, heard from 4.5 m behind (what is `reach` loud there). */
  const body = async (one) => {
    const e = new Array(9).fill(0), fine = 100
    for (const p of falling(one)) {
      const each = []
      for (const file of takes(p.name)) {
        const { rate, level } = await asked({ size: p.size, force: p.force, gain: p.reach / (p.reach + 4.5) }, file)
        each.push(e.map((_, n) => { let sum = 0; for (let k = 0; k < fine; k++) { const t = (n + (k + 0.5) / fine) * 0.05 - (p.after ?? 0); if (t >= 0) sum += level ** 2 * 10 ** ((FALLS[file].mid[Math.floor((t * rate) / 0.025)] ?? -99) / 10) } return sum / fine }))
      }
      e.forEach((_, n) => { e[n] += Math.min(...each.map((x) => x[n])) })
    }
    return e.map((v) => 10 * Math.log10(v + 1e-12))
  }
  const first = await body(now[0]), inner = await body(now[2]), loud = (e) => 10 * Math.log10(e.reduce((a, v) => a + 10 ** (v / 10), 0))
  // (The film's music stepped back for the hit, in that band: -26 to -31 dBFS.)
  check(Math.min(...first.slice(1)) > -31, `a wall goes on breaking for 0.45 s, over the music all the way into the landings of its pieces (150 to 1500 Hz, 50 ms steps: ${first.map((v) => v.toFixed(0)).join(', ')} dBFS)`)
  check(loud(first) > loud(inner), `and the outside wall is louder there than the partition (${loud(first).toFixed(1)}, ${loud(inner).toFixed(1)})`)
  const after = (one) => one.filter((p) => p.after > 0)
  check([0, 2].every((i) => after(now[i]).length === 2 && after(now[i]).every((p) => p.after >= 0.05 && p.at[0] === 5 && p.at[2] === -5)) && [1, 3, 4, 5].every((i) => !after(now[i]).length), 'what comes down starts after the hit, so that it adds nothing to its peak, and only under a wall: wood, the table, the shopfront and the car have none')
  const later = (rows) => heard(rows, on).flat().filter((p) => p.after > 0).length
  check(later([[0, blow(PLASTER, 20, 300)], [16, blow(PLASTER, 46, 1800)]]) === 2 && later([[0, blow(PLASTER, 40, 1000)], [100, blow(PLASTER, 40, 1000, { at: [5, 10, -23] })]]) === 4 && later([[0, blow(GLASS, 30, 400), pane]]) === 0, 'once for a wall told twice, again for the next wall behind it, and never for glass')
  const near = (a, b) => Math.abs(a - b) < 1e-9
  const short = await asked({ dur: 1.1, fade: 1.1 }, boom.files[0], 0.5), [s0, s1] = short.events
  check(short.played && s0?.t === 0 && s1?.ramp === 'dB' && near(s1.t, short.ends) && s1.v < s0.v, `a recording shorter than its \`dur\` fades to its own end (${s1?.t.toFixed(2) ?? 'not at all'} s of ${short.ends.toFixed(2)})`)
  const faint = await asked({ gain: 0.002, force: 0.02, dur: 1.1, fade: 1.1 }), none = await asked({ gain: 0, dur: 1.1, fade: 1.1 })
  check(faint.played && none.played && !faint.events.length && !none.events.length, 'what is already as quiet as the end of the fade, or silent, is not ramped up to it')
  const cut = await asked({ dur: 0.2 }), whole = await asked({ dur: 3 }), plain = await asked({})
  check(cut.events.length === 2 && near(cut.events[0].t, 0.16) && near(cut.events[1].t, 0.2) && cut.events[1].ramp === 'line' && !whole.events.length && !plain.events.length, 'with no fade asked for, what `dur` cuts is let go in 0.04 s, straight, and the rest is left alone')
  // The page's voice, with the sample player's door watched.
  const handed = await onPage(boom.files[0], 2.2, async (context) => {
    const mine = { AudioContext: class { constructor() { return context } }, AudioWorkletNode: class { constructor() { return { connect() {}, disconnect() {}, port: { postMessage() {}, onmessage: null } } } }, addEventListener() {}, removeEventListener() {} }
    const was = Object.keys(mine).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
    for (const [k, v] of Object.entries(mine)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
    try {
      const voice = await sound({ aiManifestUrl: 'http://here/manifest.json', aiMode: 'ai', persistVolumes: false }), got = []
      await voice.ai.ready
      voice.ai.playSfx = (cue, o) => { got.push({ cue, ...o }); return true }
      voice.play(WORLD.boom, { dur: 1.1, fade: 0.7, sampleOnly: true })
      voice.play(WORLD.boom, { dur: 1.1, sampleOnly: true })
      return got
    } finally { for (const [k, d] of was) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k] } }
  })
  check(handed.length === 2 && handed[0].cue === 'world_boom' && handed[0].dur === 1.1 && handed[0].fade === 0.7 && handed[1].fade === undefined, 'the page’s voice hands a fade on to the sample player, and none where none was asked')
  const alone = (kindB) => weight(heard([[0, blow(kindB, 46.5, 1785)]], on))[0]
  check(alone(MATERIALS.indexOf('brick')) && alone(MATERIALS.indexOf('concrete')) && !alone(GLASS) && !alone(WOOD) && !alone(STEEL), 'brick and concrete have it too; glass, wood and steel do not, however hard')
  check(own[0]?.size > own[2]?.size && own[2]?.size > own[3]?.size, 'and the harder it was, the bigger it sounds')
  check(now.every((one, i) => today[i].every((p) => p.name === 'break glass' || one.some((q) => JSON.stringify(q) === JSON.stringify(p)))), 'the thud of the body stays under it, as it was')
  check(JSON.stringify(now[5]) === JSON.stringify(today[5]), 'the parked car they end on, which broke nothing, is heard as it was')
  check(broken(now)[4].filter((p) => p.name === 'break glass').length === 1, 'the shopfront’s glass is heard once, as its dust, over the wood')
  const count = (rows, name) => heard(rows, on).flat().filter((p) => p.name === name).length
  check(count([[0, blow(GLASS, 30, 400), pane]], 'break glass') === 1 && count([[0, null, pane], [16, blow(GLASS, 30, 400)]], 'break glass') === 1 && count([[0, blow(GLASS, 30, 400)], [16, null, pane]], 'break glass') === 1 && count([[0, blow(GLASS, 30, 400)]], 'break glass') === 1, 'a pane they ran through is heard once, whether its dust is told with it, before it, after it or not at all')
  // A whole front torn open is told as a row for each of its plates (the saved cafe run has five of glass at once).
  const front = (scene, more = []) => {
    const panes = [18, 27, 18, 30, 6].map((amount, i) => ({ ...pane, at: [3 + i, 10 + i, -5], amount }))
    return heard([[0, blow(WOOD, 30.1, 689), [...panes, ...more]]], scene).flat().filter((p) => p.name === 'break glass').map((p) => p.force)
  }
  check(front({}).length === 3 && Math.max(...front({})) === 1, 'the five panes of a torn front are three crashes of glass with it off, as ever')
  check(front(on).length === 1 && front(on)[0] <= 0.6 && front(on, [{ ...pane, at: [205, 10, -5] }]).length === 2, `and one with it on, no louder than the frame it breaks with (${front(on).join(', ')}); a window going elsewhere is its own`)
  // The farthest a tear reaches: beside the runner and up, where a big front's corner panes are, each 20 to 30 cells from the chest.
  const corners = [[16, 27, -5], [-6, 27, -5], [22, 30, -5], [-12, 33, -5]].map((at) => ({ ...pane, at, amount: 30 }))
  const wide = (kindB, speed, push, scene = on) => heard([[0, blow(kindB, speed, push), corners]], scene).flat().filter((p) => p.name === 'break glass').map((p) => p.force)
  check(wide(WOOD, 60, 689).length === 1 && wide(WOOD, 60, 689)[0] <= 0.6 && wide(GLASS, 60, 400).length === 1 && wide(WOOD, 60, 689, {}).length === 3, `the panes high up and at the corners of a front are of the same one crash (${wide(WOOD, 60, 689).join(', ')}), and still three with it off`)
  // At a sprint the body's own thud is a low bump too: there is one of them under a break, whoever's it is.
  const bumps = (kindB, speed, push, more = {}, dust) => heard([[0, blow(kindB, speed, push, more), dust]], on).flat().filter((p) => p.name === 'carBump').length
  check([50, 60, 70].every((v) => bumps(WOOD, v, 689) === 1 && bumps(GLASS, v, 400) === 1 && bumps(GLASS, v, 400, {}, pane) === 1 && bumps(PLASTER, v, 1785) === 1 && bumps(WOOD, v, 20) === 1), `at a sprint one low bump is heard under what breaks, not two (wood ${bumps(WOOD, 60, 689)}, glass ${bumps(GLASS, 60, 400)}, a wall ${bumps(PLASTER, 60, 1785)}, a thin board ${bumps(WOOD, 60, 20)})`)
  check(count([[0, blow(WOOD, 20, 689)], [16, blow(WOOD, 70, 689)]], 'carBump') === 1, 'nor two when the same break is told again harder')
  const far = { ...pane, at: [205, 10, -5] }, gone = blow(GLASS, 30, 400)
  check(count([[0, gone, far]], 'break glass') === 2 && count([[0, null, far], [16, gone]], 'break glass') === 2 && count([[0, gone], [16, null, far]], 'break glass') === 2, 'and a window breaking 20 m off at that moment is heard as well')
  const on2 = (a, b) => count([[0, blow(PLASTER, 40, 1000)], [b, blow(PLASTER, 40, 1000, { at: [5, 10, -5 - a] })]], 'break plaster')
  check(on2(18, 100) === 2 && on2(10, 100) === 1 && count([[0, blow(WOOD, 20, 300)], [60, blow(WOOD, 20, 300, { at: [5, 10, -20] })]], 'break wood') === 2, 'another wall or table 1.5 to 2 m further on is heard, 0.1 s after the first; the same one, told again a little on, is not')
  check(count([[0, blow(PLASTER, 20, 300)], [16, blow(PLASTER, 46, 1800)]], 'break plaster') === 1, 'one wall told twice at one spot is heard once, though it is told harder the second time')
  check(broken(now).slice(0, 5).every((one) => one.filter((p) => p.name !== 'break glass' && !p.after).length === 1), 'and on the saved run each of the five is still heard once')
  const still = (s) => JSON.stringify(heard([[0, s]], on)) === JSON.stringify(heard([[0, s]]))
  check(still(blow(PLASTER, 40, 0)) && still(blow(PLASTER, 40, -900)) && count([[0, blow(PLASTER, 40, 0)], [16, blow(PLASTER, 40, 1000)]], 'break plaster') === 1, 'a push of nothing, or less, breaks nothing and hides nothing after it')
  const crowd = Array.from({ length: 300 }, (_, i) => blow(PLASTER, 40, 1000, { a: 100 + i })).flatMap((s, i) => [[i * 0.1, s], [i * 0.1, s]])
  check(count(crowd, 'break plaster') === 300, `however many have broken something, each one's last is remembered (${count(crowd, 'break plaster')} breaks of 300, each told twice)`)
  check(still(blow(PLASTER, 60, 1500, { way: [0, 1, 0] })) && still(blow(PLASTER, 40, 1000, { flags: 14 })) && count([[0, blow(PLASTER, 40, 1000, { way: [0.8, 0.6, 0] })]], 'break plaster') === 1, 'a roof that gives under someone landing on it is no wall they ran through, nor is anything not told of the runner')
  const many = Array.from({ length: 13 }, (_, i) => [i * 16, blow(PLASTER, 40, 1000)])
  check(count(many, 'break plaster') === 1 && count([...many, [400, blow(PLASTER, 40, 1000)]], 'break plaster') === 2, 'the same stuff told at every step for 0.2 s is one break, and another once it is over')
  check(!heard([[0, blow(PLASTER, 40, 1000, { flags: 9 })], [500, blow(STEEL, 40, 1000, { b: 20, flags: 15 })], [1000, blow(PLASTER, 60, 9000, { flags: 5, a: 30 })]], on).some((one, i) => JSON.stringify(one) !== JSON.stringify(heard([[0, blow(PLASTER, 40, 1000, { flags: 9 })], [500, blow(STEEL, 40, 1000, { b: 20, flags: 15 })], [1000, blow(PLASTER, 60, 9000, { flags: 5, a: 30 })]])[i])), 'a wall that held, two that met and a car through a wall are heard as they were')
  // Recordings only, and fetched before the first wall: what is not loaded yet is quiet, never the synthesiser.
  const manifest = JSON.parse(readFileSync(new URL('../page/sound/ai/manifest.json', import.meta.url), 'utf8'))
  const added = now.flatMap((one, i) => one.filter((q) => q.name !== 'break glass' && !today[i].some((p) => JSON.stringify(p) === JSON.stringify(q))))
  check(added.length >= 5 && added.every((p) => p.sampleOnly === true), `what it adds is recordings only (${added.length} sounds)`)
  const fetched = []
  const ai = { hasCue: () => true, warmup: (cues) => fetched.push(cues), setAmbience() {} }, frames = (h) => { h.frame([0, 0, 0], 0, 0.016); h.frame([0, 0, 0], 0, 0.016) }
  heard([], on, { ai }, frames)
  const wants = ['break_plaster', 'break_wood', 'break_glass', 'break_rock', 'break_concrete', 'break_leaves', 'hit_wood', 'world_car_bump', 'world_car_crunch', 'world_boom']
  check(fetched.length === 1 && wants.every((c) => fetched[0].includes(c)) && fetched[0].every((c) => manifest.sfx[c]?.files.length), `their recordings are there and are fetched once, ahead of the first wall (${fetched[0]?.join(', ')})`)
  fetched.length = 0
  heard([], {}, { ai }, frames)
  check(fetched.length === 0, 'and not fetched where it is off')
}

console.log('In tune, and on time')
{
  const string = { how: 'plucked', hard: 0.7, rough: 0.1, shape: 'string', pitch: 196, ring: 4, damp: 0.5, gain: 0.8 }
  for (const sr of [44100, 48000]) for (const f of [82.41, 196, 440, 1318.5]) {
    const o = play(string, { sr, pitch: f, secs: 2 }), got = ears.peaks(o.l, sr, { most: 1, size: 65536 })[0].hz
    // Its loudest partial, against the whole multiple of the pitch it is nearest.
    const cents = 1200 * Math.log2(got / (Math.round(got / f) * f))
    check(Math.abs(cents) < 6, `a string asked for ${f} Hz at ${sr} is ${cents.toFixed(1)} cents off`)
  }
  keep('string-196', play(string, { secs: 4 }))
  const pipe = { how: 'blown', hard: 0.7, rough: 0.15, shape: 'hollow', pitch: 880, ring: 0.08, damp: 0.6, gain: 0.8 }
  const tone = play(pipe, { dur: 1, secs: 2 }), tp = ears.peaks(tone.l, 48000, { from: 12000, most: 3, size: 32768 })
  keep('ocarina-880', tone)
  check(Math.abs(1200 * Math.log2(tp[0].hz / 880)) < 3, `a blown tone asked for 880 Hz is at ${tp[0].hz.toFixed(1)}`)
  check(tp.length < 2 || tp[1].power < tp[0].power * 0.02, 'a hollow thing blown is nearly a pure tone (its next partial is under a fiftieth of its power)')
  const held = ears.envelope(tone.l, 48000, 50)
  check(held[10] > 0.02 && held[30] < held[10] * 0.01, `it sounds while held and stops when let go (${ears.db(held[10]).toFixed(0)} dB at half a second, ${ears.db(held[30]).toFixed(0)} dB half a second after)`)
  const late = new Synth(48000); late.define(1, compile(HIT.steel)); late.notes([12345, 1, 0, 1, 1, 0, 0.7, 0.7, 0, 0, 0, 0])
  const ll = new Float32Array(48000), lr = new Float32Array(48000); late.render(ll, lr)
  const first = ll.findIndex((v) => v !== 0)
  check(first - 12345 === Math.round(0.003 * 48000), `a note asked for at frame 12345 leaves at exactly that frame (plus the 3 ms the ceiling looks ahead: ${first})`)
  const o441 = play(HIT.steel, { sr: 44100 }), o48 = play(HIT.steel, { sr: 48000 })
  const f1 = ears.peaks(o441.l, 44100, { most: 1 })[0].hz, f2 = ears.peaks(o48.l, 48000, { most: 1 })[0].hz
  check(Math.abs(f1 / f2 - 1) < 0.005 && Math.abs(ears.decay(o441.l, 44100, 40) / ears.decay(o48.l, 48000, 40) - 1) < 0.1, `the same at 44,100 and 48,000 frames a second (${f1.toFixed(1)} and ${f2.toFixed(1)} Hz)`)
}

console.log('Moved while it sounds')
{
  // A tone held on the world's bus is moved from the left to the right at one second, and made half as loud at two.
  const sr = 48000, s = new Synth(sr), pipe = { how: 'blown', hard: 0.7, rough: 0, shape: 'hollow', pitch: 440, ring: 0.1, damp: 0.6, gain: 0.8 }
  s.define(1, compile(pipe)); s.set(SET.roomGain, 0)
  const l = new Float32Array(sr * 3), r = new Float32Array(sr * 3), part = (from, to) => s.render(l.subarray(Math.round(from * sr), Math.round(to * sr)), r.subarray(Math.round(from * sr), Math.round(to * sr)))
  s.notes([0, 1, 440, 1, 0.8, 0, 0.8, 0.1, 0, 0, 0, 9])
  part(0, 1); s.place(9, 0.1, 0.8, 0, 0, -1); part(1, 2); s.place(9, 0.1, 0.8, 0, 0, 0.5); part(2, 3)
  const side = (x, t) => ears.rms(x, t * sr, (t + 0.3) * sr)
  check(side(l, 0.6) > side(r, 0.6) * 6 && side(r, 1.6) > side(l, 1.6) * 6, `a held tone goes from one side to the other while it sounds (left over right ${(side(l, 0.6) / side(r, 0.6)).toFixed(1)}, then ${(side(l, 1.6) / side(r, 1.6)).toFixed(2)})`)
  // It eases over rather than switching: an eightfold move is not there 5 ms after it is asked for and is there by 40 ms.
  const lvl = (t) => ears.rms(r, t * sr, (t + 0.005) * sr), full = lvl(1.5)
  check(lvl(1.0) < full * 0.5 && lvl(1.04) > full * 0.9, `it eases over: ${(lvl(1.0) / full).toFixed(2)} of the way in the first 5 ms, ${(lvl(1.04) / full).toFixed(2)} by 40 ms`)
  check(Math.abs(side(r, 2.6) / side(r, 1.6) - 0.5) < 0.05, `and its loudness goes to half of how it began when asked (${(side(r, 2.6) / side(r, 1.6)).toFixed(2)})`)
  // A named tone is not taken by the world's or the music's notes: six held, then thirty more asked for.
  const t = new Synth(sr); t.define(1, compile(pipe)); t.set(SET.roomGain, 0)
  for (let i = 0; i < 6; i++) t.notes([0, 1, 300 + 40 * i, 1, 0.5, 0, 0.3, 0.3, 0, 0, 0, 10 + i])
  t.render(l.subarray(0, 4800), r.subarray(0, 4800))
  for (let i = 0; i < 30; i++) t.notes([0, 1, 900 + 20 * i, 1, 0.5, 2, 0.1, 0.1, 0, 0, i % 2, 0])
  t.render(l.subarray(0, 4800), r.subarray(0, 4800))
  check(t.named().sort((a, b) => a - b).join() === '10,11,12,13,14,15', `six tones held by name are all still sounding after thirty more notes are asked for (${t.named().length} of 6)`)
  for (const id of [NaN, -1, 0, 9, 1e9]) t.place(id, NaN, 1e9, -5, NaN, 1e9)
  t.render(l.subarray(0, 4800), r.subarray(0, 4800))
  check(l.subarray(0, 4800).every(Number.isFinite) && ears.peak(l.subarray(0, 4800)) <= 0.891, 'and rubbish given as a place does no harm')
}

console.log('Played by hand')
{
  const sr = 48000, s = new Synth(sr), pipe = { how: 'blown', hard: 0.7, rough: 0.1, shape: 'hollow', pitch: 587, ring: 0.1, damp: 0.6, gain: 0.8 }, string = { how: 'plucked', hard: 0.6, rough: 0.1, shape: 'string', pitch: 196, ring: 5, damp: 0.4, gain: 0.8 }, key = { how: 'struck', hard: 0.5, rough: 0.03, shape: 'string', pitch: 262, ring: 5, damp: 0.4, gain: 0.8 }
  s.define(1, compile(pipe)); s.define(2, compile(string)); s.define(3, compile(key)); s.set(SET.roomGain, 0)
  const l = new Float32Array(sr * 3), r = new Float32Array(sr * 3), part = (from, to) => s.render(l.subarray(Math.round(from * sr), Math.round(to * sr)), r.subarray(Math.round(from * sr), Math.round(to * sr)))
  // A tone held from the start, bent up a fifth at one second, let go at two.
  s.notes([0, 1, 440, 1, 0.8, 0, 0.7, 0.7, 0, 0, 2, 7])
  part(0, 1); s.glide(7, 660, -1); part(1, 2); s.release(7); part(2, 3)
  const at = (t) => ears.peaks(l, sr, { from: Math.round(t * sr), size: 16384, most: 1 })[0].hz
  check(Math.abs(at(0.5) - 440) < 2 && Math.abs(at(1.5) - 660) < 3, `a held tone stays until it is let go and goes where it is bent (${at(0.5).toFixed(0)} Hz, then ${at(1.5).toFixed(0)})`)
  const moved = ears.peaks(l, sr, { from: Math.round(1.02 * sr), size: 1024, most: 1 })[0].hz
  check(ears.rms(l, 1.9 * sr, 2 * sr) > 0.05 && ears.rms(l, 2.5 * sr, 3 * sr) < 1e-4 && moved > 600, `the bend arrives within 20 ms (${moved.toFixed(0)} Hz by then) and letting go ends it (${ears.db(ears.rms(l, 2.5 * sr, 3 * sr)).toFixed(0)} dB half a second after)`)
  for (const [id, name] of [[2, 'a plucked string'], [3, 'a struck string']]) {
    const t = new Synth(sr); t.define(id, compile(id === 2 ? string : key)); t.set(SET.roomGain, 0)
    const a = new Float32Array(sr * 2), b = new Float32Array(sr * 2)
    t.notes([0, id, 0, 1, 0.8, 0, 0.7, 0.7, 0, 0, 2, 9])
    t.render(a.subarray(0, sr), b.subarray(0, sr)); t.release(9); t.render(a.subarray(sr), b.subarray(sr))
    check(ears.rms(a, 0.9 * sr, sr) > 0.01 && ears.rms(a, 1.4 * sr, 1.5 * sr) < ears.rms(a, 0.9 * sr, sr) * 0.02, `${name} rings while held and is damped when let go (${ears.db(ears.rms(a, 1.4 * sr, 1.5 * sr) / ears.rms(a, 0.9 * sr, sr)).toFixed(0)} dB 0.4 s after)`)
  }
  // Sixteen tones held by hand, then the music asks for sixteen more: none of the held is cut for them.
  const u = new Synth(sr); u.define(1, compile(pipe))
  const held = [], more = []
  for (let i = 0; i < 16; i++) held.push(0, 1, 300 + i * 40, 1, 0.5, 0, 0.1, 0.1, 0, 0, 2, 10 + i)
  for (let i = 0; i < 16; i++) more.push(4800, 1, 200 + i * 30, 1, 0.5, 2, 0.1, 0.1, 0, 0, 1, 0)
  u.notes(held); u.notes(more)
  const x = new Float32Array(sr), y = new Float32Array(sr); u.render(x, y)
  check(u.stats.voices === 16 && u.stats.stolen === 0 && u.stats.dropped === 16, `what is played by hand is never cut short for the music (${u.stats.voices} still held, ${u.stats.dropped} of the music's notes went unplayed)`)
  // A note asked for now is on its way out 3 ms later: the ceiling's look ahead, and nothing else.
  const n = new Synth(sr); n.define(3, compile(key)); n.frame = 99999
  n.notes([99990, 3, 0, 1, 1, 0, 0.7, 0.7, 0, 0, 2, 5])
  const p = new Float32Array(1024), q = new Float32Array(1024); n.render(p, q)
  const first = p.findIndex((v) => v !== 0)
  check(first === Math.round(0.003 * sr), `a note played by hand leaves the synthesiser ${((first / sr) * 1000).toFixed(1)} ms after it arrives`)
}

console.log('Written by a model (kept replies of November 13, 2026; no model is run here)')
{
  const dir = new URL('../page/sound/kept/', import.meta.url), kept = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => [f.replace('.json', ''), JSON.parse(readFileSync(new URL(f, dir), 'utf8'))]))
  const read = Object.fromEntries(Object.entries(kept).map(([name, k]) => [name, sounds(k.sounds)]))
  const names = Object.keys(kept)
  check(names.length >= 7 && names.every((n) => 'sounds' in read[n]), `${names.length} things a model gave sounds to, each in one reply to its name alone, are all in the form (${names.map((n) => `${n}: ${Object.keys(kept[n].sounds).join(' ')}`).join('; ')})`)
  check(names.every((n) => kept[n].tries.length === 1), `every one was taken on its first try (${names.map((n) => `${(kept[n].tries[0].ms / 1000).toFixed(0)} s`).join(', ')}; ${[...new Set(names.map((n) => kept[n].tries[0].model))].join(' and ')})`)
  const of = (name, role) => read[name].sounds[role]
  const bell = play(of('church-bell', 'use'), { secs: 12 }), chime = play(of('wind-chime', 'hit'), { secs: 6 }), duck = play(of('duck', 'hit')), vase = play(of('vase', 'break'), { secs: 2 }), knock = play(of('vase', 'hit'), { secs: 2 })
  keep('model-church-bell', bell); keep('model-vase-break', vase); keep('model-wind-chime', chime); keep('model-duck', play(of('duck', 'use'), { dur: 0.3 }))
  const low = (o) => Math.min(...ears.peaks(o.l, o.sr, { most: 6, size: 32768, floor: 0.01 }).map((p) => p.hz))
  check(ears.decay(bell.l, 48000, 40) > 4 && low(bell) < 420 && low(chime) > 800, `the model's church bell rings long and low, its wind chime high (the bell ${ears.decay(bell.l, 48000, 40).toFixed(1)} s to 40 dB down from ${low(bell).toFixed(0)} Hz; the chime from ${low(chime).toFixed(0)} Hz)`)
  check(ears.decay(duck.l, 48000, 40) < 0.2, `its rubber duck does not ring (${ears.decay(duck.l, 48000, 40).toFixed(2)} s)`)
  const rises = (x) => { const e = ears.envelope(x, 48000, 5); let n = 0; for (let i = 2; i < e.length; i++) if (e[i] > e[i - 1] * 1.8 && e[i] > 0.004) n++; return n }
  check(rises(vase.l) > rises(knock.l) + 3, `its vase breaking goes on in pieces (${rises(vase.l)} rises in loudness against ${rises(knock.l)} for a knock on it)`)
  const tines = read.kalimba.sounds.surface.parts.filter((p) => p.note !== undefined), keys = new Set(tines.map((p) => p.key))
  const longest = tines.reduce((a, b) => (b.at[3] > a.at[3] ? b : a)), lowest = tines.reduce((a, b) => (b.note < a.note ? b : a))
  check(tines.length >= 8 && keys.size === tines.length && longest === lowest, `its kalimba has ${tines.length} tines, each with a key of its own, and the longest is the lowest (${lowest.label})`)
  const wand = read.theremin.sounds.surface.parts.find((p) => p.slide)
  check(wand && wand.level && Math.abs(wand.slide.to - wand.note) >= 12, `its theremin is one part that slides: ${Math.abs(wand.slide.to - wand.note)} semitones along ${wand.slide.along}, loudness along ${wand.level}`)
  let top = 0
  for (const n of names) for (const [role, p] of Object.entries(read[n].sounds)) if (role !== 'surface') { const o = play(p, { force: 1, dur: 1 }); top = Math.max(top, ears.peak(o.l)) }
  check(top <= CEILING, `all of them at full force stay under the ceiling (${ears.db(top).toFixed(1)} dB)`)
}

console.log('A voice for what is said (a direction being tried: babble)')
{
  const { babble, pitchOf, TONE, WHISPER } = await import('../page/sound/voice.ts')
  const asks = babble('Have you seen the lighthouse keeper?', 'Odo'), tells = babble('Good morning to you all.', 'Odo')
  check(asks.length === 10 && tells.length === 6, `a syllable is sounded for each syllable of the words (${asks.length} for "Have you seen the lighthouse keeper?", ${tells.length} for "Good morning to you all.")`)
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
  check(asks.at(-1).hz > mean(asks.slice(0, 5).map((x) => x.hz)) * 1.1 && mean(tells.slice(-2).map((x) => x.hz)) < mean(tells.slice(0, 2).map((x) => x.hz)), `a question ends higher than it began (${asks[0].hz.toFixed(0)} to ${asks.at(-1).hz.toFixed(0)} Hz) and a statement lower (${tells[0].hz.toFixed(0)} to ${tells.at(-1).hz.toFixed(0)} Hz)`)
  const names = ['Odo', 'Marta', 'Ines', 'Bram', 'Wren', 'Ada'].map(pitchOf)
  check(Math.max(...names) / Math.min(...names) > 1.4 && names.every((hz) => hz >= 95 && hz <= 230), `each speaker has a pitch of their own, from a low voice to a high one (${names.map((h) => h.toFixed(0)).join(', ')} Hz)`)
  check(JSON.stringify(babble('la la lo li '.repeat(400), 'Odo').length) === '60' && babble('', 'Odo').length === 0 && babble('<script>alert(1)</script> !!! ???', 'Odo').length > 0, 'a long speech is cut at sixty syllables, an empty one is silence, and markup is only letters to sound')
  // Sounded through the synthesiser: the vowels differ as vowels do, and the whole is speech-paced and not loud.
  const sr = 48000, s = new Synth(sr), ids = new Map(), id = (p) => { if (!ids.has(p)) { ids.set(p, ids.size + 1); s.define(ids.get(p), compile(p)) } return ids.get(p) }
  s.set(SET.roomGain, 0)
  const notes = []
  for (const y of asks) notes.push(Math.round(y.at * sr), id(TONE[y.vowel]), y.hz, 1, y.force, y.dur, 0.5, 0.5, 0, 0, 0, 0, Math.round(y.at * sr), id(WHISPER[y.vowel]), 0, 1, y.force * 0.8, y.dur, 0.5, 0.5, 0, 0, 0, 0)
  s.notes(notes)
  const secs = asks.at(-1).at + 0.6, l = new Float32Array(Math.round(secs * sr)), r = new Float32Array(l.length)
  s.render(l, r)
  keep('voice-babble-question', { l, r, sr })
  const vowel = (v) => { const t = new Synth(sr); t.define(1, compile(WHISPER[v])); t.define(2, compile(TONE[v])); t.set(SET.roomGain, 0); t.notes([0, 1, 0, 1, 0.7, 0.3, 0.5, 0.5, 0, 0, 0, 0, 0, 2, 140, 1, 0.7, 0.3, 0.5, 0.5, 0, 0, 0, 0]); const a = new Float32Array(sr / 2), b = new Float32Array(sr / 2); t.render(a, b); return ears.centroid(a, sr, 2400, 8192) }
  check(vowel('i') > vowel('u') * 1.3 && vowel('e') > vowel('o'), `the vowels are told apart by where their weight lies: i ${vowel('i').toFixed(0)} Hz, e ${vowel('e').toFixed(0)}, a ${vowel('a').toFixed(0)}, o ${vowel('o').toFixed(0)}, u ${vowel('u').toFixed(0)}`)
  const rate = asks.length / asks.at(-1).at, loud = ears.lufs(l, r, sr)
  check(rate > 3.5 && rate < 8 && loud > -40 && loud < -14 && ears.peak(l) < CEILING, `it goes at the pace of speech (${rate.toFixed(1)} syllables a second) and is not loud (${loud.toFixed(0)} LUFS beside the speaker, peak ${ears.db(ears.peak(l)).toFixed(0)} dB)`)
}

console.log('Never loud enough to hurt')
{
  // Patches made at random inside the form, all as loud and as hard as the form lets them be, many at once with every bed full up.
  let seed = 7
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  const pick = (a) => a[Math.floor(rnd() * a.length)], between = (lo, hi) => lo + (hi - lo) * rnd() ** (rnd() < 0.3 ? 8 : 1) * (rnd() < 0.15 ? 0 : 1) + (rnd() < 0.15 ? hi - lo : 0) * 0
  const wild = () => {
    const p = { how: pick(['struck', 'plucked', 'blown', 'rubbed']), hard: pick([0, 1, rnd()]), rough: pick([0, 1, rnd()]), pitch: pick([20, 8000, between(20, 8000)]), ring: pick([0.01, 12, between(0.01, 12)]), damp: pick([0, 1, rnd()]), gain: 1 }
    if (rnd() < 0.5) p.shape = pick(['bar', 'plate', 'bell', 'skin', 'string', 'tube', 'pipe', 'hollow', 'lump', 'cup'])
    else p.modes = Array.from({ length: 1 + Math.floor(rnd() * 12) }, () => [pick([1, 40, 1 + 39 * rnd()]), pick([1, rnd()])])
    if (rnd() < 0.5) p.bend = pick([-2, 2, rnd() * 4 - 2])
    if (rnd() < 0.5) p.waver = rnd()
    if (rnd() < 0.5) p.where = rnd() * 0.5
    if (rnd() < 0.6) p.pieces = { count: 1 + Math.floor(rnd() * 40), over: pick([0.02, 4, between(0.02, 4)]), spread: rnd() }
    if (rnd() < 0.6) p.air = { from: pick([40, 12000, between(40, 12000)]), to: pick([40, 12000, between(40, 12000)]), for: pick([0.01, 6, between(0.01, 6)]), gain: 1, q: pick([0.3, 12, 1]) }
    return p
  }
  let worst = 0, bad = 0, refused = 0, resets = 0, n = 0, stolen = 0
  for (const sr of [44100, 48000]) for (let round = 0; round < 60; round++) {
    const s = new Synth(sr)
    for (const k of ['rain', 'wind', 'fire', 'surf', 'under', 'rumble']) s.set(SET[k], 1)
    const notes = []
    for (let i = 0; i < 20; i++) {
      const p = wild(), read = patch(p)
      if ('refused' in read) { refused++; continue }
      n++
      s.define(i, compile(read.patch))
      for (let k = 0; k < 3; k++) notes.push(Math.floor(rnd() * sr * 0.5), i, pick([0, 0, 16, 20000]), pick([0.125, 1, 8]), 1, pick([0, 0.5, 3]), 1, 1, 0, 1, pick([0, 1, 2]), 0)
    }
    s.notes(notes)
    const l = new Float32Array(sr * 2), r = new Float32Array(sr * 2)
    s.render(l, r)
    for (let i = 0; i < l.length; i++) { if (!Number.isFinite(l[i]) || !Number.isFinite(r[i])) bad++; worst = Math.max(worst, Math.abs(l[i]), Math.abs(r[i])) }
    resets += s.stats.reset; stolen += s.stats.stolen
  }
  check(refused === 0, 'every patch made at random inside the form is taken by the check')
  check(bad === 0 && worst <= CEILING + 1e-6, `${n} patches at the edges of the form, sixty notes at once at full force with every bed full: the loudest sample is ${ears.db(worst).toFixed(2)} dB (the ceiling is ${ears.db(CEILING).toFixed(2)}), and every sample is a number`)
  check(resets === 0, `none of them made a number that is not one (${stolen} voices were cut short for newer ones)`)
  // And what the check would never pass, given to the synthesiser anyway: it must still hold.
  const s = new Synth(48000), rot = { how: 0, tau: -1, rough: 9, ratios: [1, NaN, 1e9, -3], gains: [1e9, 1, 1, 1], pitch: 1e9, ring: 1e9, damp: -50, bend: 99, waver: 99, tilt: 99, hard: 99, tone: 0, strung: 0, where: 9, pieces: 1e9, over: -1, spread: 1e9, airFrom: -5, airTo: 1e12, airFor: 1e9, airQ: 0, airGain: 1e9, gain: 1e9 }
  s.define(1, rot); s.define(2, { ...rot, how: 1, strung: 1 }); s.define(3, { ...rot, tone: 1 })
  s.notes([0, 1, 0, 1, 1e9, 0, 1e9, 1e9, 0, 9, 0, 0, 0, 2, 1e9, 0, 1, 1e9, 9, 9, -1, 9, 7, 0, 0, 3, 0.001, 1e9, 1, 1e9, 9, 9, 1e9, 9, 2, 0, NaN, 1, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN])
  for (let i = 0; i < 18; i++) s.set(i, 1e9)
  for (const id of [NaN, -1, 0, 1, 2, 1e9]) { s.release(id); s.glide(id, NaN, NaN); s.glide(id, 1e12, 1e12); s.glide(id, -5, -5) }
  s.notes([0, 3, 440, 1, 1, 0, 1, 1, 0, 1, 2, 2]); s.glide(2, 1e12, 1e12)
  const l = new Float32Array(96000), r = new Float32Array(96000)
  s.render(l, r)
  let top = 0, nan = 0
  for (let i = 0; i < l.length; i++) { if (!Number.isFinite(l[i])) nan++; top = Math.max(top, Math.abs(l[i]), Math.abs(r[i])) }
  check(nan === 0 && top <= CEILING + 1e-6, `numbers no check would pass, given straight to the synthesiser, still leave under the ceiling (${ears.db(top).toFixed(2)} dB; it silenced itself ${s.stats.reset} times)`)
}

console.log('How loud things are')
{
  const bed = (which, more = {}) => { const s = new Synth(48000); s.set(SET[which], 1); for (const [k, v] of Object.entries(more)) s.set(SET[k], v); const l = new Float32Array(48000 * 24), r = new Float32Array(l.length); s.render(l, r); const from = 48000 * 4; const o = { l: l.subarray(from), r: r.subarray(from), sr: 48000 }; keep(`bed-${which}`, o); return o }
  const loud = {}
  for (const which of ['rain', 'wind', 'fire', 'surf', 'under', 'rumble']) { const o = bed(which); loud[which] = ears.lufs(o.l, o.r, 48000) }
  check(Object.values(loud).every((v) => v > -45 && v < -16), `each bed full up is between -45 and -16 LUFS (${Object.entries(loud).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(', ')})`)
  const rain = bed('rain'), surf = bed('surf'), fire = bed('fire'), deep = bed('under')
  // Recorded rain falls away toward the top (#410: beside references, rain that was mostly hiss read as white noise).
  check(ears.band(rain.l, 48000, 2000, 16000) > 0.05 && ears.band(rain.l, 48000, 2000, 16000) < 0.5, `rain has a top but is not mostly hiss (${(ears.band(rain.l, 48000, 2000, 16000) * 100).toFixed(0)}% over 2 kHz)`)
  check(ears.band(fire.l, 48000, 20, 600) > 0.5, `fire is mostly roar (${(ears.band(fire.l, 48000, 20, 600) * 100).toFixed(0)}% under 600 Hz)`)
  check(ears.band(deep.l, 48000, 20, 300) > 0.6, `the sea overhead is a low press (${(ears.band(deep.l, 48000, 20, 300) * 100).toFixed(0)}% under 300 Hz)`)
  const swell = ears.envelope(surf.l, 48000, 500), high = Math.max(...swell), low = Math.min(...swell)
  check(high > low * 2.5, `surf comes and goes: its loud half-seconds are ${(high / low).toFixed(1)} times its quiet ones`)
  // A charge close by with the music playing: the music gives way.
  const s = new Synth(48000), pad = { how: 'blown', hard: 0.2, rough: 0, shape: 'tube', pitch: 220, ring: 0.5, damp: 0.5, gain: 0.8 }
  s.define(1, compile(pad)); s.define(2, compile(WORLD.boom)); s.set(SET.roomGain, 0)
  s.notes([0, 1, 0, 1, 0.6, 6, 0.7, 0, 0, 0, 1, 0, 96000, 2, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0])
  const l = new Float32Array(48000 * 5), r = new Float32Array(l.length); s.render(l, r)
  const before = ears.rms(l, 48000, 90000), during = ears.rms(l, 100000, 110000)
  check(during < before * 0.6, `the music (in one ear) gives way under a blast (in the other) (${ears.db(during / before).toFixed(1)} dB while it sounds)`)
}

console.log('What it costs')
{
  // The most it can be asked: every voice of every kind sounding, every bed up.
  for (const sr of [44100, 48000]) {
    const s = new Synth(sr)
    for (const k of ['rain', 'wind', 'fire', 'surf', 'under', 'rumble']) s.set(SET[k], 1)
    s.define(1, compile({ ...HIT.steel, shape: 'string', ring: 12, damp: 0 })); s.define(2, compile({ how: 'plucked', hard: 0.7, rough: 0.1, shape: 'string', pitch: 110, ring: 12, damp: 0.3, gain: 0.8 })); s.define(3, compile({ how: 'blown', hard: 0.7, rough: 0.5, shape: 'tube', pitch: 220, ring: 1, damp: 0.3, gain: 0.5 })); s.define(4, compile({ ...WORLD.boom, pitch: 400, ring: 12 }))
    const notes = []
    for (let i = 0; i < 64; i++) notes.push(0, 1, 100 + i * 7, 1, 1, 0, 0.1, 0.1, 0, 0.2, 0, 0)
    for (let i = 0; i < 16; i++) notes.push(0, 2, 80 + i * 20, 1, 1, 0, 0.1, 0.1, 0, 0.2, 0, 0, 0, 3, 200 + i * 30, 1, 1, 30, 0.1, 0.1, 0, 0.2, 0, 0)
    for (let i = 0; i < 24; i++) notes.push(0, 4, 0, 1, 1, 0, 0.1, 0.1, 0, 0, 0, 0)
    s.notes(notes)
    const l = new Float32Array(128), r = new Float32Array(128)
    for (let i = 0; i < 400; i++) s.render(l, r)   // warm
    const voices = s.stats.voices, times = []
    for (let i = 0; i < 3000; i++) { const t0 = performance.now(); s.render(l, r); times.push(performance.now() - t0) }
    times.sort((a, b) => a - b)
    // The middle one of three thousand: other work on the machine makes some blocks late, and that is not this code's cost.
    const block = (128 / sr) * 1000, mid = times[times.length >> 1]
    check(mid < block * 0.35 && voices >= 100, `everything at once at ${sr} (${voices} voices, every bed): a block takes ${mid.toFixed(3)} ms of the ${block.toFixed(2)} it has (${((mid / block) * 100).toFixed(0)}%; 99 in 100 within ${times[Math.floor(times.length * 0.99)].toFixed(3)} ms) on this machine, in Node`)
  }
}

console.log('Traffic horns match the player car horn')
{
  const { hearing, HORN_TONES } = await import('../page/sound/world.ts')
  const held = [], played = []
  const fakeVoice = {
    context: { currentTime: 0 },
    out: {},
    running: true,
    set() {},
    listen() {},
    hear() { return { dist: 0, pan: 0, gain: 1, lp: 20000, delay: 0, room: 0.2 } },
    play(p, o) { played.push({ p, ...o }) },
    hold(p, o) { held.push({ p, ...o }); return held.length },
    release() {},
    glide() {},
    place() {},
    forget() {},
    hush() {},
  }
  const ears = hearing(fakeVoice, {
    ground: () => 0, paving: () => 0, rain: () => 0, under: () => false,
    flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12,
    making: () => false, kind: () => 0,
  }, { music: false })
  ears.horn(true)
  ears.horn(false)
  ears.trafficHorn([10, 20, 30], false)
  const single = played.splice(0)
  ears.trafficHorn([10, 20, 30], true)
  const annoyed = played.splice(0)
  const expectedPitches = HORN_TONES.map((t) => t.pitch)
  check(held.length === HORN_TONES.length && held.every((h, i) => h.p === WORLD.carHorn && h.pitch === expectedPitches[i]), `player horn holds the ${expectedPitches.join('+')} Hz dual-tone pair`)
  check(single.length === HORN_TONES.length && single.every((s, i) => s.p === WORLD.carHorn && s.pitch === expectedPitches[i] && s.gain === HORN_TONES[i].gain && s.force === HORN_TONES[i].force && s.synth === true), 'single traffic horn plays the exact player dual-tone synth horn')
  check(annoyed.length === HORN_TONES.length * 2 && annoyed.every((s) => s.p === WORLD.carHorn && expectedPitches.includes(s.pitch) && s.synth === true), 'annoyed traffic double-honk reuses the exact player dual-tone synth pitches without AI SFX pitch-shift')

  // With the recording loaded, both horns are that one recording: no synth voice, no second pitch-shifted copy.
  const sampled = [], released = []
  held.length = 0
  fakeVoice.ai = { hasSample: (cue) => cue === 'world_car_horn', engineCar() {} }
  fakeVoice.holdSample = (p) => { sampled.push(p); return 99 }
  fakeVoice.release = (id) => released.push(id)
  ears.horn(true)
  ears.horn(true)
  ears.horn(false)
  check(sampled.length === 1 && sampled[0] === WORLD.carHorn && held.length === 0 && released.join() === '99', 'a held player horn is one recorded voice, let go on release')
  ears.trafficHorn([10, 20, 30], false)
  const one = played.splice(0)
  ears.trafficHorn([10, 20, 30], true)
  const two = played.splice(0)
  check(one.length === 1 && two.length === 2 && [...one, ...two].every((s) => s.p === WORLD.carHorn && !s.synth && s.pitch === undefined && s.dur > 0), 'traffic honks once, or twice when annoyed, with the recording at its own pitch')
}

console.log('Pause while driving')
{
  const sr = 48000
  const s = new Synth(sr)
  let nextId = 0, flushes = 0
  const ids = new Map(), released = [], sets = new Map()
  const patchId = (p) => {
    let n = ids.get(p)
    if (n === undefined) { n = ++nextId; ids.set(p, n); s.define(n, compile(p)) }
    return n
  }
  const pendingSets = []
  const voice = {
    context: { currentTime: 0, sampleRate: sr },
    running: true,
    told: null,
    spent: 0,
    out: null,
    hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 0 }),
    ...worldHushControl((w, v) => { sets.set(w, v); pendingSets.push(w, v) }),
    flush() {
      flushes++
      for (let i = 0; i < pendingSets.length; i += 2) s.set(pendingSets[i], pendingSets[i + 1])
      pendingSets.length = 0
    },
    listen() { this.flush() },
    play(p, how = {}, name = 0) {
      const g = how.gain ?? 1
      s.notes([s.frame, patchId(p), how.pitch ?? 0, how.size ?? 1, how.force ?? 0.7, how.dur ?? 0, g * 0.7, g * 0.7, 0, how.room ?? 0, how.bus ?? 0, name])
      return true
    },
    head(p, how = {}) { return this.play(p, { ...how, bus: 3 }) },
    hold(p, how = {}) { const id = ++nextId + 100; this.play(p, { bus: 2, ...how }, id); return id },
    release(id) { released.push(id); s.release(id) },
    glide() {},
    place: () => 1,
    forget() {},
    hush() {},
  }
  const h = hearing(voice, {
    ground: () => 0, paving: () => 8, rain: () => 0, under: () => false,
    flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12,
    making: () => false, kind: () => 0,
  }, { music: false })
  const renderDb = (secs) => {
    const l = new Float32Array(Math.round(sr * secs)), r = new Float32Array(l.length)
    s.render(l, r)
    const half = l.subarray(Math.floor(l.length / 2))
    let sum = 0
    for (let i = 0; i < half.length; i++) sum += half[i] * half[i]
    return ears.db(Math.sqrt(sum / half.length))
  }
  h.drive({ rpm: 0.68, load: 0.85, tone: 0.55, slip: 0.25, roll: 0.5, rough: 0.2, boost: 0.3, kind: 'combustion', car: 'Mustang' })
  h.horn(true)
  h.frame([0, 20, 0], 0, 1 / 60)
  const drivingDb = renderDb(0.35)
  check(drivingDb > -35, `driving engine + horn is clearly audible before pause (${drivingDb.toFixed(1)} dB)`)

  const flushesBefore = flushes
  if (typeof h.setPaused === 'function') h.setPaused(true)
  const flushedImmediately = flushes > flushesBefore
  // Simulate paused frames: alive.frame() stops calling drive(), while frame() may receive dt=0 or be skipped.
  h.waymoNear({ at: [20, 20, 0], speed: 30, stuck: false })
  h.policeSiren({ at: [20, 20, 0], intensity: 1, yelp: false })
  h.frame([0, 20, 0], 0, 0)
  const pausedDb = renderDb(0.6)
  check(typeof h.setPaused === 'function', 'hearing exposes setPaused(on) for pause transitions')
  check(flushedImmediately, 'setPaused(true) flushes immediately so early-return pause loops silence the worklet')
  check(sets.get(SET.engineRpm) === 0 && sets.get(SET.worldHush) === 1, `pausing zeroes engineRpm (${sets.get(SET.engineRpm)}) and hushes world bus (${sets.get(SET.worldHush)})`)
  check(released.length >= 2, `pausing releases held car horn tones (${released.length} released)`)
  check(pausedDb < -80, `engine hum is silent while paused (${pausedDb.toFixed(1)} dB)`)

  // Head/UI bus remains audible while world is paused.
  voice.head(WORLD.cleaveAim, { force: 0.7, gain: 0.6 })
  const headL = new Float32Array(Math.round(sr * 0.15)), headR = new Float32Array(headL.length)
  s.render(headL, headR)
  let headPeak = 0
  for (let i = 0; i < headL.length; i++) headPeak = Math.max(headPeak, Math.abs(headL[i]))
  check(headPeak > 0.01, `head/UI bus still sounds while paused (peak ${headPeak.toFixed(3)})`)

  if (typeof h.setPaused === 'function') h.setPaused(false)
  h.drive({ rpm: 0.68, load: 0.85, tone: 0.55, slip: 0.25, roll: 0.5, rough: 0.2, boost: 0.3, kind: 'combustion', car: 'Mustang' })
  h.frame([0, 20, 0], 0, 1 / 60)
  const resumedDb = renderDb(0.35)
  check(resumedDb > -35, `engine sound returns cleanly after unpause (${resumedDb.toFixed(1)} dB)`)

  voice.setWorldHushFloor(0.97)
  h.frame([0, 20, 0], 0, 1 / 60)
  check(sets.get(SET.worldHush) >= 0.95, 'closing the garage shutter cuts street sound')
  h.setPaused(true)
  voice.setWorldHushFloor(0)
  check(sets.get(SET.worldHush) === 1, 'opening the shutter cannot unmute a paused game')
  h.setPaused(false)
  h.frame([0, 20, 0], 0, 1 / 60)
  check(sets.get(SET.worldHush) === 0, 'opening the shutter restores the street bus')
}

console.log('Local recording overlay preflight and worktree resolution')
{
  const tmp = mkdtempSync(join(tmpdir(), 'vw-overlay-preflight-'))
  try {
    const workOverlay = join(tmp, 'worktree', 'engine', '.recorded-sound')
    const mainOverlay = join(tmp, 'main', 'engine', '.recorded-sound')
    const envOverlay = join(tmp, 'env-overlay')

    check(
      resolveOverlayDir({ env: {}, localDir: workOverlay, mainDir: mainOverlay }) === mainOverlay,
      'missing worktree overlay falls back to the main checkout overlay path',
    )
    mkdirSync(mainOverlay, { recursive: true })
    writeFileSync(join(mainOverlay, 'manifest.json'), JSON.stringify({ sfx: {}, beds: {} }))
    check(
      resolveOverlayDir({ env: {}, localDir: workOverlay, mainDir: mainOverlay }) === mainOverlay,
      'linked worktree automatically resolves an existing main checkout overlay',
    )
    mkdirSync(workOverlay, { recursive: true })
    writeFileSync(join(workOverlay, 'manifest.json'), JSON.stringify({ sfx: {}, beds: {} }))
    check(
      resolveOverlayDir({ env: {}, localDir: workOverlay, mainDir: mainOverlay }) === workOverlay,
      'local worktree overlay manifest takes precedence over main checkout fallback',
    )
    check(
      resolveOverlayDir({ env: { VOXELWRIGHT_RECORDED_SOUND: envOverlay }, localDir: workOverlay, mainDir: mainOverlay }) === envOverlay,
      'VOXELWRIGHT_RECORDED_SOUND overrides local and main overlay directories',
    )

    const absent = preflightRecordedOverlay(join(tmp, 'does-not-exist'))
    check(
      !absent.ok && absent.status === 'missing-root' && absent.message.includes('does-not-exist'),
      'preflight distinguishes a missing overlay root and reports the exact path',
    )

    const emptyDir = join(tmp, 'empty-dir')
    mkdirSync(emptyDir, { recursive: true })
    const noManifest = preflightRecordedOverlay(emptyDir)
    check(
      !noManifest.ok && noManifest.status === 'missing-manifest' && noManifest.message.includes('manifest.json'),
      'preflight distinguishes an overlay root missing manifest.json',
    )

    const partialDir = join(tmp, 'partial-dir')
    mkdirSync(join(partialDir, 'recorded', 'sfx'), { recursive: true })
    const thunderRel = 'recorded/sfx/world_thunder-0000000000000001.mp3'
    writeFileSync(join(partialDir, thunderRel), 'mp3')
    writeFileSync(join(partialDir, 'manifest.json'), JSON.stringify({
      sfx: { world_thunder: { files: [thunderRel], source: 'sonniss' } },
      beds: {},
    }))
    const partial = preflightRecordedOverlay(partialDir)
    check(
      !partial.ok &&
        partial.status === 'partial' &&
        partial.missingCues.includes('hit_concrete') &&
        !partial.missingCues.includes('world_thunder') &&
        partial.message.includes('hit_concrete'),
      'preflight distinguishes a partial overlay and names missing required cues explicitly (hit_concrete)',
    )

    const completeDir = join(tmp, 'complete-dir')
    mkdirSync(join(completeDir, 'recorded', 'sfx'), { recursive: true })
    mkdirSync(join(completeDir, 'recorded', 'beds'), { recursive: true })
    const fullBank = { sfx: {}, beds: {} }
    const required = requiredRecordedOverlayCues()
    for (const { kind, cue, count, source } of required) {
      if (kind === 'beds') {
        const rel = `recorded/beds/${cue}-0000000000000001.mp3`
        writeFileSync(join(completeDir, rel), 'mp3')
        fullBank.beds[cue] = { file: rel, source }
      } else {
        const files = Array.from({ length: count }, (_, idx) => {
          const rel = `recorded/sfx/${cue}-000000000000000${idx + 1}.mp3`
          writeFileSync(join(completeDir, rel), 'mp3')
          return rel
        })
        fullBank.sfx[cue] = { files, source }
      }
    }
    writeFileSync(join(completeDir, 'manifest.json'), JSON.stringify(fullBank))
    const okRes = preflightRecordedOverlay(completeDir)
    check(okRes.ok && okRes.status === 'ok' && okRes.presentCues.length === required.length,
      `preflight passes when all ${required.length} required Sonniss cues and clip files are present`)

    // Removing one clip file on disk turns a manifest entry into an invalid/partial overlay error.
    const missingClipCue = required[0]
    const clipEntry = fullBank[missingClipCue.kind][missingClipCue.cue]
    rmSync(join(completeDir, clipEntry.files?.[0] ?? clipEntry.file))
    const missingClipRes = preflightRecordedOverlay(completeDir)
    check(
      !missingClipRes.ok &&
        missingClipRes.status === 'partial' &&
        missingClipRes.invalidCues.some((d) => d.startsWith(missingClipCue.cue)),
      `preflight detects missing clip files on disk for ${missingClipCue.cue}`,
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('sound: ok')

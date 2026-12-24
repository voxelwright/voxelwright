#!/usr/bin/env node
// The live engine sound (#2503): core/engine-sound through the audio thread's own `LiveEngine` (page/sound/dsp.ts),
// held to what an engine sounds like, then in Chrome through the page.
//
//   node engine/test/engine-live.mjs [--node-only] [--wav <dir>]
//
// In Node, for each engine: its sound is on the harmonics of its own cycle at the revs asked for; its idle has the
// body a real idle has and no hiss; a pop is heard; it is silent, and costs nothing, when told to be; and a block
// takes well under its 2.7 ms. In Chrome: the car named gets its live engine, at the pitch the game asks for; a gear
// change is its own; leaving the car silences it; and where the wasm will not load, the rendered loops play instead.
// `--wav` writes a drive of each engine to listen to, peaking at -12 dBFS. The simulation itself (idle, limiter,
// blow-off, how closely it keeps to the game's revs) is checked by `cargo test` in core/engine-sound.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { comb, db, rms, spectrum } from './ears.mjs'
import { chrome, serve } from './kit.mjs'
import { firstEngineSound } from '../page/realm-ui/options.ts'
import { LiveEngine, Pace } from '../page/sound/dsp.ts'
import { LIVE_ENGINES, liveEngineFor, ownEngine, pedalOf, revsOf } from '../page/sound/live-engine.ts'
import { powertrainOf } from '../page/living/types.ts'
import { fleetModels } from '../page/valet-models.ts'

const args = process.argv.slice(2)
const wavDir = args.includes('--wav') ? args[args.indexOf('--wav') + 1] : null
const SR = 48000, BLOCK = 128
/** As engine-loops.mjs: this much more on the cycle's harmonics than between them. */
const COMB_DB = 6
/**
 * An idle's 500 Hz to 2 kHz against the whole, dB. Recordings of real idles outside the car measure -4 to -11
 * (ears/engine-yardstick.py `refs`). Without the engine bay's noise ours was -24: all boom, no engine.
 */
const IDLE_BODY_DB = -20
/** And its 4 to 8 kHz: the recordings measure -25 to -34. More is hiss. */
const IDLE_HISS_DB = -22
/** Mean cost of a block, ms, of the 2.67 it lasts. About 0.16 on a desktop; the room is for a loaded machine. */
const COST_MS = 1.2

let failed = 0
const fail = (msg) => { failed++; console.log(`  FAIL ${msg}`) }

/** Each engine's idle and redline, rpm, as the simulation has them. */
const idle = {}, redline = {}
for (const [, id, low, high] of readFileSync(new URL('../core/engine-sound/src/spec.rs', import.meta.url), 'utf8').matchAll(/id: "(\w+)",[\s\S]*?idle: ([\d.]+),\s*redline: ([\d.]+)/g)) { idle[id] = +low; redline[id] = +high }

const wasm = (await WebAssembly.instantiate(readFileSync(new URL('../page/engine-sound.wasm', import.meta.url)), {})).instance.exports
if (wasm.kinds() !== LIVE_ENGINES.length) fail(`the wasm has ${wasm.kinds()} engines, the page names ${LIVE_ENGINES.length}`)
// Every car in the Valet that burns fuel has an engine named for it, and there is no engine without such a car.
const roster = Object.entries(fleetModels).filter(([id, name]) => {
  const { powertrain } = JSON.parse(readFileSync(new URL(`../page/valet/${id}.json`, import.meta.url), 'utf8'))
  return powertrainOf({ name, powertrain }) === 'combustion'
}).map(([, name]) => name)
const live = (car) => LIVE_ENGINES[liveEngineFor(car)].id
for (const car of roster) {
  const named = LIVE_ENGINES.filter((e) => e.match.test(car.toLowerCase())).map((e) => e.id)
  if (named.length !== 1) fail(`the ${car} burns fuel and has ${named.length ? `${named.length} engines (${named})` : 'no engine of its own'}`)
}
for (const { id } of LIVE_ENGINES) if (!roster.some((car) => LIVE_ENGINES[ownEngine(car)]?.id === id)) fail(`${id}: no car in the Valet has this engine`)
console.log(`${roster.length} of the Valet's ${Object.keys(fleetModels).length} vehicles burn fuel: ${roster.map((car) => `${car} ${live(car)}`).join(', ')}`)
for (const made of ['flying bathtub', '']) if (live(made) !== 'inline_four') fail(`a made car "${made}" is ${live(made)}, want inline_four`)
if (revsOf(0.15) !== 0 || revsOf(0.99) !== 1 || pedalOf(0.1) !== 0 || pedalOf(1) !== 1) fail('revsOf, pedalOf: game 0.15 to 0.99 is idle to redline, 0.1 is off the pedal and 1 flat out')

// Everyone starts with their car's own engine, unless they chose Shared.
for (const [asked, saved, want] of [[null, null, 'sim'], [null, 'shared', 'shared'], [null, 'sim', 'sim'], ['shared', 'sim', 'shared'], ['sim', 'shared', 'sim'], ['x', null, 'sim']]) {
  if (firstEngineSound(asked, saved) !== want) fail(`?engines=${asked} with ${saved} kept starts on ${firstEngineSound(asked, saved)}, want ${want}`)
}
// A device too slow for it is found out within three seconds, by a clock of whole milliseconds; a hitch is let pass.
const givesUpAfter = (cost) => {
  const pace = new Pace()
  let now = 0
  for (let i = 0; i < 10 * SR / BLOCK; i++) {
    const from = i * BLOCK / SR * 1000, ms = cost(from / 1000)
    now = Math.floor(from + ms) - Math.floor(from)
    if (pace.slow(now, BLOCK, SR)) return from / 1000
  }
  return null
}
if (!(givesUpAfter(() => 2.2) < 3)) fail(`a block that takes 2.2 of its 2.67 ms gives up after ${givesUpAfter(() => 2.2)} s, want under 3`)
if (givesUpAfter(() => 1) !== null) fail('a block that takes 1 of its 2.67 ms is called too slow')
if (givesUpAfter((t) => t > 3 && t < 3.6 ? 8 : 0.3) !== null) fail('one hitch of 0.6 s is called too slow')

/** `seconds` of engine `kind`; `game(t)` gives [revs, pedal, level] and may send events. */
function play(kind, seconds, game) {
  const e = new LiveEngine(wasm, SR)
  if (!e.start(kind, 7)) throw new Error(`no engine ${kind}`)
  const n = Math.ceil(seconds * SR / BLOCK) * BLOCK, l = new Float32Array(n), r = new Float32Array(n)
  for (let i = 0; i < n; i += BLOCK) {
    wasm.drive(...game(i / SR))
    e.render(l.subarray(i, i + BLOCK), r.subarray(i, i + BLOCK), BLOCK)
  }
  return { l, r }
}
/** Share of the sound between `lo` and `hi` Hz, dB of its 20 Hz to 16 kHz. */
function band(x, lo, hi) {
  const size = 32768, sum = new Float64Array(size / 2)
  for (let at = 0; at + size <= x.length; at += size / 2) { const p = spectrum(x, at, size); for (let i = 0; i < sum.length; i++) sum[i] += p[i] }
  const of = (a, b) => { let s = 0; for (let i = Math.ceil(a * size / SR); i < b * size / SR; i++) s += sum[i]; return s }
  return 10 * Math.log10(of(lo, hi) / of(20, 16000))
}
function writeWav(path, { l, r }) {
  const peak = Math.max(...[l, r].map((c) => c.reduce((m, v) => Math.max(m, Math.abs(v)), 0))), g = 10 ** (-12.1 / 20) / peak * 32767
  const b = Buffer.alloc(44 + l.length * 4)
  b.write('RIFF', 0); b.writeUInt32LE(36 + l.length * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22)
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(l.length * 4, 40)
  for (let i = 0; i < l.length; i++) { b.writeInt16LE(Math.round(l[i] * g), 44 + i * 4); b.writeInt16LE(Math.round(r[i] * g), 46 + i * 4) }
  writeFileSync(path, b)
}

for (const [kind, { id }] of LIVE_ENGINES.entries()) {
  if (!(idle[id] > 0 && redline[id] > idle[id])) { fail(`${id}: no such engine in spec.rs`); continue }
  const t0 = performance.now()
  for (const [revs, pedal] of [[0.25, 0.4], [0.5, 1], [0.8, 1]]) {
    const x = play(kind, 5, () => [revs, pedal, 1]).l.subarray(2 * SR)
    const f0 = (idle[id] + (redline[id] - idle[id]) * revs) / 120
    const on = comb(x, SR, f0), off = comb(x, SR, f0 * 1.06)
    console.log(`${id} at ${(f0 * 120).toFixed(0)} rpm, pedal ${pedal}: ${db(rms(x)).toFixed(1)} dB, comb ${on.toFixed(0)} dB (a semitone off ${off.toFixed(0)})`)
    if (on < COMB_DB || off > on - COMB_DB) fail(`${id}: not on the harmonics of ${(f0 * 120).toFixed(0)} rpm`)
  }
  const still = play(kind, 10, () => [0, 0, 1]).l.subarray(4 * SR)
  const cost = (performance.now() - t0) / (25 * SR / BLOCK)
  const body = band(still, 500, 2000), hiss = band(still, 4000, 8000)
  console.log(`${id} idling: 500 Hz to 2 kHz ${body.toFixed(1)} dB, 4 to 8 kHz ${hiss.toFixed(1)} dB of the whole; ${cost.toFixed(2)} ms a block`)
  if (body < IDLE_BODY_DB) fail(`${id}: its idle has no body (${body.toFixed(1)} dB, want ${IDLE_BODY_DB})`)
  if (hiss > IDLE_HISS_DB) fail(`${id}: its idle hisses (${hiss.toFixed(1)} dB, want under ${IDLE_HISS_DB})`)
  if (cost > COST_MS) fail(`${id}: ${cost.toFixed(2)} ms a block, want under ${COST_MS}`)

  // The same second of idle with and without a pop in it.
  const with1 = (hit) => { let done = false; return play(kind, 3, (t) => { if (hit && !done && t > 2) { done = true; wasm.pop() } return [0, 0, 1] }).l.subarray(2 * SR) }
  const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0), quiet = peak(with1(false)), loud = peak(with1(true))
  if (!(loud > quiet * 1.5)) fail(`${id}: a pop peaks at ${loud.toFixed(2)}, the idle alone at ${quiet.toFixed(2)}`)
  const left = play(kind, 3, (t) => [0.3, 0.5, t < 1 ? 1 : 0]).l
  if (rms(left.subarray(2 * SR)) !== 0) fail(`${id}: still sounding a second after it was silenced`)
  if (wasm.render(BLOCK) !== 0) fail(`${id}: simulated while silent`)

  if (wavDir) {
    mkdirSync(wavDir, { recursive: true })
    let gear = 0
    const drive = (t) => {
      if (t < 3) return [0, 0, 1]
      if (t < 3.35 || (t > 4.6 && t < 5)) return [Math.min(0.55, (t - (t < 4 ? 3 : 4.6)) * 1.6), 0.8, 1]
      if (t < 6.5) return [Math.max(0, 0.5 - ((t < 4.6 ? t - 3.35 : t - 5) * 0.55)), 0, 1]
      // Four gears, each pulled to the limiter's edge with a 0.14 s lift between, then off the pedal.
      const g = Math.floor((t - 6.5) / 2.6), u = (t - 6.5) % 2.6
      if (g < 4) {
        if (g > gear) { gear = g; wasm.shift() }
        if (g > 0 && u < 0.14) return [0.98 - u / 0.14 * 0.4, 0, 1]
        return [g ? 0.58 + (u - 0.14) / 2.46 * 0.4 : u / 2.6 * 0.98, 1, 1]
      }
      return [Math.max(0, 0.98 - (t - 16.9) * 0.2), 0, 1]
    }
    const path = join(wavDir, `${id}.wav`)
    writeWav(path, play(kind, 23, drive))
    console.log(`  wrote ${path}, peaking at -12.1 dBFS`)
  }
}

if (!args.includes('--node-only')) await inChrome()
console.log(failed ? `engine-live: ${failed} failed` : `engine-live: ${LIVE_ENGINES.length} engines pass`)
process.exit(failed ? 1 : 0)

async function inChrome() {
  console.log('in Chrome')
  const app = await serve('/dev/null')
  const browser = await chrome()
  const open = async (blocked) => {
    const page = await (await browser.newContext()).newPage()
    page.on('pageerror', (e) => fail(`page error: ${e.message}`))
    if (blocked) await page.route('**/engine-sound*.wasm', (r) => r.fulfill({ status: 404, body: '' }))
    await page.goto(`${app.url}/page/sound/lab.html`)
    await page.mouse.click(100, 100)
    await page.evaluate(async () => {
      const { sound, SET } = await import('/page/sound/sound.ts')
      const v = await sound({ aiMode: 'ai', simEngines: true, vehicleAcoustics: true })
      await v.context.resume()
      await v.ai.ready
      await v.context.audioWorklet.addModule('/page/sound/tap.ts')
      const tap = new AudioWorkletNode(v.context, 'village-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] })
      v.out.connect(tap)
      const parts = []
      tap.port.onmessage = (e) => parts.push(e.data)
      globalThis.__eng = { v, SET, parts }
    })
    return page
  }
  /** Drives `car` at the game's `rpm` and listens for a second. */
  const listen = (page, car, rpm) => page.evaluate(async ([car, rpm]) => {
    const { v, SET, parts } = globalThis.__eng
    v.ai.engineCar(car)
    v.set(SET.engineKind, 0); v.set(SET.engineLoad, car ? 1 : 0); v.set(SET.engineRpm, rpm)
    const until = Date.now() + 8000
    while (car && !v.ai.simEngine.live && Date.now() < until) await new Promise((ok) => setTimeout(ok, 50))
    await new Promise((ok) => setTimeout(ok, 1200))
    parts.length = 0
    await new Promise((ok) => setTimeout(ok, 1000))
    const x = parts.flatMap((p) => Array.from(p.l))
    return { x, sr: v.context.sampleRate, ...v.ai.simEngine, own: v.ai.engineEvent('shift') }
  }, [car, rpm])
  try {
    const page = await open(false)
    // One car after another, as a player swaps them: each starts its own engine in the same worklet.
    for (const car of roster) {
      const id = live(car), rpm = idle[id] + (redline[id] - idle[id]) * 0.6
      const got = await listen(page, car, 0.15 + 0.84 * 0.6)
      const x = Float32Array.from(got.x), on = comb(x, got.sr, rpm / 120), off = comb(x, got.sr, rpm / 120 * 1.06)
      console.log(`  ${car} -> ${got.id}${got.live ? '' : ' (not live)'} at ${rpm.toFixed(0)} rpm: ${db(rms(x)).toFixed(1)} dB, comb ${on.toFixed(0)} dB (a semitone off ${off.toFixed(0)})`)
      if (got.id !== id || !got.live) fail(`${car}: the page chose ${got.id} (live ${got.live}), want ${id} sounding`)
      if (on < COMB_DB || off > on - COMB_DB) fail(`${car}: the page's output is not on the harmonics of the engine at that rpm`)
      if (!got.own) fail(`${car}: a gear change was not passed to its engine`)
    }
    const out = await listen(page, null, 0)
    if (out.id !== null || rms(Float32Array.from(out.x)) > 1e-3) fail(`out of the car the engine still sounds (${out.id}, rms ${rms(Float32Array.from(out.x))})`)

    const without = await open(true)
    const loops = await listen(without, 'Richter K3', 0.6)
    console.log(`  with no wasm: ${loops.id}${loops.live ? '' : ' (not live)'}, ${db(rms(Float32Array.from(loops.x))).toFixed(1)} dB`)
    if (loops.id !== 'b58' || !loops.live || loops.own) fail(`with no wasm the Richter K3 plays ${loops.id} (live ${loops.live}), want its rendered loops`)
  } finally {
    await browser.close().catch(() => {})
    app.stop()
  }
}

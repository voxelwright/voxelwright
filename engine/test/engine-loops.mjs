#!/usr/bin/env node
// Reads the simulated engine loops as the game will (the MP3s and the
// manifest's `engines`, decoded by ffmpeg) and holds each to what an engine
// sounds like: its sound on the harmonics of its own cycle at that rpm, no
// click where the loop comes round, off load under on load, and louder with rpm.
//
//   node engine/test/engine-loops.mjs [--pack engine/page/sound/ai] [--only b58] [--node-only]
//
// Then, in Chrome, the page itself: told a car by name it plays that car's
// engine, at the pitch the rpm asks for, in place of the shared engine beds.
//
// Prints a row per loop; exits 1 on any failure. Skips (exit 0) when the
// manifest has no engines yet.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { peaks, rms, db, spectrum } from './ears.mjs'
import { chrome, serve } from './kit.mjs'
import { engineFor, rungs, realRpm } from '../page/sound/sim-engine.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const PACK = resolve(opt('--pack', join(ROOT, 'engine/page/sound/ai')))
const only = opt('--only', '').split(',').filter(Boolean)
const SR = 44100

let failed = 0
const fail = (msg) => { failed++; console.log(`  FAIL ${msg}`) }

// The player's arithmetic (engine/page/sound/sim-engine.ts).
{
  const ladder = [800, 1000, 1300, 1700]
  for (const r of [500, 800, 900, 1000, 1150, 1699, 1700, 2500]) {
    const w = rungs(ladder, r)
    const power = w.reduce((a, q) => a + q.w * q.w, 0)
    if (Math.abs(power - 1) > 1e-9) fail(`rungs at ${r} rpm: power ${power}, want 1`)
    if (w.some((q) => ladder[q.i] > r * 1.31 || ladder[q.i] < r / 1.31) && r >= 800 && r <= 1700) fail(`rungs at ${r} rpm reach past a neighbour`)
  }
  if (Math.abs((rungs(ladder, 1000).find((q) => q.i === 1)?.w ?? 0) - 1) > 1e-9) fail('rungs: at a rung, that rung is all of it')
  const e = { idle: 700, redline: 7000 }
  if (realRpm(e, 0.15) !== 700 || realRpm(e, 0.99) !== 7000 || realRpm(e, 0) !== 700) fail('realRpm: game 0.15 is idle and 0.99 redline')
  // Every combustion car in the fleet gets the engine profiles.json gives it, and a made car the fallback.
  const { profiles, fallback } = JSON.parse(readFileSync(join(ROOT, 'tools/engine-sim/engines/voxelwright/profiles.json'), 'utf8'))
  const all = Object.fromEntries(profiles.map((p) => [p.id, p]))
  for (const p of profiles) for (const car of p.cars) {
    const got = engineFor(all, car, fallback)
    if (got !== p.id) fail(`${car} plays ${got}, want ${p.id}`)
  }
  for (const made of ['flying bathtub', 'a red dragon cart?', '']) if (engineFor(all, made, fallback) !== fallback && engineFor(all, made, fallback) !== 'kart_single') fail(`made car "${made}" plays ${engineFor(all, made, fallback)}, want ${fallback}`)
}

const manifest = JSON.parse(readFileSync(join(PACK, 'manifest.json'), 'utf8'))
const engines = Object.entries(manifest.engines ?? {}).filter(([id]) => !only.length || only.includes(id))
if (!engines.length) { console.log(failed ? `engine-loops: ${failed} failed` : 'engine-loops: player sums pass; no simulated engines in the manifest yet'); process.exit(failed ? 1 : 0) }

const decode = (file) => {
  const raw = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', join(PACK, file), '-f', 'f32le', '-ac', '1', '-ar', String(SR), '-'], { maxBuffer: 1 << 30 })
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
}

/**
 * How much more of the sound sits on the harmonics of the engine's cycle (every `f0` Hz, rpm/120 for a
 * four-stroke) than halfway between them, 40 Hz to 1.5 kHz, in dB. A loop rendered or played at another
 * rpm puts its harmonics between the comb's teeth. The firing frequency itself is no test: a single at
 * idle fires at 13 Hz and is heard by its harmonics, and an unequal-header boxer leads on half orders.
 * `cyclic` repeats `x` (a loop window) to fill the transform.
 */
export function comb(x, sr, f0, cyclic = false) {
  const size = cyclic ? 65536 : 1 << Math.min(16, Math.floor(Math.log2(x.length)))
  const y = cyclic ? Float32Array.from({ length: size }, (_, i) => x[i % x.length]) : x
  const p = spectrum(y, 0, size), bin = sr / size
  const at = (hz) => { const b = Math.round(hz / bin); return Math.max(p[b - 1], p[b], p[b + 1]) }
  let on = 0, off = 0
  for (let k = Math.ceil(40 / f0); k * f0 < 1500; k++) { on += at(k * f0); off += at((k + 0.5) * f0) }
  return db(Math.sqrt(on / Math.max(off, 1e-30)))
}
const COMB_DB = 6

/** The largest second difference within a few samples of `at`, against the 99.9th percentile of the window's own. */
function click(x, from, to, at) {
  const d = []
  for (let i = from + 2; i < to; i++) d.push(Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]))
  d.sort((a, b) => a - b)
  const ref = d[Math.floor(d.length * 0.999)] || 1e-9
  let jump = 0
  for (let i = at - 3; i <= at + 3; i++) jump = Math.max(jump, Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]))
  return jump / ref
}

for (const [id, e] of engines) {
  const x = decode(e.file)
  const strokes = (e.stroke ?? 4) / 2
  console.log(`${id} (${e.engine}): ${e.points.length} loops, ${(x.length / SR).toFixed(1)} s`)
  const level = new Map()
  for (const p of e.points) {
    const s = Math.round(p.start * SR), n = Math.round(p.length * SR)
    if (s + n + 512 > x.length) { fail(`${id} ${p.rpm} ${p.load}: window runs off the file`); continue }
    const w = x.subarray(s, s + n)
    const fire = p.rpm / 60 * e.cylinders / strokes
    const size = 1 << Math.floor(Math.log2(n))
    const top = peaks(w, SR, { size, most: 12, floor: 1e-4 }).filter((q) => q.hz > 15).slice(0, 3)
    // On the comb of its own cycle at this rpm, and clearly not at a semitone off.
    const f0 = p.rpm / 60 / strokes
    const harm = comb(w, SR, f0, true), wrong = comb(w, SR, f0 * 1.06, true)
    // Where the window comes round: the tile boundary half a loop in, and the window's own wrap.
    const seam = click(x, s, s + n, s + Math.round(n / 2))
    const wrap = db(rms(x, s, s + 256) ? Math.sqrt(x.subarray(s, s + 256).reduce((a, v, i) => a + (v - x[s + n + i]) ** 2, 0) / 256) / rms(x, s, s + 256) : 0)
    const r = db(rms(w))
    level.set(`${p.rpm}${p.load}`, r)
    console.log(`  ${String(p.rpm).padStart(5)} ${p.load.padEnd(3)} ${r.toFixed(1).padStart(6)} dB  fire ${fire.toFixed(0).padStart(4)} Hz  peaks ${top.map((q) => q.hz.toFixed(0)).join('/')}  comb ${harm.toFixed(0)}/${wrong.toFixed(0)} dB  seam ${seam.toFixed(1)}x  wrap ${wrap.toFixed(0)} dB`)
    if (harm < COMB_DB) fail(`${id} ${p.rpm} ${p.load}: only ${harm.toFixed(1)} dB more on its cycle's harmonics (${f0.toFixed(1)} Hz apart) than between them, want ${COMB_DB}`)
    if (wrong > harm - COMB_DB) fail(`${id} ${p.rpm} ${p.load}: a semitone off fits nearly as well (${wrong.toFixed(1)} against ${harm.toFixed(1)} dB)`)
    if (seam > 3) fail(`${id} ${p.rpm} ${p.load}: click where the loop comes round (${seam.toFixed(1)}x the loop's own steps)`)
    if (wrap > -12) fail(`${id} ${p.rpm} ${p.load}: the window is not periodic (${wrap.toFixed(0)} dB), a decoder shift would click`)
    if (!(r > -40 && r < -12)) fail(`${id} ${p.rpm} ${p.load}: level ${r.toFixed(1)} dB outside -40..-12`)
  }
  const rpms = [...new Set(e.points.map((p) => p.rpm))]
  for (let i = 0; i < rpms.length; i++) {
    const on = level.get(`${rpms[i]}on`), off = level.get(`${rpms[i]}off`)
    if (on !== undefined && off !== undefined && off > on - 3) fail(`${id} ${rpms[i]}: off load ${off.toFixed(1)} dB is not 3 dB under on load ${on.toFixed(1)}`)
    if (i && on !== undefined && on < level.get(`${rpms[i - 1]}on`) - 1) fail(`${id} ${rpms[i]}: on load quieter than at ${rpms[i - 1]} rpm`)
  }
}
if (!args.includes('--node-only')) await inChrome()
console.log(failed ? `engine-loops: ${failed} failed` : `engine-loops: ${engines.length} engines pass`)
process.exit(failed ? 1 : 0)

/** Drives each engine's first car through the page's sound at two rpm and listens to `voice.out`. */
async function inChrome() {
  console.log('in Chrome')
  const packServer = createServer((req, res) => {
    const rel = (req.url || '/').replace(/^\/+/, '').split('?')[0]
    const full = join(PACK, rel)
    if (rel.includes('..') || !existsSync(full)) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Type': rel.endsWith('.json') ? 'application/json' : 'audio/mpeg', 'Access-Control-Allow-Origin': '*' })
    res.end(readFileSync(full))
  })
  await new Promise((r) => packServer.listen(0, '127.0.0.1', r))
  const app = await serve('/dev/null')
  const browser = await chrome()
  try {
    const page = await (await browser.newContext()).newPage()
    page.on('pageerror', (e) => fail(`page error: ${e.message}`))
    await page.goto(`${app.url}/page/sound/lab.html`)
    await page.mouse.click(100, 100)
    await page.evaluate(async (url) => {
      const { sound, SET } = await import('/page/sound/sound.ts')
      const v = await sound({ aiManifestUrl: url, aiMode: 'ai' })
      await v.context.resume()
      await v.ai.ready
      await v.context.audioWorklet.addModule('/page/sound/tap.ts')
      const tap = new AudioWorkletNode(v.context, 'village-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] })
      v.out.connect(tap)
      const parts = []
      tap.port.onmessage = (e) => parts.push(e.data)
      globalThis.__eng = { v, SET, parts }
    }, `http://127.0.0.1:${packServer.address().port}/manifest.json`)
    for (const [id, e] of engines) {
      const car = e.cars[0]
      // The game's rpm for a real rpm, as sim-engine.ts reads it back.
      const game = (rpm) => 0.15 + 0.84 * (rpm - e.idle) / (e.redline - e.idle)
      for (const rpm of [e.idle * 1.6, e.redline * 0.7].map(Math.round)) {
        const got = await page.evaluate(async ([car, r]) => {
          const { v, SET, parts } = globalThis.__eng
          v.ai.engineCar(car)
          v.set(SET.engineKind, 0); v.set(SET.engineLoad, 1); v.set(SET.engineRpm, r)
          const until = Date.now() + 8000
          while (!v.ai.simEngine.live && Date.now() < until) await new Promise((ok) => setTimeout(ok, 50))
          v.set(SET.engineRpm, r)
          await new Promise((ok) => setTimeout(ok, 700))
          parts.length = 0
          await new Promise((ok) => setTimeout(ok, 1000))
          const n = parts.reduce((a, p) => a + p.l.length, 0), x = new Float32Array(n)
          let o = 0
          for (const p of parts) { x.set(p.l, o); o += p.l.length }
          return { x: Array.from(x), sr: v.context.sampleRate, id: v.ai.simEngine.id, live: v.ai.simEngine.live }
        }, [car, game(rpm)])
        const x = Float32Array.from(got.x)
        const f0 = rpm / 60 * 2 / (e.stroke ?? 4)
        const harm = comb(x, got.sr, f0), wrong = comb(x, got.sr, f0 * 1.06)
        const hit = harm >= COMB_DB && wrong <= harm - COMB_DB
        console.log(`  ${car} -> ${got.id}${got.live ? '' : ' (not live)'} at ${rpm} rpm: ${db(rms(x)).toFixed(1)} dB, comb ${harm.toFixed(0)} dB (a semitone off ${wrong.toFixed(0)})`)
        if (got.id !== id || !got.live) fail(`${car}: the page chose ${got.id} (live ${got.live}), want ${id} sounding`)
        if (!hit) fail(`${car} at ${rpm} rpm: the page's output is not on the harmonics of the engine at that rpm (${harm.toFixed(1)} dB, a semitone off ${wrong.toFixed(1)})`)
        if (!(db(rms(x)) > -45)) fail(`${car} at ${rpm} rpm: the page is silent (${db(rms(x)).toFixed(1)} dB)`)
      }
    }
    // Leaving the car silences it.
    const after = await page.evaluate(async () => {
      const { v, SET, parts } = globalThis.__eng
      v.ai.engineCar(null); v.set(SET.engineRpm, 0)
      await new Promise((ok) => setTimeout(ok, 500))
      parts.length = 0
      await new Promise((ok) => setTimeout(ok, 500))
      let s = 0, n = 0
      for (const p of parts) for (const q of p.l) { s += q * q; n++ }
      return { id: v.ai.simEngine.id, rms: Math.sqrt(s / Math.max(1, n)) }
    })
    if (after.id !== null || after.rms > 1e-3) fail(`out of the car the engine still sounds (${after.id}, rms ${after.rms})`)
  } finally {
    await browser.close().catch(() => {})
    app.stop()
    packServer.close()
  }
}

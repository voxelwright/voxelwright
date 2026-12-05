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
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { peaks, rms, db, spectrum } from './ears.mjs'
import { chrome, serve } from './kit.mjs'
import { engineFor, realRpm, throttleOf } from '../page/sound/sim-engine.ts'
import { EngineLoops } from '../page/sound/dsp.ts'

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
  if (throttleOf(0.1) !== 0 || throttleOf(0.5) !== 1) fail('throttleOf: coasting is 0 and the pedal down is 1')
  const e = { idle: 700, redline: 7000 }
  if (realRpm(e, 0.15) !== 700 || realRpm(e, 0.99) !== 7000 || realRpm(e, 0) !== 700) fail('realRpm: game 0.15 is idle and 0.99 redline')
  // Every combustion car in the fleet gets the engine profiles.json gives it, and a made car the fallback.
  const { profiles, fallback } = JSON.parse(readFileSync(join(ROOT, 'tools/engine-sim/engines/voxelwright/profiles.json'), 'utf8'))
  const all = Object.fromEntries(profiles.map((p) => [p.id, p]))
  for (const p of profiles) for (const car of p.cars) {
    const got = engineFor(all, car, fallback)
    if (got !== p.id) fail(`${car} plays ${got}, want ${p.id}`)
  }
  // The names the game really gives its cars (the shipped fleet files, the summoned coupe and kart, the courier
  // vehicles), not profiles.json's own: each combustion one reaches the engine meant for it, each electric none.
  const { powertrainOf } = await import('../page/living.ts')
  const valet = join(ROOT, 'engine/page/valet')
  const real = readdirSync(valet).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(valet, f), 'utf8')))
  const said = (file, re) => [...readFileSync(join(ROOT, file), 'utf8').matchAll(re)].map((m) => ({ name: m[1] }))
  real.push(...said('engine/page/summon.ts', /name: '([^']+)'/g), ...said('engine/page/delivery-vehicles.ts', /^    name: '([^']+)'/gm))
  const meant = Object.fromEntries(profiles.flatMap((p) => p.cars.map((c) => [c.toLowerCase(), p.id])))
  for (const car of real) {
    if (!car.name || /rack|deck|mount|e-scooter/i.test(car.name)) continue
    const kind = powertrainOf(car)
    const got = engineFor(all, car.name, fallback)
    if (kind === 'combustion' && meant[car.name.toLowerCase()] && got !== meant[car.name.toLowerCase()]) fail(`the game's "${car.name}" plays ${got}, want ${meant[car.name.toLowerCase()]}`)
    if (kind === 'combustion' && !meant[car.name.toLowerCase()]) console.log(`  the game's "${car.name}" has no engine of its own: plays ${got}`)
  }
  console.log(`  the game's cars: ${real.filter((c) => c.name && !/rack|deck|mount|e-scooter/i.test(c.name)).map((c) => `${c.name} -> ${powertrainOf(c) === 'combustion' ? engineFor(all, c.name, fallback) : powertrainOf(c)}`).join(', ')}`)
  if (!real.some((c) => c.name === 'Richter K3')) fail('no car in the game is called Richter K3 any more')
  for (const made of ['flying bathtub', 'a red dragon cart?', '']) if (engineFor(all, made, fallback) !== fallback && engineFor(all, made, fallback) !== 'kart_single') fail(`made car "${made}" plays ${engineFor(all, made, fallback)}, want ${fallback}`)
}

// What engine-sim-render writes for a person to hear is at a safe level: its raw units reach millions, and a raw
// sweep handed over to listen to clipped to a full-scale square wave in the owner's earphones (#715).
{
  const bin = join(ROOT, 'tools/engine-sim/build/engine-sim-render')
  if (!existsSync(bin)) console.log('  engine-sim-render is not built here: its output level is not checked')
  else {
    const dir = mkdtempSync(join(tmpdir(), 'engine-level-'))
    try {
      execFileSync(bin, [join(ROOT, 'tools/engine-sim/engines/voxelwright/city_i4.mr'), '--out', dir, '--points', '3000:1', '--seconds', '0.3', '--warmup', '0.3'], { stdio: 'ignore', cwd: dir })
      const b = readFileSync(join(dir, '03000_100.wav'))
      const x = new Float32Array(b.buffer.slice(b.byteOffset + 44))
      const top = db(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0))
      console.log(`  engine-sim-render writes a point at a peak of ${top.toFixed(1)} dBFS`)
      if (!(top <= -6)) fail(`engine-sim-render wrote a file peaking at ${top.toFixed(1)} dBFS: anything handed to a person must be -6 or under`)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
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

/**
 * How alike a loop is to itself one engine cycle later (normalised autocorrelation, the lag searched within
 * 3% of the cycle). An engine idling by itself wanders by about a percent, so a cycle later it is like itself
 * but not the same: steady recordings of three real idles measure 0.82 to 0.93, and the B58's idle before
 * #715, which did not burn and was held rigidly, 0.98. A loop of noise would be near 0.
 */
export function cycleLater(w, sr, f0) {
  const lag = sr / f0
  let best = -1
  for (let L = Math.round(lag * 0.97); L <= Math.round(lag * 1.03); L++) {
    let ab = 0, aa = 0, bb = 0
    for (let i = 0; i + L < w.length; i++) { ab += w[i] * w[i + L]; aa += w[i] * w[i]; bb += w[i + L] * w[i + L] }
    best = Math.max(best, ab / Math.sqrt(aa * bb))
  }
  return best
}
const IDLE_ALIKE = [0.6, 0.93]

/**
 * An octave band's share of a loop's sound from 44 Hz to 11.3 kHz, dB (the mean of Hann-windowed 8,192-point
 * spectra half a window apart).
 */
export function octave(w, sr, centre) {
  const size = 8192, bin = sr / size, p = new Float64Array(size / 2)
  for (let from = 0; from + size <= w.length; from += size / 2) { const q = spectrum(w, from, size); for (let i = 0; i < p.length; i++) p[i] += q[i] }
  const sum = (lo, hi) => { let s = 0; for (let i = Math.ceil(lo / bin); i * bin < hi && i < p.length; i++) s += p[i]; return s }
  return 10 * Math.log10(Math.max(sum(centre / Math.SQRT2, centre * Math.SQRT2), 1e-30) / Math.max(sum(44, 11314), 1e-30))
}
/**
 * An idling engine's own noise (#715). From a few hundred hertz up a recorded idle is mostly a bed that does not
 * repeat: the block and covers ringing from slaps, valves and rubbing, and the intake's hiss. The tailpipe alone
 * leaves those bands nearly empty and puts what hiss it has in a burst at each firing. Two readings of the idle loop:
 * its 500 Hz and 1 kHz octave bands against a recorded idle's (-16.2 and -19.2 dB of the whole, a public-domain
 * recording with its speed evened), within IDLE_BED_DB; and how alike the loudness of its 1 to 3 kHz band is to
 * itself one firing later (`firingLater`), at most IDLE_TICK. The B58's idle before it had a body measured -21.4
 * and -28.1 dB, and 0.92 one firing later, and fails all three; with one, -16.8 and -20.9 dB, and 0.34.
 */
const IDLE_BED = { 500: -16.2, 1000: -19.2 }, IDLE_BED_DB = 4, IDLE_TICK = 0.6
/** The loudness of `w` between `lo` and `hi` Hz against itself one firing later: 1 ticks evenly with every firing, 0 is a steady bed. */
export function firingLater(w, sr, fire, lo = 1000, hi = 3000) {
  // Two one-pole corners each side, then the rectified sound smoothed over a quarter of a firing.
  const pole = (hz) => 1 - Math.exp(-2 * Math.PI * hz / sr)
  const a = pole(hi), b = pole(lo), c = pole(4 * fire)
  let l1 = 0, l2 = 0, h1 = 0, h2 = 0, e1 = 0, e2 = 0
  const env = new Float32Array(w.length)
  // The loop is periodic: run it through twice so the filters have settled when the second pass is kept.
  for (let i = 0; i < 2 * w.length; i++) {
    const x = w[i % w.length]
    l1 += a * (x - l1); l2 += a * (l1 - l2)
    h1 += b * (l2 - h1); h2 += b * (h1 - h2)
    const band = l2 - 2 * h1 + h2
    e1 += c * (Math.abs(band) - e1); e2 += c * (e1 - e2)
    if (i >= w.length) env[i - w.length] = e2
  }
  let mean = 0
  for (const v of env) mean += v
  mean /= env.length
  let best = -1
  for (let L = Math.round(sr / fire * 0.97); L <= Math.round(sr / fire * 1.03); L++) {
    let ab = 0, aa = 0, bb = 0
    for (let i = 0; i < env.length; i++) { const u = env[i] - mean, v = env[(i + L) % env.length] - mean; ab += u * v; aa += u * u; bb += v * v }
    best = Math.max(best, ab / Math.sqrt(aa * bb))
  }
  return best
}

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
    // The loop holds `cycles` whole cycles, cut on the renderer's crank marks, so its own cycle rate is
    // cycles / length; that must be the rpm it is played as, or it sounds at the wrong pitch.
    const f0 = p.cycles / p.length
    if (Math.abs(f0 / (p.rpm / 60 / strokes) - 1) > 0.02) fail(`${id} ${p.rpm} ${p.load}: the loop turns at ${(f0 * 60 * strokes).toFixed(0)} rpm`)
    // On the comb of its own cycle, and clearly not at a semitone off.
    const harm = comb(w, SR, f0, true), wrong = comb(w, SR, f0 * 1.06, true)
    // Where the window comes round: the tile boundary half a loop in, and the window's own wrap.
    const seam = click(x, s, s + n, s + Math.round(n / 2))
    const wrap = db(rms(x, s, s + 256) ? Math.sqrt(x.subarray(s, s + 256).reduce((a, v, i) => a + (v - x[s + n + i]) ** 2, 0) / 256) / rms(x, s, s + 256) : 0)
    const r = db(rms(w))
    level.set(`${p.rpm}${p.load}`, r)
    console.log(`  ${String(p.rpm).padStart(5)} ${p.load.padEnd(3)} ${r.toFixed(1).padStart(6)} dB  fire ${fire.toFixed(0).padStart(4)} Hz  peaks ${top.map((q) => q.hz.toFixed(0)).join('/')}  comb ${harm.toFixed(0)}/${wrong.toFixed(0)} dB  seam ${seam.toFixed(1)}x  wrap ${wrap.toFixed(0)} dB`)
    // The comb is for a crank held or driven at one speed. An engine idling by itself wanders about 1% from cycle
    // to cycle, which moves its 48th harmonic half a tooth: steady recordings of three real idles score 0 to
    // 23 dB on this comb and the B58's free idle 6, so that loop is held to its pitch by `cycleLater` instead
    // (the lag is searched within 3% of the cycle, and a semitone is 6%).
    const free = e.freeIdle === true && p.rpm === e.idle && p.load === 'off'
    if (!free && harm < COMB_DB) fail(`${id} ${p.rpm} ${p.load}: only ${harm.toFixed(1)} dB more on its cycle's harmonics (${f0.toFixed(1)} Hz apart) than between them, want ${COMB_DB}`)
    if (!free && wrong > harm - COMB_DB) fail(`${id} ${p.rpm} ${p.load}: a semitone off fits nearly as well (${wrong.toFixed(1)} against ${harm.toFixed(1)} dB)`)
    if (seam > 3) fail(`${id} ${p.rpm} ${p.load}: click where the loop comes round (${seam.toFixed(1)}x the loop's own steps)`)
    if (wrap > -12) fail(`${id} ${p.rpm} ${p.load}: the window is not periodic (${wrap.toFixed(0)} dB), a decoder shift would click`)
    if (!(r > -40 && r < -12)) fail(`${id} ${p.rpm} ${p.load}: level ${r.toFixed(1)} dB outside -40..-12`)
    // An engine that idles by itself is alive: a cycle later it is like itself, not the same.
    if (free) {
      const alike = cycleLater(w, SR, f0)
      console.log(`        idling by itself: ${alike.toFixed(2)} like itself one cycle later`)
      if (!(alike >= IDLE_ALIKE[0] && alike <= IDLE_ALIKE[1])) fail(`${id} idle: ${alike.toFixed(2)} like itself one cycle later, want ${IDLE_ALIKE[0]} to ${IDLE_ALIKE[1]} (a held or motored engine is 0.98, noise near 0)`)
      // And it has a body: a bed from 500 Hz up as a recorded idle has, not a tick with each firing.
      const bed = Object.keys(IDLE_BED).map((hz) => ({ hz: Number(hz), db: octave(w, SR, Number(hz)), want: IDLE_BED[hz] }))
      const tick = firingLater(w, SR, f0 * e.cylinders)
      console.log(`        its own noise: ${bed.map((q) => `${q.hz} Hz band ${q.db.toFixed(1)} dB of the whole (recorded ${q.want})`).join(', ')}; 1-3 kHz loudness ${tick.toFixed(2)} like itself one firing later`)
      for (const q of bed) if (Math.abs(q.db - q.want) > IDLE_BED_DB) fail(`${id} idle: its ${q.hz} Hz band is ${q.db.toFixed(1)} dB of the whole, a recorded idle's ${q.want}; want within ${IDLE_BED_DB} dB (an idle with no body of its own is 5 to 9 dB under)`)
      if (!(tick <= IDLE_TICK)) fail(`${id} idle: its 1-3 kHz band is ${tick.toFixed(2)} like itself one firing later, want at most ${IDLE_TICK} (hiss that comes in a burst with each firing is 0.9; a recorded idle's bed 0.3 to 0.45)`)
    }
  }
  const rpms = [...new Set(e.points.map((p) => p.rpm))]
  for (let i = 0; i < rpms.length; i++) {
    const on = level.get(`${rpms[i]}on`), off = level.get(`${rpms[i]}off`)
    if (on !== undefined && off !== undefined && off > on - 3) fail(`${id} ${rpms[i]}: off load ${off.toFixed(1)} dB is not 3 dB under on load ${on.toFixed(1)}`)
    if (i && on !== undefined && on < level.get(`${rpms[i - 1]}on`) - 1) fail(`${id} ${rpms[i]}: on load quieter than at ${rpms[i - 1]} rpm`)
  }
}
// The player itself (dsp.ts EngineLoops), between every pair of rungs at three start phases: no hole where two rungs
// overlap (the independent listen of #715 measured up to -17.5 dB with each loop at a random phase).
const RIPPLE_DB = 3
// Between a free idle and the rung above it. The idle is an engine firing by itself and the rung above an engine
// driven with its throttle shut: two different sounds, and two unlike loops crossfaded by amplitude lose 3 dB at
// the midpoint by arithmetic, where two alike lose nothing. Measured -3.5 dB at worst over 300 start phases (#715).
const RIPPLE_IDLE_DB = 4
function ripple(e, x, scramble) {
  const loops = e.points.map((p) => ({ rpm: p.rpm, on: p.load === 'on', cycles: p.cycles, data: x.slice(Math.round(p.start * SR), Math.round((p.start + p.length) * SR)) }))
  const level = (d) => rms(d)
  let worst = 0, most = 0, idle = 0
  for (const on of [true, false]) {
    const set = loops.filter((l) => l.on === on).sort((a, b) => a.rpm - b.rpm)
    const eng = new EngineLoops(SR)
    eng.load(loops, e.stroke ?? 4)
    if (scramble) for (const r of [...eng.on, ...eng.off]) r.shift = Math.random()
    for (let k = 0; k + 1 < set.length; k++) {
      for (let t = 0.1; t < 0.95; t += 0.2) {
        const rpm = set[k].rpm * (set[k + 1].rpm / set[k].rpm) ** t
        const want = Math.exp(Math.log(level(set[k].data)) * (1 - t) + Math.log(level(set[k + 1].data)) * t)
        for (let trial = 0; trial < 3; trial++) {
          eng.phase = Math.random() * 1e4
          eng.want = { rpm, throttle: on ? 1 : 0, level: 1 }
          eng.rpm = rpm; eng.throttle = on ? 1 : 0; eng.level = 1
          const out = new Float32Array(Math.round(0.5 * SR))
          eng.render(out, out.length)
          const d = db(rms(out) / want)
          most = Math.max(most, d)
          if (e.freeIdle === true && !on && k === 0) idle = Math.min(idle, d)
          else worst = Math.min(worst, d)
        }
      }
    }
  }
  return { worst, most, idle }
}
let scrambledWorst = 0
for (const [id, e] of engines) {
  const x = decode(e.file)
  const r = ripple(e, x, false), bad = ripple(e, x, true)
  scrambledWorst = Math.min(scrambledWorst, bad.worst)
  console.log(`${id}: between rungs ${r.worst.toFixed(1)} to +${r.most.toFixed(1)} dB (out of step: ${bad.worst.toFixed(1)})${e.freeIdle === true ? `; from its free idle to the rung above ${r.idle.toFixed(1)}` : ''}`)
  if (r.worst < -RIPPLE_DB || r.most > RIPPLE_DB) fail(`${id}: the level between rungs swings ${r.worst.toFixed(1)} to +${r.most.toFixed(1)} dB, want within ${RIPPLE_DB}`)
  if (r.idle < -RIPPLE_IDLE_DB) fail(`${id}: the level dips ${r.idle.toFixed(1)} dB between its free idle and the rung above, want within ${RIPPLE_IDLE_DB}`)
}
// The check must see the fault it is for: with the rungs out of step it fails.
if (engines.length >= 3 && scrambledWorst > -RIPPLE_DB) fail(`the ripple check cannot see rungs out of step (worst ${scrambledWorst.toFixed(1)} dB)`)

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
      const v = await sound({ aiManifestUrl: url, aiMode: 'ai', simEngines: true })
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

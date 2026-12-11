#!/usr/bin/env node
// Renders every combustion car's engine with engine-sim (tools/engine-sim) and
// cuts the renders into seamless loops the game crossfades by rpm and load
// (engine/page/sound/sim-engine.ts).
//
//   node engine/sound/engine-loops.mjs [--only b58,gt_v8] [--keep <dir>] [--jobs 16]
//       [--profiles <profiles.json>] [--pack <dir>]
//
// For each profile in tools/engine-sim/engines/voxelwright/profiles.json:
//   1. render a geometric ladder of rpm points from idle to redline, each on
//      load (throttle 1) and off load (the profile's `off` throttle), one
//      renderer process per point. The profile's `load` is the renderer's:
//      `soft` is a car on a driveline that gives, so the engine's speed moves
//      as an engine's does; without it the crank is held rigidly. With
//      `free_idle` the off-load point at idle is the engine idling by itself
//      on a governor;
//   2. cut a loop of a whole number of 720-degree cycles from each, on the
//      crank marks the renderer wrote (no two cycles are the same length),
//      folding a short tail over its head so the seam is continuous;
//   3. level it to a designed loudness (louder with rpm, off load quieter);
//   4. lay the loops end to end, each twice over, in one mono MP3 per engine,
//      and record where each loop's middle window starts. A loop is played
//      from `start` for `length` seconds; because the content is periodic, the
//      window still loops cleanly if the decoder shifts the file by a few ms.
// The manifest's `engines` entry is rewritten for the profiles built.

import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const SIM = join(ROOT, 'tools/engine-sim')
const RENDER = join(SIM, 'build/engine-sim-render')
const RATE = 44100

/** Adjacent points are at most this far apart in rpm, so playback never bends a loop by more than about +-13%. */
export const STEP = 1.28
/** Loops are about this long: long enough not to sound like a loop under way, short enough to keep the pack small. */
export const LOOP_SECONDS = 1.2
/** The idling loop is longer: an idle wanders by a percent over seconds, and seven cycles of it come round as a pattern. */
export const IDLE_LOOP_SECONDS = 4
const FOLD_SECONDS = 0.03
/** How far a loop's cycles may stray from an even grid, in cycles, and stay in step with the rungs beside it. */
const DRIFT_MAX = 0.02
/** Seconds held before recording. A closed throttle at low rpm takes about 4 s to pump the plenum down, and a free idle 8 s to settle on its governor (#715). */
const warmup = (rpm, throttle, free) => free ? 8 : throttle < 0.5 && rpm <= 1500 ? 4.5 : 1.5
/** Seconds recorded: twice the loop, or three times a free idle's, so the cut has runs of cycles to choose from. */
const HOLD = 2.4, IDLE_HOLD = 12
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const only = opt('--only', '')?.split(',').filter(Boolean) ?? []
const keep = opt('--keep', '')
const PROFILES = resolve(opt('--profiles', join(SIM, 'engines/voxelwright/profiles.json')))
/** `--pack <dir>` writes the MP3s and a copy of the manifest there instead of into the game (for trying a profile). */
const PACK = resolve(opt('--pack', join(ROOT, 'engine/page/sound/ai')))
const OUT_DIR = join(PACK, 'engines')
const MANIFEST = join(PACK, 'manifest.json')
const jobs = Number(opt('--jobs', String(Math.max(2, Math.min(24, cpus().length - 2)))))

/** The rpm points rendered for a profile: idle, redline and a geometric ladder between. */
export function ladder(idle, redline) {
  const n = Math.max(2, Math.ceil(Math.log(redline / idle) / Math.log(STEP)) + 1)
  return Array.from({ length: n }, (_, i) => Math.round(idle * (redline / idle) ** (i / (n - 1))))
}

/** Designed loop loudness (RMS, dBFS): -27 at idle to -17 at redline on load; off load 4 dB under at idle, 8 at redline. */
export function targetDb(rpm, idle, redline, on) {
  const k = Math.log(rpm / idle) / Math.log(redline / idle)
  // Off load is 4 dB under at idle (the game idles on the off-load set, and an idling engine is not coasting) and 8 at redline.
  return -27 + 10 * k - (on ? 0 : 4 + 4 * k)
}

export function readWavFloat(path) {
  const b = readFileSync(path)
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${path}: not a WAV`)
  let p = 12, fmt = 0, bits = 0, ch = 1
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4), size = b.readUInt32LE(p + 4)
    if (id === 'fmt ') { fmt = b.readUInt16LE(p + 8); ch = b.readUInt16LE(p + 10); bits = b.readUInt16LE(p + 22) }
    if (id === 'data') {
      if (fmt !== 3 || bits !== 32 || ch !== 1) throw new Error(`${path}: want mono float32, got fmt ${fmt} ${bits} bit ${ch} ch`)
      return new Float32Array(b.buffer.slice(b.byteOffset + p + 8, b.byteOffset + p + 8 + size))
    }
    p += 8 + size + (size & 1)
  }
  throw new Error(`${path}: no data chunk`)
}

export function writeWavFloat(path, samples) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + samples.length * 4, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(3, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(32, 34)
  h.write('data', 36); h.writeUInt32LE(samples.length * 4, 40)
  writeFileSync(path, Buffer.concat([h, Buffer.from(samples.buffer, samples.byteOffset, samples.length * 4)]))
}

const rms = (x) => { let s = 0; for (const v of x) s += v * v; return Math.sqrt(s / Math.max(1, x.length)) }

/**
 * A seamless loop of a whole number of engine cycles (720 degrees) from a render, about `seconds` long.
 * `marks` are the samples at which the renderer's crank began each cycle: the loop runs from one to another, so it
 * holds whole cycles though the engine's speed moves. Without them the cycle is taken as 120/rpm s (a held crank).
 * The `fold` samples after the loop are faded over its head (equal power), so the last sample leads into the first.
 * `drift` is how far, in cycles, the loop's cycles stray from an even grid at worst.
 */
export function cutLoop(x, rpm, rate = RATE, marks = null, seconds = LOOP_SECONDS) {
  const nominal = 120 / rpm * rate
  const usable = marks?.length >= 3 ? marks : null
  const cycle = usable ? (usable[usable.length - 1] - usable[0]) / (usable.length - 1) : nominal
  const cycles = Math.max(2, Math.round(seconds * rate / cycle))
  let from, length, drift = 0
  if (usable) {
    if (usable.length <= cycles) throw new Error(`render holds ${usable.length - 1} cycles, a loop needs ${cycles}`)
    // The run of `cycles` cycles nearest the render's middle whose marks stay within DRIFT_MAX of an even grid
    // (or, when none does, the one that strays least). The player reads every rung from one engine phase, as if
    // each cycle were the same length; where a wandering loop's cycles run ahead of that grid or behind it, the
    // loop is out of step with its neighbour for a moment and the two partly cancel. A free idle's runs stray
    // 0.8 to 3.9% of a cycle: one cut blindly from the middle dipped 3.2 dB against the next rung, and the one
    // that strays least no longer wanders (0.95 like itself a cycle later, where a real idle is 0.82 to 0.93).
    const middle = (usable.length - 1 - cycles) / 2
    let first = -1, least = Infinity, steady = -1
    for (let f = 0; f + cycles < usable.length; f++) {
      const each = (usable[f + cycles] - usable[f]) / cycles
      // Room after the run for the fold.
      if (usable[f + cycles] + FOLD_SECONDS * rate + 2 > x.length) break
      let off = 0
      for (let k = 1; k < cycles; k++) off = Math.max(off, Math.abs(usable[f + k] - usable[f] - k * each) / each)
      if (off < least) { least = off; steady = f }
      if (off <= DRIFT_MAX && (first < 0 || Math.abs(f - middle) < Math.abs(first - middle))) { first = f; drift = off }
    }
    if (first < 0) { first = steady; drift = least }
    if (first < 0) throw new Error(`render too short for a loop of ${cycles} cycles and its fold`)
    from = Math.round(usable[first])
    length = Math.round(usable[first + cycles]) - from
  } else {
    length = Math.round(cycles * cycle)
    from = Math.max(0, Math.floor((x.length - length - Math.min(Math.round(FOLD_SECONDS * rate), length >> 2)) / 2))
  }
  const fold = Math.min(Math.round(FOLD_SECONDS * rate), length >> 2)
  if (from + length + fold > x.length) throw new Error(`render too short for a ${length}-sample loop`)
  const y = x.slice(from, from + length)
  for (let i = 0; i < fold; i++) {
    const t = (i + 0.5) / fold
    y[i] = x[from + i] * Math.sin(t * Math.PI / 2) + x[from + length + i] * Math.cos(t * Math.PI / 2)
  }
  return { loop: y, cycles, drift }
}

/** Renders one point; resolves to its WAV and what the renderer measured (`rpm`, the crank `marks`, the burns). */
function renderOnce(mr, rpm, throttle, dir, load, seed) {
  return new Promise((ok, fail) => {
    const free = load === 'free'
    const name = `${String(rpm).padStart(5, '0')}_${String(Math.round(throttle * 100)).padStart(3, '0')}`
    const p = spawn(RENDER, [mr, '--out', dir, '--points', `${rpm}:${throttle}`, '--seconds', String(free ? IDLE_HOLD : HOLD), '--warmup', String(warmup(rpm, throttle, free)), '--load', load, '--seed', String(seed), '--raw'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err += d })
    p.on('close', (code) => {
      if (code !== 0) return fail(new Error(`${mr} ${rpm}:${throttle} exited ${code}: ${err.trim()}`))
      try { ok({ wav: join(dir, `${name}.wav`), measured: JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')), seed }) } catch (e) { fail(new Error(`${mr} ${rpm}:${throttle}: ${e.message}`)) }
    })
  })
}

/**
 * A point's render with no partial burn or misfire in it. An engine stumbles now and then (the simulator draws
 * them, #715), but a stumble inside a loop comes round every second as a tick, so a recording that holds one is
 * rendered again with the next seed. The seed starts from the point's place in the plan, so no two rungs replay
 * the same run of burns. An engine being driven with its throttle shut (its burns do no work) is let stumble:
 * its charge is nearly all burned gas, it misfires several times a second, and nothing is heard of it.
 */
async function renderPoint(mr, rpm, throttle, dir, load, first) {
  for (let k = 0; k < SEED_TRIES; k++) {
    const r = await renderOnce(mr, rpm, throttle, dir, load, first + k * 101)
    if (!(r.measured.partials + r.measured.misfires) || !(r.measured.workJ > 0)) return r
  }
  throw new Error(`${mr} ${rpm}:${throttle} stumbled in ${SEED_TRIES} renders running: an engine that misfires this often needs a look`)
}
const SEED_TRIES = 6

async function pool(tasks, n) {
  const out = new Array(tasks.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (next < tasks.length) { const i = next++; out[i] = await tasks[i]() }
  }))
  return out
}

function ensureRenderer() {
  if (existsSync(RENDER)) return
  console.log('building tools/engine-sim (cmake via uvx)')
  execFileSync('uvx', ['cmake', '-S', SIM, '-B', join(SIM, 'build'), '-DCMAKE_BUILD_TYPE=Release'], { stdio: 'inherit' })
  execFileSync('uvx', ['cmake', '--build', join(SIM, 'build'), '-j', String(jobs), '--target', 'engine-sim-render'], { stdio: 'inherit' })
}

async function buildProfile(p, work) {
  const mr = resolve(dirname(PROFILES), p.mr)
  if (!existsSync(mr)) { console.log(`${p.id}: ${p.mr} not written yet, skipped`); return null }
  const rpms = ladder(p.idle, p.redline)
  const off = p.off ?? 0
  const dir = join(work, p.id)
  mkdirSync(dir, { recursive: true })
  const load = p.load ?? 'hold'
  if (load !== 'soft' && load !== 'hold') throw new Error(`${p.id}: load is "soft" or "hold", not ${JSON.stringify(p.load)}`)
  const plan = rpms.flatMap((rpm, i) => [{ rpm, on: true, throttle: 1, load }, { rpm, on: false, throttle: off, load: i === 0 && p.free_idle === true ? 'free' : load }])
  const t0 = Date.now()
  const files = await pool(plan.map((q, i) => () => renderPoint(mr, q.rpm, q.throttle, dir, q.load, i + 1)), jobs)
  const parts = [], points = []
  let at = 0
  for (let i = 0; i < plan.length; i++) {
    const q = plan[i], { wav, measured } = files[i]
    // The engine must have turned at the speed its loop is played as: a governor that settled elsewhere, or a
    // load that let the engine run away, would put the loop at the wrong pitch.
    if (Math.abs(measured.rpm / q.rpm - 1) > 0.02) throw new Error(`${p.id} ${q.rpm}:${q.throttle} turned at ${measured.rpm.toFixed(0)} rpm`)
    // An idle that is not burning is a motored engine, which is what the B58's "idle" was until #715.
    if (q.load === 'free' && !(measured.burns > 0 && measured.workJ > 0)) throw new Error(`${p.id} ${q.rpm}:${q.throttle} idles without burning (${measured.burns} burns, ${measured.workJ.toFixed(0)} J a burn)`)
    const { loop, cycles, drift } = cutLoop(readWavFloat(wav), q.rpm, RATE, measured.marks, q.load === 'free' ? IDLE_LOOP_SECONDS : LOOP_SECONDS)
    if (q.load === 'free') console.log(`${p.id}: idling by itself at ${measured.rpm.toFixed(0)} rpm (cycles ${measured.slowest.toFixed(0)} to ${measured.fastest.toFixed(0)}), ${measured.burns} burns, work varying ${(100 * measured.workCov).toFixed(1)}%; loop of ${cycles} cycles, at most ${(100 * drift).toFixed(1)}% of a cycle off an even grid`)
    const r = rms(loop)
    if (!(r > 0) || !Number.isFinite(r)) throw new Error(`${p.id} ${q.rpm}:${q.throttle} rendered silence or NaN`)
    const g = 10 ** (targetDb(q.rpm, p.idle, p.redline, q.on) / 20) / r * (p.gain ?? 1)
    const seg = new Float32Array(loop.length * 2)
    for (let k = 0; k < seg.length; k++) seg[k] = loop[k % loop.length] * g
    parts.push(seg)
    // The window starts half a loop in, so a decoder shift of up to half a loop either way stays inside periodic content.
    points.push({ rpm: q.rpm, load: q.on ? 'on' : 'off', start: +((at + loop.length / 2) / RATE).toFixed(6), length: +(loop.length / RATE).toFixed(6), cycles, rawDb: +(20 * Math.log10(r)).toFixed(1) })
    at += seg.length
  }
  const all = new Float32Array(at)
  let o = 0
  for (const s of parts) { all.set(s, o); o += s.length }
  let peak = 0
  for (const v of all) peak = Math.max(peak, Math.abs(v))
  if (peak > 0.89) for (let k = 0; k < all.length; k++) all[k] *= 0.89 / peak
  const wav = join(dir, `${p.id}.wav`)
  writeWavFloat(wav, all)
  mkdirSync(OUT_DIR, { recursive: true })
  const tmpMp3 = join(dir, `${p.id}.mp3`)
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', wav, '-ac', '1', '-ar', String(RATE), '-c:a', 'libmp3lame', '-b:a', '128k', tmpMp3])
  // Content-hash filename so returning browsers with 7-day cached MP3s never slice old audio with new manifest offsets.
  const hash = createHash('sha256').update(readFileSync(tmpMp3)).digest('hex').slice(0, 8)
  const mp3Name = `${p.id}-${hash}.mp3`
  writeFileSync(join(OUT_DIR, mp3Name), readFileSync(tmpMp3))
  console.log(`${p.id}: ${plan.length} loops, ${(at / RATE).toFixed(1)} s, peak ${peak.toFixed(2)}, ${((Date.now() - t0) / 1000).toFixed(0)} s`)
  return {
    file: `engines/${mp3Name}`, engine: p.engine, cars: p.cars, match: p.match, cylinders: p.cylinders, stroke: p.stroke ?? 4,
    idle: p.idle, redline: p.redline, renderLoad: load, freeIdle: p.free_idle === true, source: 'engine-sim (Ange Yaghi, MIT) via tools/engine-sim', points,
  }
}

async function main() {
  ensureRenderer()
  const { profiles, fallback } = JSON.parse(readFileSync(PROFILES, 'utf8'))
  const chosen = only.length ? profiles.filter((p) => only.includes(p.id)) : profiles
  if (only.length && chosen.length !== only.length) throw new Error(`unknown profile in --only ${only.join(',')}`)
  const work = keep || mkdtempSync(join(tmpdir(), 'engine-loops-'))
  const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : JSON.parse(readFileSync(join(ROOT, 'engine/page/sound/ai/manifest.json'), 'utf8'))
  const engines = { ...(manifest.engines ?? {}) }
  for (const p of chosen) {
    const e = await buildProfile(p, work)
    if (e) engines[p.id] = e
  }
  // Keep the manifest's order stable: profiles.json order, then fallback.
  manifest.engines = Object.fromEntries(profiles.filter((p) => engines[p.id]).map((p) => [p.id, engines[p.id]]))
  manifest.engineFallback = engines[fallback] ? fallback : undefined
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n')
  // Prune superseded MP3s only after the replacement manifest is safely on disk.
  if (existsSync(OUT_DIR)) {
    const active = new Set(Object.values(manifest.engines).map((e) => e.file.replace(/^engines\//, '')))
    for (const p of chosen) {
      for (const old of readdirSync(OUT_DIR)) {
        if ((old === `${p.id}.mp3` || (old.startsWith(`${p.id}-`) && old.endsWith('.mp3'))) && !active.has(old)) {
          rmSync(join(OUT_DIR, old), { force: true })
        }
      }
    }
  }
  if (!keep) rmSync(work, { recursive: true, force: true })
  else console.log(`renders kept in ${work}`)
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exit(1) })

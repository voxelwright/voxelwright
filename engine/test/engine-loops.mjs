#!/usr/bin/env node
// Reads the simulated engine loops as the game will (the MP3s and the
// manifest's `engines`, decoded by ffmpeg) and holds each to what an engine
// sounds like: the firing frequency where the engine's geometry puts it, no
// click where the loop comes round, off load under on load, and louder with rpm.
//
//   node engine/test/engine-loops.mjs [--pack engine/page/sound/ai] [--only b58]
//
// Prints a row per loop; exits 1 on any failure. Skips (exit 0) when the
// manifest has no engines yet.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { peaks, rms, db } from './ears.mjs'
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
    // The firing frequency, or its octave, is among the three strongest peaks below four times it.
    const size = 1 << Math.floor(Math.log2(n))
    const top = peaks(w, SR, { size, most: 12, floor: 1e-4 }).filter((q) => q.hz > 15 && q.hz < fire * 4).slice(0, 3)
    const fires = top.some((q) => Math.abs(q.hz / fire - 1) < 0.04 || Math.abs(q.hz / fire / 2 - 1) < 0.04)
    // Where the window comes round: the tile boundary half a loop in, and the window's own wrap.
    const seam = click(x, s, s + n, s + Math.round(n / 2))
    const wrap = db(rms(x, s, s + 256) ? Math.sqrt(x.subarray(s, s + 256).reduce((a, v, i) => a + (v - x[s + n + i]) ** 2, 0) / 256) / rms(x, s, s + 256) : 0)
    const r = db(rms(w))
    level.set(`${p.rpm}${p.load}`, r)
    console.log(`  ${String(p.rpm).padStart(5)} ${p.load.padEnd(3)} ${r.toFixed(1).padStart(6)} dB  fire ${fire.toFixed(0).padStart(4)} Hz  peaks ${top.map((q) => q.hz.toFixed(0)).join('/')}  seam ${seam.toFixed(1)}x  wrap ${wrap.toFixed(0)} dB`)
    if (!fires) fail(`${id} ${p.rpm} ${p.load}: no peak at the firing frequency ${fire.toFixed(1)} Hz (top ${top.map((q) => q.hz.toFixed(1)).join(', ')})`)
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
console.log(failed ? `engine-loops: ${failed} failed` : `engine-loops: ${engines.length} engines pass`)
process.exit(failed ? 1 : 0)

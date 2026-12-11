#!/usr/bin/env node
// Renders steady-state loop slices and deterministic driven sweeps for engine-sim
// engines through the game's actual `EngineLoops` and `VehicleAcoustics` classes
// (engine/page/sound/dsp.ts), so `engine-yardstick.py` measures what a player
// actually hears, not just offline simulator WAVs.
//
// Usage:
//   node engine/ears/engine-sweep.mjs --out /tmp/engine-baseline [--only b58,gt_v8] [--pack engine/page/sound/ai]

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EngineLoops, VehicleAcoustics } from '../page/sound/dsp.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const SR = 44100
const BLOCK = 128

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const outDir = resolve(opt('--out', join(ROOT, '../tmp-engine-sweep')))
const packDir = resolve(opt('--pack', join(ROOT, 'engine/page/sound/ai')))
const only = opt('--only', 'b58,gt_v8').split(',').filter(Boolean)

function decodeMonoFloat(path) {
  const raw = execFileSync('ffmpeg', [
    '-loglevel', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', String(SR), '-',
  ], { maxBuffer: 1 << 29 })
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
}

function writeWavFloat(path, samples) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + samples.length * 4, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(3, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(32, 34)
  h.write('data', 36); h.writeUInt32LE(samples.length * 4, 40)
  writeFileSync(path, Buffer.concat([h, Buffer.from(samples.buffer, samples.byteOffset, samples.length * 4)]))
}

/** Deterministic 12-second driving scenario: idle -> WOT 1-2-3 pull -> cruise -> overrun decel. */
function driveScenario(t, idle, redline) {
  const span = redline - idle
  if (t < 2.5) {
    return { rpm: idle, throttle: 0.0, regime: 'idle' }
  }
  if (t < 4.0) {
    // 1st gear WOT pull
    const k = (t - 2.5) / 1.5
    return { rpm: idle + span * (0.12 + 0.82 * k), throttle: 1.0, regime: 'wot' }
  }
  if (t < 4.14) {
    // 1->2 flywheel shift ramp + brief shift throttle cut (mirrors living.ts shiftCut 0.14 s)
    const k = (t - 4.0) / 0.14
    return { rpm: idle + span * (0.94 - 0.42 * k), throttle: 0.0, regime: 'shift' }
  }
  if (t < 5.5) {
    // 2nd gear WOT pull
    const k = (t - 4.14) / 1.36
    return { rpm: idle + span * (0.52 + 0.44 * k), throttle: 1.0, regime: 'wot' }
  }
  if (t < 5.64) {
    // 2->3 flywheel shift ramp + brief shift throttle cut
    const k = (t - 5.5) / 0.14
    return { rpm: idle + span * (0.96 - 0.36 * k), throttle: 0.0, regime: 'shift' }
  }
  if (t < 7.0) {
    // 3rd gear WOT pull
    const k = (t - 5.64) / 1.36
    return { rpm: idle + span * (0.60 + 0.36 * k), throttle: 1.0, regime: 'wot' }
  }
  if (t < 9.5) {
    // Steady mid-RPM part-throttle cruise
    return { rpm: idle + span * 0.32, throttle: 0.45, regime: 'cruise' }
  }
  // Closed-throttle overrun coast down
  const k = (t - 9.5) / 2.5
  return { rpm: idle + span * (0.82 - 0.62 * k), throttle: 0.0, regime: 'overrun' }
}

/** Applies VehicleAcoustics (cabin seal + representative street wall reflection) to a mono buffer. */
function applyVehicleAcoustics(mono, seal = 0.85) {
  const va = new VehicleAcoustics(SR)
  // Typical street driving packet: cabin seal, no tunnel, two urban walls at ~6m and ~11m.
  const packet = new Float32Array(22)
  packet[0] = seal
  packet[1] = 0
  // Wall 0 (left building ~6m -> 12m round trip -> 0.035s)
  packet[2] = 0.035; packet[3] = 0.22; packet[4] = -0.8; packet[5] = 6500
  // Wall 1 (right building ~11m -> 22m round trip -> 0.064s)
  packet[6] = 0.064; packet[7] = 0.14; packet[8] = 0.8; packet[9] = 6000
  va.update(packet, 1 / 60)

  const out = new Float32Array(mono.length)
  const inL = new Float32Array(BLOCK), inR = new Float32Array(BLOCK)
  const wL = new Float32Array(BLOCK), wR = new Float32Array(BLOCK)
  for (let off = 0; off < mono.length; off += BLOCK) {
    const n = Math.min(BLOCK, mono.length - off)
    for (let i = 0; i < n; i++) { inL[i] = mono[off + i]; inR[i] = mono[off + i] }
    wL.fill(0, 0, n); wR.fill(0, 0, n)
    va.mix(inL, inR, wL, wR, n)
    for (let i = 0; i < n; i++) out[off + i] = 0.5 * (wL[i] + wR[i])
  }
  return out
}

function renderEngineLoops(loops, stroke, seconds, controlFn) {
  const player = new EngineLoops(SR)
  player.load(loops, stroke)
  const total = Math.round(seconds * SR)
  const out = new Float32Array(total)
  const buf = new Float32Array(BLOCK)
  for (let off = 0; off < total; off += BLOCK) {
    const n = Math.min(BLOCK, total - off)
    const { rpm, throttle } = controlFn(off / SR)
    player.want.rpm = rpm
    player.want.throttle = throttle
    player.want.level = 1.0
    buf.fill(0, 0, n)
    player.render(buf, n)
    out.set(buf.subarray(0, n), off)
  }
  return out
}

mkdirSync(outDir, { recursive: true })
const manifest = JSON.parse(readFileSync(join(packDir, 'manifest.json'), 'utf8'))
const summary = { sampleRate: SR, packDir, engines: {} }

for (const id of only) {
  const e = manifest.engines?.[id]
  if (!e) { console.error(`engine-sweep: unknown engine "${id}" in ${packDir}/manifest.json`); process.exit(1) }
  const audio = decodeMonoFloat(join(packDir, e.file))
  const loops = e.points.map((p) => ({
    rpm: p.rpm,
    on: p.load === 'on',
    cycles: p.cycles,
    data: audio.slice(Math.round(p.start * SR), Math.round((p.start + p.length) * SR)),
  }))

  // 1. Save individual steady loops for idle + low + mid + high rungs (both on and off load).
  const onPts = e.points.filter((p) => p.load === 'on').sort((a, b) => a.rpm - b.rpm)
  const pickIdx = [...new Set([0, Math.round((onPts.length - 1) * 0.25), Math.round((onPts.length - 1) * 0.55), onPts.length - 1])]
  const pickedRpms = new Set(pickIdx.map((i) => onPts[i].rpm))
  const steadyClips = []
  for (const p of e.points) {
    if (!pickedRpms.has(p.rpm)) continue
    const s = Math.round(p.start * SR), n = Math.round(p.length * SR)
    const slice = audio.slice(s, s + n)
    // Tile to at least 3.6s so low-frequency autocorrelation / STFT have ample duration.
    const reps = Math.max(1, Math.ceil((3.6 * SR) / Math.max(1, slice.length)))
    const tiled = new Float32Array(slice.length * reps)
    for (let r = 0; r < reps; r++) tiled.set(slice, r * slice.length)
    const fname = `${id}_loop_${p.rpm}_${p.load}.wav`
    writeWavFloat(join(outDir, fname), tiled)
    steadyClips.push({
      file: fname,
      rpm: p.rpm,
      load: p.load,
      cycles: p.cycles,
      loopSeconds: p.length,
      rawDb: p.rawDb,
      isIdle: p.rpm === e.idle && p.load === 'off',
    })
  }

  // 2. Render 12s driven sweep (dry + through VehicleAcoustics).
  const sweepDry = renderEngineLoops(loops, e.stroke ?? 4, 12.0, (t) => driveScenario(t, e.idle, e.redline))
  const sweepAcoustics = applyVehicleAcoustics(sweepDry, 0.85)
  const dryName = `${id}_sweep_dry.wav`
  const acName = `${id}_sweep_acoustics.wav`
  writeWavFloat(join(outDir, dryName), sweepDry)
  writeWavFloat(join(outDir, acName), sweepAcoustics)

  // 3. Render 4s steady mid-RPM WOT (dry vs acoustics) to isolate VehicleAcoustics comb coloration.
  const midRpm = Math.round(e.idle + (e.redline - e.idle) * 0.38)
  const midDry = renderEngineLoops(loops, e.stroke ?? 4, 4.0, () => ({ rpm: midRpm, throttle: 1.0 }))
  const midAc = applyVehicleAcoustics(midDry, 0.85)
  const midDryName = `${id}_mid_dry.wav`
  const midAcName = `${id}_mid_acoustics.wav`
  writeWavFloat(join(outDir, midDryName), midDry)
  writeWavFloat(join(outDir, midAcName), midAc)

  summary.engines[id] = {
    id,
    name: e.engine,
    cylinders: e.cylinders,
    stroke: e.stroke ?? 4,
    idle: e.idle,
    redline: e.redline,
    renderLoad: e.renderLoad ?? 'hold',
    freeIdle: e.freeIdle === true,
    points: e.points,
    steadyClips,
    sweepDry: dryName,
    sweepAcoustics: acName,
    midRpm,
    midDry: midDryName,
    midAcoustics: midAcName,
  }
  console.log(`rendered ${id}: ${steadyClips.length} steady clips + 12s dry/acoustics sweeps (mid ${midRpm} rpm)`)
}

writeFileSync(join(outDir, 'sweep-manifest.json'), JSON.stringify(summary, null, 2) + '\n')

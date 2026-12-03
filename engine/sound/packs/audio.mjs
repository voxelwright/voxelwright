// Audio helpers for building the game's sound from the recorded packs (#648): decode with ffmpeg, find single
// hits in a long take, measure how loud something is the way the mix was tuned, and render a slice to MP3.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { centroid } from '../../test/ears.mjs'

export const PACK_ROOT = process.env.VW_SOUND_PACKS || join(homedir(), '.village', 'engine', 'sound', 'packs')
export const SR = 48000

/** `nox:Essentials_Series_NOX_SOUND/...wav` -> absolute path under the pack root. */
export const pathOf = (id) => {
  const k = id.indexOf(':')
  if (k < 0) throw new Error(`not a pack id: ${id}`)
  return join(PACK_ROOT, id.slice(0, k), id.slice(k + 1))
}

/** Mono float samples at SR of [start, start + dur) seconds (whole file when dur is 0). */
export function decode(file, { start = 0, dur = 0, sr = SR } = {}) {
  const args = ['-v', 'error']
  if (start > 0) args.push('-ss', start.toFixed(4))
  if (dur > 0) args.push('-t', dur.toFixed(4))
  args.push('-i', file, '-ac', '1', '-ar', String(sr), '-f', 'f32le', 'pipe:1')
  const buf = execFileSync('ffmpeg', args, { maxBuffer: 1 << 30 })
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
}

export const db = (v) => 20 * Math.log10(Math.max(v, 1e-9))

/** RMS in hops of `ms`. */
export function envelope(x, sr = SR, ms = 5) {
  const n = Math.max(1, Math.round((sr * ms) / 1000))
  const out = new Float32Array(Math.floor(x.length / n))
  for (let f = 0; f < out.length; f++) {
    let s = 0
    for (let i = f * n, e = i + n; i < e; i++) s += x[i] * x[i]
    out[f] = Math.sqrt(s / n)
  }
  return out
}

/**
 * How loud a one-shot is, as the mix hears it: the loudest 50 ms of it (RMS, dBFS). Beds and loops use `bedLevel`.
 * A peak alone would let a click pass for a thump.
 */
export function hitLevel(x, sr = SR) {
  const e = envelope(x, sr, 50)
  let m = 0
  for (const v of e) if (v > m) m = v
  if (!e.length) for (const v of x) m = Math.max(m, Math.abs(v))
  return db(m)
}

/** A bed's level: its RMS over the whole loop, dBFS. */
export function bedLevel(x) {
  let s = 0
  for (const v of x) s += v * v
  return db(Math.sqrt(s / Math.max(1, x.length)))
}

export function peakOf(x) {
  let m = 0
  for (const v of x) if (Math.abs(v) > m) m = Math.abs(v)
  return m
}

/**
 * The single events in a take: where the 5 ms envelope jumps up out of quiet, until it has fallen `tail` dB below
 * that event's own peak or the next event begins. Each comes with its peak (dBFS), length, brightness and how
 * clean the quiet before it was (dB of peak over the 30 ms before), loudest first.
 */
export function findHits(x, sr = SR, { minGap = 0.12, rise = 12, tail = 36, maxDur = 2, minDur = 0.04, floorDb = -50 } = {}) {
  const hop = 5
  const e = envelope(x, sr, hop)
  const edb = Array.from(e, db)
  const gapF = Math.round((minGap * 1000) / hop)
  const hits = []
  let last = -gapF
  for (let f = 6; f < edb.length - 2; f++) {
    if (f - last < gapF) continue
    let before = -120
    for (let k = f - 6; k < f; k++) before = Math.max(before, edb[k])
    // An onset: this hop is well above the quiet just before it, and at a local rise.
    if (edb[f] < floorDb || edb[f] - before < rise || edb[f] < edb[f - 1]) continue
    // Walk to the event's peak (within 80 ms), then on until it has fallen `tail` dB or the next onset.
    let pk = f
    for (let k = f; k < Math.min(edb.length, f + 16); k++) if (edb[k] > edb[pk]) pk = k
    const under = edb[pk] - tail
    let end = pk
    const maxF = f + Math.round((maxDur * 1000) / hop)
    for (let k = pk; k < Math.min(edb.length, maxF); k++) {
      end = k
      if (edb[k] < under) break
      // Another event starting: a fresh jump of `rise` over the last 30 ms.
      if (k > pk + 6) {
        let b2 = -120
        for (let j = k - 6; j < k; j++) b2 = Math.max(b2, edb[j])
        if (edb[k] - b2 >= rise) { end = k - 1; break }
      }
    }
    const start = Math.max(0, (f - 1) * hop) / 1000
    const dur = ((end - f + 2) * hop) / 1000
    if (dur < minDur) continue
    const from = Math.round(start * sr)
    const size = 4096
    hits.push({
      start: Math.round(start * 1000) / 1000,
      dur: Math.round(dur * 1000) / 1000,
      peak: Math.round(edb[pk] * 10) / 10,
      clean: Math.round((edb[pk] - before) * 10) / 10,
      hz: Math.round(centroid(x, sr, from, size)),
    })
    last = f
  }
  return hits.sort((a, b) => b.peak - a.peak)
}

/**
 * Renders [start, start + dur) of `src` to an MP3 at `gainDb`, with a click-free fade in and out, optional filters,
 * pitch ratio and channel count. Returns the rendered samples' level so the caller can check what it made.
 */
export function render(src, out, { start = 0, dur = 0, gainDb = 0, fadeIn = 0.003, fadeOut = 0.04, hp = 0, lp = 0, rate = 1, ch = 1, bitrate = '96k', extra = '' } = {}) {
  mkdirSync(dirname(out), { recursive: true })
  const af = []
  // Every take to SR first: asetrate reinterprets the rate it is given, and the packs hold 44.1, 48 and 96 kHz.
  af.push(`aresample=${SR}`)
  if (rate !== 1) af.push(`asetrate=${Math.round(SR * rate)}`, `aresample=${SR}`)
  if (hp > 0) af.push(`highpass=f=${hp}`)
  if (lp > 0) af.push(`lowpass=f=${lp}`)
  if (extra) af.push(extra)
  const len = dur > 0 ? dur / rate : 0
  if (fadeIn > 0) af.push(`afade=t=in:st=0:d=${fadeIn.toFixed(4)}`)
  if (fadeOut > 0 && len > 0) af.push(`afade=t=out:st=${Math.max(0, len - fadeOut).toFixed(4)}:d=${fadeOut.toFixed(4)}`)
  af.push(`volume=${gainDb.toFixed(2)}dB`, 'alimiter=limit=0.84:attack=1:release=40:level=disabled')
  const args = ['-y', '-v', 'error']
  if (start > 0) args.push('-ss', start.toFixed(4))
  if (dur > 0) args.push('-t', dur.toFixed(4))
  args.push('-i', src, '-af', af.join(','), '-ac', String(ch), '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate, out)
  execFileSync('ffmpeg', args, { stdio: 'pipe' })
}

/**
 * Renders a seamless loop of `len` seconds from `src` starting at `start`: the `cf` seconds after the loop are
 * crossfaded over its head, so its end runs sample-exact into its start (as generate-ai-audio.mjs's loops do).
 */
export function renderLoop(src, out, { start = 0, len = 12, cf = 1, gainDb = 0, hp = 0, lp = 0, rate = 1, ch = 2, bitrate = '96k' } = {}) {
  mkdirSync(dirname(out), { recursive: true })
  const pre = []
  if (rate !== 1) pre.push(`asetrate=${Math.round(SR * rate)}`, `aresample=${SR}`)
  if (hp > 0) pre.push(`highpass=f=${hp}`)
  if (lp > 0) pre.push(`lowpass=f=${lp}`)
  pre.push(`volume=${gainDb.toFixed(2)}dB`)
  const t0 = 0, t1 = cf, t2 = len, t3 = len + cf
  const graph = [
    `[0:a]aresample=${SR},${pre.join(',')},asplit=3[a][b][c]`,
    `[a]atrim=start=${t0}:end=${t1.toFixed(4)},asetpts=PTS-STARTPTS[head]`,
    `[b]atrim=start=${t1.toFixed(4)}:end=${t2.toFixed(4)},asetpts=PTS-STARTPTS[mid]`,
    `[c]atrim=start=${t2.toFixed(4)}:end=${t3.toFixed(4)},asetpts=PTS-STARTPTS[tail]`,
    `[tail][head]acrossfade=d=${cf.toFixed(4)}:c1=qsin:c2=qsin[seam]`,
    `[seam][mid]concat=n=2:v=0:a=1,alimiter=limit=0.89:attack=2:release=50:level=disabled[out]`,
  ]
  const raw = rate !== 1 ? (len + cf) * rate + 0.1 : len + cf + 0.1
  const tmp = `${out}.tmp.mp3`
  try {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-ss', start.toFixed(3), '-t', raw.toFixed(3), '-i', src,
      '-filter_complex', graph.join(';'), '-map', '[out]', '-ac', String(ch), '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', bitrate, tmp], { stdio: 'pipe' })
    execFileSync('mv', [tmp, out])
  } finally {
    rmSync(tmp, { force: true })
  }
}

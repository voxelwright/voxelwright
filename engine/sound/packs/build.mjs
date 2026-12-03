#!/usr/bin/env node
// Builds the game's sound clips from the recorded packs (#648).
//
//   node engine/sound/packs/build.mjs                 # every cue in map.mjs -> bundled bank or local overlay
//   node engine/sound/packs/build.mjs hit_brick bed:rain   # only these
//   node engine/sound/packs/build.mjs --scan 'Metal Bangs'  # list the single hits found in matching takes
//   node engine/sound/packs/build.mjs --dry           # say what would be built, write nothing
//
// The WAVs live outside the repository (see inventory.mjs). Each cue in map.mjs names takes from catalog.json and
// how to cut them; a clip comes in at the level of the generated clip it replaces (levels.json), held to a sane band,
// unless the map gives a level. Music and radio are not touched.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, envelope, findHits, hitLevel, bedLevel, peakOf, db, pathOf, render, renderLoop } from './audio.mjs'
import { SFX, BEDS } from './map.mjs'
import { bundledDir, localDir, readRecordingManifest } from './overlay.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const catalog = JSON.parse(readFileSync(join(HERE, 'catalog.json'), 'utf8'))
const levels = JSON.parse(readFileSync(join(HERE, 'levels.json'), 'utf8'))

/** Takes matching a pattern (a RegExp, or a string matched as a substring of the id). */
export function takes(pat) {
  const re = pat instanceof RegExp ? pat : null
  const found = catalog.entries.filter((e) => (re ? re.test(e.id) : e.id.includes(pat)))
  if (!found.length) throw new Error(`no take matches ${pat}`)
  return found
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/**
 * Turns one source spec into cut windows: `{take, start, dur}`.
 *   whole: the take trimmed to its first event, at most maxDur (one window a take)
 *   hits:  the single events found in the take, loudest and cleanest first
 *   at:    explicit [start, dur] pairs
 */
function windowsOf(spec, bundledOnly) {
  const out = []
  for (const take of takes(spec.take)) {
    if (bundledOnly && take.pack !== 'nox') continue
    const file = pathOf(take.id)
    if (spec.at) {
      for (const [start, dur] of spec.at) out.push({ take, file, start, dur })
      continue
    }
    const x = decode(file)
    if (spec.mode === 'whole' || !spec.mode) {
      // A one-shot file: from where it first comes within 30 dB of its loudest 5 ms, to its end or maxDur.
      const e = envelope(x, 48000, 5)
      let top = 0
      for (const v of e) top = Math.max(top, v)
      let f = 0
      while (f < e.length && db(e[f]) < db(top) - 30) f++
      const start = Math.max(0, f * 0.005 - 0.004) + (spec.offset ?? 0)
      // ...and no further than it stays within 48 dB of that loudest moment (no seconds of room tone after it).
      let g = e.length - 1
      while (g > f && db(e[g]) < db(top) - (spec.tail ?? 48)) g--
      const dur = Math.min(spec.maxDur ?? 2, take.dur - start, (g + 2) * 0.005 - start + 0.03)
      out.push({ take, file, start, dur })
      continue
    }
    if (spec.mode === 'peaks') {
      // Swells rather than hits (a car passing, thunder rolling): the loudest 200 ms moments at least `minGap` apart,
      // cut `pre` seconds before to `post` after.
      const e = envelope(x, 48000, 200)
      const order = Array.from(e.keys()).sort((a, b) => e[b] - e[a])
      const chosen = []
      const gap = Math.round((spec.minGap ?? 4) / 0.2)
      const pre = spec.pre ?? 1.5, post = spec.post ?? 1.5
      for (const k of order) {
        if (chosen.length >= (spec.n ?? 3)) break
        const t = k * 0.2 + 0.1
        if (t - pre < 0 || t + post > take.dur) continue
        if (db(e[k]) < db(e[order[0]]) - (spec.within ?? 12)) break
        if (chosen.every((c) => Math.abs(c - k) >= gap)) chosen.push(k)
      }
      for (const k of chosen) out.push({ take, file, start: k * 0.2 + 0.1 - pre, dur: pre + post })
      continue
    }
    const hits = findHits(x, 48000, { maxDur: spec.maxDur ?? 1.5, minGap: spec.minGap ?? 0.12, rise: spec.rise ?? 12, tail: spec.tail ?? 36, floorDb: spec.floor ?? -50 })
    if (spec.mode === 'hits') {
      const good = hits
        .filter((h) => h.clean >= (spec.clean ?? 10) && h.dur >= (spec.minDur ?? 0.05) && (!spec.hz || (h.hz >= spec.hz[0] && h.hz <= spec.hz[1])))
        .slice(0, spec.n ?? 3)
      for (const h of good) out.push({ take, file, start: Math.max(0, h.start - 0.004), dur: spec.fixed ? spec.maxDur ?? 1.5 : Math.min(spec.maxDur ?? 1.5, h.dur + (spec.pad ?? 0.05)) })
    }
  }
  return out
}

function targetLevel(cue, spec, kind) {
  if (spec.level !== undefined) return spec.level
  const old = kind === 'bed' ? levels.beds[cue] : levels.sfx[cue]
  if (old === undefined) return kind === 'bed' ? -24 : -12
  return kind === 'bed' ? clamp(old, -28, -19) : clamp(old, -16, -7)
}

function buildSfx(cue, spec, { stage, bundledOnly }) {
  const wins = (spec.from ?? []).flatMap((s) => windowsOf(s, bundledOnly).map((w) => ({ ...w, s })))
  const n = Math.min(spec.n ?? 4, wins.length)
  if (bundledOnly && !n && spec.from.every((s) => takes(s.take).every((t) => t.pack !== 'nox'))) return null
  if (!n) throw new Error(`${cue}: no windows found`)
  // Spread picks across sources: round-robin by source spec.
  const bySpec = new Map()
  for (const w of wins) { const k = bySpec.get(w.s) ?? []; k.push(w); bySpec.set(w.s, k) }
  const lists = [...bySpec.values()]
  const picked = []
  for (let i = 0; picked.length < n; i++) {
    const l = lists[i % lists.length]
    const w = l.shift()
    if (w) picked.push(w)
    if (lists.every((x) => !x.length)) break
  }
  const target = targetLevel(cue, spec, 'sfx')
  const files = []
  const report = []
  for (const [i, w] of picked.entries()) {
    const s = { ...spec, ...w.s }
    const rate = s.rate ?? 1
    let x = decode(w.file, { start: w.start, dur: w.dur })
    // A one-shot speaks the moment it is asked: skip any quiet before its first sound (all but 3 ms of it).
    // Swells that fade in on purpose (fadeIn > 50 ms) keep their lead.
    if ((s.fadeIn ?? 0) <= 0.05) {
      const e = envelope(x, 48000, 1)
      let top = 0
      for (const v of e) top = Math.max(top, v)
      let f = 0
      while (f < e.length && db(e[f]) < db(top) - 30) f++
      const skip = Math.max(0, f - 3) / 1000
      if (skip > 0.002 && skip < w.dur - 0.05) {
        w.start += skip
        w.dur -= skip
        x = decode(w.file, { start: w.start, dur: w.dur })
      }
    }
    const lvl = hitLevel(x)
    // Bring the loudest 50 ms to the target, but never let a peak past -2 dBFS before the limiter (MP3 overshoots bright clips by up to ~1 dB).
    let gain = target - lvl
    const pk = db(peakOf(x))
    if (pk + gain > -2) gain = -2 - pk
    const rel = `sfx/${cue}_${i}.mp3`
    report.push(`${rel} <- ${w.take.name.slice(0, 70)} @${w.start.toFixed(2)}s +${w.dur.toFixed(2)}s gain ${gain.toFixed(1)} dB (lvl ${lvl.toFixed(1)} -> ${target})`)
    if (stage) {
      render(w.file, join(stage, rel), { start: w.start, dur: w.dur, gainDb: gain, fadeIn: s.fadeIn ?? 0.002, fadeOut: Math.min(s.fadeOut ?? 0.05, w.dur * 0.4), hp: s.hp ?? 30, lp: s.lp ?? 0, rate, ch: s.ch ?? 1, extra: s.extra ?? '' })
    }
    files.push(rel)
  }
  const dur = Math.max(...picked.map((w) => w.dur / (w.s.rate ?? spec.rate ?? 1)))
  const sources = [...new Set(picked.map((w) => w.take.id))]
  return { entry: { files, duration: Math.round(dur * 1000) / 1000, source: sources.map((s) => s.split(':')[0]).filter((v, i, a) => a.indexOf(v) === i).join('+'), from: sources }, report }
}

function buildBed(cue, spec, { stage, bundledOnly }) {
  const take = takes(spec.take)[0]
  if (bundledOnly && take.pack !== 'nox') return null
  const file = pathOf(take.id)
  const len = spec.len ?? 12
  const cf = spec.cf ?? 1
  const start = spec.start ?? Math.min(2, Math.max(0, take.dur - len - cf - 0.2))
  if (take.dur - start < (len + cf) * (spec.rate ?? 1)) throw new Error(`${cue}: ${take.name} has ${(take.dur - start).toFixed(1)}s after ${start}s, needs ${((len + cf) * (spec.rate ?? 1)).toFixed(1)}s`)
  const rate = spec.rate ?? 1
  const x = decode(file, { start, dur: (len + cf) * rate })
  const lvl = bedLevel(x)
  const target = targetLevel(cue, spec, 'bed')
  let gain = target - lvl
  const pk = db(peakOf(x))
  if (pk + gain > -1.5) gain = -1.5 - pk
  const rel = `beds/${cue}.mp3`
  const report = [`${rel} <- ${take.name.slice(0, 70)} @${start.toFixed(1)}s ${len}s loop gain ${gain.toFixed(1)} dB (lvl ${lvl.toFixed(1)} -> ${target})`]
  if (stage) renderLoop(file, join(stage, rel), { start, len, cf, gainDb: gain, hp: spec.hp ?? 0, lp: spec.lp ?? 0, rate, ch: spec.ch ?? 2 })
  return { entry: { file: rel, duration: len, loop: true, source: take.id.split(':')[0], from: [take.id] }, report }
}

function scan(pat) {
  for (const take of takes(new RegExp(pat, 'i'))) {
    const x = decode(pathOf(take.id))
    const hits = findHits(x).sort((a, b) => a.start - b.start)
    console.log(`\n${take.id}  (${take.dur}s, ${hits.length} hits, level ${hitLevel(x).toFixed(1)}, rms ${bedLevel(x).toFixed(1)})`)
    for (const h of hits.slice(0, 60)) console.log(`  ${h.start.toFixed(3).padStart(8)}s  ${h.dur.toFixed(2)}s  peak ${h.peak}  clean ${h.clean}  ${h.hz} Hz`)
  }
}

function publish(stage, kind, cue, entry, manifest, overlay, bundledOnly) {
  const local = entry.from.some((id) => !id.startsWith('nox:'))
  const bank = local ? overlay : manifest
  const root = local ? localDir : bundledDir
  const files = kind === 'sfx' ? entry.files : [entry.file]
  const installed = files.map((rel) => {
    const source = join(stage, rel)
    const hash = local ? createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16) : null
    const name = local ? `recorded/${rel.slice(0, -4)}-${hash}.mp3` : rel
    mkdirSync(dirname(join(root, name)), { recursive: true })
    copyFileSync(source, join(root, name))
    return name
  })
  bank[kind][cue] = kind === 'sfx' ? { ...entry, files: installed } : { ...entry, file: installed[0] }
  if (!local && !bundledOnly) delete overlay[kind][cue]
}

function writeManifest(root, manifest) {
  const tmp = join(root, `manifest.${process.pid}.tmp`)
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n')
  renameSync(tmp, join(root, 'manifest.json'))
}

function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--scan' && args[1]) return scan(args[1])
  const bundledOnly = args.includes('--bundled')
  const dry = args.includes('--dry')
  const only = args.filter((a) => !a.startsWith('--'))
  const names = [...Object.keys(SFX), ...Object.keys(BEDS).map((cue) => `bed:${cue}`)]
  const unknown = args.filter((a) => a.startsWith('--') ? a !== '--dry' && a !== '--bundled' : !names.includes(a))
  if (unknown.length) throw new Error(`unknown arguments: ${unknown.join(', ')}`)
  const manifest = JSON.parse(readFileSync(join(bundledDir, 'manifest.json'), 'utf8'))
  const overlay = readRecordingManifest(localDir, 'manifest.json')
  let stage = null
  if (!dry) {
    mkdirSync(localDir, { recursive: true })
    stage = mkdtempSync(join(localDir, 'build-'))
    mkdirSync(join(stage, 'beds'))
    mkdirSync(join(stage, 'sfx'))
  }
  let built = 0, unchanged = 0
  const failed = []
  try {
    for (const key of only.length ? only : names) {
      const isBed = key.startsWith('bed:')
      const cue = isBed ? key.slice(4) : key
      try {
        const opts = { stage, bundledOnly }
        const result = isBed ? buildBed(cue, BEDS[cue], opts) : buildSfx(cue, SFX[cue], opts)
        if (!result) { unchanged++; continue }
        if (stage) publish(stage, isBed ? 'beds' : 'sfx', cue, result.entry, manifest, overlay, bundledOnly)
        console.log(`${key}:\n  ${result.report.join('\n  ')}`)
        built++
      } catch (error) {
        failed.push(`${key}: ${error.message}`)
      }
    }
    if (stage && built) {
      manifest.generatedAt = new Date().toISOString()
      writeManifest(bundledDir, manifest)
      if (!bundledOnly) writeManifest(localDir, overlay)
    }
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true })
  }
  for (const f of failed) console.error(`FAILED ${f}`)
  console.log(`${dry ? 'would build' : 'built'} ${built} cues and beds, ${unchanged} without a Nox recipe, ${failed.length} failed`)
  if (failed.length) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

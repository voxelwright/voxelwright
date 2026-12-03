#!/usr/bin/env node
// Reads back every clip build.mjs made (#648) and fails on what a listener would notice without listening:
// a clip that is silent or nearly so, one that starts late (a one-shot must speak within 30 ms of its trigger),
// one that clips, a bed whose loop seam jumps, and a manifest entry whose
// file is missing. Prints one line per problem and a summary.
//
//   node engine/sound/packs/verify.mjs
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { decode, envelope, hitLevel, bedLevel, peakOf, db } from './audio.mjs'
import { SFX, BEDS } from './map.mjs'
import { NEW_SFX_CUES, NEW_BED_CUES } from './cues.mjs'

import { bundledDir, pathForClip, withRecordings } from './overlay.mjs'
const bundledOnly = process.argv.includes('--bundled')
const bank = JSON.parse(readFileSync(join(bundledDir, 'manifest.json'), 'utf8'))
const manifest = bundledOnly ? bank : withRecordings(bank)
const problems = []
for (const entry of [...Object.values(bank.sfx), ...Object.values(bank.beds)]) {
  if (entry.from?.some((id) => !id.startsWith('nox:'))) problems.push('bundled bank contains a non-Nox recording')
}
let clips = 0, cues = 0, beds = 0

for (const cue of [...NEW_SFX_CUES]) if (!SFX[cue]) problems.push(`${cue}: new cue has no recipe in map.mjs`)
for (const cue of [...NEW_BED_CUES]) if (!BEDS[cue]) problems.push(`bed:${cue}: new bed has no recipe in map.mjs`)
if (!bundledOnly) {
  for (const kind of ['sfx', 'beds']) for (const [cue, entry] of Object.entries(manifest[kind])) {
    if (!entry.from?.length || !entry.from.every(id => /^(nox|sonniss):/.test(id))) {
      problems.push(`${kind}/${cue}: active cue has no source take from the packs`)
    }
  }
}

for (const cue of Object.keys(SFX)) {
  const e = manifest.sfx[cue]
  if (!e || !/nox|sonniss/.test(e.source ?? '')) { if (!bundledOnly) problems.push(`${cue}: not built from the packs (run build.mjs ${cue})`); continue }
  cues++
  for (const f of e.files) {
    const p = pathForClip(f)
    if (!existsSync(p)) { problems.push(`${f}: missing`); continue }
    const x = decode(p, { sr: 44100 })
    clips++
    const env = envelope(x, 44100, 1)
    let top = 0
    for (const v of env) top = Math.max(top, v)
    let onset = 0
    while (onset < env.length && db(env[onset]) < db(top) - 30) onset++
    const lvl = hitLevel(x, 44100), pk = db(peakOf(x))
    if (lvl < -40) problems.push(`${f}: nearly silent (${lvl.toFixed(1)} dBFS)`)
    // MP3 adds ~25 ms of encoder delay ahead of the first sample in ffmpeg's decode; browsers drop it by the LAME
    // header. The interface and swells (pass-bys, thunder, bells) fade in on purpose.
    const fades = /pass_|thunder|bells|firework|teleport|hum|cleave_draw|static|whoosh|swim|ui_/.test(cue)
    if (!fades && onset > 30) problems.push(`${f}: starts ${onset} ms late`)
    if (pk > -0.3) problems.push(`${f}: peak ${pk.toFixed(2)} dBFS`)
  }
}

for (const cue of Object.keys(BEDS)) {
  const e = manifest.beds[cue]
  if (!e || !/nox|sonniss/.test(e.source ?? '')) { if (!bundledOnly) problems.push(`bed:${cue}: not built from the packs`); continue }
  beds++
  const p = pathForClip(e.file)
  if (!existsSync(p)) { problems.push(`${e.file}: missing`); continue }
  const x = decode(p, { sr: 44100 })
  clips++
  const lvl = bedLevel(x), pk = db(peakOf(x))
  if (pk > -0.3) problems.push(`${e.file}: peak ${pk.toFixed(2)} dBFS`)
  if (lvl < -45) problems.push(`${e.file}: nearly silent (${lvl.toFixed(1)} dBFS)`)
  // The seam: the RMS of the last and first 100 ms should match within 12 dB (sparse beds, a bird call, vary that much on their own) (MP3 padding aside).
  const n = 4410, pad = 1200
  const tail = x.subarray(x.length - n - pad, x.length - pad), head = x.subarray(pad, pad + n)
  const jump = Math.abs(db(Math.sqrt(tail.reduce((s, v) => s + v * v, 0) / n)) - db(Math.sqrt(head.reduce((s, v) => s + v * v, 0) / n)))
  if (jump > 12) problems.push(`${e.file}: loop seam jumps ${jump.toFixed(1)} dB`)
}

for (const p of problems) console.log(`  ${p}`)
console.log(`${problems.length ? 'FAIL' : 'ok'}: ${clips} clips read, ${cues} cues and ${beds} beds from the packs, ${problems.length} problems`)
process.exitCode = problems.length ? 1 : 0

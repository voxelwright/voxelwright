#!/usr/bin/env node
// Spectrogram sheets of the clips build.mjs made (#648), one PNG per group, every clip of a cue back to back with a
// short gap, so someone (or a model) can look at the cuts: clean onsets, tails that die, nothing clipped or empty.
//
//   node engine/sound/packs/sheet.mjs <out-dir>
import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { decode } from './audio.mjs'
import { spectrogram } from '../../test/ears.mjs'
import { SFX, BEDS } from './map.mjs'

import { bundledDir, pathForClip, withRecordings } from './overlay.mjs'
const out = process.argv[2] || 'sheets'
mkdirSync(out, { recursive: true })
const manifest = withRecordings(JSON.parse(readFileSync(join(bundledDir, 'manifest.json'), 'utf8')))
const SR = 44100
const groups = {
  hits: (c) => c.startsWith('hit_'),
  breaks: (c) => c.startsWith('break_'),
  world: (c) => /^world_(crack|boom|shot|place|catch|cut|cleave|rewind)/.test(c),
  steps: (c) => /^world_(step|jump|land|voice)/.test(c),
  vehicles: (c) => /^world_(car|ev|waymo|scooter|body|pass)|^radio_/.test(c),
  combat: (c) => c.startsWith('combat_'),
  ui: (c) => /^(delivery|stunt|ui)_/.test(c),
  life: (c) => /^world_(splash|swim|thunder|pickup|toss|put|door|teleport|chute|firework|bells|npc)/.test(c),
}
for (const [name, want] of Object.entries(groups)) {
  const parts = []
  for (const cue of Object.keys(SFX).filter(want)) {
    for (const f of manifest.sfx[cue]?.files ?? []) parts.push(decode(pathForClip(f), { sr: SR }).subarray(0, SR * 3))
    parts.push(new Float32Array(SR * 0.25))
  }
  const len = parts.reduce((n, p) => n + p.length + SR * 0.05, 0)
  const x = new Float32Array(len)
  let at = 0
  for (const p of parts) { x.set(p, at); at += p.length + SR * 0.05 }
  spectrogram(join(out, `${name}.png`), x, SR, { width: 1800, height: 420 })
  console.log(`${name}.png: ${(len / SR).toFixed(1)} s`)
}
const beds = []
for (const cue of Object.keys(BEDS)) { beds.push(decode(pathForClip(manifest.beds[cue].file), { sr: SR }).subarray(0, SR * 3)); beds.push(new Float32Array(SR * 0.2)) }
const bx = new Float32Array(beds.reduce((n, p) => n + p.length, 0))
let k = 0
for (const p of beds) { bx.set(p, k); k += p.length }
spectrogram(join(out, 'beds.png'), bx, SR, { width: 1800, height: 420 })
console.log(`beds.png: ${Object.keys(BEDS).join(', ')}`)

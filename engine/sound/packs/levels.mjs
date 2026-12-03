#!/usr/bin/env node
// Measures the level of every clip in the game's current sound pack (engine/page/sound/ai) into levels.json, so the
// recorded sounds that replace them come in at the loudness the mix was tuned for (#648). Run once before the
// first replacement; build.mjs reads levels.json and never overwrites it.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, hitLevel, bedLevel } from './audio.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = join(HERE, '..', '..', 'page', 'sound', 'ai')
const out = join(HERE, 'levels.json')
if (existsSync(out) && !process.argv.includes('--force')) { console.log('levels.json exists; pass --force to measure again'); process.exit(0) }
const m = JSON.parse(readFileSync(join(PACK, 'manifest.json'), 'utf8'))
const levels = { note: 'Levels of the generated pack the recorded sounds replace: sfx = loudest 50 ms RMS dBFS (mean of variations), beds = whole-loop RMS dBFS.', sfx: {}, beds: {} }
for (const [cue, e] of Object.entries(m.sfx)) {
  const v = e.files.map((f) => hitLevel(decode(join(PACK, f))))
  levels.sfx[cue] = Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10
}
for (const [cue, e] of Object.entries(m.beds)) levels.beds[cue] = Math.round(bedLevel(decode(join(PACK, e.file))) * 10) / 10
writeFileSync(out, JSON.stringify(levels, null, 2) + '\n')
console.log(`measured ${Object.keys(levels.sfx).length} sfx and ${Object.keys(levels.beds).length} beds`)

// A separate process keeps decoding and encoding out of the workbench HTTP event loop.
import { readFileSync } from 'node:fs'
import { bedLevel, decode, hitLevel, render, renderLoop, SR } from '../packs/audio.mjs'

const [src, dst, kind, cue, startArg, durationArg] = process.argv.slice(2)
const start = Number(startArg)
const dur = Number(durationArg)
const levels = JSON.parse(readFileSync(new URL('../packs/levels.json', import.meta.url)))
const level = (kind === 'beds' ? bedLevel : hitLevel)(decode(src, { start, dur }))
if (level < -75) throw new Error('This cut is silent. Choose a different start or length.')
const target = levels[kind][cue] ?? (kind === 'beds' ? -24 : -17)
const gainDb = Math.max(-30, Math.min(24, target - level))
if (kind === 'beds') {
  const cf = Math.min(0.5, dur * 0.12)
  renderLoop(src, dst, { start, len: dur - cf, cf, gainDb })
} else {
  render(src, dst, { start, dur, gainDb, fadeOut: Math.min(0.03, dur * 0.1) })
}

console.log(decode(dst).length / SR)

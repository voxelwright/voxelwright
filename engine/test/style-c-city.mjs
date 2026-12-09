// Style C city values on a skyline-day frame (#1101): roofs must not read as snow, downtown towers must not read as
// near-black. Reads a style-c-anchors capture from disk; needs no browser.
//
//   node engine/test/style-c-city.mjs --png <skyline-day.png> [--png <another.png> ...] [--expect-fail]
//
// roofClipShare: share of the lower half of the frame (the low-rise roofs seen from above) that is near-clipped and
// colourless (every channel >= 215, spread <= 20). towerLuma: median luma of the non-sky pixels in the downtown band
// (x 31-83 %, y 14-38 % of the skyline-day camera). Bounds: see BOUNDS. The tower floor is a first reading (plates draw
// the far towers in light, readable values); HANDOFF.md says how to re-read both bounds from the day plates.
import { readFileSync } from 'node:fs'
import { decodePng } from './sf-towers.mjs'

export const BOUNDS = Object.freeze({ roofClipShareMax: 0.15, towerLumaMin: 80 })

const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

export function measureCity(pngBuf) {
  const { w, h, data } = decodePng(pngBuf)
  const ch = data.length / (w * h)
  let clip = 0, low = 0
  for (let y = Math.floor(h * 0.5); y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
    const lo = Math.min(r, g, b), hi = Math.max(r, g, b)
    low++
    if (lo >= 215 && hi - lo <= 20) clip++
  }
  const towers = []
  for (let y = Math.floor(h * 0.14); y < Math.floor(h * 0.38); y++) for (let x = Math.floor(w * 0.31); x < Math.floor(w * 0.83); x++) {
    const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
    const lo = Math.min(r, g, b), hi = Math.max(r, g, b)
    const sky = b > r + 30 && b > 150
    const cloud = lo >= 200 && hi - lo <= 30
    if (!sky && !cloud) towers.push(luma(r, g, b))
  }
  towers.sort((a, b) => a - b)
  return { roofClipShare: clip / low, towerLuma: towers.length ? towers[towers.length >> 1] : NaN, towerPixels: towers.length }
}

export function judgeCity(m) {
  const fails = []
  if (!(m.roofClipShare <= BOUNDS.roofClipShareMax)) fails.push(`roofs read as snow: ${(m.roofClipShare * 100).toFixed(1)}% of the lower frame near-clipped (max ${BOUNDS.roofClipShareMax * 100}%)`)
  if (!(m.towerLuma >= BOUNDS.towerLumaMin)) fails.push(`towers read as near-black: tower band median luma ${m.towerLuma.toFixed(0)} (min ${BOUNDS.towerLumaMin})`)
  return fails
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pngs = process.argv.flatMap((a, i) => (a === '--png' ? [process.argv[i + 1]] : []))
  if (!pngs.length) { console.error('usage: node engine/test/style-c-city.mjs --png <skyline-day.png> [...]'); process.exit(2) }
  let bad = 0
  for (const f of pngs) {
    const m = measureCity(readFileSync(f))
    const fails = judgeCity(m)
    bad += fails.length ? 1 : 0
    console.log(`${f}: roofClipShare=${(m.roofClipShare * 100).toFixed(1)}% towerLuma=${m.towerLuma.toFixed(0)} (${m.towerPixels} px) ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  process.exit(bad ? 1 : 0)
}

// Style C city values on a skyline-day frame (#1101): roofs must not read as snow, downtown towers must not read as
// near-black. Reads a style-c-anchors capture from disk; needs no browser.
//
//   node engine/test/style-c-city.mjs --png <skyline-day.png> [--png <another.png> ...]
//
// roofPaleShare and roofClipShare: shares of the lower half of the frame (the low-rise roofs seen from above) that are
// colourless (channel spread <= 20) and pale (every channel >= 165) or near-clipped (>= 215). towerLuma: median luma of
// the non-sky, non-cloud pixels in the downtown band (x 31-83 %, y 14-38 % of the skyline-day camera).
//
// Bounds are read off the day plates (#1101):
//   - lower half of C-00, W-01, DR-01, DR-02, C-03: pale 0.7 to 4.8 %, near-clipped 0.1 to 1.5 %. The bounds, 15 % and
//     10 %, are looser than the plates because this camera looks down on white walls and sidewalks the plates barely show.
//   - distant walls in C-00 and W-01 (six boxes each): median luma 89 to 143, most 118 to 141. Floor 100.
import { readFileSync } from 'node:fs'
import { decodePng } from './sf-towers.mjs'

export const BOUNDS = Object.freeze({ roofPaleShareMax: 0.15, roofClipShareMax: 0.10, towerLumaMin: 100 })

const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

export function measureCity(pngBuf) {
  const { w, h, data } = decodePng(pngBuf)
  const ch = data.length / (w * h)
  let pale = 0, clip = 0, low = 0
  for (let y = Math.floor(h * 0.5); y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
    const lo = Math.min(r, g, b), hi = Math.max(r, g, b)
    low++
    if (hi - lo > 20) continue
    if (lo >= 165) pale++
    if (lo >= 215) clip++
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
  return { roofPaleShare: pale / low, roofClipShare: clip / low, towerLuma: towers.length ? towers[towers.length >> 1] : NaN, towerPixels: towers.length }
}

export function judgeCity(m) {
  const fails = []
  if (!(m.roofPaleShare <= BOUNDS.roofPaleShareMax)) fails.push(`roofs read as pale concrete: ${(m.roofPaleShare * 100).toFixed(1)}% of the lower frame pale and colourless (max ${BOUNDS.roofPaleShareMax * 100}%)`)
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
    console.log(`${f}: roofPaleShare=${(m.roofPaleShare * 100).toFixed(1)}% roofClipShare=${(m.roofClipShare * 100).toFixed(1)}% towerLuma=${m.towerLuma.toFixed(0)} (${m.towerPixels} px) ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  process.exit(bad ? 1 : 0)
}

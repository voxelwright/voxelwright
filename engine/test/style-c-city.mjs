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
//
// roofWarmShare and roofWarmthSpread: fifteen boxes on fifteen buildings' flat roofs (3384x1289 frame of this camera);
// each box's median colour; the share of boxes that are warm (red over blue by 20 or more) and the standard deviation of
// red minus blue across the boxes. Roofs all one grey score 0 and about 3. Sand, tan and terracotta roofs and copings
// are common in C-00 and DR-02 (about two in five); floor one box in five, spread 12.
// rimWhiteShare: along the far parapet of the big foreground roof, the share of pixel columns with a near-white pixel
// (every channel >= 235) within 8 px of the edge line. The plates' copings are cream, never paper white; max 15 %.
// cornerPaleShare: in four boxes on near roof corners (picked in the game: every one a ROOFING cell), the share of
// pixels that are white to bluish white (every channel >= 195, blue not under red) or pale blue (blue >= 150 and 25
// over red). The plates' roofs keep one colour to their edge, and a cream lip is warmer than this counts; max 8 %.
// towerStreakShare: on the shaded face of the tallest dark tower, the share of pixels in a thin pale vertical line:
// brighter by 25 or more than the pixels 3 px to either side, there and 2 px above or below. A face a person can read
// window rows on has next to none; max 2 %.
import { readFileSync } from 'node:fs'
import { decodePng } from './sf-towers.mjs'

export const BOUNDS = Object.freeze({ roofPaleShareMax: 0.15, roofClipShareMax: 0.10, towerLumaMin: 100, roofWarmShareMin: 0.2, roofWarmthSpreadMin: 12, rimWhiteShareMax: 0.15, cornerPaleShareMax: 0.08, towerStreakShareMax: 0.02 })

// Centres in a 3384x1289 skyline-day frame, one flat roof each.
const ROOFS = [[1850, 1070], [2260, 1215], [1772, 904], [2185, 945], [2452, 784], [2752, 985], [2042, 914], [2822, 839], [150, 949], [500, 974], [1000, 865], [1290, 924], [1290, 1110], [1060, 1250], [330, 839]]
// The far parapet of the big foreground roof, as a line.
const RIM = [[1683, 978], [1715, 989], [1765, 1001], [1815, 1016], [1865, 1029], [1915, 1046], [1952, 1051], [1990, 1066], [2027, 1077], [2077, 1090]]

// Four roof corners, as boxes [x0, y0, x1, y1].
const CORNERS = [[60, 955, 112, 1000], [89, 1017, 152, 1042], [125, 1075, 195, 1125], [160, 1175, 220, 1210]]
// The shaded face of the tallest dark tower.
const TOWER_FACE = [1866, 215, 1940, 370]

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
  const sx = w / 3384, sy = h / 1289
  const warmth = ROOFS.map(([cx, cy]) => {
    const rgb = [[], [], []]
    for (let y = Math.round((cy - 8) * sy); y <= Math.round((cy + 8) * sy); y++) for (let x = Math.round((cx - 14) * sx); x <= Math.round((cx + 14) * sx); x++) {
      for (let c = 0; c < 3; c++) rgb[c].push(data[(y * w + x) * ch + c])
    }
    const [r, , b] = rgb.map((v) => v.sort((a, z) => a - z)[v.length >> 1])
    return r - b
  })
  const mean = warmth.reduce((a, v) => a + v, 0) / warmth.length
  let white = 0, columns = 0
  for (let i = 1; i < RIM.length; i++) {
    const [x0, y0] = RIM[i - 1], [x1, y1] = RIM[i]
    for (let x = Math.round(x0 * sx); x < Math.round(x1 * sx); x++) {
      const at = Math.round((y0 + (y1 - y0) * (x / sx - x0) / (x1 - x0)) * sy)
      columns++
      for (let y = at - Math.round(8 * sy); y <= at + Math.round(8 * sy); y++) {
        const o = (y * w + x) * ch
        if (Math.min(data[o], data[o + 1], data[o + 2]) >= 235) { white++; break }
      }
    }
  }
  let cornerPale = 0, corner = 0
  for (const [x0, y0, x1, y1] of CORNERS) for (let y = Math.round(y0 * sy); y < Math.round(y1 * sy); y++) for (let x = Math.round(x0 * sx); x < Math.round(x1 * sx); x++) {
    const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
    corner++
    if ((Math.min(r, g, b) >= 195 && b >= r - 5) || (b >= 150 && b - r >= 25)) cornerPale++
  }
  const lumaAt = (x, y) => { const o = (y * w + x) * ch; return luma(data[o], data[o + 1], data[o + 2]) }
  const thin = (x, y) => { const l = lumaAt(x, y); return l - lumaAt(x - 3, y) >= 25 && l - lumaAt(x + 3, y) >= 25 }
  let streak = 0, face = 0
  for (let y = Math.round(TOWER_FACE[1] * sy); y < Math.round(TOWER_FACE[3] * sy); y++) for (let x = Math.round(TOWER_FACE[0] * sx); x < Math.round(TOWER_FACE[2] * sx); x++) {
    face++
    if (thin(x, y) && (thin(x, y - 2) || thin(x, y + 2))) streak++
  }
  return {
    cornerPaleShare: cornerPale / corner,
    towerStreakShare: streak / face,
    roofPaleShare: pale / low, roofClipShare: clip / low, towerLuma: towers.length ? towers[towers.length >> 1] : NaN, towerPixels: towers.length,
    roofWarmShare: warmth.filter((v) => v >= 20).length / warmth.length,
    roofWarmthSpread: Math.sqrt(warmth.reduce((a, v) => a + (v - mean) ** 2, 0) / warmth.length),
    rimWhiteShare: white / columns,
  }
}

export function judgeCity(m) {
  const fails = []
  if (!(m.roofPaleShare <= BOUNDS.roofPaleShareMax)) fails.push(`roofs read as pale concrete: ${(m.roofPaleShare * 100).toFixed(1)}% of the lower frame pale and colourless (max ${BOUNDS.roofPaleShareMax * 100}%)`)
  if (!(m.roofClipShare <= BOUNDS.roofClipShareMax)) fails.push(`roofs read as snow: ${(m.roofClipShare * 100).toFixed(1)}% of the lower frame near-clipped (max ${BOUNDS.roofClipShareMax * 100}%)`)
  if (!(m.towerLuma >= BOUNDS.towerLumaMin)) fails.push(`towers read as near-black: tower band median luma ${m.towerLuma.toFixed(0)} (min ${BOUNDS.towerLumaMin})`)
  if (!(m.roofWarmShare >= BOUNDS.roofWarmShareMin && m.roofWarmthSpread >= BOUNDS.roofWarmthSpreadMin)) fails.push(`roofs are one grey: ${(m.roofWarmShare * 100).toFixed(0)}% of sampled roofs warm (min ${BOUNDS.roofWarmShareMin * 100}%), red-blue spread ${m.roofWarmthSpread.toFixed(1)} (min ${BOUNDS.roofWarmthSpreadMin})`)
  if (!(m.rimWhiteShare <= BOUNDS.rimWhiteShareMax)) fails.push(`white rim round the roof: ${(m.rimWhiteShare * 100).toFixed(0)}% of the parapet line near-white (max ${BOUNDS.rimWhiteShareMax * 100}%)`)
  if (!(m.cornerPaleShare <= BOUNDS.cornerPaleShareMax)) fails.push(`pale patches on roof corners: ${(m.cornerPaleShare * 100).toFixed(1)}% of the corner boxes white or pale blue (max ${BOUNDS.cornerPaleShareMax * 100}%)`)
  if (!(m.towerStreakShare <= BOUNDS.towerStreakShareMax)) fails.push(`pale streaks down the tower face: ${(m.towerStreakShare * 100).toFixed(1)}% of it in thin pale lines (max ${BOUNDS.towerStreakShareMax * 100}%)`)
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
    console.log(`${f}: roofPaleShare=${(m.roofPaleShare * 100).toFixed(1)}% roofClipShare=${(m.roofClipShare * 100).toFixed(1)}% towerLuma=${m.towerLuma.toFixed(0)} (${m.towerPixels} px) roofWarmShare=${(m.roofWarmShare * 100).toFixed(0)}% roofWarmthSpread=${m.roofWarmthSpread.toFixed(1)} rimWhiteShare=${(m.rimWhiteShare * 100).toFixed(0)}% cornerPaleShare=${(m.cornerPaleShare * 100).toFixed(1)}% towerStreakShare=${(m.towerStreakShare * 100).toFixed(2)}% ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  process.exit(bad ? 1 : 0)
}

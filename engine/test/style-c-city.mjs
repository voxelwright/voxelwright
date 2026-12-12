// Style C city values on a skyline-day frame (#1101): roofs must not read as snow, downtown towers must not read as
// near-black or as blank slabs. Reads a style-c-anchors capture from disk; needs no browser.
//
//   node engine/test/style-c-city.mjs                                      (the shader checks, no frame and no GPU)
//   node engine/test/style-c-city.mjs --png <skyline-day.png> [--png <another.png> ...]
//
// With no frame it checks the far model's shader as the page builds it, once with the style off and once under
// ?style=c: off, it holds none of Style C's far-tower code; on, a far tower's storeys keep their rows where its bays are
// finer than a pixel (the skyline-day tower: bays 0.75 of a pixel across, storeys 4.8 pixels tall), a sliver and a
// blank strip take the same rows, and a dark tower's glass is a step darker than its wall.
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
// towerBandContrast: on the same face, in strips 24 px wide, the luma of each pixel row averaged across the strip (so
// vertical streaks cancel), less its average over the 4 rows either side; the RMS of that, median over the strips. It
// is how strongly the storeys read as bands. The distant towers of day plate watermarked_img_13973737451996373173.jpg
// (the C-02/DR-03 anchors' second plate, scaled so a storey is about 5 px as on this tower) give 4.5 to 8.2; the blank
// slab of #1157 gave 0.9, and the face before it (streaks, no floors) 2.2. Min 3. Strips narrower than 24 px let the
// ends of pale streaks pass as bands (the face before #1157 scored 5.1 at 6 px); 24 px also reads a little under a
// face's own rows where they slant (the neighbouring tower: 6.0 against 10.5 a column), so a face that reads well may
// score only 4 or so.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { decodePng } from './sf-towers.mjs'

export const BOUNDS = Object.freeze({ roofPaleShareMax: 0.15, roofClipShareMax: 0.10, towerLumaMin: 100, roofWarmShareMin: 0.2, roofWarmthSpreadMin: 12, rimWhiteShareMax: 0.15, cornerPaleShareMax: 0.08, towerStreakShareMax: 0.02, towerBandContrastMin: 3 })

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
  const bands = []
  const [fx0, fy0, fx1, fy1] = [TOWER_FACE[0] * sx, TOWER_FACE[1] * sy, TOWER_FACE[2] * sx, TOWER_FACE[3] * sy].map(Math.round)
  const strip = Math.max(1, Math.round(24 * sx))
  for (let x0 = fx0; x0 + strip <= fx1; x0 += strip) {
    const rows = []
    for (let y = fy0; y < fy1; y++) { let sum = 0; for (let x = x0; x < x0 + strip; x++) sum += lumaAt(x, y); rows.push(sum / strip) }
    let e = 0, n = 0
    for (let i = 4; i < rows.length - 4; i++) { let m = 0; for (let d = -4; d <= 4; d++) m += rows[i + d]; e += (rows[i] - m / 9) ** 2; n++ }
    bands.push(Math.sqrt(e / n))
  }
  bands.sort((a, b) => a - b)
  return {
    towerBandContrast: bands[bands.length >> 1],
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
  if (!(m.towerBandContrast >= BOUNDS.towerBandContrastMin)) fails.push(`the tower face is a blank slab: its storeys' bands ${m.towerBandContrast.toFixed(2)} (min ${BOUNDS.towerBandContrastMin})`)
  if (!(m.towerStreakShare <= BOUNDS.towerStreakShareMax)) fails.push(`pale streaks down the tower face: ${(m.towerStreakShare * 100).toFixed(1)}% of it in thin pale lines (max ${BOUNDS.towerStreakShareMax * 100}%)`)
  return fails
}

/** The far model's shader as the page builds it with the style off or under ?style=c (STYLE_C is read at import, so
 * each is built in a process of its own). */
export function farShader(styleC) {
  const far = new URL('../page/far.ts', import.meta.url).href
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e',
    `globalThis.location = { search: ${JSON.stringify(styleC ? '?style=c' : '?style=default')} }; process.stdout.write((await import(${JSON.stringify(far)})).FAR_WGSL)`], { encoding: 'utf8', maxBuffer: 1 << 24 })
  if (r.status !== 0) throw new Error(`building the far shader failed: ${r.stderr}`)
  return r.stdout
}

/** A scalar WGSL function of the shader (f32 in, f32 out, plain arithmetic) as a JavaScript one, so the test runs the
 * shader's own text rather than a copy of it. */
export function scalarFn(wgsl, name, helpers) {
  const m = wgsl.match(new RegExp(`fn ${name}\\(([^)]*)\\) -> f32 \\{([^}]*)\\}`))
  if (!m) throw new Error(`no scalar fn ${name} in the shader`)
  const body = m[2].replace(/\/\/[^\n]*/g, '')
  if (!/^[\w\s.,()+\-*/;]*$/.test(body)) throw new Error(`fn ${name} is not plain arithmetic: ${body}`)
  const params = m[1].split(',').map((p) => p.split(':')[0].trim())
  return new Function(...Object.keys(helpers), `return function ${name}(${params.join(', ')}) {${body}}`)(...Object.values(helpers))
}

/** The fails of the shader checks, with the measures they read. */
export function judgeShader(off, on) {
  const fails = [], seen = {}
  const styleOnly = ['farPane', 'farRows', 'farWay', 'farSliver', 'farBlankGlass', 'farWall']
  for (const name of styleOnly) if (new RegExp(`\\b${name}\\b`).test(off)) fails.push(`style off: the far shader holds Style C's ${name}`)
  const outOff = off.slice(off.indexOf('struct Out {'), off.indexOf('}', off.indexOf('struct Out {')))
  if (/@location\(9\)|\bspan\b/.test(outOff)) fails.push("style off: the far faces' Out carries a Style C varying (span, @location(9))")
  // The storeys' rows on the skyline-day tower: style 4 ("tower": storey 4 m, bay 1.5 m, glass 0.7 wide and 0.55 tall),
  // 1060 m off at 0.84 m a pixel, its face 42 degrees from the look (decoded from far/0 103_133 to 104_133).
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x)), fract = (x) => x - Math.floor(x)
  const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t) }
  const mix = (a, b, t) => a + (b - a) * t
  let within, farRows, farPane
  try {
    within = scalarFn(on, 'within', { clamp })
    farRows = scalarFn(on, 'farRows', { mix, within, fract, smoothstep })
    farPane = scalarFn(on, 'farPane', { mix, within, fract, smoothstep, farRows })
  } catch (e) {
    fails.push(`Style C: the far shader has no per-axis window filter (${e.message})`)
    return { fails, seen }
  }
  const [wide, tall, ax, ay] = [0.7, 0.55, 0.84 / 0.743 / 1.5, 0.84 / 4]
  const rows = (pane) => {
    const r = []
    for (let py = 0; py < 40; py++) { let s = 0; for (let px = 0; px < 64; px++) s += pane(px * ax + 0.13, py * ay); r.push(s / 64) }
    return { mean: r.reduce((a, v) => a + v, 0) / r.length, range: Math.max(...r) - Math.min(...r) }
  }
  const before = rows((fx, fy) => mix(within(fract(fx), 0.5 - wide / 2, 0.5 + wide / 2, ax) * within(fract(fy), 0.26, 0.26 + tall, ay), wide * tall, smoothstep(0.3, 0.8, Math.max(ax, ay))))
  const now = rows((fx, fy) => farPane(fx, fy, ax, ay, wide, tall))
  Object.assign(seen, { rowsBefore: before.range, rowsNow: now.range, paneMean: now.mean })
  if (!(before.range < 0.05)) fails.push(`the one-blur pane was expected to wipe the tower's rows (range ${before.range.toFixed(3)}): this check no longer models the fault`)
  if (!(now.range >= 0.5)) fails.push(`Style C: the tower's storeys lose their rows (glass range down a face ${now.range.toFixed(3)}, min 0.5)`)
  if (!(Math.abs(now.mean - wide * tall) <= 0.02)) fails.push(`Style C: the tower's glass share changed (${now.mean.toFixed(3)}, was ${(wide * tall).toFixed(3)})`)
  const shade = on.slice(on.indexOf('fn shadeFar('), on.indexOf('fn neonFar('))
  if (!/pane = mix\(mix\(pane, st\.size\.z \* st\.size\.w, blur\), farPane\(fx, fy, ax, ay, st\.size\.z, st\.size\.w\), farDay\(\)\)/.test(shade)) fails.push('Style C: shadeFar does not take its panes by day from farPane')
  if (!/pane = mix\(pane, farRows\(fy, ay, st\.size\.w\) \* st\.size\.z, k\)/.test(shade)) fails.push("Style C: a sliver's panes are not the storeys' rows (farRows)")
  if (!/return farRows\(fy, ay, [\d.]+\) \*/.test(on.slice(on.indexOf('fn farBlankGlass('), on.indexOf('fn farRows(')))) fails.push("Style C: a blank strip's glass is not in the storeys' rows")
  // A dark tower's wall and glass by day (the skyline-day tower: wall #2f3532, glass 44 54 68), with the floor and the
  // glass's step as the shader has them: the bands must differ by a tenth or more on the screen.
  const floor = Number(on.match(/sqrt\(y \* y \+ ([\d.]+) \* \1\)/)?.[1]), step = Number(on.match(/min\(1\.0, ([\d.]+) \* dot\(face,/)?.[1])
  const lin = (c) => (c / 255) ** 2.2, lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b
  const wall = [0x2f, 0x35, 0x32].map(lin), y = lum(...wall)
  const face = lum(...wall.map((c) => (c + 0.01) * Math.sqrt(y * y + floor * floor) / (y + 0.01)))
  const glass0 = lum(...[44, 54, 68].map(lin).map((c, i) => Math.max(c, [0.15, 0.18, 0.22][i])))
  const glass = glass0 * Math.min(1, step * face / glass0)
  Object.assign(seen, { wallFloor: floor, glassStep: step, bandRatio: (glass / face) ** (1 / 2.2) })
  if (!(seen.bandRatio <= 0.9)) fails.push(`Style C: a dark tower's glass and wall differ by ${((1 - seen.bandRatio) * 100).toFixed(0)}% on the screen (min 10%)`)
  if (!(face >= 0.2)) fails.push(`Style C: a dark tower's wall went darker (${face.toFixed(3)}, was 0.2)`)
  return { fails, seen }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pngs = process.argv.flatMap((a, i) => (a === '--png' ? [process.argv[i + 1]] : []))
  if (!pngs.length) {
    const { fails, seen } = judgeShader(farShader(false), farShader(true))
    console.log(`far shader: rows down the skyline-day tower before ${seen.rowsBefore.toFixed(3)}, now ${seen.rowsNow.toFixed(3)} (glass share ${seen.paneMean.toFixed(3)}); wall floor ${seen.wallFloor}, glass step ${seen.glassStep}, glass/wall on screen ${seen.bandRatio.toFixed(3)} ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
    process.exit(fails.length ? 1 : 0)
  }
  let bad = 0
  for (const f of pngs) {
    const m = measureCity(readFileSync(f))
    const fails = judgeCity(m)
    bad += fails.length ? 1 : 0
    console.log(`${f}: roofPaleShare=${(m.roofPaleShare * 100).toFixed(1)}% roofClipShare=${(m.roofClipShare * 100).toFixed(1)}% towerLuma=${m.towerLuma.toFixed(0)} (${m.towerPixels} px) roofWarmShare=${(m.roofWarmShare * 100).toFixed(0)}% roofWarmthSpread=${m.roofWarmthSpread.toFixed(1)} rimWhiteShare=${(m.rimWhiteShare * 100).toFixed(0)}% cornerPaleShare=${(m.cornerPaleShare * 100).toFixed(1)}% towerStreakShare=${(m.towerStreakShare * 100).toFixed(2)}% towerBandContrast=${m.towerBandContrast.toFixed(2)} ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  process.exit(bad ? 1 : 0)
}

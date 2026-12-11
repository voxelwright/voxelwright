// Style C day sky gate (#1051, tracker #1039): a `?style=c` clear-noon frame must show a cobalt zenith over a light,
// off-white horizon band, as the artbook's day plates do. Bounds come from the plates, never from a render:
//
//   plate (sky-only crop, sRGB 0..255)   zenith mean        zenith R/B   horizon near-white share (R,G,B > 235)
//   W-01 hill street noon                8, 98, 240         0.03         0.0002
//   C-02 pier noon                       35, 131, 234       0.15         0.0019
//   DR-02 street race noon               56, 129, 229       0.24         0.0010
//
//   zenith R/B  <= 2 x the palest plate's (0.24 -> 0.48)  a pale, washed zenith (main: 0.55) fails
//   zenith B    >= 0.85 x the dimmest plate's (229 -> 195) a dark, muddy sky does not pass as cobalt
//   horizon haze share <= 0.10   near-white pixels in a smooth patch (7x7 luma span <= 8); cumulus does not count. Plates hold under 0.002; main's day horizon holds 0.50
//
// The frame is the hill-day-car anchor (engine/test/style-c-anchors.mjs) with its own sky patches, drawn with this
// checkout's page code over a built SF folder, in Chrome with WebGPU, at a small window (preset as the host picks).
//
//   node test/style-c-sky.mjs [--dist dist-sf] [--built | --code <engine folder>] [--png <frame.png> [--car | --grid | --golden | --fog | --night [--gi-off]] [--plate]] [--self-check] [--headed]
//
// `--png` judges a frame already on disk (a style-c-anchors capture) without a browser (`--car`: also the hill car's hood against main's paint); `--self-check` judges the plates'
// own numbers (must pass) and main's measured day sky (must fail) with no GPU.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { arg, CHROME, has, here, launchChrome, still, turn } from './kit.mjs'
import { ANCHORS, measureFrame } from './style-c-anchors.mjs'
import { decodePng } from './sf-towers.mjs'

/** Plate-derived bounds (see the header table). */
export const BOUNDS = Object.freeze({ zenithRedOverBlueMax: 0.48, zenithBlueMin: 195, horizonNearWhiteMax: 0.10 })

/** Judges measured sky patches; returns the failed checks (empty = pass). */
export function judgeDaySky({ skyZenithRgb, horizonNearWhiteShare, horizonHazeShare }) {
  // Haze is a smooth near-white wash; cumulus is near-white too but has form and edges, so it is not counted (#1051 defect 3).
  const haze = horizonHazeShare ?? horizonNearWhiteShare
  const [r, , b] = skyZenithRgb
  const fails = []
  const rb = b > 0 ? r / b : Infinity
  if (!(rb <= BOUNDS.zenithRedOverBlueMax)) fails.push(`zenith R/B ${rb.toFixed(3)} > ${BOUNDS.zenithRedOverBlueMax} (not cobalt: ${skyZenithRgb.join(',')})`)
  if (!(b >= BOUNDS.zenithBlueMin)) fails.push(`zenith blue ${b} < ${BOUNDS.zenithBlueMin} (sky too dark)`)
  if (!(haze <= BOUNDS.horizonNearWhiteMax)) fails.push(`horizon haze share ${haze} > ${BOUNDS.horizonNearWhiteMax} (white horizon)`)
  return fails
}

/**
 * Judges the hill car's hood patch: the car keeps its own paint under the cobalt sky (the clearcoat must not tint it).
 * Main's hood (Ultra, 3 repeats, ~/.cache/vw-style-c/shots/baseline-main/summary.json) is 175,100,142 with run spread under 0.2;
 * a repainted hood is a defect, so each channel may sit within `HOOD_TOLERANCE` of it. Style C before the reflection fix: 155,71,155.
 */
export const HOOD_MAIN = Object.freeze([175.1, 99.7, 142.2])
export const HOOD_TOLERANCE = 16
/** Blue gets a tighter bound: a lavender band across the hood is a blue excess (the sky's reflection added to red paint). p2a's hood held blue 155.6 (+13.4, a visible violet band, #1051 defect 4); main's glare rows already read 1.17 B/R. */
export const HOOD_BLUE_TOLERANCE = 8
export function judgeCarHood(carHoodRgb) {
  const fails = []
  carHoodRgb.forEach((v, i) => { const tol = i === 2 ? HOOD_BLUE_TOLERANCE : HOOD_TOLERANCE; if (!(Math.abs(v - HOOD_MAIN[i]) <= tol)) fails.push(`hood ${'RGB'[i]} ${v} is ${Math.abs(v - HOOD_MAIN[i]).toFixed(1)} from main's ${HOOD_MAIN[i]} (> ${tol}): the sky tints the car's paint`) })
  return fails
}

/**
 * Golden hour clear low sky (C-04, #1160). Clouds at golden hour are the warmest pixels in both the plate and the frame, so the
 * coolest quarter of the low sky (by R/B) is the clear sky between them, with no colour test that the defect could game.
 *
 *   region (fractions of the image)                          coolest-quarter R/B   blue-dominant share (B - R > 20)
 *   C-04 plate, low sky above the far skyline 0.62-0.98 x 0.15-0.38   1.32           0.000
 *   golden-hour anchor, low sky down the avenue 0.40-0.60 x 0.28-0.42 (about 10-17 degrees up)
 *     main 4eb02e8b5 (Ultra, GI on)                                 0.84           0.415
 *
 * The plate looks into the sun; the anchor looks south-east, away from it, where a clear evening sky is coolest. So the floor is
 * neutral (R/B 1.0, three quarters of the plate's 1.32) rather than the sunward value, and the blue share keeps the plate's
 * "no blue between the clouds" to within 5%.
 */
export const GOLDEN_CLEAR_RECT = Object.freeze([0.40, 0.28, 0.60, 0.42])
export const C04_CLEAR_RECT = Object.freeze([0.62, 0.15, 0.98, 0.38])
export const GOLDEN_CLEAR_RB_MIN = 1.0
export const GOLDEN_BLUE_SHARE_MAX = 0.05
const rectPixels = ({ w, h, data }, rects) => {
  const ch = data.length / (w * h), out = []
  for (const r of rects) for (let y = Math.floor(r[1] * h); y < r[3] * h; y++) for (let x = Math.floor(r[0] * w); x < r[2] * w; x++) { const i = (y * w + x) * ch; out.push([data[i], data[i + 1], data[i + 2]]) }
  return out
}
export function goldenClearSky(pngBuf, rect = GOLDEN_CLEAR_RECT) {
  const px = rectPixels(decodePng(pngBuf), [rect])
  if (!px.length) return { coolRedOverBlue: NaN, blueShare: 1, mean: 0, sampleCount: 0, lumaRange: 0 }
  const sorted = px.slice().sort((a, b) => a[0] / Math.max(1, a[2]) - b[0] / Math.max(1, b[2]))
  const cool = sorted.slice(0, Math.ceil(sorted.length / 4))
  const sum = (a, c) => a.reduce((t, p) => t + p[c], 0)
  let minL = 255, maxL = 0
  for (const [r, g, b] of px) { const l = 0.2126 * r + 0.7152 * g + 0.0722 * b; if (l < minL) minL = l; if (l > maxL) maxL = l }
  return { coolRedOverBlue: sum(cool, 2) > 0 ? sum(cool, 0) / sum(cool, 2) : Infinity, blueShare: px.filter(([r, , b]) => b - r > 20).length / px.length, mean: (sum(px, 0) + sum(px, 2)) / (2 * px.length), sampleCount: px.length, lumaRange: maxL - minL }
}
/** Below this mean (0-255) of red and blue over the region there is no sky to measure (a black or failed capture), which fails rather than passes. */
export const GOLDEN_MEASURABLE_MEAN = 24
export const GOLDEN_MIN_SAMPLES = 64
export const GOLDEN_MIN_LUMA_RANGE = 4
export function judgeGoldenSky({ coolRedOverBlue, blueShare, mean = 255, sampleCount = 1000, lumaRange = 40 }) {
  if (!(sampleCount >= GOLDEN_MIN_SAMPLES)) return [`golden-hour low sky has too few pixels (${sampleCount} < ${GOLDEN_MIN_SAMPLES}): a tiny or corrupt capture`]
  if (!(mean >= GOLDEN_MEASURABLE_MEAN) || !Number.isFinite(coolRedOverBlue)) return [`golden-hour low sky not measurable (mean ${Number(mean).toFixed(1)} < ${GOLDEN_MEASURABLE_MEAN}): a black or failed capture`]
  if (!(lumaRange >= GOLDEN_MIN_LUMA_RANGE)) return [`golden-hour low sky is flat/clipped (luma range ${Number(lumaRange).toFixed(1)} < ${GOLDEN_MIN_LUMA_RANGE}): a blank or uniform capture`]
  const fails = []
  if (!(coolRedOverBlue >= GOLDEN_CLEAR_RB_MIN)) fails.push(`golden-hour clear low sky R/B ${coolRedOverBlue.toFixed(3)} < ${GOLDEN_CLEAR_RB_MIN} (the sky between the clouds is blue; C-04 1.32)`)
  if (!(blueShare <= GOLDEN_BLUE_SHARE_MAX)) fails.push(`golden-hour low sky blue share ${blueShare.toFixed(3)} > ${GOLDEN_BLUE_SHARE_MAX} (C-04 0.000)`)
  return fails
}

/**
 * Dawn fog bank (C-03, #1160): a low, broken, warm bank with water between the banks, not a white sheet. Over the water band,
 * against the band's own 90th-percentile luma (so exposure does not move it): fog = pixels at 0.95 x p90 or brighter, open water
 * = pixels at 0.88 x p90 or darker, warmth = R/B of the fog pixels.
 *
 *   water band                                              p90   fog share   open share   fog R/B
 *   C-03 plate 0.62-0.72 x 0.44-0.60 + 0.56-0.78 x 0.36-0.43  208   0.33        0.31         1.16
 *   fog-dawn anchor 0.68-0.98 x 0.57-0.78 + 0.46-0.58 x 0.57-0.64
 *     main 4eb02e8b5 (Ultra, GI on)                           217   0.67        0.03         0.91
 *
 * Bounds: fog share <= 0.5 (plate 0.33; a sheet is 0.67-0.99), open share >= 0.10 (a third of the plate's 0.31), fog R/B >= 1.0
 * (plate 1.16, a neutral floor), and p90 >= 0.85 x the plate's 208 so a frame with no fog at all does not pass as "broken".
 */
export const FOG_WATER_RECTS = Object.freeze([[0.68, 0.57, 0.98, 0.78], [0.46, 0.57, 0.58, 0.64]])
export const C03_WATER_RECTS = Object.freeze([[0.62, 0.44, 0.72, 0.60], [0.56, 0.36, 0.78, 0.43]])
export const FOG_BOUNDS = Object.freeze({ fogShareMax: 0.5, openShareMin: 0.10, fogRedOverBlueMin: 1.0, p90Min: Math.round(0.85 * 208) })
export function fogBankMeasure(pngBuf, rects = FOG_WATER_RECTS) {
  const px = rectPixels(decodePng(pngBuf), rects), L = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b
  const ls = px.map(L).sort((a, b) => a - b), p90 = ls[Math.floor(0.9 * (ls.length - 1))]
  const fog = px.filter((p) => L(p) >= 0.95 * p90), open = px.filter((p) => L(p) <= 0.88 * p90)
  const rb = fog.reduce((t, p) => t + p[0], 0) / Math.max(1, fog.reduce((t, p) => t + p[2], 0))
  return { p90, fogShare: fog.length / px.length, openShare: open.length / px.length, fogRedOverBlue: rb }
}
export function judgeFogBank({ p90, fogShare, openShare, fogRedOverBlue }) {
  const b = FOG_BOUNDS, fails = []
  if (!(p90 >= b.p90Min)) fails.push(`water band p90 luma ${p90.toFixed(0)} < ${b.p90Min}: no fog bank (C-03 208)`)
  if (!(fogShare <= b.fogShareMax)) fails.push(`fog share ${fogShare.toFixed(3)} > ${b.fogShareMax}: a white sheet over the bay (C-03 0.33)`)
  if (!(openShare >= b.openShareMin)) fails.push(`open water share ${openShare.toFixed(3)} < ${b.openShareMin}: no water between the banks (C-03 0.31)`)
  if (!(fogRedOverBlue >= b.fogRedOverBlueMin)) fails.push(`fog R/B ${fogRedOverBlue.toFixed(3)} < ${b.fogRedOverBlueMin}: cool grey fog, not a warm dawn bank (C-03 1.16)`)
  return fails
}

/**
 * Dawn sky cloud cover above the fog bank (C-03, #1160): a clear sunrise sky varies smoothly horizontally across each row
 * (even with a warm sunrise glow off to one side), whereas clouds introduce local luma and R-B bumps around a row's quadratic
 * trend. Share of sampled upper-sky pixels deviating by > 8 in luma or R-B from their row's quadratic fit:
 *
 *   sky above the bank                                        cloud share   rms luma   rms R-B
 *   C-03 plate 0.56-0.98 x 0.01-0.16 + 0.28-0.44 x 0.01-0.16     0.078        3.58       3.86
 *   fog-dawn anchor 0.02-0.98 x 0.02-0.30
 *     main 4eb02e8b5 (Ultra, GI on)                              0.876       12.20      33.00
 *
 * Bound: cloudShare <= 0.30 (well below overcast 0.87, clear margin above C-03's 0.08) and skyMean >= 24 (not a dark frame).
 */
export const FOG_SKY_RECTS = Object.freeze([[0.02, 0.02, 0.98, 0.30]])
export const C03_SKY_RECTS = Object.freeze([[0.56, 0.01, 0.98, 0.16], [0.28, 0.01, 0.44, 0.16]])
export const FOG_CLOUD_SHARE_MAX = 0.30
export function fogSkyCloudCover(pngBuf, rects = FOG_SKY_RECTS) {
  const { w, h, data } = decodePng(pngBuf), ch = data.length / (w * h)
  let disturbed = 0, total = 0, meanSum = 0
  const quadResid = (xs, ys) => {
    const n = xs.length
    let s1 = 0, s2 = 0, s3 = 0, s4 = 0, y0 = 0, y1 = 0, y2 = 0
    for (let i = 0; i < n; i++) {
      const t = xs[i], t2 = t * t, v = ys[i]
      s1 += t; s2 += t2; s3 += t2 * t; s4 += t2 * t2; y0 += v; y1 += t * v; y2 += t2 * v
    }
    const A = [[n, s1, s2, y0], [s1, s2, s3, y1], [s2, s3, s4, y2]]
    for (let c = 0; c < 3; c++) {
      const piv = A[c][c]
      for (let j = c; j < 4; j++) A[c][j] /= piv
      for (let r = 0; r < 3; r++) if (r !== c) { const f = A[r][c]; for (let j = c; j < 4; j++) A[r][j] -= f * A[c][j] }
    }
    const c0 = A[0][3], c1 = A[1][3], c2 = A[2][3]
    return ys.map((v, i) => v - (c0 + c1 * xs[i] + c2 * xs[i] * xs[i]))
  }
  for (const r of rects) {
    const x0 = Math.floor(r[0] * w), y0 = Math.floor(r[1] * h), x1 = Math.floor(r[2] * w), y1 = Math.floor(r[3] * h)
    const sy = Math.max(1, Math.floor((y1 - y0) / 48)), sx = Math.max(1, Math.floor((x1 - x0) / 120))
    for (let y = y0; y < y1; y += sy) {
      const ls = [], rbs = []
      for (let x = x0; x < x1; x += sx) {
        const i = (y * w + x) * ch, red = data[i], grn = data[i + 1], blu = data[i + 2]
        const l = 0.2126 * red + 0.7152 * grn + 0.0722 * blu
        ls.push(l); rbs.push(red - blu); meanSum += l
      }
      if (ls.length < 6) continue
      const ts = ls.map((_, k) => k / (ls.length - 1))
      const rl = quadResid(ts, ls), rc = quadResid(ts, rbs)
      for (let k = 0; k < ls.length; k++) { total++; if (Math.abs(rl[k]) > 8 || Math.abs(rc[k]) > 8) disturbed++ }
    }
  }
  return { cloudShare: total ? disturbed / total : 1, skyMean: total ? meanSum / total : 0 }
}
export function judgeFogSkyClouds({ cloudShare, skyMean = 255 }) {
  if (!(skyMean >= GOLDEN_MEASURABLE_MEAN) || !Number.isFinite(cloudShare)) return [`dawn upper sky not measurable (mean ${Number(skyMean).toFixed(1)} < ${GOLDEN_MEASURABLE_MEAN}): a black or failed capture`]
  return cloudShare <= FOG_CLOUD_SHARE_MAX ? [] : [`dawn sky cloud share ${cloudShare.toFixed(3)} > ${FOG_CLOUD_SHARE_MAX} (too cloudy above the bank; C-03 0.078)`]
}

/**
 * Fog dawn mint stripe (C-03, #1051 follow-up), bound about ten times the plate's share: bright (max channel >= 200), saturated (>= 0.1), green-dominant pixels (hue 110-170,
 * G over R and B by 12) in the horizon rows (y 0.40..0.60). C-03's plate holds 0.001; p2a2f's frames held 0.107-0.110 (a mint band above the far shore).
 */
export const MINT_BAND = Object.freeze([0.0, 0.40, 1.0, 0.60])
export const MINT_SHARE_MAX = 0.01
export function mintStripeShare(pngBuf) {
  const { w, h, data } = decodePng(pngBuf), ch = data.length / (w * h), b = MINT_BAND
  let n = 0, mint = 0
  for (let y = Math.floor(b[1] * h); y < b[3] * h; y++) for (let x = Math.floor(b[0] * w); x < b[2] * w; x++) {
    const i = (y * w + x) * ch, r = data[i], g = data[i + 1], bl = data[i + 2], mx = Math.max(r, g, bl), mn = Math.min(r, g, bl)
    n++
    if (mx < 200 || (mx - mn) / mx < 0.1) continue
    const hue = mx === g ? 60 * (2 + (bl - r) / (mx - mn)) : mx === r ? 60 * (((g - bl) / (mx - mn) + 6) % 6) : 60 * (4 + (r - g) / (mx - mn))
    if (hue >= 110 && hue <= 170 && g >= r + 12 && g >= bl + 12) mint++
  }
  return mint / n
}
export function judgeFogDawn(mintShare) {
  return mintShare <= MINT_SHARE_MAX ? [] : [`mint share ${mintShare.toFixed(4)} > ${MINT_SHARE_MAX} (a green-cyan band above the far shore; C-03 plate 0.001)`]
}

/**
 * Cloud grid measurement (#1051 follow-up), no pass/fail yet: in the top 30% of a frame, the mean luma step between
 * neighbouring pixels at each phase (x mod 8, y mod 8), over soft gradients only (cloud edges, not buildings or wires).
 * A grid stamped by the cloud pass shows as one phase above the rest (`ratio` = max / median); `odd/even` compares odd
 * and even phases, a period-2 pattern that tracks the fine dither. Measured on saved Ultra frames: baseline-main pier
 * y 1.16, p2a pier y 1.30, golden 1.02-1.21 either side, so it does not separate faulty frames yet and carries no bound.
 */
export function cloudGridPhases(pngBuf, { period = 8, top = 0.30 } = {}) {
  const { w, h, data } = decodePng(pngBuf)
  const L = (x, y) => { const i = (y * w + x) * 4; return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2] }
  const y1 = Math.floor(h * top)
  const hx = new Float64Array(period), nx = new Float64Array(period), hy = new Float64Array(period), ny = new Float64Array(period)
  for (let y = 1; y < y1 - 1; y++) for (let x = 1; x < w - 1; x++) {
    const c = L(x, y), dx = Math.abs(c - L(x - 1, y)), dy = Math.abs(c - L(x, y - 1))
    if (dx > 12 || dy > 12) continue
    if (Math.abs(L(x + 1, y) - L(x - 1, y)) + Math.abs(L(x, y + 1) - L(x, y - 1)) < 1.5) continue
    hx[x % period] += dx; nx[x % period]++; hy[y % period] += dy; ny[y % period]++
  }
  const sum = (s, n) => {
    const m = [...s].map((v, i) => (n[i] ? v / n[i] : 0))
    const sorted = [...m].sort((a, b) => a - b), med = sorted[period >> 1]
    const even = m.filter((_, i) => i % 2 === 0), odd = m.filter((_, i) => i % 2 === 1)
    const avg = (a) => a.reduce((p, q) => p + q, 0) / a.length
    return { ratio: med > 0 ? +(Math.max(...m) / med).toFixed(3) : 0, oddOverEven: +(avg(odd) / Math.max(1e-6, avg(even))).toFixed(3), phases: m.map((v) => +v.toFixed(3)) }
  }
  return { x: sum(hx, nx), y: sum(hy, ny) }
}

/**
 * Night (#1117, plates W-02, NR-01, NR-02, NR-04, CB-03; 1360 px wide). Sky and warm windows are read over the frame:
 *
 *   plate     sky crop mean (sRGB)  sky hue  warm share of bright px
 *   W-02      8, 21, 65             226      0.32
 *   NR-02     7, 20, 64             226      0.34
 *   NR-04     8, 20, 63             227      0.68
 *   CB-03     25, 52, 89            214      0.30
 *   main clear night (f7af16c6)     9, 15, 30 223    0.10
 *   main rain night                 38, 38, 40 245   0.04
 *
 *   sky blue  >= 0.8 x the dimmest plate's (63 -> 50), sky B/R >= 2.5 (plates 3.6..9.6), hue 205..250: cobalt-indigo, never black or grey
 *   lit windows warm: of pixels with a channel >= 170, share with saturation >= 0.35 and hue 15..55 >= 0.8 x the plates' least (0.295 -> 0.24)
 *
 * The street is read on named patches (median luma, so a stripe or a lit window in the box does not count), each against
 * the same kind of surface on the plates. A whole-frame floor is not like for like: the plates' frames hold neon and lamps.
 * Plate boxes are x0,y0,x1,y1 as shares of the plate:
 *
 *   plate   road between the pools       shadowed facade               car flank                      lamp pool
 *   NR-01   54.4 (.56,.91,.68,.98)       92.4 (.775,.50,.80,.60)       85.1 (.405,.665,.475,.705)     121.7 (.06,.70,.11,.735)
 *   NR-02   56.5 (.84,.90,.97,.98)       67.5 (.80,.12,.825,.22)       32.6 (.43,.79,.48,.82)         104.0 (.04,.635,.10,.655)
 *   W-02    42.8 (.34,.91,.46,.98)       37.7 (.01,.28,.05,.38)        33.6 (.41,.73,.47,.77)         147.9 (.52,.66,.57,.69)
 *
 *   road, facade, flank >= 0.85 x the dimmest plate's (42.8 -> 36, 37.7 -> 32, 32.6 -> 28)
 *   lamp pools keep their shape: pool / road >= 0.85 x the faintest plate pool's (80.3 / 56.5 = 1.42 -> 1.2), so a lift
 *   that washes the pool into the road fails; and pool <= 1.15 x the brightest plate pool (147.9 -> 170), so it does not blow out
 *
 * NR-01's sky is mostly lanterns and buildings and is left out of the sky bounds. Our patches are `night` on the anchor.
 *
 * Contrast (round 2): a night lifted evenly in grey passes every floor and reads as overcast dusk. The plates tint their
 * shadows indigo and let the lamps and windows carry the light:
 *
 *   share of mid-tones (luma 30..200) that are neutral (saturation < 0.18), whole frame:
 *     NR-01 0.137, NR-02 0.206, W-02 0.159, NR-04 0.159, CB-03 0.180     the grey lift: clear 0.61, rain 0.41
 *     <= 1.2 x the greyest plate's (0.206 -> 0.25)
 *   lamp pool over the surrounding wall (pool / facade luma, from the table above): NR-01 1.32, NR-02 1.54, W-02 3.92
 *     >= 0.85 x the faintest (1.32 -> 1.12), on the anchor's pale `wall` patch, which no lamp reaches   the grey lift: 0.81
 *   The plates' walls are saturated paint and ours is pale, so the second reads brightness only, never hue.
 */
export const NIGHT = Object.freeze({ neutralShareMax: 0.25, poolOverWallMin: 1.12, skyBlueMin: 50, skyBlueOverRedMin: 2.5, skyHue: [205, 250], warmShareMin: 0.24, roadMin: 36, facadeMin: 32, flankMin: 28, poolOverRoadMin: 1.2, poolMax: 170 })
const hueOf = (r, g, b) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); if (mx === mn) return -1; return mx === r ? 60 * (((g - b) / (mx - mn) + 6) % 6) : mx === g ? 60 * (2 + (b - r) / (mx - mn)) : 60 * (4 + (r - g) / (mx - mn)) }
/** Reads one night frame: `cam` is its anchor (its `patches.skyZenith` and `night` boxes). */
export function nightStats(pngBuf, cam) {
  const { w, h, data } = decodePng(pngBuf), ch = data.length / (w * h), skyPatch = cam.patches.skyZenith
  let n = 0, rs = 0, gs = 0, bs = 0
  for (let y = Math.floor(skyPatch[1] * h); y < skyPatch[3] * h; y++) for (let x = Math.floor(skyPatch[0] * w); x < skyPatch[2] * w; x++) { const i = (y * w + x) * ch; n++; rs += data[i]; gs += data[i + 1]; bs += data[i + 2] }
  const skyRgb = [rs, gs, bs].map((v) => +(v / Math.max(1, n)).toFixed(1))
  let bright = 0, warm = 0, mid = 0, neutral = 0
  for (let i = 0; i < w * h * ch; i += ch) {
    const r = data[i], g = data[i + 1], b = data[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = 0.2126 * r + 0.7152 * g + 0.0722 * b
    if (l >= 30 && l <= 200) { mid++; if ((mx - mn) / mx < 0.18) neutral++ }
    if (mx < 170) continue
    bright++
    const hu = hueOf(r, g, b)
    if ((mx - mn) / mx >= 0.35 && hu >= 15 && hu <= 55) warm++
  }
  const patches = {}
  for (const [name, box] of Object.entries(cam.night)) {
    const lum = []
    for (let y = Math.floor(box[1] * h); y < box[3] * h; y++) for (let x = Math.floor(box[0] * w); x < box[2] * w; x++) { const i = (y * w + x) * ch; lum.push(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) }
    lum.sort((p, q) => p - q)
    patches[name] = +lum[lum.length >> 1].toFixed(1)
  }
  return { skyRgb, skyHue: Math.round(hueOf(...skyRgb)), warmShare: +(warm / Math.max(1, bright)).toFixed(3), neutralShare: +(neutral / Math.max(1, mid)).toFixed(3), patches }
}
/** `needsWall`: the anchor has a pale wall patch beside its lamp pool. */
export function judgeNightContrast({ neutralShare, patches: { pool, wall } = {} }, needsWall = wall !== undefined) {
  const fails = [], N = NIGHT
  if (!(neutralShare <= N.neutralShareMax)) fails.push(`flat grey night: ${neutralShare} of mid-tones are neutral (> ${N.neutralShareMax}); the plates' shadows are tinted indigo`)
  if (needsWall && !(pool / wall >= N.poolOverWallMin)) fails.push(`lamp pool does not stand out: pool ${pool} over the unlit pale wall ${wall} = ${(pool / wall).toFixed(2)} (>= ${N.poolOverWallMin})`)
  return fails
}
export function judgeNightSky({ skyRgb, skyHue, warmShare }) {
  const fails = [], [r, , b] = skyRgb, N = NIGHT
  if (!(b >= N.skyBlueMin) || !(b / Math.max(1, r) >= N.skyBlueOverRedMin) || !(skyHue >= N.skyHue[0] && skyHue <= N.skyHue[1])) fails.push(`night sky ${skyRgb.join(',')} (hue ${skyHue}) is not cobalt-indigo: blue >= ${N.skyBlueMin}, B/R >= ${N.skyBlueOverRedMin}, hue ${N.skyHue.join('..')}`)
  if (!(warmShare >= N.warmShareMin)) fails.push(`lit windows not warm: warm share of bright pixels ${warmShare} < ${N.warmShareMin}`)
  return fails
}
/** `needsPool`: the anchor has a lamp pool patch, so its absence is a failure rather than a pass. */
export function judgeNightPatches({ road, facade, flank, pool }, needsPool = pool !== undefined) {
  const fails = [], N = NIGHT
  if (!(road >= N.roadMin)) fails.push(`road between the lamp pools crushed: luma ${road} < ${N.roadMin}`)
  if (!(facade >= N.facadeMin)) fails.push(`shadowed facade crushed: luma ${facade} < ${N.facadeMin}`)
  if (!(flank >= N.flankMin)) fails.push(`car flank unreadable: luma ${flank} < ${N.flankMin}`)
  if (needsPool && (!(pool / road >= N.poolOverRoadMin) || !(pool <= N.poolMax))) fails.push(`lamp pool washed out or blown: pool ${pool} over road ${road} = ${(pool / road).toFixed(2)} (>= ${N.poolOverRoadMin}), pool <= ${N.poolMax}`)
  return fails
}

/**
 * Night look (#1117 round 3), from the cold review of round 2 (both frames 6/10 against the plates, two new obvious faults):
 * the even night lift flattened the red corner building, washed the rain night's pale block in lavender, and cooled the lamp
 * pool. Read on the anchor's `nightLook` boxes (`paint`: a painted red facade; `block`: the pale block beside the street)
 * and its `night.pool` patch:
 *
 *   red paint luma p90 / p10 (saturation >= 0.35, hue 340..18), plates' red facades:
 *     W-02 3.40 (left) 3.30 (right), NR-01 2.81 / 3.36, NR-02 2.24 / 2.95        round 2: clear 1.61, rain 1.13
 *     (red paint share of each box: 0.17 / 0.40, 0.41 / 0.30, 0.09 / 0.20)
 *     >= 0.85 x the flattest plate's (2.24 -> 1.9): light and shade across the bays, not one even value. Fails too when
 *     under 0.08 of the box is readable red paint, below every plate box (main's crushed clear night: 0.02)
 *   pale lavender share (luma >= 60, saturation 0.08..0.35, hue 200..300) of the block box, plates' upper 60%, left and
 *     right 40%: W-02 0.026 / 0.042, NR-01 0.068 / 0.050, NR-02 0.129 / 0.102, NR-04 0.065 / 0.076, CB-03 0.066 / 0.106
 *     <= 1.2 x the most lavender plate's (0.129 -> 0.155)                     round 2: clear 0.203, rain 0.385
 *   lamp pool mean R/B: NR-01 1.21, NR-02 1.37 (W-02's pool box lies in the white car's tyre smoke, 0.99, left out)
 *     >= 0.85 x the coolest (1.21 -> 1.03): a lamp pool is warm                round 2: clear 0.98; main 1.34
 *
 * Only proven to fail round 2's frames (and pass the plates); whether round 3 passes needs new frames from a GPU host.
 */
export const NIGHT_LOOK = Object.freeze({ paintSpreadMin: 1.9, paintShareMin: 0.08, paintClipShareMax: 0.02, lavenderShareMax: 0.155, poolRedOverBlueMin: 1.03 })
/** Reads the night look on one frame: `cam` is its anchor (its `nightLook` boxes and `night.pool`). */
export function nightLookStats(pngBuf, cam) {
  const { w, h, data } = decodePng(pngBuf), ch = data.length / (w * h), out = {}
  const each = (box, fn) => { for (let y = Math.floor(box[1] * h); y < box[3] * h; y++) for (let x = Math.floor(box[0] * w); x < box[2] * w; x++) { const i = (y * w + x) * ch; fn(data[i], data[i + 1], data[i + 2]) } }
  const look = cam.nightLook ?? {}
  if (look.paint) {
    const lum = []; let n = 0
    each(look.paint, (r, g, b) => { n++; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), hu = hueOf(r, g, b); if (mx && (mx - mn) / mx >= 0.35 && (hu >= 340 || (hu >= 0 && hu <= 18))) lum.push(0.2126 * r + 0.7152 * g + 0.0722 * b) })
    lum.sort((p, q) => p - q)
    out.paintShare = +(lum.length / Math.max(1, n)).toFixed(3)
    out.paintSpread = lum.length ? +(lum[Math.floor(0.9 * (lum.length - 1))] / Math.max(1, lum[Math.floor(0.1 * (lum.length - 1))])).toFixed(2) : 0
  }
  const clipBox = look.lowerPaint ?? look.paint
  if (clipBox) {
    let red = 0, clip = 0
    // Saturated red/orange brick (hue <= 25 catches R-clipped lava shifting orange): share hitting R >= 245.
    each(clipBox, (r, g, b) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b), hu = hueOf(r, g, b); if (mx && (mx - mn) / mx >= 0.35 && (hu >= 340 || (hu >= 0 && hu <= 25))) { red++; if (r >= 245) clip++ } })
    out.paintClipShare = +(clip / Math.max(1, red)).toFixed(3)
  }
  if (look.block) {
    let n = 0, lav = 0
    each(look.block, (r, g, b) => { n++; const l = 0.2126 * r + 0.7152 * g + 0.0722 * b, mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0, hu = hueOf(r, g, b); if (l >= 60 && sat >= 0.08 && sat < 0.35 && hu >= 200 && hu <= 300) lav++ })
    out.lavenderShare = +(lav / Math.max(1, n)).toFixed(3)
  }
  if (cam.night?.pool) {
    let rs = 0, bs = 0
    each(cam.night.pool, (r, g, b) => { rs += r; bs += b })
    out.poolRedOverBlue = +(rs / Math.max(1, bs)).toFixed(3)
  }
  return out
}
/** Judges what `nightLookStats` read; a missing measure is not judged (the anchor has no such box). */
export function judgeNightLook({ paintShare, paintSpread, paintClipShare, lavenderShare, poolRedOverBlue }) {
  const fails = [], N = NIGHT_LOOK
  if (paintShare !== undefined && !(paintShare >= N.paintShareMin)) fails.push(`facade paint unreadable: ${paintShare} of the facade box is red paint (< ${N.paintShareMin})`)
  else if (paintSpread !== undefined && !(paintSpread >= N.paintSpreadMin)) fails.push(`flat facade: red paint luma p90/p10 ${paintSpread} < ${N.paintSpreadMin}; the bays need light and shade, not one even lift`)
  if (paintClipShare !== undefined && !(paintClipShare <= N.paintClipShareMax)) fails.push(`blown lower brick: ${paintClipShare} of red paint hits R>=245 (> ${N.paintClipShareMax}); lower storeys clip like lava`)
  if (lavenderShare !== undefined && !(lavenderShare <= N.lavenderShareMax)) fails.push(`lavender wash: ${lavenderShare} of the pale block is pale lavender (> ${N.lavenderShareMax}); it reads as daylight`)
  if (poolRedOverBlue !== undefined && !(poolRedOverBlue >= N.poolRedOverBlueMin)) fails.push(`cool lamp pool: R/B ${poolRedOverBlue} < ${N.poolRedOverBlueMin}; a lamp pool is warm`)
  return fails
}

/**
 * A night frame is only comparable with global illumination on (#1117): with it off the same code reads much brighter
 * (clear-night road 31.6 against 19.4), so a GI-off frame can pass the street floors on light the player never sees.
 * `meta` is the capture's JSON beside the frame (style-c-anchors writes `live.giActive`). `null` or no field: the state is
 * unknown (older captures did not record it), which is reported but not rejected.
 */
export function judgeNightCapture(meta) {
  return meta?.live?.giActive === false ? ['captured with global illumination off (giActive: false): not comparable, capture again'] : []
}

/**
 * A GI-off night frame (the Medium preset and below draw no voxel GI, #1117 round 4), judged with `--night --gi-off`. The
 * street floors are not judged (GI-off light reads brighter than what a GI-on player sees), but everything a player on
 * Medium would point at is: the car flank floor, the lamp pool over the pale wall, the night tint, and the look (lavender
 * wash, flat facade, cool pool). The Ally's Medium frame of round 3 (ee366287d) had walls 79.4 lit icy lavender (0.359)
 * and a car flank of 8.2, and passed nothing before because GI-off frames were only rejected.
 */
export function judgeNightGiOff(m, look, needsWall = m.patches?.wall !== undefined) {
  const fails = [], N = NIGHT, { flank } = m.patches ?? {}
  if (!(flank >= N.flankMin)) fails.push(`car flank unreadable: luma ${flank} < ${N.flankMin}`)
  return [...fails, ...judgeNightContrast(m, needsWall), ...judgeNightLook(look)]
}

const report = (label, m) => {
  const fails = judgeDaySky(m)
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${label}: zenith ${m.skyZenithRgb.join(',')}, horizon near-white ${m.horizonNearWhiteShare} (haze ${m.horizonHazeShare})`)
  for (const f of fails) console.log(`         ${f}`)
  return fails
}

const CAM = ANCHORS.find((a) => a.name === 'hill-day-car')

if (has('self-check')) {
  const bad = []
  for (const [label, m] of [
    ['W-01 plate', { skyZenithRgb: [8, 98, 240], horizonNearWhiteShare: 0.0002 }],
    ['C-02 plate', { skyZenithRgb: [35, 131, 234], horizonNearWhiteShare: 0.0019 }],
    ['DR-02 plate', { skyZenithRgb: [56, 129, 229], horizonNearWhiteShare: 0.001 }],
  ]) if (judgeDaySky(m).length) bad.push(`${label} should pass`)
  // main (f7af16c6) at Ultra, hill-day-car, 3 repeats (~/.cache/vw-style-c/shots/baseline-main/summary.json)
  if (!judgeDaySky({ skyZenithRgb: [141.2, 205.1, 254.4], horizonNearWhiteShare: 0.5387 }).length) bad.push('main\'s day sky should fail')
  // haze vs cloud (#1051): main's washed horizon is 0.50 smooth near-white and fails; a frame with 40% cumulus but a clear gap passes
  if (!judgeDaySky({ skyZenithRgb: [8, 98, 240], horizonNearWhiteShare: 0.5357, horizonHazeShare: 0.495 }).length) bad.push('main\'s smooth white horizon should fail')
  if (judgeDaySky({ skyZenithRgb: [8, 98, 240], horizonNearWhiteShare: 0.4, horizonHazeShare: 0.01 }).length) bad.push('a cumulus-filled horizon should pass')
  if (!judgeDaySky({ skyZenithRgb: [8, 98, 240], horizonNearWhiteShare: 0.4, horizonHazeShare: 0.4 }).length) bad.push('the same near-white as smooth haze should fail')
  if (!judgeDaySky({ skyZenithRgb: [20, 60, 120], horizonNearWhiteShare: 0 }).length) bad.push('a dark sky should fail')
  if (judgeCarHood([155.3, 71.0, 155.0]).length === 0) bad.push('the repainted hood (155,71,155) should fail')
  if (judgeCarHood([178.9, 99.8, 155.6]).length === 0) bad.push('p2a\'s lavender-banded hood (178.9,99.8,155.6) should fail')
  if (judgeCarHood([180, 100, 148]).length) bad.push('a hood within 8 of main\'s blue (180,100,148) should pass')
  if (judgeGoldenSky({ coolRedOverBlue: 0.836, blueShare: 0.415 }).length === 0) bad.push('main\'s golden-hour clear sky (0.84, 41% blue) should fail')
  if (judgeGoldenSky({ coolRedOverBlue: 1.318, blueShare: 0 }).length) bad.push('the C-04 plate (1.32, no blue) should pass')
  if (judgeGoldenSky({ coolRedOverBlue: Infinity, blueShare: 0, mean: 0 }).length === 0) bad.push('an all-black golden-hour frame should fail')
  if (judgeGoldenSky({ coolRedOverBlue: 1.2, blueShare: 0, mean: 4 }).length === 0) bad.push('a near-black golden-hour frame should fail')
  if (judgeGoldenSky({ coolRedOverBlue: 1.0, blueShare: 0, mean: 255, sampleCount: 1, lumaRange: 0 }).length === 0) bad.push('a 1x1 white golden-hour capture should fail')
  if (judgeGoldenSky({ coolRedOverBlue: 1.0, blueShare: 0, mean: 128, sampleCount: 256, lumaRange: 0 }).length === 0) bad.push('a uniform gray golden-hour capture should fail')
  if (judgeFogBank({ p90: 208, fogShare: 0.329, openShare: 0.312, fogRedOverBlue: 1.164 }).length) bad.push('the C-03 plate\'s fog bank should pass')
  if (judgeFogBank({ p90: 217, fogShare: 0.671, openShare: 0.027, fogRedOverBlue: 0.907 }).length === 0) bad.push('main\'s fog sheet should fail')
  if (judgeFogBank({ p90: 120, fogShare: 0.3, openShare: 0.3, fogRedOverBlue: 1.1 }).length === 0) bad.push('a bay with no fog should fail')
  if (judgeFogSkyClouds({ cloudShare: 0.078, skyMean: 180 }).length) bad.push('the C-03 plate\'s clear dawn sky should pass')
  if (judgeFogSkyClouds({ cloudShare: 0.876, skyMean: 180 }).length === 0) bad.push('main\'s cloudy dawn sky should fail')
  if (judgeFogSkyClouds({ cloudShare: 0, skyMean: 0 }).length === 0) bad.push('a black dawn sky should fail')
  if (judgeFogDawn(0.107).length === 0) bad.push('p2a2f\'s mint stripe (0.107) should fail')
  if (judgeFogDawn(0.0011).length) bad.push('the C-03 plate (0.001) should pass')
  for (const [label, m] of [
    ['W-02', { skyRgb: [7.6, 20.7, 65.3], skyHue: 226, warmShare: 0.322 }],
    ['NR-02', { skyRgb: [6.6, 19.5, 63.6], skyHue: 226, warmShare: 0.337 }],
    ['NR-04', { skyRgb: [8, 20.1, 63.1], skyHue: 227, warmShare: 0.681 }],
    ['CB-03', { skyRgb: [24.9, 52.4, 89.1], skyHue: 214, warmShare: 0.295 }],
  ]) if (judgeNightSky(m).length) bad.push(`night plate ${label} should pass: ${judgeNightSky(m).join('; ')}`)
  for (const [label, p] of [
    ['NR-01', { road: 54.4, facade: 92.4, flank: 85.1, pool: 121.7 }],
    ['NR-02', { road: 56.5, facade: 67.5, flank: 32.6, pool: 104 }],
    ['NR-02 faintest pool', { road: 56.5, facade: 67.5, flank: 32.6, pool: 80.3 }],
    ['W-02', { road: 42.8, facade: 37.7, flank: 33.6, pool: 147.9 }],
  ]) if (judgeNightPatches(p).length) bad.push(`night plate ${label} patches should pass: ${judgeNightPatches(p).join('; ')}`)
  // main (f7af16c6) Ultra night frames, ~/.cache/vw-style-c/shots/baseline-main (r1): sky, windows and every street patch fail
  if (judgeNightSky({ skyRgb: [8.7, 14.7, 29.8], skyHue: 223, warmShare: 0.103 }).length < 2) bad.push('main\'s clear night sky and windows should fail')
  if (judgeNightSky({ skyRgb: [38, 37.8, 40.1], skyHue: 245, warmShare: 0.039 }).length < 2) bad.push('main\'s rain night sky and windows should fail')
  if (judgeNightPatches({ road: 7.3, facade: 20.5, flank: 15.7, pool: 45.8 }).length < 3) bad.push('main\'s clear night road, facade and flank should all fail')
  if (judgeNightPatches({ road: 33.4, facade: 9.3, flank: 24.1 }).length < 3) bad.push('main\'s rain night road, facade and flank should all fail')
  if (!judgeNightPatches({ road: 90, facade: 80, flank: 60, pool: 96 }).length) bad.push('a lift that washes the lamp pool into the road should fail')
  if (!judgeNightPatches({ road: 80, facade: 80, flank: 60, pool: 210 }).length) bad.push('a blown lamp pool should fail')
  if (!judgeNightPatches({ road: 50, facade: 50, flank: 50 }, true).length) bad.push('a missing lamp pool patch should fail where one is needed')
  for (const [label, m] of [
    ['NR-01', { neutralShare: 0.137, patches: { pool: 121.7, wall: 92.4 } }],
    ['NR-02', { neutralShare: 0.206, patches: { pool: 104, wall: 67.5 } }],
    ['W-02', { neutralShare: 0.159, patches: { pool: 147.9, wall: 37.7 } }],
    ['CB-03', { neutralShare: 0.18 }],
  ]) if (judgeNightContrast(m).length) bad.push(`night plate ${label} contrast should pass: ${judgeNightContrast(m).join('; ')}`)
  // Round 1's frames (~/.cache/vw-style-c/shots/p2bf-final): every street floor but two passed, and they read as overcast dusk
  if (judgeNightContrast({ neutralShare: 0.613, patches: { pool: 69.1, wall: 85.2 } }).length < 2) bad.push('the grey-lifted clear night should fail both contrast checks')
  if (!judgeNightContrast({ neutralShare: 0.409 }).length) bad.push('the grey-lifted rain night should fail the contrast check')
  if (!judgeNightContrast({ neutralShare: 0.2, patches: { pool: 69 } }, true).length) bad.push('a missing wall patch should fail where one is needed')
  for (const [label, m] of [
    ['W-02', { paintShare: 0.17, paintSpread: 3.4, lavenderShare: 0.042 }],
    ['NR-01', { paintShare: 0.41, paintSpread: 2.81, lavenderShare: 0.068, poolRedOverBlue: 1.21 }],
    ['NR-02', { paintShare: 0.09, paintSpread: 2.24, lavenderShare: 0.129, poolRedOverBlue: 1.37 }],
    ['CB-03', { lavenderShare: 0.106 }],
  ]) if (judgeNightLook(m).length) bad.push(`night plate ${label} look should pass: ${judgeNightLook(m).join('; ')}`)
  // Round 2's frames (~/.cache/vw-style-c/shots/p2br2: night-clear-b, night-rain), which the cold review scored 6/10 with the faults above
  if (judgeNightLook({ paintShare: 0.42, paintSpread: 1.61, lavenderShare: 0.203, poolRedOverBlue: 0.98 }).length < 3) bad.push('round 2\'s clear night should fail the flat facade, lavender and cool pool checks')
  if (judgeNightLook({ paintShare: 0.73, paintSpread: 1.13, lavenderShare: 0.385 }).length < 2) bad.push('round 2\'s rain night should fail the flat facade and lavender checks')
  if (!judgeNightLook({ paintShare: 0.02, paintSpread: 6.1 }).length) bad.push('main\'s crushed facade (0.02 red paint) should fail')
  if (!judgeNightCapture({ live: { giActive: false } }).length) bad.push('a frame captured with GI off should be rejected')
  if (judgeNightCapture({ live: { giActive: true } }).length) bad.push('a frame captured with GI on should be accepted')
  // Round 3 on the ROG Ally (ee366287d, Wave 6A): every number below was measured there and each frame was visibly wrong.
  {
    const clear = { neutralShare: 0.2, patches: { road: 36.2, facade: 60.4, flank: 26.3, pool: 65.8, wall: 70.2 } }
    const clearLook = { paintShare: 0.4, paintSpread: 1.52, lavenderShare: 0.265, poolRedOverBlue: 0.951 }
    if (!judgeNightPatches(clear.patches).some((f) => f.includes('flank'))) bad.push('round 3\'s clear-night flank (26.3) should fail')
    if (!judgeNightContrast(clear).length) bad.push('round 3\'s clear night, its pale wall over its lamp pool (65.8 / 70.2), should fail')
    if (judgeNightLook(clearLook).length < 3) bad.push('round 3\'s clear night should fail the flat facade, lavender and cool pool checks')
    const rain = { neutralShare: 0.428, patches: { road: 43.3, facade: 41.3, flank: 23.6 } }
    if (!judgeNightPatches(rain.patches).some((f) => f.includes('flank'))) bad.push('round 3\'s rain-night flank (23.6) should fail')
    if (!judgeNightContrast(rain).length) bad.push('round 3\'s grey rain night (0.428 neutral) should fail')
    if (!judgeNightLook({ paintShare: 0.7, paintSpread: 1.15, lavenderShare: 0.069 }).length) bad.push('round 3\'s flat rain facade (1.15) should fail')
    const giOff = judgeNightGiOff({ neutralShare: 0.2, patches: { flank: 8.2, wall: 79.4, pool: 65 } }, { lavenderShare: 0.359 })
    if (!giOff.some((f) => f.includes('flank')) || !giOff.some((f) => f.includes('lavender'))) bad.push('round 3\'s Medium (GI off) frame should fail its flank (8.2) and lavender walls (0.359)')
    if (judgeNightGiOff({ neutralShare: 0.137, patches: { flank: 85.1, pool: 121.7, wall: 92.4 } }, { paintShare: 0.41, paintSpread: 2.81, lavenderShare: 0.068, poolRedOverBlue: 1.21 }).length) bad.push('NR-01 should pass the GI-off judge')
  }
  // Round 4 on the ROG Ally (eb8223dfe, Wave 6B-1): the clear night at Ultra passed; the rain night's upper red brick was a
  // flat dark plane and Medium's car flank stayed dark. The passing clear night must keep passing.
  {
    if (judgeNightPatches({ road: 40.5, facade: 51.4, flank: 29.7, pool: 88.6 }).length || judgeNightLook({ paintSpread: 1.93, lavenderShare: 0.025, poolRedOverBlue: 1.309 }).length) bad.push('round 4\'s clear night at Ultra should pass')
    const rain = judgeNightPatches({ road: 45.2, facade: 25, flank: 30.5 })
    if (rain.length !== 1 || !rain[0].includes('facade')) bad.push('round 4\'s rain night at Ultra should fail its crushed upper facade (25) and nothing else')
    for (const spread of [1.49, 1.55]) if (!judgeNightLook({ paintSpread: spread, lavenderShare: 0.006 }).some((f) => f.includes('flat facade'))) bad.push(`round 4's flat rain facade (${spread}) should fail`)
    for (const flank of [20.4, 26]) if (!judgeNightGiOff({ neutralShare: 0.034, patches: { flank } }, {}).some((f) => f.includes('flank'))) bad.push(`round 4's Medium (GI off) flank (${flank}) should fail`)
    // Round 5 on the ROG Ally (ff217aaa8, Wave 6C-1): NIGHT_RAIN_GLOW 5.0 clipped 33.9% (Ultra) / 24.6% (Med) of lower red brick at R>=245.
    if (!judgeNightLook({ paintShare: 0.72, paintSpread: 2.0, paintClipShare: 0.339, lavenderShare: 0.007 }).some((f) => f.includes('blown lower brick'))) bad.push('round 5\'s R-clipped rain lower brick (0.339) should fail')
    if (!judgeNightGiOff({ neutralShare: 0.04, patches: { flank: 30.5 } }, { paintShare: 0.72, paintSpread: 1.9, paintClipShare: 0.246, lavenderShare: 0.007 }).some((f) => f.includes('blown lower brick'))) bad.push('round 5\'s Medium R-clipped rain lower brick (0.246) should fail')
    if (judgeNightLook({ paintShare: 0.72, paintSpread: 2.1, paintClipShare: 0, lavenderShare: 0.007 }).length) bad.push('unclipped rain brick (paintClipShare 0) should pass')
  }
  console.log(bad.length ? `style-c-sky --self-check FAILED: ${bad.join('; ')}` : 'style-c-sky --self-check: ok (plates pass, main and a dark sky fail)')
  process.exit(bad.length ? 1 : 0)
}

const png = arg('png', '')
if (png && has('golden')) {
  const m = goldenClearSky(readFileSync(png), has('plate') ? C04_CLEAR_RECT : GOLDEN_CLEAR_RECT), fails = judgeGoldenSky(m)
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${png}: clear low-sky R/B ${m.coolRedOverBlue.toFixed(3)}, blue share ${m.blueShare.toFixed(3)}`)
  for (const f of fails) console.log(`         ${f}`)
  process.exit(fails.length ? 1 : 0)
}
if (png && has('fog')) {
  const buf = readFileSync(png), m = mintStripeShare(buf), b = fogBankMeasure(buf, has('plate') ? C03_WATER_RECTS : FOG_WATER_RECTS), c = fogSkyCloudCover(buf, has('plate') ? C03_SKY_RECTS : FOG_SKY_RECTS)
  const fails = [...judgeFogDawn(m), ...judgeFogBank(b), ...judgeFogSkyClouds(c)]
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${png}: mint share ${m.toFixed(4)}, water band p90 ${b.p90.toFixed(0)}, fog ${b.fogShare.toFixed(3)}, open ${b.openShare.toFixed(3)}, fog R/B ${b.fogRedOverBlue.toFixed(3)}, sky clouds ${c.cloudShare.toFixed(3)}`)
  for (const f of fails) console.log(`         ${f}`)
  process.exit(fails.length ? 1 : 0)
}
if (png && has('night')) {
  // By the file's own name (`<anchor>.png` or a repeat's `<anchor>-r2.png`): a folder may be named for another anchor.
  const stem = basename(png, '.png').replace(/-r\d+$/, '')
  const cam = ANCHORS.find((a) => a.night && stem.endsWith(a.name))
  if (!cam) { console.error(`nothing was judged: ${png} is not named for a night anchor (${ANCHORS.filter((a) => a.night).map((a) => a.name).join(', ')})`); process.exit(1) }
  const sidecar = png.replace(/\.png$/, '.json'), meta = existsSync(sidecar) ? JSON.parse(readFileSync(sidecar, 'utf8')) : null
  if (meta?.live?.giActive === undefined) console.log(`  warn: ${sidecar} does not record giActive; GI state unknown`)
  const buf = readFileSync(png), m = nightStats(buf, cam), look = nightLookStats(buf, cam)
  // `--gi-off`: a Medium (no GI) frame, judged without the street floors (judgeNightGiOff).
  const fails = has('gi-off')
    ? [...judgeNightSky(m), ...judgeNightGiOff(m, look, 'wall' in cam.night)]
    : [...judgeNightCapture(meta), ...judgeNightSky(m), ...judgeNightPatches(m.patches, 'pool' in cam.night), ...judgeNightContrast(m, 'wall' in cam.night), ...judgeNightLook(look)]
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${png} (${cam.name}): sky ${m.skyRgb.join(',')} hue ${m.skyHue}, warm ${m.warmShare}, neutral ${m.neutralShare}, ${Object.entries(m.patches).map(([k, v]) => `${k} ${v}`).join(', ')}, ${Object.entries(look).map(([k, v]) => `${k} ${v}`).join(', ')}`)
  for (const f of fails) console.log(`         ${f}`)
  process.exit(fails.length ? 1 : 0)
}
if (png && has('grid')) {
  const g = cloudGridPhases(readFileSync(png))
  console.log(`cloud grid (measurement only) ${png}: x ratio ${g.x.ratio} odd/even ${g.x.oddOverEven} [${g.x.phases.join(' ')}]; y ratio ${g.y.ratio} odd/even ${g.y.oddOverEven} [${g.y.phases.join(' ')}]`)
  process.exit(0)
}
if (png) {
  const m = measureFrame(readFileSync(png), CAM.patches)
  const fails = report(png, m)
  if (has('car')) {
    const hood = judgeCarHood(m.carHoodRgb)
    console.log(`  ${hood.length ? 'FAIL' : 'ok  '} car hood ${m.carHoodRgb.join(',')}`)
    for (const f of hood) console.log(`         ${f}`)
    fails.push(...hood)
  }
  process.exit(fails.length ? 1 : 0)
}

const given = arg('dist', process.env.ENGINE_SF_DIST ?? 'dist-sf'), dist = isAbsolute(given) ? given : resolve(here, given)
if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`nothing was read: ${join(dist, 'sf', 'index.html')} is missing (build SF: node sf/build.mjs --fast --out <dir>, and pass --dist <dir>)`); process.exit(1) }

const back = await turn()
let site = null, browser = null
const stop = () => { site?.stop?.(); back() }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { console.error(`stopped by ${signal}`); stop(); process.exit(1) })
let fails = ['nothing was measured']
try {
  if (has('built')) {
    const { plain } = await import('../player/serve.mjs')
    site = await plain(dist, '127.0.0.1', 0)
  } else {
    site = await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
  }
  browser = await launchChrome({ ...CHROME, headless: !has('headed') })
  const context = await browser.newContext({ viewport: { width: 1280, height: 488 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
  const url = new URL(`${site.url}/sf/index.html`)
  for (const [k, v] of Object.entries({ style: 'c', first: '0', arrival: '0', boards: '0', street: '0', people: '0', sound: '0', music: '0', fire: '0', rest: '0' })) url.searchParams.set(k, v)
  await page.goto(url.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.realmControls), null, { timeout: 300_000 })
  if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error('SF realm failed to boot')
  // Fold the Settings sheet that opens by default with `first=0` (it pauses the frame), then hide the page's DOM.
  for (let i = 0; i < 6; i++) {
    const open = await page.evaluate(() => { const s = document.querySelector('#realm-sky, #realm .sky'); return Boolean(globalThis.engine?.menuPaused || (s && !s.hasAttribute('hidden') && getComputedStyle(s).display !== 'none')) })
    if (!open) break
    await page.evaluate(() => { const f = document.querySelector('#realm .fold'); if (f instanceof HTMLElement) f.click() })
    await page.waitForTimeout(200)
  }
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
  const styled = await page.evaluate((cam) => {
    const e = globalThis.engine
    if (e.me?.on) e.me.walk(false)
    e.off.add('people')
    Object.assign(e.pose, { x: cam.at[0], y: cam.at[1], z: cam.at[2], yaw: (cam.yaw * Math.PI) / 180, pitch: (cam.pitch * Math.PI) / 180 })
    e.fov = cam.fov
    e.realmControls?.sky?.set?.(cam.weather.sky)
    e.hour = cam.hour; e.fog = cam.weather.fog; e.rain = cam.weather.rain
    e.skyLut?.invalidate?.(); e.envProbe?.invalidate?.()
    return { c: e.style?.c ?? false, preset: e.graphics?.preset ?? null }
  }, CAM)
  if (!styled.c) throw new Error('the page did not take ?style=c (engine.style.c is false)')
  await page.waitForFunction(() => { const e = globalThis.engine, s = e.world?.stats; return !e.settling && s?.wanted === 0 && s?.stale === 0 && e.far?.whole }, null, { timeout: 120_000, polling: 250 }).catch(() => console.log('  warn: world not fully settled in 120 s'))
  await page.evaluate(() => { const e = globalThis.engine; e.taa?.reset?.(); e.volClouds?.reset?.(); e.skyLut?.invalidate?.() })
  await still(page, { sun: true, limit: 20_000 }).catch(() => null)
  await page.evaluate(() => new Promise((done) => { let n = 0; const t = () => (++n >= 40 ? done() : requestAnimationFrame(t)); requestAnimationFrame(t) }))
  const shot = await page.screenshot({ type: 'png' })
  const out = join(tmpdir(), `style-c-sky-${process.pid}.png`)
  writeFileSync(out, shot)
  console.log(`style-c-sky: hill-day-car under ?style=c (${styled.preset} preset, ${site.commit ?? 'built'}), frame ${out}`)
  fails = report('day sky', measureFrame(shot, CAM.patches))
  if (errors.length) { fails.push(`page errors: ${errors.join('; ')}`); console.log(`  FAIL page errors: ${errors.join('; ')}`) }
  await context.close()
} catch (err) {
  fails = [String(err?.message ?? err)]
  console.error(`style-c-sky: ${fails[0]}`)
} finally {
  await browser?.close?.().catch(() => {})
  stop()
}
console.log(fails.length ? `style-c-sky FAILED: ${fails.length} check(s)` : 'style-c-sky: all passed')
process.exit(fails.length ? 1 : 0)

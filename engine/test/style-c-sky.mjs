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
//   node test/style-c-sky.mjs [--dist dist-sf] [--built | --code <engine folder>] [--png <frame.png> [--car | --grid | --golden | --fog | --night]] [--self-check] [--headed]
//
// `--png` judges a frame already on disk (a style-c-anchors capture) without a browser (`--car`: also the hill car's hood against main's paint); `--self-check` judges the plates'
// own numbers (must pass) and main's measured day sky (must fail) with no GPU.
import { readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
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
 * Golden hour low sky (C-04, #1051 follow-up): over the sky band above the skyline (x 0..1, y 0.15..0.33 of the frame) the plate holds
 * R/B 1.49 and 1% blue-dominant pixels (B - R > 20). Main's golden hour holds R/B 0.92-0.94 and 40-46% blue pixels (baseline-main, 3 runs).
 * The floor here is "not bluer than neutral" (R/B >= 1.0), well short of the plate: a floor, not the target; the target is the plate's 1.49.
 */
export const GOLDEN_SKY_BAND = Object.freeze([0.0, 0.15, 1.0, 0.33])
export const GOLDEN_RB_MIN = 1.0
export function goldenSkyWarmth(pngBuf) {
  const { w, h, data } = decodePng(pngBuf), ch = data.length / (w * h), b = GOLDEN_SKY_BAND
  let n = 0, rs = 0, bs = 0, blue = 0
  for (let y = Math.floor(b[1] * h); y < b[3] * h; y++) for (let x = Math.floor(b[0] * w); x < b[2] * w; x++) { const i = (y * w + x) * ch; n++; rs += data[i]; bs += data[i + 2]; if (data[i + 2] - data[i] > 20) blue++ }
  return { redOverBlue: bs > 0 ? rs / bs : Infinity, blueShare: blue / n, mean: n ? (rs + bs) / (2 * n) : 0 }
}
/** Below this mean (0-255) of red and blue over the band there is no sky to measure (a black or failed capture), which fails rather than passes. */
export const GOLDEN_MEASURABLE_MEAN = 24
export function judgeGoldenSky({ redOverBlue, mean = 255 }) {
  if (!(mean >= GOLDEN_MEASURABLE_MEAN) || !Number.isFinite(redOverBlue)) return [`golden-hour low sky not measurable (band mean ${Number(mean).toFixed(1)} < ${GOLDEN_MEASURABLE_MEAN}): a black or failed capture`]
  return redOverBlue >= GOLDEN_RB_MIN ? [] : [`golden-hour low sky R/B ${redOverBlue.toFixed(3)} < ${GOLDEN_RB_MIN} (blue persists toward the sun; C-04 plate 1.49)`]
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
 * A night frame is only comparable with global illumination on (#1117): with it off the same code reads much brighter
 * (clear-night road 31.6 against 19.4), so a GI-off frame can pass the street floors on light the player never sees.
 * `meta` is the capture's JSON beside the frame (style-c-anchors writes `live.giActive`). `null` or no field: the state is
 * unknown (older captures did not record it), which is reported but not rejected.
 */
export function judgeNightCapture(meta) {
  return meta?.live?.giActive === false ? ['captured with global illumination off (giActive: false): not comparable, capture again'] : []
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
  if (judgeGoldenSky({ redOverBlue: 0.915 }).length === 0 || judgeGoldenSky({ redOverBlue: 0.94 }).length === 0) bad.push('main\'s golden-hour low sky (R/B 0.92-0.94) should fail')
  if (judgeGoldenSky({ redOverBlue: 1.493 }).length) bad.push('the C-04 plate (R/B 1.49) should pass')
  if (judgeGoldenSky({ redOverBlue: Infinity, mean: 0 }).length === 0) bad.push('an all-black golden-hour frame should fail')
  if (judgeGoldenSky({ redOverBlue: 1.2, mean: 4 }).length === 0) bad.push('a near-black golden-hour frame should fail')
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
  if (!judgeNightCapture({ live: { giActive: false } }).length) bad.push('a frame captured with GI off should be rejected')
  if (judgeNightCapture({ live: { giActive: true } }).length) bad.push('a frame captured with GI on should be accepted')
  console.log(bad.length ? `style-c-sky --self-check FAILED: ${bad.join('; ')}` : 'style-c-sky --self-check: ok (plates pass, main and a dark sky fail)')
  process.exit(bad.length ? 1 : 0)
}

const png = arg('png', '')
if (png && has('golden')) {
  const m = goldenSkyWarmth(readFileSync(png)), fails = judgeGoldenSky(m)
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${png}: low-sky R/B ${m.redOverBlue.toFixed(3)}, blue share ${m.blueShare.toFixed(3)}`)
  for (const f of fails) console.log(`         ${f}`)
  process.exit(fails.length ? 1 : 0)
}
if (png && has('fog')) {
  const m = mintStripeShare(readFileSync(png)), fails = judgeFogDawn(m)
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${png}: mint share ${m.toFixed(4)}`)
  for (const f of fails) console.log(`         ${f}`)
  process.exit(fails.length ? 1 : 0)
}
if (png && has('night')) {
  const cam = ANCHORS.find((a) => a.night && png.includes(a.name))
  if (!cam) { console.error(`nothing was judged: ${png} is not named for a night anchor (${ANCHORS.filter((a) => a.night).map((a) => a.name).join(', ')})`); process.exit(1) }
  const sidecar = png.replace(/\.png$/, '.json'), meta = existsSync(sidecar) ? JSON.parse(readFileSync(sidecar, 'utf8')) : null
  if (meta?.live?.giActive === undefined) console.log(`  warn: ${sidecar} does not record giActive; GI state unknown`)
  const m = nightStats(readFileSync(png), cam), fails = [...judgeNightCapture(meta), ...judgeNightSky(m), ...judgeNightPatches(m.patches, 'pool' in cam.night), ...judgeNightContrast(m, 'wall' in cam.night)]
  console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${png} (${cam.name}): sky ${m.skyRgb.join(',')} hue ${m.skyHue}, warm ${m.warmShare}, neutral ${m.neutralShare}, ${Object.entries(m.patches).map(([k, v]) => `${k} ${v}`).join(', ')}`)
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

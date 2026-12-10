// Style C surface detector for pier roof, Bay water, and foliage (#1159, tracker #1039).
// Reads style-c-anchors captures from disk; needs no browser.
//
//   node engine/test/style-c-surface.mjs --pier <pier-day.png> [--hill <hill-day-car.png>] [--fog <fog-dawn.png>]
//   node engine/test/style-c-surface.mjs --far-hill <hill-day-car.png>
//   node engine/test/style-c-surface.mjs --self-check
//
// Every bound is read directly from the matched Style C artbook plates (C-02, DR-03, W-01, C-03):
//   - Pier roof (C-02, DR-03): clean sunlit mid-value surfaces with clear value steps, never blown white
//     (clipShare <= 5%, median luma <= 175) and free of cyan/teal/lilac aerial iridescence (iridescentShare <= 3%).
//   - Bay water (C-02 medS=0.41 medL=163 p95-p10=128 p99=216; DR-03 medS=0.46 medL=155 p95-p10=123 p99=220;
//     W-01 medS=0.47 medL=145 p95-p10=131 p99=224): mid-Bay water stays saturated (medS >= 0.32), off white
//     (medL <= 195), and textured (p95-p10 >= 45); near-Bay water stays painterly ocean turquoise-cobalt
//     (medS in [0.35, 0.78]), sparkles (p99 >= 208), and avoids wide pure-white foam smears (blobShare <= 1.5%).
//   - Foliage (W-01 medH=107 medS=0.63..0.75 medL=60..65; C-02 medH=105 medS=0.64 medL=88;
//     C-03 medH=80..101 medS=0.48..0.56 medL=63..75): saturated natural leaf greens (medS >= 0.45,
//     medH in [75, 118], hill medL <= 135, fog medL <= 120) — rejecting pale pastel mint, muddy olive, and neon green.
//   - Far Bay water under the bridge spans, just below the far shore (plates resampled to 3384 px capture width:
//     W-01 medS=0.48 step=8.6; DR-03 medS=0.16 step=8.1; C-02 medS=0.30 step=9.7): pales toward the horizon
//     (medS <= 0.50) with low ripple contrast (mean neighbour luma step <= 12). PR #1254's p2c3-v15 frame
//     (medS 0.57, step 19.4) fails both.
//   - Distant hillside (Angel Island at ~6 km in hill-day-car; plates resampled to 3384 px capture width:
//     W-01 distant hills step=6.4, p90=16.0; DR-03 distant hills step=4.2, p90=9.7): broad smooth sunlit and
//     shaded areas, not per-voxel shadow flecks (mean neighbour luma step <= 10, p90 <= 24). baseline-main
//     (18.2 / 49.1) and p2c3-v15 (18.7 / 38.9) fail.
import { readFileSync } from 'node:fs'
import { decodePng } from './sf-towers.mjs'
import { encodePngRgba } from './style-c-anchors.mjs'

export const BOUNDS = Object.freeze({
  roofClipShareMax: 0.05,
  roofIridescentShareMax: 0.03,
  roofMedianLumaMax: 175,
  midWaterSatMin: 0.32,
  midWaterSatMax: 0.64,
  midWaterLumaMax: 195,
  midWaterContrastMin: 30,
  nearWaterSatMin: 0.35,
  nearWaterSatMax: 0.65,
  nearWaterSparkleP99Min: 205,
  nearWaterBlobShareMax: 0.015,
  waterHueMin: 170,
  waterHueMax: 225,
  waterHueShareMin: 0.85,
  farBaySeamMax: 14,
  farWaterSatMax: 0.50,
  farWaterStepMax: 12,
  farHillStepMax: 10,
  farHillStepP90Max: 24,
  hillTreeSatMin: 0.45,
  hillTreeLumaMax: 135,
  treeHueMin: 75,
  treeHueMax: 118,
  fogTreeSatMin: 0.45,
  fogTreeLumaMax: 120,
})

const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

function rgb2hsv(r, g, b) {
  const rf = r / 255, gf = g / 255, bf = b / 255
  const hi = Math.max(rf, gf, bf), lo = Math.min(rf, gf, bf), d = hi - lo
  let h = 0
  if (d > 0) {
    if (hi === rf) h = 60 * (((gf - bf) / d) % 6)
    else if (hi === gf) h = 60 * ((bf - rf) / d + 2)
    else h = 60 * ((rf - gf) / d + 4)
    if (h < 0) h += 360
  }
  return [h, hi === 0 ? 0 : d / hi, hi]
}

const pct = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : NaN

// Mean and p90 of |dL/dx| + |dL/dy| between neighbouring pixels inside a box (fractions): high-frequency speckle energy.
function neighbourSteps(img, x0, y0, x1, y1) {
  const { w, h, data } = img
  const ch = data.length / (w * h)
  const L = (x, y) => { const o = (y * w + x) * ch; return luma(data[o], data[o + 1], data[o + 2]) }
  const steps = []
  const sats = []
  let waterHueOk = 0
  let nonSkyLand = 0
  for (let y = Math.floor(h * y0); y < Math.floor(h * y1) - 1; y++) {
    for (let x = Math.floor(w * x0); x < Math.floor(w * x1) - 1; x++) {
      const l = L(x, y)
      steps.push(Math.abs(l - L(x + 1, y)) + Math.abs(l - L(x, y + 1)))
      const o = (y * w + x) * ch
      const r = data[o], g = data[o + 1], b = data[o + 2]
      const [hue, sat] = rgb2hsv(r, g, b)
      sats.push(sat)
      if (sat >= 0.15 && hue >= BOUNDS.waterHueMin && hue <= BOUNDS.waterHueMax) waterHueOk++
      if (!((b > 195 && b > g + 5) || Math.min(r, g, b) > 190)) nonSkyLand++
    }
  }
  const mean = steps.reduce((a, v) => a + v, 0) / Math.max(steps.length, 1)
  steps.sort((a, b) => a - b)
  sats.sort((a, b) => a - b)
  const n = steps.length
  return {
    mean,
    p90: pct(steps, 0.9),
    sat: pct(sats, 0.5),
    samples: n,
    waterHueShare: n ? waterHueOk / n : 0,
    landShare: n ? nonSkyLand / n : 0,
  }
}

export function measurePier(pngBuf) {
  const img = decodePng(pngBuf)
  const { w, h, data } = img
  const ch = data.length / (w * h)

  // Foreground pier shed roof deck parallelogram (inset cleanly inside the flat roof top of pier-day).
  let roofN = 0, roofClip = 0, roofIrid = 0
  const roofLumas = []
  const rx0 = Math.floor(w * 0.16), rx1 = Math.floor(w * 0.42)
  const ry0 = Math.floor(h * 0.55), ry1 = Math.floor(h * 0.75)
  for (let y = ry0; y < ry1; y++) {
    const fy = y / h
    for (let x = rx0; x < rx1; x++) {
      const t = (x / w - 0.16) / (0.42 - 0.16)
      const yTop = 0.552 + t * (0.668 - 0.552)
      const yBot = 0.592 + t * (0.718 - 0.592)
      if (fy < yTop || fy > yBot) continue
      const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
      const [hue, sat] = rgb2hsv(r, g, b)
      roofN++
      if (Math.min(r, g, b) >= 220) roofClip++
      if (sat > 0.14 && hue >= 150 && hue <= 320) roofIrid++
      roofLumas.push(luma(r, g, b))
    }
  }
  roofLumas.sort((a, b) => a - b)

  // Mid-Bay water under the Bay Bridge (x 2-44%, y 45.6-52%, strictly below the far-water horizon band), plus row-median luma step check across y 43.8-52% for horizon seams.
  const midSats = [], midLumas = []
  let midSatN = 0, midHueOk = 0
  const rowMedLuma = []
  const sy0 = Math.floor(h * 0.438), my0 = Math.floor(h * 0.456), my1 = Math.floor(h * 0.52)
  const mx0 = Math.floor(w * 0.02), mx1 = Math.floor(w * 0.44)
  for (let y = sy0; y < my1; y++) {
    const rowL = []
    for (let x = mx0; x < mx1; x++) {
      const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
      const [hue, sat] = rgb2hsv(r, g, b)
      const lum = luma(r, g, b)
      rowL.push(lum)
      if (y >= my0) {
        midSats.push(sat)
        midLumas.push(lum)
        if (sat >= 0.20) {
          midSatN++
          if (hue >= BOUNDS.waterHueMin && hue <= BOUNDS.waterHueMax) midHueOk++
        }
      }
    }
    rowL.sort((a, b) => a - b)
    rowMedLuma.push(pct(rowL, 0.5))
  }
  let farBaySeam = 0
  for (let i = 2; i < rowMedLuma.length - 2; i++) {
    // Compare 2-row mean above vs 2-row mean below to detect abrupt horizontal cutoff seams while ignoring 1-px ripples.
    const above = (rowMedLuma[i - 2] + rowMedLuma[i - 1]) * 0.5
    const below = (rowMedLuma[i + 1] + rowMedLuma[i + 2]) * 0.5
    const jump = Math.abs(below - above)
    if (jump > farBaySeam) farBaySeam = jump
  }
  midSats.sort((a, b) => a - b)
  midLumas.sort((a, b) => a - b)

  // Near-Bay water right of the pier shed (x 56-92%, y 56-86%).
  const nearSats = [], nearLumas = []
  let nearBlobs = 0, nearSatN = 0, nearHueOk = 0
  for (let y = Math.floor(h * 0.56); y < Math.floor(h * 0.86); y++) {
    for (let x = Math.floor(w * 0.56); x < Math.floor(w * 0.92); x++) {
      const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
      const [hue, sat] = rgb2hsv(r, g, b)
      nearSats.push(sat)
      nearLumas.push(luma(r, g, b))
      if (Math.min(r, g, b) >= 248) nearBlobs++
      if (sat >= 0.20) {
        nearSatN++
        if (hue >= BOUNDS.waterHueMin && hue <= BOUNDS.waterHueMax) nearHueOk++
      }
    }
  }
  nearSats.sort((a, b) => a - b)
  nearLumas.sort((a, b) => a - b)

  // Far Bay water under the left and centre bridge spans, strictly below the far shore and footings (x 5-46%, y 43.6-45.6%).
  const far = neighbourSteps(img, 0.05, 0.436, 0.46, 0.456)

  return {
    farWaterSat: far.sat,
    farWaterStep: far.mean,
    farWaterSamples: far.samples,
    farWaterHueShare: far.waterHueShare,
    roofSamples: roofN,
    roofClipShare: roofN ? roofClip / roofN : NaN,
    roofIridescentShare: roofN ? roofIrid / roofN : NaN,
    roofMedianLuma: pct(roofLumas, 0.5),
    midWaterSat: pct(midSats, 0.5),
    midWaterLuma: pct(midLumas, 0.5),
    midWaterContrast: pct(midLumas, 0.95) - pct(midLumas, 0.10),
    midWaterHueShare: midSatN ? midHueOk / midSatN : 0,
    farBaySeam,
    nearWaterSat: pct(nearSats, 0.5),
    nearWaterLuma: pct(nearLumas, 0.5),
    nearWaterContrast: pct(nearLumas, 0.95) - pct(nearLumas, 0.10),
    nearWaterSparkleP99: pct(nearLumas, 0.99),
    nearWaterBlobShare: nearLumas.length ? nearBlobs / nearLumas.length : NaN,
    nearWaterHueShare: nearSatN ? nearHueOk / nearSatN : 0,
  }
}

export function judgePier(m) {
  const fails = []
  if (!(m.roofClipShare <= BOUNDS.roofClipShareMax)) fails.push(`pier roof blown white: ${(m.roofClipShare * 100).toFixed(1)}% clipped (max ${BOUNDS.roofClipShareMax * 100}%)`)
  if (!(m.roofIridescentShare <= BOUNDS.roofIridescentShareMax)) fails.push(`pier roof iridescent mottling: ${(m.roofIridescentShare * 100).toFixed(1)}% cyan/lilac (max ${BOUNDS.roofIridescentShareMax * 100}%)`)
  if (!(m.roofMedianLuma <= BOUNDS.roofMedianLumaMax)) fails.push(`pier roof too pale: median luma ${m.roofMedianLuma.toFixed(0)} (max ${BOUNDS.roofMedianLumaMax})`)
  if (!(m.midWaterSat >= BOUNDS.midWaterSatMin && m.midWaterSat <= BOUNDS.midWaterSatMax)) fails.push(`mid-Bay water saturation ${m.midWaterSat.toFixed(2)} outside coastal range [${BOUNDS.midWaterSatMin}, ${BOUNDS.midWaterSatMax}]`)
  if (!(m.midWaterLuma <= BOUNDS.midWaterLumaMax)) fails.push(`mid-Bay water bleached white: median luma ${m.midWaterLuma.toFixed(0)} (max ${BOUNDS.midWaterLumaMax})`)
  if (!(m.midWaterContrast >= BOUNDS.midWaterContrastMin)) fails.push(`mid-Bay water flat sheet: p95-p10 luma ${m.midWaterContrast.toFixed(0)} (min ${BOUNDS.midWaterContrastMin})`)
  if (!(m.midWaterHueShare >= BOUNDS.waterHueShareMin)) fails.push(`mid-Bay water off-hue: ${(m.midWaterHueShare * 100).toFixed(1)}% in [${BOUNDS.waterHueMin}, ${BOUNDS.waterHueMax}] (min ${BOUNDS.waterHueShareMin * 100}%)`)
  if (!(m.farWaterSamples >= 50)) fails.push(`far Bay water box too small (${m.farWaterSamples} px)`)
  if (!(m.farWaterHueShare >= BOUNDS.waterHueShareMin)) fails.push(`far Bay water missing coastal blue-cyan pixels: ${(m.farWaterHueShare * 100).toFixed(1)}% in [${BOUNDS.waterHueMin}, ${BOUNDS.waterHueMax}] (min ${BOUNDS.waterHueShareMin * 100}%)`)
  if (!(m.farWaterSat <= BOUNDS.farWaterSatMax)) fails.push(`far Bay water under the bridge over-saturated: median sat ${m.farWaterSat.toFixed(2)} (max ${BOUNDS.farWaterSatMax})`)
  if (!(m.farWaterStep <= BOUNDS.farWaterStepMax)) fails.push(`far Bay water under the bridge over-contrasted ripples: mean neighbour luma step ${m.farWaterStep.toFixed(1)} (max ${BOUNDS.farWaterStepMax})`)
  if (!(m.farBaySeam <= BOUNDS.farBaySeamMax)) fails.push(`far-Bay abrupt horizontal seam: ${m.farBaySeam.toFixed(1)} luma jump (max ${BOUNDS.farBaySeamMax})`)
  if (!(m.nearWaterSat >= BOUNDS.nearWaterSatMin && m.nearWaterSat <= BOUNDS.nearWaterSatMax)) fails.push(`near-Bay water saturation ${m.nearWaterSat.toFixed(2)} outside [${BOUNDS.nearWaterSatMin}, ${BOUNDS.nearWaterSatMax}]`)
  if (!(m.nearWaterHueShare >= BOUNDS.waterHueShareMin)) fails.push(`near-Bay water off-hue: ${(m.nearWaterHueShare * 100).toFixed(1)}% in [${BOUNDS.waterHueMin}, ${BOUNDS.waterHueMax}] (min ${BOUNDS.waterHueShareMin * 100}%)`)
  if (!(m.nearWaterSparkleP99 >= BOUNDS.nearWaterSparkleP99Min)) fails.push(`near-Bay water lacks sparkle: p99 luma ${m.nearWaterSparkleP99.toFixed(0)} (min ${BOUNDS.nearWaterSparkleP99Min})`)
  if (!(m.nearWaterBlobShare <= BOUNDS.nearWaterBlobShareMax)) fails.push(`near-Bay water over-clipped white blobs: ${(m.nearWaterBlobShare * 100).toFixed(2)}% >= 248 (max ${BOUNDS.nearWaterBlobShareMax * 100}%)`)
  return fails
}

function measureGreenBoxes(pngBuf, boxes, minDominance = 4) {
  const { w, h, data } = decodePng(pngBuf)
  const ch = data.length / (w * h)
  const sats = [], hues = [], lumas = []
  for (const [x0, y0, x1, y1] of boxes) {
    for (let y = Math.floor(h * y0); y < Math.floor(h * y1); y++) {
      for (let x = Math.floor(w * x0); x < Math.floor(w * x1); x++) {
        const o = (y * w + x) * ch, r = data[o], g = data[o + 1], b = data[o + 2]
        if (!(g > r + minDominance && g > b + minDominance)) continue
        const [hue, sat] = rgb2hsv(r, g, b)
        sats.push(sat); hues.push(hue); lumas.push(luma(r, g, b))
      }
    }
  }
  sats.sort((a, b) => a - b); hues.sort((a, b) => a - b); lumas.sort((a, b) => a - b)
  return { samples: sats.length, hue: pct(hues, 0.5), sat: pct(sats, 0.5), luma: pct(lumas, 0.5) }
}

export function measureHillTree(pngBuf) {
  return measureGreenBoxes(pngBuf, [[0.31, 0.02, 0.38, 0.32]], 2)
}

export function judgeHillTree(m) {
  const fails = []
  if (!(m.samples >= 200)) fails.push(`hill tree missing green pixels (${m.samples})`)
  if (!(m.sat >= BOUNDS.hillTreeSatMin)) fails.push(`hill tree washed out: median sat ${m.sat.toFixed(2)} (min ${BOUNDS.hillTreeSatMin})`)
  if (!(m.luma <= BOUNDS.hillTreeLumaMax)) fails.push(`hill tree too pale: median luma ${m.luma.toFixed(0)} (max ${BOUNDS.hillTreeLumaMax})`)
  if (!(m.hue >= BOUNDS.treeHueMin && m.hue <= BOUNDS.treeHueMax)) fails.push(`hill tree hue ${m.hue.toFixed(0)} outside natural leaf range [${BOUNDS.treeHueMin}, ${BOUNDS.treeHueMax}]`)
  return fails
}

// Angel Island hillside body above the car roof in hill-day-car (x 48.6-52.4%, y 35.8-37.4%, strictly inside the island with 0% sky).
export function measureFarHill(pngBuf) {
  const s = neighbourSteps(decodePng(pngBuf), 0.486, 0.358, 0.524, 0.374)
  return { step: s.mean, stepP90: s.p90, samples: s.samples, landShare: s.landShare }
}

export function judgeFarHill(m) {
  const fails = []
  if (!(m.samples >= 500)) fails.push(`distant hillside box too small (${m.samples} px)`)
  if (!(m.landShare >= 0.70)) fails.push(`distant hillside box missing hillside terrain (${(m.landShare * 100).toFixed(1)}% non-sky, min 70%)`)
  if (!(m.step <= BOUNDS.farHillStepMax)) fails.push(`distant hillside speckled: mean neighbour luma step ${m.step.toFixed(1)} (max ${BOUNDS.farHillStepMax})`)
  if (!(m.stepP90 <= BOUNDS.farHillStepP90Max)) fails.push(`distant hillside flecks: p90 neighbour luma step ${m.stepP90.toFixed(1)} (max ${BOUNDS.farHillStepP90Max})`)
  return fails
}

export function measureFogTrees(pngBuf) {
  return measureGreenBoxes(pngBuf, [[0.29, 0.73, 0.37, 0.87], [0.44, 0.68, 0.55, 0.85]], 4)
}

export function judgeFogTrees(m) {
  const fails = []
  if (!(m.samples >= 200)) fails.push(`fog broadleaf trees missing green pixels (${m.samples})`)
  if (!(m.sat >= BOUNDS.fogTreeSatMin)) fails.push(`fog broadleaf trees muted: median sat ${m.sat.toFixed(2)} (min ${BOUNDS.fogTreeSatMin})`)
  if (!(m.luma <= BOUNDS.fogTreeLumaMax)) fails.push(`fog broadleaf trees washed out: median luma ${m.luma.toFixed(0)} (max ${BOUNDS.fogTreeLumaMax})`)
  if (!(m.hue >= BOUNDS.treeHueMin && m.hue <= BOUNDS.treeHueMax)) fails.push(`fog broadleaf tree hue ${m.hue.toFixed(0)} outside [${BOUNDS.treeHueMin}, ${BOUNDS.treeHueMax}]`)
  return fails
}

function runSelfCheck() {
  const W = 200, H = 100
  const fill = (fn, w = W, h = H) => {
    const rgba = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const [r, g, b] = fn(x / w, y / h, x, y)
      const o = (y * w + x) * 4
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255
    }
    return encodePngRgba(w, h, rgba)
  }
  const goodPier = fill((fx, fy, x, y) => {
    if (fy >= 0.43 && fy < 0.456 && fx < 0.48) return [96, 150, 184] // calm far water paling under the bridge
    if (fy >= 0.456 && fy < 0.52 && fx >= 0.02 && fx < 0.44) {
      return (x + y) % 4 === 0 ? [138, 192, 224] : [88, 145, 182]
    }
    if (fy >= 0.56 && fy < 0.86 && fx >= 0.56 && fx < 0.92) {
      if ((x * 7 + y * 13) % 40 === 0) return [230, 238, 242]
      return (x + y) % 3 === 0 ? [112, 176, 196] : [82, 142, 172]
    }
    return [122, 125, 124]
  })
  const gpFails = judgePier(measurePier(goodPier))
  if (gpFails.length) throw new Error(`good synthetic pier failed: ${gpFails.join('; ')}`)

  const badPier = fill((fx, fy) => {
    if (fy >= 0.43 && fy < 0.52) return [215, 240, 252] // flat bleached water
    if (fy >= 0.56 && fy < 0.86 && fx >= 0.56) return [125, 185, 230] // flat unsparkled near water
    return [245, 232, 250] // blown white + lilac roof
  })
  const bpFails = judgePier(measurePier(badPier))
  if (bpFails.length < 4) throw new Error(`bad synthetic pier should fail multiple checks, got: ${bpFails.join('; ')}`)

  const orangeWaterPier = fill((fx, fy, x, y) => {
    if (fy >= 0.43 && fy < 0.52 && fx >= 0.02 && fx < 0.44) {
      return (x + y) % 4 === 0 ? [210, 148, 102] : [168, 104, 72]
    }
    if (fy >= 0.56 && fy < 0.86 && fx >= 0.56 && fx < 0.92) {
      if ((x * 7 + y * 13) % 40 === 0) return [240, 232, 224]
      return (x + y) % 3 === 0 ? [196, 132, 92] : [165, 102, 68]
    }
    return [122, 125, 124]
  })
  const owFails = judgePier(measurePier(orangeWaterPier))
  if (!owFails.some((s) => s.includes('mid-Bay water off-hue')) || !owFails.some((s) => s.includes('near-Bay water off-hue'))) {
    throw new Error(`orange-water pier must fail both hue checks, got: ${owFails.join('; ')}`)
  }

  const seamPier = fill((fx, fy, x, y) => {
    if (fy >= 0.43 && fy < 0.475 && fx >= 0.02 && fx < 0.44) return [72, 132, 182]
    if (fy >= 0.475 && fy < 0.52 && fx >= 0.02 && fx < 0.44) return [132, 194, 226]
    if (fy >= 0.56 && fy < 0.86 && fx >= 0.56 && fx < 0.92) {
      if ((x * 7 + y * 13) % 40 === 0) return [230, 238, 242]
      return (x + y) % 3 === 0 ? [112, 176, 196] : [82, 142, 172]
    }
    return [122, 125, 124]
  })
  const smFails = judgePier(measurePier(seamPier))
  if (!smFails.some((s) => s.includes('far-Bay abrupt horizontal seam'))) {
    throw new Error(`seam pier must fail far-Bay seam check, got: ${smFails.join('; ')}`)
  }

  const speckleFar = fill((fx, fy, x, y) => {
    if (fy >= 0.43 && fy < 0.47 && fx < 0.48) return (x + y) % 2 ? [40, 120, 235] : [120, 190, 240] // saturated far chop
    if (fy >= 0.43 && fy < 0.52 && fx >= 0.02 && fx < 0.44) return (x + y) % 4 === 0 ? [138, 192, 224] : [88, 145, 182]
    if (fy >= 0.56 && fy < 0.86 && fx >= 0.56 && fx < 0.92) {
      if ((x * 7 + y * 13) % 40 === 0) return [230, 238, 242]
      return (x + y) % 3 === 0 ? [112, 176, 196] : [82, 142, 172]
    }
    return [122, 125, 124]
  })
  const sfFails = judgePier(measurePier(speckleFar))
  if (!sfFails.some((s) => s.includes('over-saturated')) || !sfFails.some((s) => s.includes('over-contrasted'))) {
    throw new Error(`speckled far water must fail both far-water checks, got: ${sfFails.join('; ')}`)
  }
  const calmFar = judgePier(measurePier(goodPier)).filter((s) => s.includes('far Bay water under'))
  if (calmFar.length) throw new Error(`calm far water failed: ${calmFar.join('; ')}`)
  const greyFar = fill((fx, fy, x, y) => {
    if (fy >= 0.43 && fy < 0.456 && fx < 0.48) return [150, 150, 150] // flat grey must fail far-water hue check
    if (fy >= 0.456 && fy < 0.52 && fx >= 0.02 && fx < 0.44) return (x + y) % 4 === 0 ? [138, 192, 224] : [88, 145, 182]
    if (fy >= 0.56 && fy < 0.86 && fx >= 0.56 && fx < 0.92) {
      if ((x * 7 + y * 13) % 40 === 0) return [230, 238, 242]
      return (x + y) % 3 === 0 ? [112, 176, 196] : [82, 142, 172]
    }
    return [122, 125, 124]
  })
  if (!judgePier(measurePier(greyFar)).some((s) => s.includes('missing coastal blue-cyan'))) {
    throw new Error('flat grey far water must fail far-water hue check')
  }
  const fleckHill = fill((fx, fy, x, y) => ((x * 3 + y * 5) % 4 < 2 ? [70, 110, 170] : [150, 170, 110]), 3384, 1289)
  if (judgeFarHill(measureFarHill(fleckHill)).length < 2) throw new Error('flecked synthetic distant hillside should fail')
  const smoothHill = fill((fx) => [Math.round(90 + fx * 30), 120, 70], 3384, 1289)
  if (judgeFarHill(measureFarHill(smoothHill)).length) throw new Error('smooth synthetic distant hillside failed')
  const skyHill = fill(() => [140, 200, 250], 3384, 1289)
  if (!judgeFarHill(measureFarHill(skyHill)).some((s) => s.includes('missing hillside terrain'))) {
    throw new Error('flat sky must fail far-hill terrain guard')
  }
  const tinyHill = fill(() => [100, 120, 70], 200, 100)
  if (!judgeFarHill(measureFarHill(tinyHill)).some((s) => s.includes('box too small'))) {
    throw new Error('undersized frame must fail far-hill min-samples guard')
  }

  const goodHill = fill(() => [48, 108, 30])
  if (judgeHillTree(measureHillTree(goodHill)).length) throw new Error('good synthetic hill tree failed')
  const badHill = fill(() => [145, 192, 152]) // pale pastel mint
  if (judgeHillTree(measureHillTree(badHill)).length < 2) throw new Error('bad synthetic hill tree should fail')

  console.log('style-c-surface --self-check: ok (pier roof, Bay water, far water, distant hillside, and foliage bounds verified)')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--self-check')) { runSelfCheck(); process.exit(0) }
  const piers = process.argv.flatMap((a, i) => (a === '--pier' ? [process.argv[i + 1]] : []))
  const hills = process.argv.flatMap((a, i) => (a === '--hill' ? [process.argv[i + 1]] : []))
  const fogs = process.argv.flatMap((a, i) => (a === '--fog' ? [process.argv[i + 1]] : []))
  const farHills = process.argv.flatMap((a, i) => (a === '--far-hill' ? [process.argv[i + 1]] : []))
  if (!piers.length && !hills.length && !fogs.length && !farHills.length) {
    console.error('usage: node engine/test/style-c-surface.mjs [--pier <pier-day.png>] [--hill <hill-day-car.png>] [--far-hill <hill-day-car.png>] [--fog <fog-dawn.png>] [--self-check]')
    process.exit(2)
  }
  let bad = 0
  for (const f of piers) {
    const m = measurePier(readFileSync(f))
    const fails = judgePier(m)
    bad += fails.length ? 1 : 0
    console.log(`pier ${f}: roofClip=${(m.roofClipShare * 100).toFixed(1)}% roofIrid=${(m.roofIridescentShare * 100).toFixed(1)}% roofL=${m.roofMedianLuma.toFixed(0)} midWaterS=${m.midWaterSat.toFixed(2)} midWaterL=${m.midWaterLuma.toFixed(0)} midWaterC=${m.midWaterContrast.toFixed(0)} midHue=${(m.midWaterHueShare * 100).toFixed(0)}% seam=${m.farBaySeam.toFixed(1)} farS=${m.farWaterSat.toFixed(2)} farStep=${m.farWaterStep.toFixed(1)} nearWaterS=${m.nearWaterSat.toFixed(2)} nearHue=${(m.nearWaterHueShare * 100).toFixed(0)}% nearP99=${m.nearWaterSparkleP99.toFixed(0)} nearBlob=${(m.nearWaterBlobShare * 100).toFixed(2)}% ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  for (const f of hills) {
    const m = measureHillTree(readFileSync(f))
    const fails = judgeHillTree(m)
    bad += fails.length ? 1 : 0
    console.log(`hill ${f}: treeH=${m.hue.toFixed(0)} treeS=${m.sat.toFixed(2)} treeL=${m.luma.toFixed(0)} (${m.samples} px) ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  for (const f of farHills) {
    const m = measureFarHill(readFileSync(f))
    const fails = judgeFarHill(m)
    bad += fails.length ? 1 : 0
    console.log(`far-hill ${f}: step=${m.step.toFixed(1)} p90=${m.stepP90.toFixed(1)} (${m.samples} px) ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  for (const f of fogs) {
    const m = measureFogTrees(readFileSync(f))
    const fails = judgeFogTrees(m)
    bad += fails.length ? 1 : 0
    console.log(`fog  ${f}: treeH=${m.hue.toFixed(0)} treeS=${m.sat.toFixed(2)} treeL=${m.luma.toFixed(0)} (${m.samples} px) ${fails.length ? 'FAIL: ' + fails.join('; ') : 'ok'}`)
  }
  process.exit(bad ? 1 : 0)
}

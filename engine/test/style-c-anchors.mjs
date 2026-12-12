// Style C fixed anchor-camera capture tool and image patch measurer (#1041, tracker #1039).
// Captures 7 fixed San Francisco anchor cameras at full resolution on a chosen Graphics preset (default Ultra,
// overriding integrated-GPU auto-min the way test/play-gate.mjs does), measures sky/horizon/hood/saturation patches
// from each PNG, supports --repeat N fresh sessions to report run-to-run spread (#1016), and optionally stitches
// side-by-side comparisons against Style C artbook reference plates (--plates DIR).
//
//   node engine/test/style-c-anchors.mjs [--prefs ultra|min|med|high|auto] [--profile desktop-ultrawide|desktop|phone]
//       [--query "style=c"] [--only hill-day-car,skyline-day] [--out DIR] [--label NAME]
//       [--repeat 3] [--plates DIR] [--dist DIR | --url URL] [--built] [--code DIR] [--headed]
//       [--building-poses FILE --building-source JSON [--shop-windows]]
//       [--settle-frames 32] [--sky JSON] [--sweep JSON-ARRAY [--sweep-frames 120] [--sweep-save]] [--self-check]
//
// Use building_judge.py --checkpoint for paired captures. It owns --building-pairs and verifies both sides.
// The engine runs --self-check without a browser. Captures are explicit.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { arg, CHROME, has, here, launchChrome, quiet, still, turn } from './kit.mjs'
import { decodePng } from './sf-towers.mjs'
import { startOpening } from '../page/intro/opening.ts'

export const PROFILES = {
  'desktop-ultrawide': { viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
}
const TIERS = ['min', 'med', 'high', 'ultra']

/**
 * The 7 Style C anchor cameras, each with a fixed world pose (metres, degrees clockwise from north, pitch positive up,
 * vertical FOV degrees), time of day, weather, optional deterministic HMS1 mesh car placement, normalized patch boxes
 * (`[x0, y0, x1, y1]` in 0..1 image fractions), and artbook reference plate filenames from `artbook.html`.
 */
export const ANCHORS = [
  {
    name: 'hill-day-car',
    description: 'Steep SF hill street (Russian Hill, Hyde St at Lombard) at clear noon with glossy HMS1 car',
    at: [51091.8, 86.7, 65995.0],
    yaw: -9.6,
    pitch: -8.5,
    fov: 58,
    hour: 12.5,
    weather: { sky: 'clear', fog: 0, rain: 0 },
    car: { model: 'suv', x: 51090.5, z: 65987.6, yawDeg: 145.0, coat: 20 << 8 },
    patches: {
      skyZenith: [0.38, 0.02, 0.62, 0.14],
      horizonBand: [0.44, 0.28, 0.58, 0.36],
      carHood: [0.500, 0.462, 0.562, 0.498],
    },
    plates: {
      codes: ['W-01'],
      primary: 'watermarked_img_17452173723799370393.jpg',
    },
  },
  {
    name: 'skyline-day',
    description: 'Downtown skyline and Bay overview along Columbus Ave at clear day (matches before/2-day-skyline.png)',
    at: [51920.0, 95.0, 66175.0],
    yaw: 138.0,
    pitch: -11.0,
    fov: 54,
    hour: 12.5,
    weather: { sky: 'clear', fog: 0, rain: 0 },
    car: null,
    patches: {
      skyZenith: [0.10, 0.02, 0.38, 0.14],
      horizonBand: [0.02, 0.24, 0.24, 0.34],
      carHood: null,
    },
    plates: {
      codes: ['DR-02', 'W-01'],
      primary: 'watermarked_img_16239427398418894137.jpg',
      secondary: ['watermarked_img_17452173723799370393.jpg'],
    },
  },
  {
    name: 'pier-day',
    description: 'Embarcadero waterfront pier and Bay water close-up at clear noon',
    at: [53390.0, 10.5, 66565.0],
    yaw: 112.0,
    pitch: -5.0,
    fov: 62,
    hour: 12.5,
    weather: { sky: 'clear', fog: 0, rain: 0 },
    car: null,
    patches: {
      skyZenith: [0.35, 0.02, 0.65, 0.16],
      horizonBand: [0.08, 0.30, 0.48, 0.40],
      carHood: null,
    },
    plates: {
      codes: ['C-02', 'DR-03'],
      primary: 'watermarked_img_3526904867125420561.jpg',
      secondary: ['watermarked_img_13973737451996373173.jpg'],
    },
  },
  {
    name: 'golden-hour',
    description: 'Low warm golden-hour sun on Columbus Ave looking toward downtown skyline',
    at: [51921.6, 28.4, 66175.7],
    yaw: 138.0,
    pitch: 5.0,
    fov: 56,
    hour: 17.55,
    weather: { sky: 'clear', fog: 0.04, rain: 0 },
    car: null,
    patches: {
      skyZenith: [0.22, 0.02, 0.48, 0.14],
      horizonBand: [0.15, 0.24, 0.44, 0.34],
      carHood: null,
    },
    plates: {
      codes: ['C-04'],
      primary: 'watermarked_img_14290160832251433063.jpg',
    },
  },
  {
    name: 'fog-dawn',
    description: 'Heavy coastal fog at dawn from Golden Gate overlook',
    at: [46231.4, 65.0, 65379.7],
    yaw: -22.3,
    pitch: 2.5,
    fov: 58,
    hour: 6.65,
    weather: { sky: 'fog', fog: 0.78, rain: 0 },
    car: null,
    patches: {
      skyZenith: [0.35, 0.02, 0.65, 0.16],
      horizonBand: [0.10, 0.38, 0.90, 0.50],
      carHood: null,
    },
    plates: {
      codes: ['C-03'],
      primary: 'watermarked_img_15066418159855662717.jpg',
    },
  },
  {
    name: 'night-clear-car',
    description: 'Clear night in Chinatown street canyon (Grant Ave) with glossy HMS1 car',
    at: [52250.5, 23.6, 66732.6],
    yaw: 170.5,
    pitch: -3.5,
    fov: 62,
    hour: 22.0,
    weather: { sky: 'clear', fog: 0, rain: 0 },
    car: { model: 'patrol', x: 52251.7, z: 66740.0, yawDeg: -35.0, coat: 180 << 8 },
    // Named night patches (#1117), judged by `style-c-sky.mjs --night`: road between the lamps, the shadowed teal wall, the car's shadowed side, the lamp pool on the crossing, and the pale wall on the right that no lamp reaches.
    night: { road: [0.240, 0.840, 0.440, 0.940], facade: [0.012, 0.540, 0.120, 0.630], flank: [0.452, 0.525, 0.480, 0.565], pool: [0.360, 0.515, 0.420, 0.545], wall: [0.720, 0.500, 0.800, 0.620] },
    // Night look (#1117 round 3), judged by `style-c-sky.mjs --night`: the red corner building (its bays, awning to roof) and the pale block on the left.
    nightLook: { paint: [0.556, 0.016, 0.674, 0.496], block: [0.0, 0.0, 0.4, 0.524] },
    patches: {
      skyZenith: [0.47, 0.02, 0.56, 0.16],
      horizonBand: [0.46, 0.22, 0.55, 0.34],
      carHood: [0.495, 0.542, 0.560, 0.586],
    },
    plates: {
      codes: ['W-02', 'NR-01'],
      primary: 'watermarked_img_7087449654416962878.jpg',
      secondary: ['watermarked_img_2443812518020292433.jpg'],
    },
  },
  {
    name: 'night-rain-car',
    description: 'Rainy night in Financial District canyon (Market St at Sutter) with glossy HMS1 car',
    at: [52819.8, 7.8, 67280.4],
    yaw: 44.6,
    pitch: -2.0,
    fov: 62,
    hour: 22.0,
    weather: { sky: 'rain', fog: 0.12, rain: 1.0 },
    car: { model: 'patrol', x: 52825.1, z: 67275.1, yawDeg: -160.0 },
    // Named night patches (#1117), judged by `style-c-sky.mjs --night`: wet road between the lamps, a shadowed red wall (windows sit above its median), the car's dark side. No clean lamp pool on wet road, so no `pool`.
    night: { road: [0.360, 0.690, 0.420, 0.730], facade: [0.562, 0.100, 0.572, 0.220], flank: [0.515, 0.600, 0.545, 0.640] },
    // Night look (#1117 round 3): the red wall on the right (its windows' spill onto the brick), its lower storeys (R-clip guard), and the pale block and canopy on the left.
    nightLook: { paint: [0.635, 0.004, 0.94, 0.345], lowerPaint: [0.635, 0.345, 0.94, 0.51], block: [0.012, 0.0, 0.4, 0.524] },
    patches: {
      skyZenith: [0.47, 0.02, 0.52, 0.16],
      horizonBand: [0.47, 0.22, 0.52, 0.34],
      carHood: [0.505, 0.605, 0.570, 0.648],
    },
    plates: {
      codes: ['C-01', 'NR-03'],
      primary: 'watermarked_img_9347271934105064162.jpg',
      secondary: ['watermarked_img_6029581207895637341.jpg'],
    },
  },
  {
    name: 'skyline-street',
    description: 'Street-level downhill view along Columbus Ave in North Beach opening onto the full pointed-tower and downtown skyline silhouette at clear noon (matches C-01 framing, #1159)',
    at: [52130.0, 30.2, 66362.0],
    yaw: 137.2,
    pitch: 2.5,
    fov: 58,
    hour: 12.5,
    weather: { sky: 'clear', fog: 0, rain: 0 },
    car: null,
    patches: {
      skyZenith: [0.36, 0.02, 0.60, 0.14],
      horizonBand: [0.40, 0.24, 0.56, 0.34],
      carHood: null,
    },
    plates: {
      codes: ['C-01'],
      primary: 'watermarked_img_9347271934105064162.jpg',
    },
  },
  {
    name: 'pier-boardwalk',
    description: 'Boardwalk-level Embarcadero waterfront route looking southeast along the promenade with waterfront buildings/greenery and calm sparkling Bay water toward the Bay Bridge (matches C-02 / DR-03 framing, #1159)',
    at: [53629.5, 4.3, 67012.5],
    yaw: 118.0,
    pitch: -1.5,
    fov: 60,
    hour: 12.5,
    weather: { sky: 'clear', fog: 0, rain: 0 },
    car: null,
    patches: {
      skyZenith: [0.36, 0.02, 0.64, 0.16],
      horizonBand: [0.10, 0.28, 0.55, 0.38],
      carHood: null,
    },
    plates: {
      codes: ['C-02', 'DR-03'],
      primary: 'watermarked_img_3526904867125420561.jpg',
      secondary: ['watermarked_img_13973737451996373173.jpg'],
    },
  },
]

const round1 = (n) => Math.round(n * 10) / 10
const round4 = (n) => Math.round(n * 10000) / 10000

/** HSV saturation in [0, 1] for 8-bit RGB channels. */
export function rgbSaturation(r, g, b) {
  const hi = r >= g ? (r >= b ? r : b) : (g >= b ? g : b)
  if (hi === 0) return 0
  const lo = r <= g ? (r <= b ? r : b) : (g <= b ? g : b)
  return (hi - lo) / hi
}

/** Clamps a normalized `[x0, y0, x1, y1]` box to non-empty integer pixel bounds `[px0, py0, px1, py1]`. */
function pixelBox(w, h, box) {
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(box[0] * w)))
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(box[1] * h)))
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil(box[2] * w)))
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil(box[3] * h)))
  return [x0, y0, x1, y1]
}

/** Luma span (0..255) a 7x7 neighbourhood may have and still count as a smooth wash rather than a cloud's edge or form. Main's washed horizon spans a median 1.4 (p90 5); a Style C cumulus patch 76-89 (p50). */
export const HAZE_SMOOTH_RANGE = 8

/** Measures sky zenith, horizon band, near-white share, car hood mean & top-5%, and whole-frame grey/vivid shares. */
export function measureFrame(pngBuf, patches) {
  const { w, h, data } = decodePng(pngBuf)
  // A pixel is smooth when its 7x7 neighbourhood spans at most HAZE_SMOOTH_RANGE luma: haze is a smooth wash, a cloud has edges and form (#1051).
  const isSmooth = (px, py) => {
    let lo = 1e9, hi = -1
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const xx = Math.max(0, Math.min(w - 1, px + dx)), yy = Math.max(0, Math.min(h - 1, py + dy)), i = (yy * w + xx) * 4
      const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
      if (l < lo) lo = l
      if (l > hi) hi = l
    }
    return hi - lo <= HAZE_SMOOTH_RANGE
  }
  const meanBox = (box, extra) => {
    const [x0, y0, x1, y1] = pixelBox(w, h, box)
    let sr = 0, sg = 0, sb = 0, n = 0, nearWhite = 0, haze = 0
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4
        const r = data[i], g = data[i + 1], b = data[i + 2]
        sr += r; sg += g; sb += b; n++
        if (extra === 'nearWhite' && r > 235 && g > 235 && b > 235) { nearWhite++; if (isSmooth(x, y)) haze++ }
      }
    }
    return { rgb: [round1(sr / n), round1(sg / n), round1(sb / n)], count: n, nearWhiteShare: round4(nearWhite / n), hazeShare: round4(haze / n), pxBox: [x0, y0, x1, y1] }
  }

  const zenith = meanBox(patches.skyZenith)
  const horizon = meanBox(patches.horizonBand, 'nearWhite')

  let carHoodRgb = null, carHoodTop5Rgb = null, carHoodPxBox = null
  if (patches.carHood) {
    const [x0, y0, x1, y1] = pixelBox(w, h, patches.carHood)
    carHoodPxBox = [x0, y0, x1, y1]
    const total = (x1 - x0) * (y1 - y0)
    const entries = new Array(total)
    let sr = 0, sg = 0, sb = 0, k = 0
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4
        const r = data[i], g = data[i + 1], b = data[i + 2]
        sr += r; sg += g; sb += b
        entries[k++] = { luma: 0.2126 * r + 0.7152 * g + 0.0722 * b, r, g, b }
      }
    }
    carHoodRgb = [round1(sr / total), round1(sg / total), round1(sb / total)]
    entries.sort((a, b) => b.luma - a.luma)
    const topN = Math.max(1, Math.ceil(total * 0.05))
    let tr = 0, tg = 0, tb = 0
    for (let j = 0; j < topN; j++) { tr += entries[j].r; tg += entries[j].g; tb += entries[j].b }
    carHoodTop5Rgb = [round1(tr / topN), round1(tg / topN), round1(tb / topN)]
  }

  let grey = 0, vivid = 0
  const totalPx = w * h
  for (let i = 0; i < totalPx * 4; i += 4) {
    const s = rgbSaturation(data[i], data[i + 1], data[i + 2])
    if (s < 0.12) grey++
    if (s > 0.5) vivid++
  }

  return {
    width: w,
    height: h,
    skyZenithRgb: zenith.rgb,
    horizonBandRgb: horizon.rgb,
    horizonNearWhiteShare: horizon.nearWhiteShare,
    horizonHazeShare: horizon.hazeShare,
    carHoodRgb,
    carHoodTop5Rgb,
    greyShare: round4(grey / totalPx),
    vividShare: round4(vivid / totalPx),
    boxesPx: {
      skyZenith: zenith.pxBox,
      horizonBand: horizon.pxBox,
      carHood: carHoodPxBox,
    },
  }
}

/** Pixel difference stats between two same-size PNG buffers (threshold = max per-channel delta in 0..255). */
export function diffPngBuffers(bufA, bufB, threshold = 2) {
  const a = decodePng(bufA), b = decodePng(bufB)
  if (a.w !== b.w || a.h !== b.h) throw new Error(`cannot diff ${a.w}x${a.h} against ${b.w}x${b.h}`)
  const total = a.w * a.h
  let changed = 0, absSum = 0, maxAbs = 0
  for (let i = 0; i < total * 4; i += 4) {
    const dr = Math.abs(a.data[i] - b.data[i])
    const dg = Math.abs(a.data[i + 1] - b.data[i + 1])
    const db = Math.abs(a.data[i + 2] - b.data[i + 2])
    const m = dr >= dg ? (dr >= db ? dr : db) : (dg >= db ? dg : db)
    if (m > threshold) changed++
    if (m > maxAbs) maxAbs = m
    absSum += (dr + dg + db) / 3
  }
  return {
    changedShare: round4(changed / total),
    meanAbsDiff: round1(absSum / total),
    maxAbsDiff: maxAbs,
    threshold,
  }
}

const statsOf = (vals, round = round4) => {
  const min = Math.min(...vals), max = Math.max(...vals)
  const mean = vals.reduce((s, v) => s + v, 0) / vals.length
  return { mean: round(mean), min: round(min), max: round(max), spread: round(max - min) }
}
const rgbStatsOf = (rgbs) => {
  if (rgbs.some((v) => !v)) return null
  return [0, 1, 2].map((c) => statsOf(rgbs.map((v) => v[c]), round1))
}

/** Aggregates N repeat measurements and pairwise pixel diffs for one camera. */
export function summarizeRepeats(runs, pairDiffs = []) {
  const shares = pairDiffs.map((d) => d.changedShare)
  return {
    repeats: runs.length,
    skyZenithRgb: rgbStatsOf(runs.map((r) => r.skyZenithRgb)),
    horizonBandRgb: rgbStatsOf(runs.map((r) => r.horizonBandRgb)),
    horizonNearWhiteShare: statsOf(runs.map((r) => r.horizonNearWhiteShare)),
    carHoodRgb: rgbStatsOf(runs.map((r) => r.carHoodRgb)),
    carHoodTop5Rgb: rgbStatsOf(runs.map((r) => r.carHoodTop5Rgb)),
    greyShare: statsOf(runs.map((r) => r.greyShare)),
    vividShare: statsOf(runs.map((r) => r.vividShare)),
    pixelDiffBetweenRuns: pairDiffs.length ? {
      pairs: pairDiffs,
      changedShareMean: round4(shares.reduce((s, v) => s + v, 0) / shares.length),
      changedShareMax: round4(Math.max(...shares)),
    } : null,
  }
}

/** Finds a reference plate file under `platesDir` or `platesDir/images`. */
export function findPlateFile(platesDir, filename) {
  if (!platesDir || !filename) return null
  for (const candidate of [join(platesDir, filename), join(platesDir, 'images', filename)]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Writes `<camera>-vs-plate.png` side-by-side (left: captured frame, right: plate scaled to match height). */
function stitchSideBySide(shotPath, platePath, outPath) {
  const filter = '[1:v][0:v]scale2ref=w=oh*mdar:h=ih[plate][shot];[shot][plate]hstack=inputs=2'
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', shotPath, '-i', platePath, '-filter_complex', filter, outPath], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffmpeg side-by-side failed for ${shotPath} + ${platePath}: ${r.stderr}`)
}

/** Minimal pure-Node RGBA PNG encoder (used by `--self-check` for synthetic test frames). */
export function encodePngRgba(w, h, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tag, data])) >>> 0, 0)
    return Buffer.concat([len, tag, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** Validates anchor table and runs pure-Node unit tests on measurement & spread math. */
function runSelfCheck() {
  if (ANCHORS.length !== 9) throw new Error(`expected 9 anchors, got ${ANCHORS.length}`)
  const cameras = buildingCameras({ Test: { street: [1, 2, 3, 90, 0] } })
  const state = { pose: { x: 1, y: 2, z: 3, yaw: Math.PI / 2, pitch: 0, fov: 70, canvas: [1920, 1080] },
    hour: 15, rain: 0, scale: 1, giActive: true, mirrorsActive: true, preset: 'high', traffic: false,
    shadeDrawn: { wanted: true, mirrors: true, localLights: false }, lights: 0 }
  assert.equal(cameras.length, 10)
  const earlier = { pageErrors: [], contributed: true }
  const replacement = { pageErrors: [] }
  earlier.pageErrors.push('late error')
  assert.throws(() => checkBuildingContexts([earlier, replacement]), /late error/)
  checkBuildingContexts([{ ...earlier, contributed: false }, replacement])
  assert.throws(() => checkBuildingRelease('rendered', 'pinned'), /SF page rendered/)
  checkBuildingRelease('pinned', 'pinned')
  checkBuildingPose(cameras[5], state)
  for (const switched of [true, false]) {
    const query = new URLSearchParams(buildingQuery('', switched))
    assert.equal(startOpening(query, undefined, false, true), false, 'opening chase owns the building camera')
    assert.equal(query.has('shopWindows'), switched)
    checkBuildingPose(cameras[5], { ...state, shopWindows: switched }, switched)
    assert.throws(() => checkBuildingPose(cameras[5], { ...state, shopWindows: !switched }, switched), /shop display/)
  }
  assert.throws(() => checkBuildingPose(cameras[5], { ...state, traffic: true }), /fixed High/)
  assert.throws(() => checkBuildingPose(cameras[5], { ...state, mirrorsActive: false }), /reflections/)
  const shadeDrawn = { wanted: true, mirrors: true, localLights: false }
  const warming = { gi: { active: true }, march: { shadeDrawn, localLights: { count: 1 } } }
  assert.throws(() => checkBuildingPose(cameras[5], { ...state, lights: 1 }), /street lighting/)
  assert.throws(() => checkBuildingPose(cameras[5], { ...state, shadeDrawn: { ...shadeDrawn, wanted: false } }), /street lighting/)
  assert.equal(lightingReady(true, warming), false, 'the day shader is standing in for lit shops')
  shadeDrawn.localLights = true
  assert.equal(lightingReady(true, warming), true)
  shadeDrawn.wanted = false
  assert.equal(lightingReady(true, warming), false, 'previous view is still standing in')
  for (const change of [{ y: 10 }, { canvas: [1280, 720] }, { fov: 60 }]) {
    assert.throws(() => checkBuildingPose(cameras[5], { ...state, pose: { ...state.pose, ...change } }), /fixed High/)
  }
  const seen = new Set()
  for (const a of ANCHORS) {
    if (seen.has(a.name)) throw new Error(`duplicate anchor name: ${a.name}`)
    seen.add(a.name)
    for (const [label, box] of Object.entries(a.patches)) {
      if (box === null) continue
      if (!Array.isArray(box) || box.length !== 4 || box[0] < 0 || box[1] < 0 || box[2] > 1 || box[3] > 1 || box[0] >= box[2] || box[1] >= box[3]) {
        throw new Error(`invalid patch box ${a.name}.${label}: ${JSON.stringify(box)}`)
      }
    }
    if (a.car && !a.patches.carHood) throw new Error(`car anchor ${a.name} must define patches.carHood`)
    if (a.plates.primary && !/^watermarked_img_\d+\.jpg$/.test(a.plates.primary)) {
      throw new Error(`unexpected plate filename on ${a.name}: ${a.plates.primary}`)
    }
  }
  // Synthetic 100x100 PNG: top 20 rows cobalt sky (0,100,255), rows 20..40 near-white horizon (250,250,250),
  // rows 40..80 neutral grey (128,128,128), rows 80..100 hood red (200,20,20) with 5% bright specular (255,255,255).
  const w = 100, h = 100
  const rgba = new Uint8Array(w * h * 4)
  const setPx = (x, y, r, g, b) => { const i = (y * w + x) * 4; rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255 }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (y < 20) setPx(x, y, 0, 100, 255)
    else if (y < 40) setPx(x, y, 250, 250, 250)
    else if (y < 80) setPx(x, y, 128, 128, 128)
    else setPx(x, y, 200, 20, 20)
  }
  // Brightest 5% of rows 80..100 (2000 px -> 100 px) set to pure white specular highlight.
  for (let x = 0; x < 100; x++) setPx(x, 80, 255, 255, 255)
  const pngA = encodePngRgba(w, h, rgba)
  const mA = measureFrame(pngA, {
    skyZenith: [0, 0, 1, 0.2],
    horizonBand: [0, 0.2, 1, 0.4],
    carHood: [0, 0.8, 1, 1.0],
  })
  if (mA.skyZenithRgb[0] !== 0 || mA.skyZenithRgb[2] !== 255) throw new Error(`bad zenith: ${JSON.stringify(mA.skyZenithRgb)}`)
  if (mA.horizonNearWhiteShare !== 1) throw new Error(`expected horizonNearWhiteShare=1, got ${mA.horizonNearWhiteShare}`)
  if (mA.carHoodTop5Rgb[0] !== 255 || mA.carHoodTop5Rgb[1] !== 255) throw new Error(`bad carHoodTop5Rgb: ${JSON.stringify(mA.carHoodTop5Rgb)}`)
  if (Math.abs(mA.greyShare - 0.61) > 0.002) throw new Error(`expected greyShare~0.61, got ${mA.greyShare}`)
  if (Math.abs(mA.vividShare - 0.39) > 0.002) throw new Error(`expected vividShare~0.39, got ${mA.vividShare}`)

  // Haze is not cloud (#1051): a flat white wash counts as haze; the same share of near-white as lumpy cumulus on blue does not.
  const mFlat = measureFrame(pngA, { skyZenith: [0, 0, 1, 0.2], horizonBand: [0, 0.25, 1, 0.35] })
  if (mFlat.horizonHazeShare !== 1) throw new Error(`a flat white band should be all haze, got ${mFlat.horizonHazeShare}`)
  const rgbaC = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4
    const cloud = y >= 20 && y < 40 && ((Math.floor(x / 10) + Math.floor(y / 5)) % 2 === 0) // white blocks with hard edges on blue
    rgbaC[i] = cloud ? 250 : 20; rgbaC[i + 1] = cloud ? 250 : 100; rgbaC[i + 2] = cloud ? 250 : 255; rgbaC[i + 3] = 255
  }
  const mC = measureFrame(encodePngRgba(w, h, rgbaC), { skyZenith: [0, 0, 1, 0.2], horizonBand: [0, 0.2, 1, 0.4] })
  if (mC.horizonNearWhiteShare < 0.4 || mC.horizonHazeShare > 0.02) throw new Error(`cumulus must count as near-white but not as haze: ${mC.horizonNearWhiteShare} / ${mC.horizonHazeShare}`)

  // Second frame with 10% pixels shifted by +10 in R -> diff changedShare === 0.1.
  const rgbaB = new Uint8Array(rgba)
  for (let y = 40; y < 50; y++) for (let x = 0; x < 100; x++) rgbaB[(y * w + x) * 4] = 138
  const pngB = encodePngRgba(w, h, rgbaB)
  const d = diffPngBuffers(pngA, pngB, 2)
  if (d.changedShare !== 0.1) throw new Error(`expected changedShare=0.1, got ${d.changedShare}`)
  const mB = measureFrame(pngB, { skyZenith: [0, 0, 1, 0.2], horizonBand: [0, 0.2, 1, 0.4], carHood: [0, 0.8, 1, 1.0] })
  const sum = summarizeRepeats([mA, mB], [d])
  if (sum.repeats !== 2 || sum.pixelDiffBetweenRuns.changedShareMax !== 0.1) throw new Error(`bad summary: ${JSON.stringify(sum)}`)
  const pairs = checkpointCameras({ A: { street: [1, 2, 3, 90, 0] }, B: { street: [4, 5, 6, -30, 8] } })
  assert.equal(pairs.length, 13) // Grant already has both lights. One extra daytime road control.
  const byName = Object.fromEntries(pairs.map(c => [c.name, c]))
  for (const name of ['columbus', 'grant', 'homes', 'hill-day-car', 'A', 'B']) {
    const day = byName[name], night = byName[name === 'grant' ? 'rain' : name + '-rain']
    assert.equal(day.weather.rain, 0)
    assert.deepEqual([night.hour, night.weather], [22, { sky: 'rain', rain: 0.8, fog: 0 }])
    for (const key of ['at', 'yaw', 'pitch', 'fov', 'car']) assert.deepEqual(night[key], day[key])
  }
  assert.equal(byName['columbus-road'].yaw, 80)
  assert.throws(() => checkpointCameras({ 'Homes-Rain': { street: [1, 2, 3, 4, 5] } }), /Duplicate/)
  console.log(`style-c-anchors --self-check: ok (${ANCHORS.length} anchors validated, day and wet-night pairs, patch and spread math verified)`)
}

function formatRgb(rgb) {
  return rgb ? `${rgb[0].toFixed(0)},${rgb[1].toFixed(0)},${rgb[2].toFixed(0)}` : 'n/a'
}

// Across the road from the displays, distinct from the downhill skyline anchor.
export const COLUMBUS_ROAD = { at: [51947.8, 27.4, 66207.3], yaw: 80, pitch: 0, fov: 70 } // 1194860254413003

// Use the actual Grant rain preset for every camera. Preserve both original
// Grant names without drawing the same pose twice under either light.
function checkpointCameras(poses) {
  const cameras = buildingCameras(poses).filter(c => !c.diagnostic)
  const rain = cameras.find(c => c.name === 'rain')
  const paired = cameras.flatMap(c => c.name === 'grant' || c.name === 'rain' ? [c] : [
    c, { ...c, name: c.name + '-rain', description: c.name + ' wet night', hour: rain.hour, weather: rain.weather },
  ])
  paired.push({ ...cameras.find(c => c.name === 'columbus'), ...COLUMBUS_ROAD,
    name: 'columbus-road', description: 'Columbus road control', diagnostic: true })
  if (new Set(paired.map(c => c.name.toLowerCase())).size !== paired.length) {
    throw Error('Duplicate building camera or wet-night filename')
  }
  return paired
}

// The #1414 street comparisons. Reuse the same weather, car and projection
// as the anchor suite. Panel poses come from the solved recognition cameras.
export function buildingCameras(poses) {
  for (const [name, pose] of Object.entries(poses)) {
    if (!/^[a-zA-Z0-9 -]+$/.test(name) || pose.street?.length !== 5 || !pose.street.every(Number.isFinite)) {
      throw Error('Invalid building camera ' + name)
    }
  }
  const day = ANCHORS.find(a => a.name === 'skyline-street')
  const hill = ANCHORS.find(a => a.name === 'hill-day-car')
  const grant = { ...day, name: 'grant', description: 'Grant day',
    at: ANCHORS.find(a => a.name === 'night-clear-car').at, yaw: 144, pitch: 11, fov: 60 }
  // The North Beach training view and two distances along the park panel
  // sightline. Neither changes the original panel or the five anchor poses.
  const union = { ...day, name: 'union', description: 'Union day',
    at: [52164.5, 36.6, 66135.9], yaw: 34, pitch: 0, fov: 70, hour: 15 }
  return [
    { ...day, name: 'columbus' }, grant,
    { ...grant, name: 'rain', description: 'Grant wet night', hour: 22, weather: { sky: 'rain', rain: 0.8, fog: 0 } },
    { ...day, name: 'homes', description: 'Hillside homes', at: hill.at, yaw: -65, pitch: 9, hour: 14.5 },
    hill,
    ...Object.entries(poses).map(([name, { street: [x, y, z, yaw, pitch] }]) => ({
      ...day, name, description: name, at: [x, y, z], yaw, pitch, fov: 70, hour: 15,
    })),
    { ...union, diagnostic: true },
    { ...union, diagnostic: true, name: 'union-rain', description: 'Union wet night',
      hour: 22, weather: { sky: 'rain', rain: 0.8, fog: 0 } },
    { ...day, diagnostic: true, name: 'park-near', description: 'Park row near',
      at: [49913.4, 67.5, 68852], yaw: 87, pitch: 0, fov: 70, hour: 15 },
    { ...day, diagnostic: true, name: 'park-far', description: 'Park row far',
      at: [49835.4, 78, 68856], yaw: 87, pitch: 0, fov: 70, hour: 15 },
  ]
}

// Read the page's final depth (including fitted joinery, wires and awnings).
// vis0 alone sees only the voxel behind an overlay. Keep its samples for the
// original diagnostics and consult the first pane in vis1 on switched runs.
async function buildingFrame(page, cam, readState) {
  const { NEAR, FAR } = await import('../probe/gpu.ts')
  const { DISPLAY_PANE } = await import('../page/storefront-layout.ts')
  return page.evaluate(async ({ at: [x, y, z], fov, near, far, display, readState }) => {
    const { gpu: { device }, march } = globalThis.engine
    // A read-only test probe. Take the nearest of four native depths to
    // avoid stepping over a narrow occluder. Each fourth pixel also carries
    // the original raw hit for the sparse material and range diagnostic.
    const bytes = 960 * 540 * 4 + 480 * 270 * 16
    const storage = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    try {
      const module = device.createShaderModule({ code: `
        @group(0) @binding(0) var depth: texture_depth_2d;
        @group(0) @binding(1) var vis0: texture_2d<u32>;
        @group(0) @binding(2) var vis1: texture_2d<f32>;
        @group(0) @binding(3) var<storage, read_write> data: array<u32>;
        @compute @workgroup_size(8, 8) fn readHits(@builtin(global_invocation_id) id: vec3u) {
          if (id.y >= 540u) { return; }
          let p = 2 * vec2i(id.xy);
          let h = textureLoad(vis0, p, 0);
          if (all(id.xy % vec2u(2u) == vec2u(1u))) {
            let base = 960u*540u + ((id.y / 2u)*480u + id.x / 2u)*4u;
            for (var i = 0u; i < 4u; i++) { data[base+i] = h[i]; }
          }
          let d = min(min(textureLoad(depth, p, 0), textureLoad(depth, p + vec2i(0,1), 0)),
                      min(textureLoad(depth, p + vec2i(1,0), 0), textureLoad(depth, p + vec2i(1,1), 0)));
          let hit = textureLoad(vis1, p, 0);
          let ray = (vec2f(p) + 0.5 - vec2f(960, 540)) / ${540 / Math.tan(fov*Math.PI/360)};
          let cells = ${near}.0 * sqrt(1.0 + dot(ray, ray)) / (1.0 - d * ${(far-near)/far});
          // packPaneMeta stores the swatch and the four high kind flags.
          let glass = (h.w & (1u << 24u)) != 0u && hit.y > 0.0;
          let first = select(cells, min(hit.y, cells), glass);
          let pane = glass && (u32(hit.z) & 4095u) == ${(display >> 8) | ((display & 240) << 4)}u
                     && hit.y <= cells + 1.0;
          data[id.y*960u+id.x] = select(0u, u32(min(round(first), 32767.0)), glass || d < 1.0) | (u32(pane) << 15u);
        }` })
      const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'readHits' } })
      // The rendered canvas is live only until presentation. Like shotBuffer,
      // take the image, state and depth in the same turn just after submit.
      await new Promise((done, reject) => {
        const timer = setTimeout(() => { off(); reject(Error('No building frame drawn')) }, 30_000)
        const off = globalThis.engine.watch(() => { off(); clearTimeout(timer); queueMicrotask(done) })
      })
      const live = readState()
      const scene = march.buildGlowLook().buffers
      const world = document.querySelector('body > canvas')
      if (!scene?.depth || !scene.vis0 || !scene.vis1 || scene.renderSize?.join() !== '1920,1080' ||
          world?.width !== 1920 || world.height !== 1080) {
        throw Error('Expected High canvas, depth and both visibility buffers at 1920x1080')
      }
      const copy = document.createElement('canvas')
      copy.width = world.width
      copy.height = world.height
      copy.getContext('2d', { alpha: false }).drawImage(world, 0, 0)
      const group = device.createBindGroup({ layout: pipe.getBindGroupLayout(0),
        entries: [scene.depth, scene.vis0, scene.vis1, { buffer: storage }].map((resource, binding) => ({ binding, resource })) })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipe); pass.setBindGroup(0, group); pass.dispatchWorkgroups(120, 68); pass.end()
      encoder.copyBufferToBuffer(storage, 0, read, 0, bytes)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const mapped = read.getMappedRange()
      const depth = Uint16Array.from(new Uint32Array(mapped, 0, 960 * 540))
      if (!depth.some(d => d & 32767)) throw Error('Empty depth readback')
      const hits = new Uint32Array(mapped, 960 * 540 * 4), samples = new Uint8Array(480 * 270 * 4)
      for (let p = 0; p < hits.length; p += 4) {
        const meta = hits[p+3], face = (meta >>> 20) & 7
        if (!(meta & (1 << 23)) || ![1, 2, 5, 6].includes(face)) continue
        const size = (1 << ((meta >>> 16) & 15)) / 10
        const metres = Math.hypot(hits[p]*size-x, hits[p+1]*size-y, hits[p+2]*size-z)
        samples[p] = meta & 15
        samples[p+1] = (meta >>> 8) & 255
        samples[p+2] = Math.min(255, Math.round(metres / 2))
        samples[p+3] = (meta >>> 24) & 1
      }
      const encoded = [samples, new Uint8Array(depth.buffer)].map(data => {
        let bytes = ''
        for (let i = 0; i < data.length; i += 8192) bytes += String.fromCharCode(...data.subarray(i, i + 8192))
        return btoa(bytes)
      })
      return { live, png: copy.toDataURL('image/png').split(',')[1], samples: encoded }
    } finally {
      read.destroy()
      storage.destroy()
    }
  }, { at: cam.at, fov: cam.fov, near: NEAR, far: FAR, display: DISPLAY_PANE, readState })
}


function buildingQuery(style, shopWindows) {
  // A fresh profile must reach free roam on both sides of a comparison.
  return ['intro=0', style, shopWindows && 'shopWindows=1'].filter(Boolean).join('&')
}

// Playwright runs this in the page. A cold renderer can have GI and
// mirrors but still be using the daylight shader for a lit street.
function lightingReady(building, e = globalThis.engine) {
  if (!e.gi?.active) return false
  if (!building) return true
  const shade = e.march.shadeDrawn
  return shade.wanted && shade.mirrors && (shade.localLights || (!e.rain && !e.march.localLights.count))
}

function checkBuildingRelease(actual, expected) {
  if (!actual || actual !== expected) throw Error(`SF page rendered ${actual}, expected ${expected}`)
}

function checkBuildingContexts(contexts) {
  const bad = contexts.find(c => c.contributed && c.pageErrors.length)
  if (bad) throw Error('Building capture page error: ' + bad.pageErrors[0])
}

export function checkBuildingPose(cam, state, shopWindows) {
  if (!state.mirrorsActive || !state.shadeDrawn?.mirrors) throw Error(`${cam.name}: High frame drawn without reflections`)
  if (!state.shadeDrawn.wanted || ((state.lights || state.rain) && !state.shadeDrawn.localLights)) {
    throw Error(`${cam.name}: requested street lighting unavailable on captured frame`)
  }
  if (shopWindows !== undefined) {
    assert.equal(state.shopWindows, shopWindows, `${cam.name}: wrong live shop display state`)
  }
  const p = state.pose
  const expected = [...cam.at, cam.yaw * Math.PI / 180, cam.pitch * Math.PI / 180, cam.fov, cam.hour, cam.weather.rain, 1]
  const actual = [p.x, p.y, p.z, p.yaw, p.pitch, p.fov, state.hour, state.rain, state.scale]
  if (!actual.every((n, i) => Number.isFinite(n) && Math.abs(n - expected[i]) < 0.001) ||
      state.traffic !== false || !state.giActive || state.preset !== 'high' || p.canvas?.join() !== '1920,1080') {
    throw Error(`${cam.name}: missed the fixed High camera. Expected ${expected}, got ${JSON.stringify(state)}`)
  }
}

// A completed SF build can contain extra files copied from a staged release.
// Guard every request before both the overlay and the static file handler.
// The random credential stays in memory and is scoped to this loopback origin.
function buildingAccess() {
  const username = 'judge', password = randomBytes(32).toString('hex')
  const expected = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
  return {
    credentials: { username, password },
    extraHandler(req, res) {
      if (req.headers.authorization === expected) return false
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="SF judge"', 'Cache-Control': 'no-store' })
      res.end()
      return true
    },
  }
}

// The judge keeps this pipe open for one session. Release the server even
// when only the Python parent is stopped, including while waiting for a turn.
export function watchJudge(stop) {
  process.stdin.once('end', stop)
  process.stdin.resume()
  process.stdin.unref()
}

async function runCli() {
  if (has('self-check')) { runSelfCheck(); process.exit(0) }

  const profileName = arg('profile', 'desktop-ultrawide')
  const prefs = arg('prefs', 'ultra')
  const repeat = Number(arg('repeat', '1'))
  const settleFrames = Math.max(8, Number(arg('settle-frames', '20')))
  const verbose = has('verbose')
  const vlog = (...a) => { if (verbose) console.log('  [v]', ...a) }
  const poses = arg('building-poses', '')
  const paired = has('building-pairs')
  const { commit, snapshot, release } = poses ? JSON.parse(arg('building-source', '{}')) : {}
  if (poses && !(commit && snapshot && release)) throw Error('Run building_judge.py to provide the capture snapshot')
  // Only the parent can verify both complete snapshots after the browser exits.
  const source = poses ? { commit, snapshot, release, ...(paired && { verification: 'requires checkpoint.json' }) } : {}
  const shopWindows = poses && has('shop-windows')
  const style = poses && (await import('../page/style.ts')).readVisualStyle('') !== 'c' ? 'style=c' : ''
  const queryStr = poses ? buildingQuery(style, shopWindows) : arg('query', '')
  // `--sky '{"horizonWhiten":0.4}'`: live `engine.style.setSky` overrides on every camera, for sweeping a knob without a rebuild.
  const skyPatch = arg('sky', '') ? JSON.parse(arg('sky', '')) : null
  // `--sweep '[{...},{...}]'`: after each camera's own frame, draws one more frame per `setSky` patch in the same session and prints its patch numbers (no files).
  const skySweep = arg('sweep', '') ? JSON.parse(arg('sweep', '')) : []
  const platesDir = arg('plates', '') ? resolve(arg('plates', '')) : ''
  const onlyRaw = arg('only', '')
  const label = arg('label', [prefs, queryStr ? queryStr.replace(/[^a-zA-Z0-9_-]+/g, '_') : ''].filter(Boolean).join('-'))
  const outDir = resolve(arg('out', join(homedir(), '.cache', 'vw-style-c', 'shots', label)))

  if (!PROFILES[profileName]) {
    console.error(`unknown --profile "${profileName}". Use one of: ${Object.keys(PROFILES).join(', ')}`)
    process.exit(2)
  }
  if (prefs !== 'auto' && !TIERS.includes(prefs)) {
    console.error(`unknown --prefs "${prefs}". Use auto or one of: ${TIERS.join(', ')}`)
    process.exit(2)
  }
  if (!Number.isInteger(repeat) || repeat < 1) {
    console.error(`--repeat must be a whole number >= 1, got "${arg('repeat', '1')}"`)
    process.exit(2)
  }

  if (paired && (!poses || !arg('out', '') || !arg('code', '') || !arg('dist', ''))) {
    throw Error('Use building_judge.py --checkpoint with a fresh --out for paired captures')
  }
  const selectBuildings = paired ? checkpointCameras : buildingCameras
  let selected = poses ? selectBuildings(JSON.parse(readFileSync(poses))) : ANCHORS
  if (onlyRaw) {
    const names = onlyRaw.split(',').map((s) => s.trim()).filter(Boolean)
    const known = new Set(selected.map((a) => a.name))
    const unknown = names.filter((n) => !known.has(n))
    if (!names.length || unknown.length) {
      console.error(`unknown camera${unknown.length > 1 ? 's' : ''} in --only: ${unknown.join(', ') || '(empty)'}. Valid cameras: ${selected.map((a) => a.name).join(', ')}`)
      process.exit(2)
    }
    selected = selected.filter((a) => names.includes(a.name))
  }

  const url = arg('url', '')
  if (poses && (url || has('built'))) throw Error('Building captures require the private overlay')
  if (paired) mkdirSync(outDir, { mode: 0o700 }) // Refuse even a partial earlier run before opening the server.
  const access = poses ? buildingAccess() : null
  let site
  if (url) {
    site = { url: url.replace(/\/+$/, ''), address: url, stop: () => {}, commit: 'deployed' }
  } else {
    const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
    if (!existsSync(join(dist, 'sf', 'index.html'))) {
      console.error(`missing ${join(dist, 'sf', 'index.html')}: pass --dist <built SF folder> or build SF first`)
      process.exit(3)
    }
    if (has('built')) {
      const { plain } = await import('../player/serve.mjs')
      const served = await plain(dist, '127.0.0.1', 0)
      site = { ...served, commit: 'built', address: `${served.url}/sf/index.html` }
    } else {
      const { overlay } = await import('./sf-overlay.mjs')
      const served = await overlay(dist, resolve(arg('code', here)), { extraHandler: access?.extraHandler })
      site = { ...served, address: `${served.url}/sf/index.html` }
    }
  }

  if (!paired) mkdirSync(outDir, { recursive: true })
  let giveBack, browser
  const cleanup = () => { giveBack?.(); site.stop?.() }
  const stop = () => { cleanup(); process.exit(130) }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop)
  if (poses) watchJudge(stop)

  try {
    // Two simultaneous SF sessions can exhaust shared graphics memory
    // on the handheld. Yield between the judge's short camera batches.
    giveBack = poses ? await quiet() : await turn()
    if (access) {
      // Exercise the actual static route without browser credentials on each run.
      const probe = await fetch(site.url + '/sf/current.json')
      await probe.body?.cancel()
      assert.equal(probe.status, 401, 'SF judge files must reject anonymous requests')
    }
    browser = await launchChrome({
      ...CHROME,
      headless: !has('headed'),
      args: [...CHROME.args, '--disable-blink-features=AutomationControlled'],
    })

    const byCamera = new Map(selected.map((a) => [a.name, { runs: [], buffers: [], files: [], carInfo: null, device: null }]))

    const openSession = async () => {
      const context = await browser.newContext({
        ...PROFILES[profileName], bypassCSP: true,
        httpCredentials: access ? { ...access.credentials, origin: site.url } : undefined,
      })
      if (prefs !== 'auto') {
        await context.addInitScript((tier) => {
          try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* ignore */ }
        }, prefs)
      }
      if (poses) await context.addInitScript(() => localStorage.setItem('vw.tier', 'desktop'))
      const page = await context.newPage()
      // Keep the number of simultaneous terrain workers within a handheld's
      // memory budget, without putting benchmark switches on the page URL.
      if (poses) {
        const cdp = await context.newCDPSession(page)
        await cdp.send('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: 4 })
      }
      const pageErrors = []
      page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 240)); console.error(`  pageerror: ${e.message.slice(0, 240)}`) })
      page.on('console', (m) => {
        if (m.type() === 'error' || (m.type() === 'warning' && /hero|hms|mesh|car|suv|patrol/i.test(m.text()))) {
          console.error(`  console.${m.type()}: ${m.text().slice(0, 300)}`)
        }
      })

      const address = new URL(site.address)
      if (!poses) {
        // Freeze/disable noisy moving elements (traffic, pedestrians, floating boards/plane, idle rest, sound).
        for (const [k, v] of Object.entries({ first: '0', arrival: '0', boards: '0', street: '0', people: '0', sound: '0', music: '0', fire: '0', rest: '0', scale: '1' })) {
          address.searchParams.set(k, v)
        }
        // On integrated-GPU hosts, boot.ts keeps BUDGET.maxCanvasPixels = 921_600 from the auto-detected `igpu` tier even
        // when saved Graphics prefs ask for Ultra/High/Med, capping 3384x1289 down to 1556x592. Pinning `tier` + `quality`
        // alongside the saved `village.resolution` guarantees true full-size Ultra/High/Med canvases while letting `min`
        // keep its authentic 720p pixel cap and FAST_SHADE path.
        if (prefs !== 'auto') {
          address.searchParams.set('quality', prefs)
          if (profileName === 'phone') address.searchParams.set('tier', 'phone')
          else if (prefs === 'ultra') address.searchParams.set('tier', 'ultra')
          else if (prefs === 'high' || prefs === 'med') address.searchParams.set('tier', 'desktop')
          else if (prefs === 'min') address.searchParams.set('tier', 'igpu')
        }
      }
      for (const [k, v] of new URLSearchParams(queryStr)) address.searchParams.set(k, v)

      await page.goto(address.href)
      await page.waitForFunction(
        () => document.documentElement?.dataset?.failed === '1'
          || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.world?.stats && globalThis.engine?.carSummon && globalThis.engine?.realmControls),
        null,
        { timeout: 300_000 },
      )
      if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) {
        throw new Error(`SF realm failed to boot: ${await page.evaluate(() => document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 300))}`)
      }
      if (poses) {
        // Read the resolved page source, including a pointer embedded in the HTML.
        const release = await page.evaluate(async () => (await (await import('/page/bay.js')).where()).release)
        checkBuildingRelease(release, source.release)
        // The normal arrival takes control of the camera until the player lands.
        await page.waitForFunction(() => globalThis.engine.homecoming?.landed && globalThis.engine.explore?.state === 'in' && !!globalThis.engine.street,
          null, { timeout: 120_000 })
        if (shopWindows) {
          await page.evaluate(async () => {
            const e = globalThis.engine
            await e.ensurePlayFeatures()
            if (!e.walkIn || !e.world.pendingDisplayHits) throw Error('Shop window switch did not activate')
          })
        }
      }
      // With `?first=0&boards=0` on desktop, Tier 2 mounts `#realm .sky` (Settings) open by default, which sets
      // `engine.menuPaused = true` and pauses `alive.frame()` / `follow()` (leaving HMS1 hero cars hidden behind
      // their coarse voxel bodies). Wait for Tier 2 above, then fold Settings before hiding DOM overlays.
      for (let attempt = 0; attempt < 6; attempt++) {
        const state = await page.evaluate(() => {
          const sky = document.querySelector('#realm-sky, #realm .sky')
          const skyOpen = Boolean(sky && !sky.hasAttribute('hidden') && getComputedStyle(sky).display !== 'none')
          return { paused: Boolean(globalThis.engine?.menuPaused), skyOpen }
        })
        if (!state.paused && !state.skyOpen) break
        if (state.skyOpen) {
          await page.evaluate(() => {
            const fold = document.querySelector('#realm .fold')
            if (fold instanceof HTMLElement) fold.click()
          })
        } else {
          await page.keyboard.press('Escape').catch(() => {})
        }
        await page.waitForTimeout(200)
      }
      if (await page.evaluate(() => Boolean(globalThis.engine?.menuPaused))) {
        throw new Error('engine.menuPaused remained true after dismissing settings/menu; HMS1 vehicle updates cannot run while menuPaused')
      }
      await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })

      const device = await page.evaluate(async () => {
        const e = globalThis.engine, c = document.querySelector('canvas')
        let adapter = null
        try { const i = (await navigator.gpu.requestAdapter())?.info; adapter = i ? { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description } : null } catch { /* ignore */ }
        // Pin strobes off so police cars never blink randomly between runs.
        e.setLampPhases?.(0)
        return {
          tier: e.tiles?.device ?? null,
          preset: e.graphics?.preset ?? null,
          autoDetected: e.graphics?.autoDetected ?? null,
          scale: e.scale ?? null,
          window: [innerWidth, innerHeight],
          dpr: devicePixelRatio,
          canvas: c ? [c.width, c.height] : null,
          adapter,
        }
      })
      console.log(`  booted: preset=${device.preset} (tier=${device.tier}, auto=${device.autoDetected}), canvas=${device.canvas?.join('x')}, scale=${device.scale}`)
      if (prefs !== 'auto' && device.preset !== prefs) {
        throw new Error(`page booted with preset="${device.preset}", expected --prefs "${prefs}" (saved Graphics setting was not honored)`)
      }
      if (prefs !== 'min' && prefs !== 'auto' && profileName !== 'phone' && device.canvas) {
        const wantW = PROFILES[profileName].viewport.width, wantH = PROFILES[profileName].viewport.height
        if (device.canvas[0] !== wantW || device.canvas[1] !== wantH) {
          throw new Error(`canvas size ${device.canvas.join('x')} does not match full ${profileName} viewport ${wantW}x${wantH} (got capped or scaled)`)
        }
      }
      return { context, page, pageErrors, device, targetScale: poses ? 1 : (device.scale ?? 1) }
    }

    for (let r = 1; r <= repeat; r++) {
      console.log(`\n[session ${r}/${repeat}] ${profileName}, prefs=${prefs}${queryStr ? `, query=${queryStr}` : ''} (${source.commit ?? site.commit})`)
      let session = await openSession()
      const contexts = [{ pageErrors: session.pageErrors, contributed: false }]

      const captureCamera = async (cam) => {
        const { page, device, targetScale } = session
        const tCam = Date.now()
        // 1. Drop render scale briefly during terrain streaming & hero car prep so rAF/worker queues stay responsive
        //    even at 3384x1289 Ultra on an iGPU, preventing GPU watchdog/TDR timeouts. Restored before settling.
        await page.evaluate(({ cam, patch, building }) => {
          const e = globalThis.engine
          e.scale = 0.25
          if (e.me?.on) e.me.walk(false)
          e.carSummon?.clear?.()
          // Keep moving vehicles clear of shopfronts and foundations. The
          // fixed hill car is summoned separately, as in the anchor suite.
          if (building) e.street.enabled = false
          e.off.add('people')
          const initY = cam.at[1] ?? Math.max(20, e.ground(cam.at[0], cam.at[2]) + (cam.eyeAboveGroundM ?? 2.0))
          Object.assign(e.pose, {
            x: cam.at[0],
            y: initY,
            z: cam.at[2],
            yaw: (cam.yaw * Math.PI) / 180,
            pitch: (cam.pitch * Math.PI) / 180,
          })
          e.fov = cam.fov
          // Asking twice for rain restarts the glide to 100%. A second write
          // of the same 80% falls between frames and cannot cancel that glide.
          if (!building || e.realmControls?.sky?.weather !== cam.weather.sky) e.realmControls?.sky?.set?.(cam.weather.sky)
          e.hour = cam.hour
          e.fog = cam.weather.fog
          e.rain = cam.weather.rain
          e.setLampPhases?.(0)
          e.skyLut?.invalidate?.()
          e.envProbe?.invalidate?.()
          if (patch) e.style?.setSky?.(patch)
        }, { cam, patch: skyPatch, building: Boolean(poses) })

        // Wait for terrain & far city to stream at the new camera location.
        vlog(cam.name, 'waiting for world stream...')
        await page.waitForFunction(() => {
          const e = globalThis.engine, s = e.world?.stats
          return !e.settling && s?.wanted === 0 && s?.stale === 0 && s?.ready > 0 && e.far?.whole
        }, null, { timeout: 120_000, polling: 200 }).catch(error => {
          if (poses) throw error
          console.log(`  warn ${cam.name}: world not fully settled within 120 s`)
        })
        vlog(cam.name, 'world streamed')

        // Re-check ground elevation once tiles at (x, z) have streamed in.
        const camGround = await page.evaluate((cam) => {
          const e = globalThis.engine
          const gM = e.ground(cam.at[0], cam.at[2])
          const finalY = cam.at[1] ?? (gM + (cam.eyeAboveGroundM ?? 2.0))
          e.pose.y = finalY
          return { groundM: Math.round(gM * 100) / 100, eyeY: Math.round(finalY * 100) / 100 }
        }, cam)
        if (camGround.eyeY < camGround.groundM + 0.3) {
          throw new Error(`${cam.name}: camera y=${camGround.eyeY} m is underground (ground=${camGround.groundM} m at ${cam.at[0]}, ${cam.at[2]})`)
        }

        // 2. If this anchor requires a glossy HMS1 mesh car, spawn it deterministically at the fixed street spot.
        let carInfo = null
        if (cam.car) {
          vlog(cam.name, 'spawning car', cam.car.model)
          carInfo = await page.evaluate(async (c) => {
            const e = globalThis.engine
            const cx = Math.round(c.x * 10), cz = Math.round(c.z * 10)
            const gM = e.ground(c.x, c.z)
            const gy = Math.round(gM * 10) + (c.groundOffsetCells ?? 0)
            const thing = await e.carSummon.remake(
              { model: c.model, ...(c.coat !== undefined ? { coat: c.coat } : {}) },
              { x: cx, y: gy, z: cz, yaw: (c.yawDeg * Math.PI) / 180 },
            )
            if (!thing) return { ok: false, reason: 'carSummon.remake returned null' }
            const deadline = performance.now() + 90_000
            let hStatus = e.alive.heroStatus?.(thing) ?? null
            while (hStatus?.status === 'loading' && performance.now() < deadline) {
              await new Promise((r) => requestAnimationFrame(r))
              hStatus = e.alive.heroStatus?.(thing) ?? null
            }
            // Let suspension settle for ~18 frames while still at low render scale, then verify HMS1 hero hits via
            // `probePixels` while scale is light (avoiding heavy iGPU shader-probe stalls at 3384x1289 Ultra+rain).
            for (let k = 0; k < 18; k++) await new Promise((r) => requestAnimationFrame(r))
            const where = e.alive.where(thing)
            const at = where?.at ?? [cx, gy + 8, cz]
            const screenPx = e.project([at[0], at[1] + 2, at[2]])
            let probe = null, probeGrid = null
            if (screenPx && screenPx[0] >= 0 && screenPx[0] < innerWidth && screenPx[1] >= 0 && screenPx[1] < innerHeight) {
              const u0 = screenPx[0] / innerWidth, v0 = screenPx[1] / innerHeight
              const pts = []
              for (const dy of [-0.025, 0, 0.025]) {
                for (const dx of [-0.025, 0, 0.025]) {
                  pts.push([Math.max(0.01, Math.min(0.99, u0 + dx)), Math.max(0.01, Math.min(0.99, v0 + dy))])
                }
              }
              const hits = await e.probePixels(pts)
              probe = hits?.[4]?.source ?? hits?.[0]?.source ?? null
              const counts = {}
              for (const h of hits ?? []) { const s = h?.source ?? 'none'; counts[s] = (counts[s] ?? 0) + 1 }
              probeGrid = counts
            }
            const heroPiecesActive = (e.falling?.list?.() ?? []).filter((p) => p.hero && p.cell > 0).length
            return {
              ok: true,
              model: c.model,
              name: thing.name,
              hasHeroMesh: Boolean(thing.hero),
              heroStatus: hStatus,
              heroCacheLen: (e.heroCache ?? []).length,
              groundM: Math.round(gM * 100) / 100,
              atM: [Math.round(at[0]) / 10, Math.round(at[1]) / 10, Math.round(at[2]) / 10],
              screenNorm: screenPx ? [Math.round((screenPx[0] / innerWidth) * 1000) / 1000, Math.round((screenPx[1] / innerHeight) * 1000) / 1000] : null,
              probeSource: probe,
              probeGrid,
              heroPiecesActive,
            }
          }, cam.car)
          vlog(cam.name, 'car ready:', carInfo?.heroStatus?.status, 'probe:', carInfo?.probeSource)
          if (!carInfo?.ok || !carInfo.hasHeroMesh || carInfo.heroStatus?.status !== 'ready') {
            throw new Error(`${cam.name}: HMS1 mesh car "${cam.car.model}" not ready (${JSON.stringify(carInfo)}). Pass --dist pointing to an SF build with HMS1 cars (e.g. --dist /tmp/sf-qa2).`)
          }
          const heroHits = (carInfo.probeGrid?.['hero-solid'] ?? 0) + (carInfo.probeGrid?.['hero-glass'] ?? 0)
          if (!carInfo.heroPiecesActive || heroHits === 0) {
            throw new Error(`${cam.name}: HMS1 hero mesh not rendered on screen (heroPiecesActive=${carInfo.heroPiecesActive}, probeGrid=${JSON.stringify(carInfo.probeGrid)})`)
          }
        }

        // 3. Wait for deferred GI / volumetric cloud pipelines to finish compiling before settling (so camera #1 never races ahead of secondary warmup),
        //    then restore full target render scale, reset temporal histories, and wait for sun maps + TAA/GI/froxel/cloud convergence.
        const needDayClouds = cam.hour >= 6.0 && cam.hour <= 19.5
        try {
          await page.waitForFunction((wantClouds) => {
            const e = globalThis.engine
            const giOk = !e.gi?.enabled || Boolean(e.gi.active)
            const cloudsEnabled = Boolean(e.volClouds?.enabled)
            const cloudsReady = !cloudsEnabled || Boolean(e.volClouds.stats?.())
            const sceneAllowsClouds = wantClouds && cloudsEnabled && (e.march?.air?.clouds ?? 1) > 0.01
            const cloudsOk = cloudsReady && (!sceneAllowsClouds || Boolean(e.volClouds.active))
            return giOk && cloudsOk
          }, needDayClouds, { timeout: poses ? 180_000 : 60_000, polling: 250 })
        } catch {
          const state = await page.evaluate((wantClouds) => {
            const e = globalThis.engine
            const cloudsEnabled = Boolean(e.volClouds?.enabled)
            const sceneAllowsClouds = wantClouds && cloudsEnabled && (e.march?.air?.clouds ?? 1) > 0.01
            return {
              giEnabled: Boolean(e.gi?.enabled),
              giActive: Boolean(e.gi?.active),
              cloudsEnabled,
              cloudsReady: !cloudsEnabled || Boolean(e.volClouds?.stats?.()),
              sceneAllowsClouds,
              cloudsActive: Boolean(e.volClouds?.active),
            }
          }, needDayClouds)
          const inactive = []
          if (state.giEnabled && !state.giActive) inactive.push('giActive')
          if (state.cloudsEnabled && !state.cloudsReady) inactive.push('volCloudsReady')
          else if (state.sceneAllowsClouds && !state.cloudsActive) inactive.push('volCloudsActive')
          throw new Error(`${cam.name}: deferred pipeline readiness timed out (inactive: ${inactive.join(', ') || 'unknown'})`)
        }
        // Warm shadow maps at the stream scale before the costly full-size draws.
        if (poses && cam.hour >= 5.5 && cam.hour <= 20.5) await still(page, { sun: true })
        vlog(cam.name, 'restoring scale & settling sun + temporal passes...')
        await page.evaluate((scale) => {
          const e = globalThis.engine
          e.scale = scale
          e.taa?.reset?.()
          e.froxelFog?.reset?.()
          e.volClouds?.reset?.()
          e.gi?.reset?.()
          e.restir?.reset?.()
          e.skyLut?.invalidate?.()
          e.envProbe?.invalidate?.()
        }, targetScale)
        // Only bake sun shadow tiles while the sun is above the horizon; night anchors have no sun light.
        if (cam.hour >= 5.5 && cam.hour <= 20.5) {
          if (poses) await still(page, { sun: true })
          else await still(page, { sun: true, limit: 20_000 }).catch(() => null)
        }
        vlog(cam.name, `still done, running ${settleFrames} settle frames...`)
        const settledCount = await page.evaluate((frames) => new Promise((done) => {
          let ran = 0
          const deadline = performance.now() + 90_000
          const tick = () => {
            ran++
            if (ran >= frames || performance.now() >= deadline) done(ran)
            else requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        }), settleFrames)
        vlog(cam.name, `settle done (${settledCount}/${settleFrames} frames), reading state & capturing screenshot...`)

        // Global illumination's pass compiles in the background, and a busy GPU can drop it again mid-run, so a frame could be
        // taken without it; at night that reads much brighter than what a player sees (#1117). Where the preset draws it,
        // pin the scale again (which restores any shed quality step), wait for it and settle, up to three times.
        if (['high', 'ultra'].includes(prefs) && new URLSearchParams(queryStr).get('gi') !== '0') {
          let ready = false
          for (let tries = 0; tries < 3 && !ready; tries++) {
            await page.evaluate((scale) => { globalThis.engine.scale = scale }, targetScale)
            // On a cold start GI can be active a full shader compile before
            // the road reflects anything. Settle the variant that draws it.
            await page.waitForFunction(lightingReady, Boolean(poses), { timeout: 90_000, polling: 500 }).catch(() => null)
            await page.evaluate((frames) => new Promise((done) => { let n = 0; const deadline = performance.now() + 60_000; const t = () => (++n >= frames || performance.now() >= deadline ? done() : requestAnimationFrame(t)); requestAnimationFrame(t) }), settleFrames)
            ready = await page.evaluate(lightingReady, Boolean(poses))
          }
          if (poses && !ready) throw Error(`${cam.name}: lighting did not settle after 3 tries`)
          if (!ready) console.log(`  warn: ${cam.name}: lighting did not settle after 3 tries`)
        }

        // Read actual live render scale / camera / sun map state before capture.
        const readState = await page.evaluateHandle((hasCar) => () => {
          const e = globalThis.engine
          let carAfter = null
          if (hasCar && e.carSummon?.car) {
            const t = e.carSummon.car, w = e.alive.where(t)
            const at = w?.at ?? null
            const sp = at ? e.project([at[0], at[1] + 2, at[2]]) : null
            const heroPiecesActive = (e.falling?.list?.() ?? []).filter((p) => p.hero && p.cell > 0).length
            carAfter = {
              atM: at ? [Math.round(at[0]) / 10, Math.round(at[1]) / 10, Math.round(at[2]) / 10] : null,
              screenNorm: sp ? [Math.round((sp[0] / innerWidth) * 1000) / 1000, Math.round((sp[1] / innerHeight) * 1000) / 1000] : null,
              heroStatus: e.alive.heroStatus?.(t) ?? null,
              heroPiecesActive,
            }
          }
          return {
            scale: e.scale ?? null,
            preset: e.graphics?.preset ?? null,
            menuPaused: Boolean(e.menuPaused),
            deviceLost: document.documentElement?.dataset?.failed === '1',
            pose: e.shotCamera ? e.shotCamera() : { x: e.pose.x, y: e.pose.y, z: e.pose.z, yaw: e.pose.yaw, pitch: e.pose.pitch, fov: e.fov },
            fog: e.fog,
            rain: e.rain,
            hour: e.hour,
            traffic: e.street?.enabled,
            shopWindows: Boolean(e.world.pendingDisplayHits),
            sunUndrawn: e.march?.sun?.undrawn ?? null,
            sunSpoiled: e.march?.sun?.spoiled ?? null,
            froxelActive: e.froxelFog?.active ?? false,
            giActive: e.gi?.active ?? false,
            mirrorsActive: e.march?.shadeDrawn?.mirrors ?? false,
            shadeDrawn: e.march?.shadeDrawn ?? null,
            lights: e.march?.localLights?.count ?? 0,
            restirActive: e.restir?.active ?? false,
            volCloudsActive: e.volClouds?.active ?? false,
            taaEnabled: e.taa?.enabled ?? false,
            frames: e.frames ?? null,
            carAfter,
          }
        }, Boolean(cam.car))
        let liveState, building
        try {
          if (poses) building = await buildingFrame(page, cam, readState)
          liveState = poses ? building.live : await readState.evaluate(read => read())
        } finally {
          await readState.dispose()
        }
        if (poses) checkBuildingPose(cam, liveState, paired ? shopWindows : undefined)
        if (liveState.deviceLost) {
          throw new Error(`WebGPU device lost before screenshot on ${cam.name}`)
        }
        if (liveState.menuPaused) {
          throw new Error(`${cam.name}: engine.menuPaused became true during capture`)
        }
        if (carInfo && liveState.carAfter) {
          carInfo = { ...carInfo, ...liveState.carAfter }
        }

        // Capture screenshot directly while the WebGPU swapchain has a live presented frame (pausing before screenshot
        // can blank Chromium's WebGPU canvas on slow frames; use a generous timeout for heavy Ultra frames).
        const pngBuf = poses ? Buffer.from(building.png, 'base64') : await page.screenshot({ type: 'png', timeout: 120_000 })
        const stem = repeat > 1 ? `${cam.name}-r${r}` : cam.name
        const pngPath = join(outDir, `${stem}.png`)
        const jsonPath = join(outDir, `${stem}.json`)
        if (poses) {
          const [walls, depth] = building.samples.map(data => Buffer.from(data, 'base64'))
          writeFileSync(join(outDir, `${stem}.walls`), walls)
          writeFileSync(join(outDir, `${stem}.depth`), depth)
        }
        writeFileSync(pngPath, pngBuf)

        const metrics = measureFrame(pngBuf, cam.patches)
        const record = {
          camera: cam.name,
          description: cam.description,
          repeatIndex: r,
          repeatTotal: repeat,
          commit: site.commit ?? 'unknown',
          ...source,
          prefs,
          profile: profileName,
          query: queryStr,
          timestamp: new Date().toISOString(),
          device,
          ground: camGround,
          live: liveState,
          car: carInfo,
          plates: cam.plates,
          metrics,
          file: pngPath,
        }
        writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`)

        // Automatic camera sanity checks: fail loudly on blank/black/occluded frames or missing HMS1 hero car pixels.
        const meanSkyLuma = (0.2126 * metrics.skyZenithRgb[0] + 0.7152 * metrics.skyZenithRgb[1] + 0.0722 * metrics.skyZenithRgb[2])
        const meanHorizLuma = (0.2126 * metrics.horizonBandRgb[0] + 0.7152 * metrics.horizonBandRgb[1] + 0.0722 * metrics.horizonBandRgb[2])
        if (meanSkyLuma < 1.5 && meanHorizLuma < 1.5) {
          throw new Error(`${cam.name}: captured frame is blank/black (zenith=${formatRgb(metrics.skyZenithRgb)}, horiz=${formatRgb(metrics.horizonBandRgb)}, grey=${metrics.greyShare}, saved ${pngPath} — WebGPU canvas not presented or device lost)`)
        }
        if (meanSkyLuma < 4.5 && metrics.greyShare < 0.01) {
          throw new Error(`${cam.name}: captured frame is solid dark/occluded (zenith=${formatRgb(metrics.skyZenithRgb)}, grey=${metrics.greyShare}; camera likely inside a wall or underground at y=${camGround.eyeY} m, ground=${camGround.groundM} m)`)
        }
        if (carInfo) {
          const heroHits = (carInfo.probeGrid?.['hero-solid'] ?? 0) + (carInfo.probeGrid?.['hero-glass'] ?? 0)
          if (!carInfo.heroPiecesActive || heroHits === 0) {
            throw new Error(`${cam.name}: HMS1 hero mesh not rendered on screen (heroPiecesActive=${carInfo.heroPiecesActive}, probeGrid=${JSON.stringify(carInfo.probeGrid)}, saved ${pngPath} for inspection)`)
          }
        }

        const bucket = byCamera.get(cam.name)
        bucket.runs.push(metrics)
        bucket.live ??= liveState // run 1's, whose frame becomes the canonical PNG
        bucket.buffers.push(pngBuf)
        bucket.files.push(pngPath)
        bucket.carInfo = carInfo
        bucket.device = device

        for (const [i, patch] of skySweep.entries()) {
          await page.evaluate((p) => { const e = globalThis.engine; if ('fadeHi' in p) e.style.fadeRange.hi = p.fadeHi; e.style.setSky(p); e.taa?.reset?.(); e.volClouds?.reset?.() }, { ...(skyPatch ?? {}), ...patch })
          await page.evaluate((frames) => new Promise((done) => { let n = 0; const t = () => (++n >= frames ? done() : requestAnimationFrame(t)); requestAnimationFrame(t) }), Number(arg('sweep-frames', '120')))
          const sweepPng = await page.screenshot({ type: 'png', timeout: 120_000 })
          if (has('sweep-save')) writeFileSync(join(outDir, `${stem}-sweep${i}.png`), sweepPng)
          const m = measureFrame(sweepPng, cam.patches)
          console.log(`  sweep ${i} ${cam.name.padEnd(14)} ${JSON.stringify(patch)}  zenith=(${formatRgb(m.skyZenithRgb)}) horiz=(${formatRgb(m.horizonBandRgb)}) nw=${(m.horizonNearWhiteShare * 100).toFixed(1)}%` + (m.carHoodRgb ? ` hood=(${formatRgb(m.carHoodRgb)}) top5=(${formatRgb(m.carHoodTop5Rgb)})` : ''))
        }
        if (skySweep.length) await page.evaluate((p) => { const e = globalThis.engine; e.style.resetSky(); if (p) e.style.setSky(p) }, skyPatch)

        const elapsed = ((Date.now() - tCam) / 1000).toFixed(1)
        console.log(
          `  ${cam.name.padEnd(16)} ${elapsed.padStart(5)}s  eyeY=${camGround.eyeY}(g=${camGround.groundM})  zenith=(${formatRgb(metrics.skyZenithRgb)})  horiz=(${formatRgb(metrics.horizonBandRgb)}) nw=${(metrics.horizonNearWhiteShare * 100).toFixed(1)}%` +
          (metrics.carHoodRgb ? `  hood=(${formatRgb(metrics.carHoodRgb)}) top5=(${formatRgb(metrics.carHoodTop5Rgb)})` : '') +
          `  grey=${(metrics.greyShare * 100).toFixed(1)}% vivid=${(metrics.vividShare * 100).toFixed(1)}%` +
          (carInfo ? `  car=${carInfo.model}@${carInfo.screenNorm?.join(',') ?? '?'}[${carInfo.probeSource ?? '?'}]` : ''),
        )
      }

      for (const cam of selected) {
        try {
          await captureCamera(cam)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/WebGPU device lost|Target crashed|Target page, context or browser has been closed/i.test(msg)) {
            console.warn(`  warn ${cam.name}: ${msg} — reopening fresh WebGPU context and retrying camera once`)
            await session.context.close().catch(() => {})
            session = await openSession()
            contexts.push({ pageErrors: session.pageErrors, contributed: false })
            await captureCamera(cam)
          } else {
            throw err
          }
        }
        contexts.at(-1).contributed = true
      }

      if (session.pageErrors.length) console.error(`  session ${r} had ${session.pageErrors.length} page error(s): ${session.pageErrors[0]}`)
      await session.context.close()
      if (poses) checkBuildingContexts(contexts)
    }

    // Write canonical <camera>.png / <camera>.json (for repeat > 1) + side-by-side plates + summary.json.
    const summary = {
      commit: site.commit ?? 'unknown',
      ...source,
      prefs,
      profile: profileName,
      query: queryStr,
      repeat,
      outDir,
      timestamp: new Date().toISOString(),
      cameras: {},
    }

    console.log('\n=== Summary ===')
    for (const cam of selected) {
      const bucket = byCamera.get(cam.name)
      const pairDiffs = []
      for (let i = 0; i < bucket.buffers.length; i++) {
        for (let j = i + 1; j < bucket.buffers.length; j++) {
          pairDiffs.push({ pair: [i + 1, j + 1], ...diffPngBuffers(bucket.buffers[i], bucket.buffers[j], 2) })
        }
      }
      const agg = summarizeRepeats(bucket.runs, pairDiffs)
      const canonicalPng = join(outDir, `${cam.name}.png`)
      if (repeat > 1) {
        copyFileSync(bucket.files[0], canonicalPng)
        writeFileSync(join(outDir, `${cam.name}.json`), `${JSON.stringify({
          camera: cam.name,
          description: cam.description,
          commit: site.commit ?? 'unknown',
          ...source,
          prefs,
          profile: profileName,
          query: queryStr,
          files: bucket.files,
          plates: cam.plates,
          car: bucket.carInfo,
          live: bucket.live, // what style-c-sky's night judge reads (giActive)
          summary: agg,
          runs: bucket.runs,
        }, null, 2)}\n`)
      }

      let vsPlate = null
      if (platesDir && cam.plates.primary) {
        const plateFile = findPlateFile(platesDir, cam.plates.primary)
        if (plateFile) {
          vsPlate = join(outDir, `${cam.name}-vs-plate.png`)
          stitchSideBySide(canonicalPng, plateFile, vsPlate)
        } else {
          console.log(`  note: plate ${cam.plates.primary} not found under ${platesDir}`)
        }
      }

      summary.cameras[cam.name] = { files: bucket.files, vsPlate, plates: cam.plates, car: bucket.carInfo, summary: agg }
      const spreadNote = repeat > 1
        ? `  spread: nw=${(agg.horizonNearWhiteShare.spread * 100).toFixed(1)}% grey=${(agg.greyShare.spread * 100).toFixed(1)}% vivid=${(agg.vividShare.spread * 100).toFixed(1)}% pxDiff=${(agg.pixelDiffBetweenRuns.changedShareMean * 100).toFixed(1)}%(max ${(agg.pixelDiffBetweenRuns.changedShareMax * 100).toFixed(1)}%)`
        : ''
      console.log(
        `  ${cam.name.padEnd(16)} zenith=${agg.skyZenithRgb.map((c) => c.mean.toFixed(0)).join(',')}` +
        ` horiz=${agg.horizonBandRgb.map((c) => c.mean.toFixed(0)).join(',')} nw=${(agg.horizonNearWhiteShare.mean * 100).toFixed(1)}%` +
        (agg.carHoodRgb ? ` hood=${agg.carHoodRgb.map((c) => c.mean.toFixed(0)).join(',')} top5=${agg.carHoodTop5Rgb.map((c) => c.mean.toFixed(0)).join(',')}` : '') +
        ` grey=${(agg.greyShare.mean * 100).toFixed(1)}% vivid=${(agg.vividShare.mean * 100).toFixed(1)}%${spreadNote}`,
      )
    }

    const summaryPath = join(outDir, 'summary.json')
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
    console.log(`\nwrote ${summaryPath}`)
  } finally {
    await browser?.close?.().catch(() => {})
    cleanup()
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  runCli().catch((err) => {
    console.error(`style-c-anchors FAILED: ${err?.stack ?? err}`)
    process.exit(1)
  })
}

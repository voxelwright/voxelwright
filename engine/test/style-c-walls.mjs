#!/usr/bin/env node
// Style C walls, round 2 (#1103): the walls nothing is known of come in the plates' family of hues, keep their light,
// and are the same colour near (core.wasm) and far (page/far.ts).
//
//   node engine/test/style-c-walls.mjs                 core.wasm and the shaders' own text, no GPU (the check)
//   node engine/test/style-c-walls.mjs --png DIR --off DIR   captured frames (style-c-anchors.mjs): skyline-day,
//                                                       hill-day-car, golden-hour; --png and --off may each be given
//                                                       more than once (the first that holds a camera is read)
//   node engine/test/style-c-walls.mjs --tiles DIR     also the city's mix of wall hues on real tiles (a release's
//                                                       tiles/0, BAY1): the 40 densest and hill-day-car's 204_263
//   node engine/test/style-c-walls.mjs --front skyline-street.png   Style C desktop anchor, High (16:9)
//   node engine/test/style-c-walls.mjs --grant grant.png   Grant Ave, midday (same pose as wet night)
//   node engine/test/style-c-walls.mjs --night-shop grant.png   Grant Ave, wet night (pose below)
//   node engine/test/style-c-walls.mjs --plates DIR    re-measure the artbook plates (private, not in the repo)
//   node engine/test/style-c-walls.mjs --self-check    the classifier and the frame judge on made-up boxes
//
// The bounds are the plates' (PLATES below, re-measured with --plates): one classifier reads a box of a facade in a
// plate and in a frame alike (box median over its lit pixels; grey under saturation 0.08, cream a warm pale under
// 0.30, else a colour).
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { Worker, parentPort, workerData } from 'node:worker_threads'
import { crc32 } from 'node:zlib'
import { farShader } from './style-c-city.mjs'
import { decodePng } from './sf-towers.mjs'

const here = new URL('..', import.meta.url).pathname
const repo = resolve(here, '..')
const args = process.argv.slice(2)
const many = (name) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []))
const arg = (name, fallback) => many(name)[0] ?? fallback
const captureFlags = ['--front', '--grant', '--night-shop']
function missingCapture(argv) {
  return argv.find((flag, i) => captureFlags.includes(flag) && (!argv[i + 1] || argv[i + 1].startsWith('--')))
}

// ---------------------------------------------------------------------------------------------------------------
// The plates and what they measure.

/** Day plates and the facade boxes read in each ([x0, y0, x1, y1] on the 2720x1530 originals): plain wall between
 * windows, no trim, sky, car or shadow. Colour codes as in the artbook's mapping. */
export const PLATES = {
  'W-01': { file: 'watermarked_img_17452173723799370393.jpg', boxes: [[5, 500, 50, 580], [220, 10, 290, 50], [600, 110, 635, 170], [612, 400, 660, 480], [930, 300, 990, 340], [1160, 380, 1200, 420], [935, 560, 995, 640], [1180, 505, 1230, 535], [1450, 870, 1490, 900], [1595, 760, 1620, 800], [1670, 840, 1690, 870], [1770, 810, 1800, 850], [1915, 830, 1945, 850], [2030, 860, 2060, 880], [1210, 360, 1250, 390], [2335, 900, 2360, 950], [2425, 630, 2445, 690], [2565, 620, 2595, 680], [2215, 760, 2240, 790]] },
  'DR-02': { file: 'watermarked_img_16239427398418894137.jpg', boxes: [[10, 450, 40, 500], [610, 370, 650, 410], [565, 830, 595, 880], [930, 550, 960, 570], [1035, 665, 1055, 700], [850, 880, 880, 920], [1162, 850, 1180, 880], [1190, 900, 1230, 940], [2420, 740, 2440, 800], [2040, 950, 2070, 1000], [1950, 920, 1970, 960]] },
  'W-04': { file: 'watermarked_img_11351837809035307167.jpg', boxes: [[155, 640, 205, 690], [610, 100, 640, 140], [640, 480, 670, 520], [1155, 380, 1175, 410], [940, 520, 990, 560], [1180, 600, 1200, 640], [1370, 770, 1400, 810], [1560, 870, 1580, 910], [1600, 740, 1620, 780], [1630, 630, 1660, 650], [1760, 665, 1790, 700], [1410, 520, 1450, 550]] },
  'C-04': { file: 'watermarked_img_14290160832251433063.jpg', boxes: [[100, 550, 150, 600], [720, 600, 760, 640], [700, 320, 760, 360], [1365, 500, 1395, 540], [1660, 520, 1690, 550], [1750, 550, 1790, 580], [1860, 610, 1900, 630]] },
}
/** What --plates measured on those boxes (December 10, 2026): boxes read, neutral (grey or cream) among them, and
 * coloured boxes in OFF_PLATE hue bands. */
export const PLATE_MEASURES = {
  'W-01': { boxes: 19, neutral: 1, offPlate: 0 },
  'DR-02': { boxes: 11, neutral: 0, offPlate: 0 },
  'W-04': { boxes: 12, neutral: 1, offPlate: 0 },
  'C-04': { boxes: 7, neutral: 1, offPlate: 0 },
}
/** Hue bands (degrees) no coloured facade box on the plates falls in: between their bluest wall (219) and their
 * pinkest (308) lie indigo, violet and magenta; between their yellowest (43) and their mint (127), lemon and lime. */
export const OFF_PLATE = [[225, 300], [52, 90]]
/** The bake's share of grey guesses (bake.py: one in five). #1103 keeps them, which puts the city's guessed walls just
 * over the plates' neutral bound (16.5%): a named exception (KEPT_GREYS) the check prints, for the lead to settle. */
const BAKE_GREY_SHARE = 1 / 5

const pooled = Object.values(PLATE_MEASURES).reduce((a, m) => ({ boxes: a.boxes + m.boxes, neutral: a.neutral + m.neutral, offPlate: a.offPlate + m.offPlate }), { boxes: 0, neutral: 0, offPlate: 0 })
/** Wilson 95% interval of k in n. */
export function wilson(k, n, z = 1.96) {
  const p = k / n, d = 1 + (z * z) / n, c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d
  return [Math.max(0, c - h), Math.min(1, c + h)]
}
const [neutralLo, neutralHiPlates] = wilson(pooled.neutral, pooled.boxes)
/** Bounds from the plates: the 95% intervals of their pooled boxes. The value tolerance is twice the largest
 * difference of a box's value between repeat captures of hill-day-car (0.012, p2c3f-v14 r0 to r2), rounded up. */
export const BOUNDS = Object.freeze({
  neutralMin: neutralLo,
  neutralMax: neutralHiPlates,
  offPlateMax: wilson(pooled.offPlate, pooled.boxes)[1],
  valueTol: 0.02,
})
/** The exception: the guessed walls' neutral share may reach the bake's grey share, which #1103 keeps. */
export const KEPT_GREYS = BAKE_GREY_SHARE

// ---------------------------------------------------------------------------------------------------------------
// One classifier for plates and frames.

export function hsv([r, g, b]) {
  const hi = Math.max(r, g, b), lo = Math.min(r, g, b), d = hi - lo
  let h = 0
  if (d > 0) h = hi === r ? ((g - b) / d) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [(h * 60 + 360) % 360, hi > 0 ? d / hi : 0, hi]
}
/** A box's median colour (0 to 1 a channel) over its pixels with a channel at 0.35 or more (no deep shadow). */
export function boxMedian({ w, data, ch }, [x0, y0, x1, y1]) {
  const rs = [], gs = [], bs = []
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const o = (y * w + x) * ch, r = data[o] / 255, g = data[o + 1] / 255, b = data[o + 2] / 255
    if (Math.max(r, g, b) < 0.35) continue
    rs.push(r); gs.push(g); bs.push(b)
  }
  if (!rs.length) return null
  const med = (a) => { a.sort((p, q) => p - q); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2 }
  return [med(rs), med(gs), med(bs)]
}
export function classify(rgb) {
  const [h, s, v] = hsv(rgb)
  const kind = s < 0.08 ? 'grey' : h >= 10 && h <= 65 && s < 0.3 && v >= 0.45 ? 'cream' : 'colour'
  return { kind, h, s, v }
}
export const offPlate = (h) => OFF_PLATE.some(([a, b]) => h >= a && h < b)

/** A plate's or frame's boxes: their colours, the neutral share and the coloured boxes off the plates' hues. */
export function measureBoxes(img, boxes) {
  const read = boxes.map((b) => ({ box: b, rgb: boxMedian(img, b) })).filter((r) => r.rgb).map((r) => ({ ...r, ...classify(r.rgb) }))
  const coloured = read.filter((r) => r.kind === 'colour')
  return { read, boxes: read.length, neutral: read.length - coloured.length, offPlate: coloured.filter((r) => offPlate(r.h)).length, coloured: coloured.length }
}

// ---------------------------------------------------------------------------------------------------------------
// Frames (--png).

/** Wall boxes in the 3384x1289 desktop-ultrawide anchor frames (style-c-anchors.mjs), on faces the camera sees in
 * every capture: hill-day-car (W-01), skyline-day (DR-02, W-01), golden-hour (C-04). */
export const FRAMES = {
  'hill-day-car': [[540, 140, 600, 290], [565, 430, 640, 590], [1010, 420, 1060, 445], [2760, 420, 2840, 590], [2780, 30, 2880, 170], [2920, 300, 3100, 345], [2150, 330, 2200, 450], [2250, 120, 2300, 230], [2870, 600, 2950, 650]],
  'skyline-day': [[10, 750, 170, 800], [310, 550, 370, 590], [215, 605, 255, 635], [830, 550, 890, 595], [1300, 650, 1360, 700], [2430, 610, 2490, 690], [2520, 640, 2600, 690], [3140, 860, 3290, 940], [2450, 850, 2490, 920], [1640, 920, 1800, 990], [2060, 920, 2080, 990]],
  'golden-hour': [[740, 480, 760, 560], [660, 860, 730, 950], [260, 560, 300, 620], [2250, 880, 2330, 960], [2500, 120, 2530, 240], [2840, 480, 2880, 600], [3000, 980, 3200, 1040], [2120, 880, 2200, 960], [880, 880, 920, 960]],
}

/** The fails of one camera's frame: hues off the plates, too many pale walls, walls darker than with the style off. */
export function judgeFrame(on, off) {
  const fails = []
  // A camera none of whose boxes could be read (every one in deep shadow, or the frame black) proves nothing: a fail.
  if (!on.boxes) fails.push('no wall box could be read (all under the 0.35 light floor)')
  if (on.coloured && on.offPlate / on.coloured > BOUNDS.offPlateMax) {
    const which = on.read.filter((r) => r.kind === 'colour' && offPlate(r.h)).map((r) => `H${r.h.toFixed(0)}`).join(' ')
    fails.push(`${on.offPlate} of ${on.coloured} coloured walls in hues the plates never paint (${which}; max share ${BOUNDS.offPlateMax.toFixed(3)})`)
  }
  const share = on.neutral / Math.max(on.boxes, 1)
  if (share > BOUNDS.neutralMax) fails.push(`${(share * 100).toFixed(0)}% of walls white, grey or cream (max ${(BOUNDS.neutralMax * 100).toFixed(0)}%)`)
  let drop = null
  if (off) {
    const diffs = on.read.map((r) => { const o = off.read.find((q) => q.box === r.box); return o ? r.v - o.v : null }).filter((d) => d !== null).sort((a, b) => a - b)
    drop = diffs.length ? diffs[diffs.length >> 1] : null
    if (on.boxes && !diffs.length) fails.push('no wall box could be read in both this frame and the style-off one')
    if (drop !== null && drop < -BOUNDS.valueTol) fails.push(`walls darker than with the style off: median value ${drop >= 0 ? '+' : ''}${drop.toFixed(3)} (min -${BOUNDS.valueTol})`)
  }
  return { fails, share, drop }
}

function readPng(file) {
  const { w, h, data } = decodePng(readFileSync(file))
  return { w, h, data, ch: data.length / (w * h) }
}

// Daytime Grant at 12:30. Trace the pitched row of canvas across the
// near join. Both sections should share one striped fabric.
function checkGrant(file) {
  const { w, h, data, ch } = readPng(file)
  if (Math.abs(w / h - 16 / 9) > 0.01 || w < 1280) throw Error('Use the desktop Grant view at 16:9')
  let gap = 0, run = 0, orange = 0, blue = 0, cream = 0
  for (let x = Math.round(w * 0.07); x < w * 0.129; x++) {
    const y = Math.round(h * 0.483 + (x - w * 0.07) * 0.11)
    const i = (y * w + x) * ch
    const r = data[i], g = data[i + 1], b = data[i + 2]
    run = r + g + b < 180 ? run + 1 : 0
    gap = Math.max(gap, run)
    if (r > b + 70) orange++
    if (r > 150 && g > 140 && b > 100) cream++
    if (b > r + 70) blue++
  }
  let sky = 0, tower = 0
  for (let y = Math.round(h * 0.22); y < h * 0.271; y++) {
    for (let x = Math.round(w * 0.537); x < w * 0.618; x++) {
      const i = (y * w + x) * ch
      if (data[i+2] > data[i]+22 && data[i+1] > data[i]+13) sky++
      if (data[i] > data[i+2]+50) tower++
    }
  }
  console.log(`Grant canopy gap: ${gap}px, mismatched fabric: ${Math.min(orange,blue)}px, wall painting: ${sky} blue and ${tower} red pixels`)
  if (Math.min(orange, blue) > w / 500) throw Error('Canopy colour changes in the middle of the shop')
  if (gap > w / 500 || Math.min(cream, Math.max(orange, blue)) < w * 0.01) throw Error('The two awning hems do not meet')
  if (Math.min(sky, tower) < w * h * 0.00005) throw Error('Missing bridge painting above the Grant roofline')
}

// Grant at [52250.5, 23.6, 66732.6], yaw 144, pitch 11, fov 60, 22:00, rain 0.8.
// The left shop should show distinct fittings across several shelf heights. The previous
// emission covered all of them with yellow glass and horizontal blinds.
function checkNightShop(file) {
  const { w, h, data, ch } = readPng(file)
  if (Math.abs(w / h - 16 / 9) > 0.01 || w < 1280) throw Error('Use the desktop Grant view at 16:9')
  // Thin horizontal slices across both shelves. A single row through the gap
  // between two bottle tops used to fail even with many distinct silhouettes.
  let rows = 0, detailed = 0
  for (let y = Math.round(h * 0.642); y < h * 0.737; y += Math.round(h / 288)) {
    let edges = 0, previous = 0
    for (let x = Math.round(w * 0.02); x < w * 0.094; x += Math.round(w / 384)) {
      let red = 0, n = 0
      for (let j = y; j < y + Math.round(h / 173); j++) {
        red += data[(j * w + x) * ch]
        n++
      }
      if (previous && Math.abs(previous - red / n) > 24) edges++
      previous = red / n
    }
    if (edges >= 3) detailed++
    rows++
  }
  // A capture taken before the night shader is ready still has visible shelves.
  // Require warm backlighting in the gap to their right as well.
  let warm = 0, samples = 0
  for (let y = Math.round(h * 0.63); y < h * 0.69; y++) {
    for (let x = Math.round(w * 0.11); x < w * 0.16; x++) {
      const i = (y * w + x) * ch
      if (data[i] > 90 && data[i] > data[i + 2] + 32) warm++
      samples++
    }
  }
  if (warm * 2 < samples) throw Error('The display is not lit')
  let glowing = 0
  for (let x = Math.round(w * 0.06); x < w * 0.17; x++) {
    const i = (Math.round(h * 0.477) * w + x) * ch
    if (data[i] > 200 && data[i + 1] < 45 && data[i + 2] < 45) glowing++
  }
  // Both vertical sides of the neon blade should be visible across most of
  // its height. A warm street lamp or one coincidental blue reflection fails.
  let neon = 0
  for (let y = Math.round(h * 0.32); y < h * 0.44; y++) {
    let left = Infinity, right = -Infinity
    for (let x = Math.round(w * 0.349); x < w * 0.425; x++) {
      const i = (y * w + x) * ch
      if (data[i + 2] > 180 && data[i + 1] > 180 && data[i + 2] > data[i] + 36) {
        left = Math.min(left, x)
        right = Math.max(right, x)
      }
    }
    if (right - left >= w * 0.022) neon++
  }
  console.log(`Grant display: ${detailed}/${rows} rows with distinct fittings, ${glowing} luminous red canopy pixels, ${neon} rows with neon edging`)
  // Crimson paint should be darker than lit apartment panes, and pale
  // casings on the opposite blue facade must still be readable at night.
  let red = 0, casing = 0
  for (let y = Math.round(h * 0.18); y < h * 0.48; y++) {
    for (let x = Math.round(w * 0.863); x < w * 0.996; x++) {
      const i = (y * w + x) * ch
      if (data[i] > 180 && data[i+1] < 80 && data[i+2] < 80) red++
    }
  }
  for (let y = Math.round(h * 0.122); y < h * 0.353; y++) {
    for (let x = Math.round(w * 0.24); x < w * 0.323; x++) {
      const i = (y * w + x) * ch
      if (data[i] > 55 && data[i + 1] > 55 && data[i + 2] > 65) casing++
    }
  }
  if (red > w * h * 0.001 || casing < w * h * 0.002) throw Error('Bright red paint or lost window casings at night')
  if (neon < 0.08 * h) throw Error('The blade sign has no continuous illuminated outline')
  if (detailed * 2 < rows || glowing > 0.01 * w) throw Error('Expected visible shelf fittings and non-luminous fabric')
}

// Skyline-street, lower right display. The tall cyan slits in angled glass
// were sky visible through two separate hits on a single stepped pane. A
// normal display can have dark mullions, but no repeated bright sky stripes.
function checkDisplay(file) {
  const { w, h, data, ch } = readPng(file)
  if (Math.abs(w / h - 16 / 9) > 0.01 || w < 1280) throw Error('Use the desktop skyline-street anchor at 16:9')
  let stripes = 0, glass = 0, columns = 0, prevBright = false
  for (let x = Math.round(0.81 * w); x < 0.92 * w; x++) {
    let bright = 0, dark = 0, count = 0
    for (let y = Math.round(0.7 * h); y < 0.83 * h; y++) {
      const i = (y * w + x) * ch
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
      if (b > 165 && b > r + 35 && g > r + 20) bright++
      if (b < 135 && r < 100 && g < 95 && b > r + 5) dark++
      count++
    }
    const sky = bright > count / 2
    if (sky && !prevBright) stripes++
    prevBright = sky
    if (dark > count / 2) glass++
    columns++
  }
  console.log(`Columbus display: ${stripes} vertical sky stripes, ${glass}/${columns} dark glazed columns`)
  if (stripes > 0 || glass * 2 < columns) throw Error('Expected a glazed shopfront without sky slits')
  // Follow the projected valance across the deli. The old patch of checked
  // canvas did not reach both ends and had no alternating stripes at eye level.
  let last = 0, bands = 0
  for (let x = Math.round(w * 0.594); x < w * 0.765; x++) {
    const y = Math.round(h * (0.584 + (x / w - 0.594) * 0.21))
    const i = (y * w + x) * ch
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
    const stripe = r > 135 && g > 135 && b > 98 ? 1 : g > r * 1.5 && g > 47 && b < 120 ? -1 : 0
    if (stripe && stripe !== last) { bands++; last = stripe }
  }
  console.log(`Columbus deli: ${bands} alternating canvas stripes`)
  if (bands < 10) throw Error('The striped valance does not span the deli')
  // A wire or rail has two neighbours along its axis. The old screen-door
  // fade of a thin window frame left isolated bright and dark pixels instead.
  const green = (x, y) => data[(y * w + x) * ch + 1]
  let isolated = 0, area = 0
  for (let y = Math.round(h * 0.32); y < h * 0.49; y++) {
    for (let x = Math.round(w * 0.171); x < w * 0.277; x++) {
      const g = green(x, y)
      let contrast = 0
      for (const d of [-1, 1]) {
        if (Math.abs(g - green(x + d, y)) > 80) contrast++
        if (Math.abs(g - green(x, y + d)) > 80) contrast++
      }
      if (contrast >= 3) isolated++
      area++
    }
  }
  console.log(`Columbus upper windows: ${isolated}/${area} isolated pixels`)
  if (isolated > area / 100) throw Error('Speckled distant window trim')
  // Across the fascia subtitle there should be only gold lettering on green.
  // A white cornice poking through the sign covers most of a column.
  for (let x = Math.round(0.747 * w); x < 0.78 * w; x++) {
    let trim = 0
    for (let y = Math.round(0.517 * h); y < 0.535 * h; y++) {
      const i = (y * w + x) * ch
      if (data[i] > 90 && data[i + 1] > 90 && data[i + 2] > 90) trim++
    }
    if (trim > 0.012 * h) throw Error('Trim crosses the shop sign at column ' + x)
  }
}

function findFrame(dirs, cam) {
  for (const d of dirs) { const f = d.endsWith('.png') ? d : join(d, `${cam}.png`); if (existsSync(f) && (d.endsWith('.png') ? d.includes(cam) : true)) return f }
  return null
}

function frames() {
  const on = many('--png'), off = many('--off')
  let failed = 0, read = 0
  for (const [cam, boxes] of Object.entries(FRAMES)) {
    const f = findFrame(on, cam)
    if (!f) { console.log(`  --  ${cam}: no frame`); continue }
    read++
    const m = measureBoxes(readPng(f), boxes)
    const o = findFrame(off, cam), mo = o ? measureBoxes(readPng(o), boxes) : null
    const { fails, share, drop } = judgeFrame(m, mo)
    const hues = m.read.map((r) => (r.kind === 'colour' ? `H${r.h.toFixed(0)}` : r.kind)).join(' ')
    console.log(`  ${fails.length ? 'FAIL' : 'ok  '} ${cam}: ${hues}; pale ${(share * 100).toFixed(0)}%; value vs off ${drop === null ? 'n/a (no --off frame)' : `${drop >= 0 ? '+' : ''}${drop.toFixed(3)}`}`)
    for (const x of fails) console.log(`         ${x}`)
    if (fails.length) failed++
  }
  if (!read) { console.error('style-c-walls --png: none of skyline-day, hill-day-car, golden-hour found'); process.exit(2) }
  console.log(`style-c-walls frames: ${read - failed} of ${read} cameras pass`)
  process.exit(failed ? 1 : 0)
}

// ---------------------------------------------------------------------------------------------------------------
// Plates (--plates DIR).

function readJpeg(file) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  if (probe.status !== 0) throw new Error(`ffprobe ${file}: ${probe.stderr}`)
  const [w, h] = probe.stdout.trim().split(',').map(Number)
  const raw = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: w * h * 3 + 1024 })
  if (raw.status !== 0) throw new Error(`ffmpeg ${file}: ${raw.stderr}`)
  return { w, h, data: raw.stdout, ch: 3 }
}

function plates(dir) {
  let failed = 0
  for (const [code, { file, boxes }] of Object.entries(PLATES)) {
    const m = measureBoxes(readJpeg(join(dir, file)), boxes)
    const held = PLATE_MEASURES[code], same = held.boxes === m.boxes && held.neutral === m.neutral && held.offPlate === m.offPlate
    console.log(`  ${same ? 'ok  ' : 'DIFF'} ${code}: ${m.boxes} boxes, ${m.neutral} neutral, ${m.offPlate} off-plate; hues ${m.read.map((r) => (r.kind === 'colour' ? `H${r.h.toFixed(0)}/S${r.s.toFixed(2)}` : r.kind)).join(' ')}`)
    if (!same) { failed++; console.log(`         held ${JSON.stringify(held)}`) }
  }
  console.log(`style-c-walls plates: pooled neutral ${pooled.neutral} of ${pooled.boxes} (95% ${neutralLo.toFixed(3)} to ${neutralHiPlates.toFixed(3)}); bounds ${JSON.stringify(BOUNDS)}`)
  process.exit(failed ? 1 : 0)
}

// ---------------------------------------------------------------------------------------------------------------
// Self-check (--self-check): the classifier and the judge on boxes of known colour.

function selfCheck() {
  const fails = []
  for (const flag of captureFlags) {
    if (!missingCapture([flag]) || !missingCapture([flag, '--tiles']) || missingCapture([flag, 'street.png'])) {
      fails.push(`${flag} must require an image path`)
    }
  }
  const swatch = (rgb) => ({ w: 4, h: 4, ch: 3, data: Uint8Array.from({ length: 48 }, (_, i) => Math.round(rgb[i % 3] * 255)) })
  const kindOf = (rgb) => classify(boxMedian(swatch(rgb), [0, 0, 4, 4])).kind
  for (const [rgb, want] of [[[0.8, 0.8, 0.79], 'grey'], [[0.93, 0.88, 0.76], 'cream'], [[0.85, 0.55, 0.7], 'colour'], [[0.3, 0.3, 0.8], 'colour'], [[0.85, 0.85, 0.45], 'colour']]) {
    if (kindOf(rgb) !== want) fails.push(`${rgb} read ${kindOf(rgb)}, not ${want}`)
  }
  if (!offPlate(hsv([0.3, 0.3, 0.8])[0]) || !offPlate(hsv([0.85, 0.85, 0.45])[0]) || offPlate(hsv([0.85, 0.55, 0.7])[0])) fails.push('the off-plate bands do not hold indigo and lemon out and pink in')
  const box = (v, h) => ({ box: [h, v], v, h, kind: 'colour' })
  const set = (rs) => ({ read: rs, boxes: rs.length, neutral: 0, coloured: rs.length, offPlate: rs.filter((r) => offPlate(r.h)).length })
  if (!judgeFrame(set([box(0.8, 240), box(0.8, 30)]), null).fails.length) fails.push('the judge passed an indigo wall')
  const a = [box(0.7, 30), box(0.7, 200)], b = [box(0.8, 30), box(0.8, 200)]
  b.forEach((r, i) => { r.box = a[i].box })
  if (!judgeFrame(set(a), set(b)).fails.length) fails.push('the judge passed walls 0.1 darker than with the style off')
  if (judgeFrame(set(b), set(b)).fails.length) fails.push('the judge failed walls as light as with the style off')
  if (!judgeFrame(set([]), null).fails.length) fails.push('the judge passed a frame with no readable wall')
  const dark = set([box(0.7, 30)]); dark.read[0].box = ['elsewhere']
  if (!judgeFrame(dark, set(b)).fails.length) fails.push('the judge passed a frame with no wall read in the style-off one too')
  // The city's mix (--tiles): a street all gold and orange fails, a coastal mix passes.
  const mono = Array.from({ length: 100 }, (_, i) => (i % 3 ? 3 : 2)), mixed = Array.from({ length: 100 }, (_, i) => [3, 1, 2, 13, 14, 23, 9, 0][i % 8])
  if (!judgeMix(mono, 'made-up').length) fails.push('the mix judge passed a street of gold and orange')
  if (judgeMix(mixed, 'made-up').length) fails.push(`the mix judge failed a coastal mix: ${judgeMix(mixed, 'made-up')}`)
  if (!judgeMix([...mixed.slice(0, 99), 4], 'made-up', true).length) fails.push('the mix judge passed a lemon wall')
  for (const f of fails) console.log(`  FAIL ${f}`)
  console.log(`style-c-walls self-check: ${fails.length ? 'FAIL' : 'ok'}`)
  process.exit(fails.length ? 1 : 0)
}

// ---------------------------------------------------------------------------------------------------------------
// The check: core.wasm and the shaders' text.

const PLASTER = 9, WHITE = 1
const colour = (hue, tone) => 16 + (hue % 24) * 10 + (tone % 10)
const kind = (material, c) => material | (c << 8)
const hueOf = (k) => (((k >> 8) & 255) - 16) / 10 | 0
const toneOf = (k) => (((k >> 8) & 255) - 16) % 10

/** The bake's guess for a building nothing is known of (bay/bake.py), read from bake.py itself. */
function bakeGuess() {
  const src = readFileSync(join(here, 'bay/bake.py'), 'utf8')
  const list = (re) => { const m = src.match(re); if (!m) throw new Error(`bake.py: no ${re}`); return m[1].split(',').map(Number) }
  const hues = list(/hue = \[([\d,\s]+)\]\[seed % 12\]/), tones = list(/tone = \[([\d,\s]+)\]\[\(seed >> 8\) % 9\]/)
  if (!src.includes('if (seed >> 4) % 5 else PLASTER | (1 + (seed >> 12) % 3) << 8')) throw new Error('bake.py: the grey guess has changed')
  return {
    hues, tones,
    wall(seed) { return (seed >>> 4) % 5 ? kind(PLASTER, colour(hues[seed % 12], tones[(seed >>> 8) % 9])) : kind(PLASTER, 1 + ((seed >>> 12) % 3)) },
  }
}
/** The far city's wall colour and window style for a building by rule (landing/ina/looks.py), read from looks.py. */
function farLooks() {
  const src = readFileSync(join(here, 'landing/ina/looks.py'), 'utf8')
  const tuples = (name) => { const m = src.match(new RegExp(`^${name} = \\[(.*)\\]$`, 'm')); if (!m) throw new Error(`looks.py: no ${name}`); return [...m[1].matchAll(/\((\d+), (\d+), (\d+)\)/g)].map((t) => (Number(t[1]) << 16) | (Number(t[2]) << 8) | Number(t[3])) }
  const LOW = tuples('LOW'), TALL = tuples('TALL')
  for (const rule of ["pack(LOW[seed % len(LOW)]), BY_NAME['house']", "pack(LOW[(seed >> 4) % len(LOW)] if (seed >> 8) % 3 else TALL[(seed >> 4) % 5]), BY_NAME['flats']"]) {
    if (!src.includes(rule)) throw new Error(`looks.py: the rule "${rule}" has changed`)
  }
  const styles = [...src.slice(src.indexOf('STYLES = ['), src.indexOf(']\nBY_NAME')).matchAll(/'name': '(\w+)'/g)].map((m) => m[1])
  return { LOW, TALL, house: styles.indexOf('house'), flats: styles.indexOf('flats'), face: (seed, style) => (style === 'house' ? LOW[seed % LOW.length] : (seed >>> 8) % 3 ? LOW[(seed >>> 4) % LOW.length] : TALL[(seed >>> 4) % 5]) }
}

/** A raw BAY1 pack 40 m a side over flat ground (as bay.rs's `style_c_walls_tests::pack`), its buildings boxes of
 * cells; with `coarse`, the pack's coarse wall layer holds those kinds in turn. */
function bay1(rows, coarse = null) {
  const [gstep, gw, tstep, tw] = [40, 11, 20, 21], out = []
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v | 0); out.push(b) }
  const i16 = (v, n) => { const b = Buffer.alloc(2 * n); for (let i = 0; i < n; i++) b.writeInt16LE(v, 2 * i); out.push(b) }
  for (const w of [0x31594142, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, rows.length, 4 * rows.length, 0, coarse ? 1 : 0]) i32(w)
  i16(20, gw * gw); i16(120, tw * tw)
  out.push(Buffer.alloc(tw * tw, 1)); out.push(Buffer.alloc(tw * tw, 0))
  if (coarse) { const b = Buffer.alloc(2 * tw * tw); for (let i = 0; i < tw * tw; i++) b.writeUInt16LE(coarse[i % coarse.length], 2 * i); out.push(b) }
  rows.forEach((r, i) => { for (const w of [4 * i, 4, r.wall, r.trim, 30 | (26 << 8) | (1 << 16) | ((r.seed & 255) << 24), 200]) i32(w) })
  for (const r of rows) for (const v of [[r.lo[0], r.lo[1], 3], [r.hi[0], r.lo[1], 3], [r.hi[0], r.hi[1], 3], [r.lo[0], r.hi[1], 7]]) v.forEach(i32)
  return Buffer.concat(out)
}
/** Cooks a pack in core.wasm with the style on or off; its buildings' walls and its coarse wall layer. */
function cook(core, bytes, on) {
  if (on !== undefined) core.bay_style(on ? 1 : 0)
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes)
  const n = core.bay_cook(0)
  core.bay_style(0)
  if (n < 0) throw new Error('core.wasm would not cook the pack')
  const c = new Uint8Array(core.memory.buffer, core.bay_cooked(), n).slice(), v = new DataView(c.buffer), h = (i) => v.getUint32(4 * i, true)
  let o = 128 + h(27) * 8
  const walls = [], trims = []
  for (let i = 0; i < h(16); i++) { const w = v.getUint32(o + 56 * i + 8, true); walls.push(w & 0xffff); trims.push(w >>> 16) }
  o += h(16) * 56 + h(26) * 44 + h(17) * 16 + h(18) * 16 + h(19) * 32
  for (let i = 20; i <= 25; i++) o += h(i) * 4
  o += (h(12) + h(13)) * 2
  const coarse = Array.from({ length: h(15) }, (_, i) => v.getUint16(o + 2 * i, true))
  return { walls, trims, coarse }
}

/** A WGSL function of whole-number arithmetic (u32 in and out, ifs and a for) as a JavaScript one, so the check
 * runs the shader's own text. Values stay far under 2^31, so JavaScript's numbers do as u32. */
function intFn(wgsl, name, consts) {
  const start = wgsl.indexOf(`fn ${name}(`)
  if (start < 0) throw new Error(`no fn ${name} in the shader`)
  const open = wgsl.indexOf('{', start)
  let end = open, depth = 0
  for (; end < wgsl.length; end++) { if (wgsl[end] === '{') depth++; else if (wgsl[end] === '}' && --depth === 0) break }
  const sig = wgsl.slice(start, open), body = wgsl.slice(open + 1, end).replace(/\/\/[^\n]*/g, '').replace(/\b(\d+)u\b/g, '$1').replace(/\bvar\b/g, 'let')
  if (!/^[\w\s.,()+\-*/%<>=!&|;{}[\]]*$/.test(body)) throw new Error(`fn ${name} is not plain whole-number arithmetic`)
  const params = sig.slice(sig.indexOf('(') + 1, sig.lastIndexOf(')')).split(',').map((p) => p.split(':')[0].trim())
  return new Function(...Object.keys(consts), `return function ${name}(${params.join(', ')}) {${body}}`)(...Object.values(consts))
}

/** The most of a city's (or a street's) coloured plaster walls one hue may hold under Style C: the lead's bound after
 * Wave 7A-1 (#1103), where the hill-day-car street read as one amber with gold at 34% of coloured walls on the 40
 * densest tiles. Not measured on the plates (their boxes are too few to give each hue a share). */
export const MIX_MAX_SHARE = 0.22
/** The families a street's guessed walls must span (hues of the 24-step wheel, kinds.rs): warm terracotta, coral,
 * orange and blush; coastal blue; warm ochre. */
export const MIX_FAMILIES = { warm: [0, 1, 2, 23], blue: [12, 13, 14], ochre: [3] }
/** The fails of a mix of wall hues (0 to 23): one hue over `MIX_MAX_SHARE`. With `guessed` (walls the bake guessed;
 * a measured wall keeps its hue, on the plates or not), also any wall in a hue no plate paints, and a mix that does not
 * span every family in `MIX_FAMILIES`. */
export function judgeMix(hues, where, guessed = false) {
  const fails = [], n = hues.length, count = new Array(24).fill(0)
  for (const h of hues) count[h]++
  if (!n) return [`${where}: no coloured plaster wall`]
  const top = count.indexOf(Math.max(...count))
  if (count[top] / n > MIX_MAX_SHARE) fails.push(`${where}: hue ${top} holds ${(100 * count[top] / n).toFixed(1)}% of ${n} coloured walls (max ${MIX_MAX_SHARE * 100}%)`)
  const off = guessed ? hues.filter((h) => h === 4 || h === 5 || (h >= 15 && h <= 22)).length : 0
  if (off) fails.push(`${where}: ${off} coloured walls in hues no plate paints`)
  if (guessed) for (const [name, hs] of Object.entries(MIX_FAMILIES)) if (!hs.some((h) => count[h])) fails.push(`${where}: no ${name} wall among ${n} guessed ones`)
  return fails
}

/** The city's mix on real tiles: the 40 densest (by size, where the streets are) and hill-day-car's tile. */
async function tiles(core, dir, fail, notes) {
  const { readdirSync, statSync } = await import('node:fs')
  if (!existsSync(dir)) return fail(`--tiles ${dir}: no such directory`)
  const files = readdirSync(dir).filter((f) => /^-?\d+_-?\d+\.bay$/.test(f)).map((f) => ({ f, size: statSync(join(dir, f)).size })).sort((a, b) => b.size - a.size)
  const HILL = '204_263.bay'
  if (!files.some((x) => x.f === HILL)) return fail(`--tiles ${dir}: no ${HILL} (hill-day-car's tile)`)
  const hued = (k) => (k & 15) === PLASTER && (k >> 8) >= 16
  const read = (f) => {
    const bytes = readFileSync(join(dir, f))
    if (bytes.subarray(0, 4).toString() !== 'BAY1') return null
    const off = cook(core, bytes, false).walls, on = cook(core, bytes, true).walls, raw = rawRows(bytes)
    if (raw.length !== on.length) { fail(`--tiles ${f}: ${raw.length} raw rows, ${on.length} cooked buildings`); return null }
    // Guessed as bay.rs's read_bay1 has it: no evidence bit over the trim, no painted cells (the cooked wall is the
    // row's own), and a kind in the bake's guessed signature.
    const guessed = (i) => !raw[i].evidence && off[i] === (raw[i].wall & 0xffff) && bakeGuessed(off[i])
    return { all: on.filter(hued).map(hueOf), guessed: on.filter((k, i) => hued(k) && guessed(i)).map(hueOf) }
  }
  const dense = files.slice(0, 40).map((x) => read(x.f)).filter(Boolean)
  if (dense.length < 40) fail(`--tiles: only ${dense.length} of the 40 densest tiles are raw BAY1`)
  const city = dense.flatMap((t) => t.all), hill = read(HILL)
  for (const f of judgeMix(city, '40 densest tiles')) fail(f)
  for (const f of judgeMix(dense.flatMap((t) => t.guessed), '40 densest tiles, guessed walls', true)) fail(f)
  for (const f of judgeMix(hill.all, `hill-day-car's tile ${HILL}`)) fail(f)
  for (const f of judgeMix(hill.guessed, `hill-day-car's tile ${HILL}, guessed walls`, true)) fail(f)
  const share = (hs) => { const c = new Array(24).fill(0); hs.forEach((h) => c[h]++); const top = c.indexOf(Math.max(...c)); return `gold ${(100 * c[3] / hs.length).toFixed(1)}%, most hue ${top} ${(100 * c[top] / hs.length).toFixed(1)}%` }
  notes.push(`tiles: 40 densest, ${city.length} coloured plaster walls, ${share(city)}; ${HILL}: ${hill.all.length}, ${share(hill.all)}`)
}
/** A raw BAY1 pack's building rows (bay.rs `read_bay1`): each one's wall kind and whether photographs measured it. */
function rawRows(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), head = Array.from({ length: 16 }, (_, i) => v.getInt32(4 * i, true))
  const gw = head[5], tw = head[8] > 0 ? head[9] : 0
  let o = 64 + gw * gw * 2 + tw * tw * 2 + tw * tw * 2 + (head[15] & 1 ? tw * tw * 2 : 0)
  return Array.from({ length: head[12] }, (_, i) => ({ wall: v.getInt32(o + 24 * i + 8, true), evidence: ((v.getInt32(o + 24 * i + 12, true) >>> 16) & 1) === 1 }))
}
/** Whether a wall kind is one the bake's guess gives (bay.rs `style_c_guessed`), from bake.py's own lists. */
let bakeGuessed = () => false

async function check() {
  const fails = [], notes = []
  const fail = (x) => fails.push(x)
  const { palette } = await import('../page/palette.ts')
  const pal = palette()
  const lin = (c) => [pal[c * 4], pal[c * 4 + 1], pal[c * 4 + 2]]
  const srgb = (rgb) => rgb.map((x) => Math.max(0, x) ** (1 / 2.2))

  // Linear sRGB -> OKLab chroma (Ottosson 2020) for Plaster & Chrome truthful-chroma checks (#2648).
  const oklabChroma = ([r, g, b]) => {
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
    const bk = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    return Math.hypot(a, bk)
  }

  // Plaster & Chrome (#2648): no daytime wall-value lift hack in PAINT (walls keep their truthful tones).
  const paint = (search) => {
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `for (const [k, v] of Object.entries({ location: { search: ${JSON.stringify(search)} }, navigator: { maxTouchPoints: 0, userAgent: 'node' }, screen: { width: 1728, height: 924 }, GPUBufferUsage: {}, GPUTextureUsage: {}, GPUShaderStage: {}, GPUMapMode: {} })) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); process.stdout.write((await import(${JSON.stringify(new URL('../page/march.ts', import.meta.url).href)})).PAINT)`], { encoding: 'utf8', maxBuffer: 1 << 24 })
    if (r.status !== 0) throw new Error(`building the march's PAINT failed: ${r.stderr}`)
    return r.stdout
  }
  const liftAt = (wgsl) => { const m = wgsl.match(/base = looks\.palette\[ci\]\.rgb \* select\(1\.0, 1\.0 \+ ([\d.]+) \* \(1\.0 - clamp\(g\.weather\.z \* 3\.0, 0\.0, 1\.0\)\), stuff == 9u && ci >= 16u && \(ci - 16u\) % 10u >= 2u && \(ci - 16u\) % 10u <= 3u\)/); return m ? 1 + Number(m[1]) : 1 }
  const lift = liftAt(paint(''))
  if (lift !== 1 || liftAt(paint('?style=c')) !== 1 || liftAt(paint('?style=default')) !== 1) fail(`the march must not apply the removed Style C wall lift (got ${lift.toFixed(4)})`)
  const drawn = (k) => srgb(lin((k >> 8) & 255))

  // The near: each wall of a guess, alone on a pack (no neighbours to move it), and a surveyed or photographed one.
  const wasm = resolve(here, arg('--wasm', 'page/core.wasm'))
  const module = new WebAssembly.Module(readFileSync(wasm))
  const core = new WebAssembly.Instance(module, {}).exports
  const guess = bakeGuess()
  bakeGuessed = (k) => (k & 15) === PLASTER && (k >> 8) >= 16 && guess.hues.includes(hueOf(k)) && guess.tones.includes(toneOf(k))
  const lone = (wall, trim = kind(PLASTER, WHITE)) => bay1([{ lo: [100, 100], hi: [176, 300], wall, trim, seed: 7 }])
  const near = new Map(), offPlateHue = (h) => h === 4 || h === 5 || (h >= 15 && h <= 22)
  const guessed = [...new Set(guess.hues)].flatMap((h) => [...new Set(guess.tones)].map((t) => kind(PLASTER, colour(h, t))))
  // A fresh Wasm instance must also style raw packs before any call to bay_style (off-plate guess remaps hue while keeping tone).
  const probe = lone(kind(PLASTER, colour(4, 0)))
  const initial = cook(core, probe).walls[0]
  if (initial !== cook(core, probe, true).walls[0] || initial === cook(core, probe, false).walls[0]) fail('a fresh core must cook Style C walls')
  // A replacement reads raw tiles. Its paint must match the page even when the core defaults to the other look.
  for (const [search, on] of [['', true], ['?style=default', false]]) {
    const worker = new Worker(new URL(import.meta.url), { workerData: { search, module, probe } })
    const [walls] = await once(worker, 'message')
    const want = cook(core, probe, on).walls[0]
    if (walls.some(w => w !== want)) fail(`${search || 'normal launch'}: initial and replacement walls ${walls} must both be ${want}`)
  }
  for (const k of guessed) {
    const on = cook(core, lone(k), true).walls[0], off = cook(core, lone(k), false).walls[0]
    near.set(k, on)
    if (off !== k) fail(`style off: a guessed wall ${hueOf(k)}/${toneOf(k)} came out ${off} (want it as baked)`)
    if (offPlateHue(hueOf(on))) fail(`a guessed hue ${hueOf(k)} wall stays off the plates as hue ${hueOf(on)}`)
    if (toneOf(on) !== toneOf(k)) fail(`a guessed ${hueOf(k)}/${toneOf(k)} wall changed tone to ${toneOf(on)}`)
    const cOn = oklabChroma(lin((on >> 8) & 255))
    if (cOn > 0.07) fail(`a guessed ${hueOf(k)}/${toneOf(k)} wall exceeds real SF pale chroma (C=${cOn.toFixed(4)} > 0.07)`)
    const [, , vOn] = hsv(drawn(on)), [, , vOff] = hsv(drawn(k))
    if (vOn < vOff - 1e-4) fail(`a guessed ${hueOf(k)}/${toneOf(k)} wall is drawn darker under Style C (value ${vOn.toFixed(3)} against ${vOff.toFixed(3)})`)
  }
  // Measured walls keep both their exact hue and exact truthful tone; photographs say so by the evidence bit over the trim.
  let measured = 0
  for (let h = 0; h < 24; h++) for (const t of [0, 1, 2, 7]) {
    const k = kind(PLASTER, colour(h, t)), on = cook(core, lone(k, kind(PLASTER, WHITE) | (1 << 16)), true).walls[0]
    measured++
    if (on !== k) fail(`a measured wall of hue ${h} (tone ${t}) came out hue ${hueOf(on)} (tone ${toneOf(on)})`)
    const [, , vOn] = hsv(drawn(on)), [, , vOff] = hsv(drawn(k))
    if (vOn < vOff - 1e-4) fail(`a measured ${h}/${t} wall is drawn darker under Style C (value ${vOn.toFixed(3)} against ${vOff.toFixed(3)})`)
  }
  // A guess that moves to a hue its trim already has: the trim goes white, so the two still part.
  const lemon = cook(core, lone(kind(PLASTER, colour(4, 0)), kind(PLASTER, colour(13, 0))), true)
  if (lemon.walls[0] !== kind(PLASTER, colour(13, 0)) || lemon.trims[0] !== kind(PLASTER, WHITE)) fail(`a lemon guess with cerulean trim came out wall ${lemon.walls[0] >> 8}, trim ${lemon.trims[0] >> 8} (want cerulean ${colour(13, 0)} and white trim)`)
  // A street of guesses wall to wall: moved apart by the nudge, never back off the plates, keeping truthful tones.
  const street = Array.from({ length: 12 }, (_, i) => ({ lo: [i * 30, 100], hi: [i * 30 + 30, 300], wall: guessed[(i * 5) % guessed.length], trim: kind(PLASTER, WHITE), seed: i * 37 }))
  const moved = cook(core, bay1(street), true).walls
  for (const [i, k] of moved.entries()) {
    if (offPlateHue(hueOf(k))) fail(`on a street, guessed wall ${i} is hue ${hueOf(k)}, off the plates`)
    if (toneOf(k) !== toneOf(street[i].wall)) fail(`on a street, guessed wall ${i} changed tone from ${toneOf(street[i].wall)} to ${toneOf(k)}`)
  }
  // The coarse wall layer (what far cells of the pack draw) takes each wall as the near does.
  const coarse = cook(core, bay1([{ lo: [100, 100], hi: [176, 300], wall: guessed[0], trim: kind(PLASTER, WHITE), seed: 1 }], guessed), true).coarse
  coarse.forEach((k, i) => { const want = near.get(guessed[i % guessed.length]); if (k !== want) fail(`the coarse layer draws a ${hueOf(guessed[i % guessed.length])}/${toneOf(guessed[i % guessed.length])} wall as ${k}, the near as ${want}`) })

  // Truthful SF chroma distribution of guessed walls, over twenty thousand city numbers (#2648).
  const N = 20000, seeds = Array.from({ length: N }, (_, i) => crc32(String(100000 + i)) >>> 0)
  const chromas = []
  for (const s of seeds) {
    const k = guess.wall(s), out = (k >> 8) < 16 ? k : near.get(k)
    chromas.push(oklabChroma(lin((out >> 8) & 255)))
  }
  // The mix of the guesses alone (no neighbours to nudge them): no hue over MIX_MAX_SHARE, none off the plates, warm,
  // blue and ochre all there. Before #1103's spread, gold was half of the coloured guesses.
  const mix = seeds.map((s) => guess.wall(s)).filter((k) => (k >> 8) >= 16).map((k) => hueOf(near.get(k)))
  for (const f of judgeMix(mix, 'guessed walls over the city numbers', true)) fail(f)
  { const c = new Array(24).fill(0); mix.forEach((h) => c[h]++); notes.push(`guessed walls over ${mix.length} city numbers by hue: ${c.map((n, h) => (n ? `${h}:${(100 * n / mix.length).toFixed(1)}%` : '')).filter(Boolean).join(' ')}`) }
  chromas.sort((a, b) => a - b)
  const medChroma = chromas[chromas.length >> 1], maxChroma = chromas[chromas.length - 1]
  if (maxChroma > 0.07 || medChroma > 0.035) fail(`guessed walls OKLab chroma out of real SF plaster bounds (median ${medChroma.toFixed(4)} <= 0.035, max ${maxChroma.toFixed(4)} <= 0.07)`)
  notes.push(`guessed walls OKLab chroma: median ${medChroma.toFixed(4)}, max ${maxChroma.toFixed(4)}`)

  // The far: its tables against looks.py, bake.py and core.wasm; then the shader's own slot finder over the seeds.
  const looks = farLooks(), on = farShader(true), off = farShader(false)
  for (const name of ['farStyleCWall', 'farGuessSlot', 'FAR_LOW', 'FAR_C_WALL']) if (new RegExp(`\\b${name}\\b`).test(off)) fail(`style off: the far shader holds Style C's ${name}`)
  const lowM = on.match(/const FAR_LOW = array<u32, 12>\(([^)]*)\);/), wallM = on.match(/const FAR_C_WALL = array<vec3f, 12>\((.*)\);/), gate = on.match(/\(rgbStyle >> 24u\) != (\d+)u/)
  if (!lowM || !wallM || !gate) {
    fail('the far shader does not draw guessed walls as the near does (no FAR_LOW, FAR_C_WALL or farStyleCWall gate)')
  } else {
    const FAR_LOW = lowM[1].split(',').map((x) => Number(x.trim().replace(/u$/, '')))
    const FAR_C_WALL = [...wallM[1].matchAll(/vec3f\(([^)]*)\)/g)].map((m) => m[1].split(',').map(Number))
    if (FAR_LOW.join() !== looks.LOW.join()) fail("the far's LOW colours are not looks.py's")
    if (Number(gate[1]) !== looks.house) fail(`the far's house style (${gate[1]}) is not looks.py's (${looks.house})`)
    const slotOf = intFn(on, 'farGuessSlot', { FAR_LOW })
    for (let slot = 0; slot < 12; slot++) {
      const want = near.get(kind(PLASTER, colour(guess.hues[slot], 0)))
      const l = lin((want >> 8) & 255), top = Math.max(...l), far = FAR_C_WALL[slot]
      if (!far || far.some((x, i) => Math.abs(x - l[i] / top) > 2e-4)) fail(`far slot ${slot} draws (${far}), the near's colour ${(want >> 8) & 255} is (${l.map((x) => (x / top).toFixed(5))})`)
    }
    // Every house of the census as both bakes colour it, alone (not nudged): the far's slot, and whether it draws the
    // near's colour. Tone-0 guesses match to <2e-4 per channel; tone-1/7 guesses keep the exact same hue and close pale
    // chroma (|dC| <= 0.04) since the far knows the slot (hue), not the tone. Greys and the coral split are counted.
    let found = 0, exact = 0, toneMatch = 0, coloured = 0, greys = 0, split = 0
    for (const s of seeds) {
      const slot = slotOf(looks.face(s, 'house'))
      // (LOW's first two are one colour, and both are the bake's hue 3: either slot is the guess.)
      if (slot < 12 && guess.hues[slot] === guess.hues[s % 12]) found++
      const k = guess.wall(s)
      if ((k >> 8) < 16) { greys++; continue }
      coloured++
      const n = lin((near.get(k) >> 8) & 255), top = Math.max(...n), far = FAR_C_WALL[slot]
      if (far && far.every((x, i) => Math.abs(x - n[i] / top) < 2e-4)) {
        exact++
      } else if (hueOf(k) === 3 && toneOf(k) === 7) {
        // The near draws the dusty pale gold guesses (hue 3, tone 7) coral by their tone, which the far cannot know.
        split++
      } else if (far) {
        const [hFar] = hsv(srgb(far)), [hNear] = hsv(srgb(n.map((x) => x / top)))
        const dh = Math.min(Math.abs(hFar - hNear), 360 - Math.abs(hFar - hNear))
        const dc = Math.abs(oklabChroma(far.map((x) => x * top)) - oklabChroma(n))
        if (dh <= 1 && dc <= 0.04) toneMatch++
      }
    }
    const agree = exact + toneMatch
    if (found !== N) fail(`the far finds the bake's guessed hue for ${found} of ${N} houses from their LOW colour`)
    if (agree + split !== coloured) fail(`far and near agree on ${agree} of ${coloured} coloured guessed houses, and ${coloured - agree - split} of the rest are not the coral third of the gold guesses`)
    if (agree < 0.65 * N) fail(`far and near agree on only ${agree} of ${N} guessed houses (min 65%)`)
    notes.push(`far finds the guessed hue of ${found}/${N} houses; far and near agree on ${agree}/${N} guessed houses (${(100 * agree / N).toFixed(1)}%): ${exact} exact tone-0 + ${toneMatch} same-hue pale tone-1/7 (the ${split} others are gold guesses the near draws coral by their tone), none of the ${greys} grey ones; nudged ones are not counted here`)
  }
  notes.push(`${guessed.length} guessed and ${measured} measured walls through core.wasm; march lift ${lift.toFixed(4)}`)
  if (many('--tiles').length) await tiles(core, resolve(arg('--tiles')), fail, notes)
  else notes.push('tiles: not read (give --tiles <release>/tiles/0 for the city mix)')
  return { fails, notes }
}

// The style module reads location once, so give each launch a fresh module graph.
if (parentPort) {
  const { search, module, probe } = workerData
  globalThis.location = { search }
  const { open } = await import('../page/bay.ts')
  const walls = []
  for (const build of ['a', 'b']) {
    const core = await open('/page/core.wasm?v=' + build.repeat(64), { module })
    walls.push(cook(core, probe).walls[0])
  }
  parentPort.postMessage(walls)
  process.exit(0)
}

const missing = missingCapture(args)
if (missing) throw Error(`${missing} requires a PNG path`)
if (args.includes('--self-check')) selfCheck()
else if (many('--front').length) checkDisplay(arg('--front'))
else if (many('--grant').length) checkGrant(arg('--grant'))
else if (many('--night-shop').length) checkNightShop(arg('--night-shop'))
else if (many('--plates').length) plates(arg('--plates'))
else if (many('--png').length) frames()
else {
  const { fails, notes } = await check()
  for (const n of notes) console.log(`  ..  ${n}`)
  for (const f of fails) console.log(`  FAIL ${f}`)
  console.log(`style-c-walls: ${fails.length ? `${fails.length} failed` : 'ok'}`)
  process.exit(fails.length ? 1 : 0)
}

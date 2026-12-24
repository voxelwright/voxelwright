// Clay St & Powell St reference tone judge (WS3 Slice 0, #2648).
// Reads named normalized boxes from dusk/day frames against fixed reference bounds (never self-relative).
//
//   node engine/test/clay-tone.mjs                                       # CPU self-test (all.mjs)
//   node engine/test/clay-tone.mjs --dusk <start.png> [--day <day.png>] [--boxes <override.json>] [--json]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

/**
 * Normalized [0..1] UV rects (x0, y0, x1, y1), placed by eye on full-size 1920x1080 captures.
 * Coordinates scale resolution-independently across 1280x720, 1920x1080, and 3384x1289; callers
 * measuring alternate camera framing may pass partial or full box overrides to `measureClayFrame`
 * or `--boxes <file.json>`. The two sets belong to two camera poses and cannot be swapped.
 */

/** Dusk, at the Clay & Powell start view. */
export const CLAY_TONE_BOXES = Object.freeze({
  // Wet sidewalk slab within ~2 m of the lit ground-floor shop window on the right (clear of curb & HUD).
  shopPavement: Object.freeze({ x0: 0.74, y0: 0.75, x1: 0.82, y1: 0.805 }),
  // Left concrete sidewalk away from lit shop windows.
  awayPavement: Object.freeze({ x0: 0.02, y0: 0.655, x1: 0.11, y1: 0.695 }),
  // Lit upper slope of the navy and cream striped awning on the right.
  awningLip: Object.freeze({ x0: 0.66, y0: 0.34, x1: 0.79, y1: 0.38 }),
  // The window head in that awning's shade, straight under its side cheek and clear of the lit transom over it and the
  // pendant lamp under it. The eye is above the hem here, so the cloth's own underside is not in the picture. The head
  // is dark wood, so the ratio also carries the difference between the two materials.
  awningUnder: Object.freeze({ x0: 0.8365, y0: 0.4602, x1: 0.8771, y1: 0.4704 }),
  // Left stone plinth right of the walker, 0.1-0.6 m over the sidewalk seam.
  wallFoot: Object.freeze({ x0: 0.1833, y0: 0.5759, x1: 0.2042, y1: 0.6028 }),
  // The same columns of the same plinth, 1.2-1.8 m up and under its cap.
  wallMid: Object.freeze({ x0: 0.1833, y0: 0.5093, x1: 0.2042, y1: 0.5417 }),
})

/** Day, at the mid-block Clay St view: the capture tool shoots `day` from the `mid` pose, not from the start. */
export const CLAY_TONE_DAY_MID_BOXES = Object.freeze({
  // Open asphalt between the two parked cars (clear of both bodies and their shadows).
  dayRoad: Object.freeze({ x0: 0.3125, y0: 0.6852, x1: 0.3750, y1: 0.7870 }),
  // Sunlit olive brick on the left, between the cornice and the upper windows.
  dayWall: Object.freeze({ x0: 0.1250, y0: 0.3148, x1: 0.1693, y1: 0.3519 }),
  // Sunlit slope of the red and cream striped awning on the right.
  awningLip: Object.freeze({ x0: 0.9563, y0: 0.3241, x1: 0.9958, y1: 0.3426 }),
  // The shaded panel straight under that awning's valance.
  awningUnder: Object.freeze({ x0: 0.8865, y0: 0.4019, x1: 0.9292, y1: 0.4296 }),
  // Left stone plinth between the walkers and the corner, 0.1-0.6 m over the sidewalk seam.
  wallFoot: Object.freeze({ x0: 0.2833, y0: 0.5389, x1: 0.3104, y1: 0.5583 }),
  // The same columns of the same plinth, 1.1-1.6 m up and under its cap.
  wallMid: Object.freeze({ x0: 0.2833, y0: 0.4926, x1: 0.3104, y1: 0.5148 }),
})

const defaultBoxes = (mode) => (mode === 'day' ? CLAY_TONE_DAY_MID_BOXES : CLAY_TONE_BOXES)

/** Fixed reference bounds from WS3 §4 (sRGB 0..255 Rec. 709 luma and linear channel ratios). */
export const CLAY_TONE_BOUNDS = Object.freeze({
  shopPavementLumaMin: 60,
  shopPavementRbMin: 1.15,
  awayPavementLumaMin: 45,
  awayPavementLumaMax: 100,
  awningRatioMax: 0.45,
  wallFootRatioMax: 0.75,
  dayRoadLumaMin: 35,
  dayRoadLumaMax: 145,
  dayWallLumaMax: 235,
})

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DUSK_BOX_KEYS = Object.freeze(['shopPavement', 'awayPavement', 'awningLip', 'awningUnder', 'wallFoot', 'wallMid'])
const DAY_BOX_KEYS = Object.freeze(['dayRoad', 'dayWall', 'awningLip', 'awningUnder', 'wallFoot', 'wallMid'])

const rec709Luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

const percentile = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : NaN

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/**
 * Pure-Node 8-bit non-interlaced PNG decoder (color types 0, 2, 4, 6).
 * Returns `{ w, h, width, height, rgba }` where `rgba` is a tightly packed `Uint8Array(w * h * 4)`.
 */
export function decodePngRgba(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('decodePngRgba: invalid PNG signature')
  }
  let off = 8
  let w = 0
  let h = 0
  let bitDepth = 0
  let colorType = 0
  let compression = 0
  let filterMethod = 0
  let interlace = 0
  let sawIhdr = false
  let sawIend = false
  const idat = []

  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off)
    if (off + 12 + len > buf.length) throw new Error('decodePngRgba: truncated PNG chunk')
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      if (len < 13) throw new Error('decodePngRgba: truncated IHDR chunk')
      w = chunk.readUInt32BE(0)
      h = chunk.readUInt32BE(4)
      bitDepth = chunk[8]
      colorType = chunk[9]
      compression = chunk[10]
      filterMethod = chunk[11]
      interlace = chunk[12]
      sawIhdr = true
    } else if (type === 'IDAT') {
      idat.push(chunk)
    } else if (type === 'IEND') {
      sawIend = true
      break
    }
    off += 12 + len
  }

  if (!sawIhdr || !sawIend) throw new Error('decodePngRgba: missing IHDR or IEND chunk')
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0
  if (!w || !h || bitDepth !== 8 || !bpp || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw new Error(
      `decodePngRgba: unsupported PNG ${w}x${h} depth=${bitDepth} colorType=${colorType} interlace=${interlace}`,
    )
  }

  const stride = w * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const expectedBytes = h * (stride + 1)
  if (raw.length < expectedBytes) {
    throw new Error(`decodePngRgba: truncated pixel data (${raw.length} < ${expectedBytes})`)
  }

  const rgba = new Uint8Array(w * h * 4)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let y = 0; y < h; y++) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]
    const rowOff = rowStart + 1
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOff + i]
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      if (filter === 0) cur[i] = x
      else if (filter === 1) cur[i] = (x + a) & 255
      else if (filter === 2) cur[i] = (x + b) & 255
      else if (filter === 3) cur[i] = (x + ((a + b) >> 1)) & 255
      else if (filter === 4) cur[i] = (x + paethPredictor(a, b, c)) & 255
      else throw new Error(`decodePngRgba: unknown PNG filter ${filter}`)
    }
    prev.set(cur)
    for (let x = 0; x < w; x++) {
      const s = x * bpp
      const d = (y * w + x) * 4
      if (bpp >= 3) {
        rgba[d] = cur[s]
        rgba[d + 1] = cur[s + 1]
        rgba[d + 2] = cur[s + 2]
        rgba[d + 3] = bpp === 4 ? cur[s + 3] : 255
      } else {
        rgba[d] = cur[s]
        rgba[d + 1] = cur[s]
        rgba[d + 2] = cur[s]
        rgba[d + 3] = bpp === 2 ? cur[s + 1] : 255
      }
    }
  }
  return { w, h, width: w, height: h, rgba }
}

function pngChunk(type, payload) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(payload.length, 0)
  head.write(type, 4, 4, 'ascii')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(payload, crc32(head.subarray(4))) >>> 0, 0)
  return Buffer.concat([head, payload, tail])
}

/** Pure-Node 8-bit RGBA PNG encoder (filter 0, lossless zlib deflate). */
export function encodePngRgba(w, h, rgba) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`encodePngRgba: invalid dimensions ${w}x${h}`)
  }
  if (!rgba || rgba.length < w * h * 4) {
    throw new Error(`encodePngRgba: RGBA buffer too small (${rgba?.length ?? 0} < ${w * h * 4})`)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = w * 4
  const raw = Buffer.alloc(h * (stride + 1))
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1)
    raw[dst] = 0 // filter None
    const src = y * stride
    raw.set(rgba.subarray(src, src + stride), dst + 1)
  }
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

function normalizeRect(rect) {
  const [x0, y0, x1, y1] = Array.isArray(rect)
    ? rect
    : [rect?.x0, rect?.y0, rect?.x1, rect?.y1]
  if (
    !Number.isFinite(x0) ||
    !Number.isFinite(y0) ||
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    x0 < 0 ||
    y0 < 0 ||
    x1 > 1 ||
    y1 > 1 ||
    x1 <= x0 ||
    y1 <= y0
  ) {
    throw new Error(`measureBox: invalid normalized rect ${JSON.stringify(rect)}`)
  }
  return { x0, y0, x1, y1 }
}

/**
 * Measures mean RGB, Rec. 709 luma (mean, median, p10, p90), and R/B warmth ratio over a normalized
 * `[0..1]` UV rect `(x0, y0, x1, y1)` in a packed RGBA8 buffer.
 */
export function measureBox(rgba, w, h, rect) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`measureBox: invalid dimensions ${w}x${h}`)
  }
  if (!rgba || rgba.length < w * h * 4) {
    throw new Error(`measureBox: RGBA buffer too small (${rgba?.length ?? 0} < ${w * h * 4})`)
  }
  const { x0, y0, x1, y1 } = normalizeRect(rect)
  const ix0 = Math.max(0, Math.min(w - 1, Math.floor(x0 * w)))
  const ix1 = Math.max(ix0 + 1, Math.min(w, Math.ceil(x1 * w)))
  const iy0 = Math.max(0, Math.min(h - 1, Math.floor(y0 * h)))
  const iy1 = Math.max(iy0 + 1, Math.min(h, Math.ceil(y1 * h)))

  let sumR = 0
  let sumG = 0
  let sumB = 0
  let sumL = 0
  const samples = (ix1 - ix0) * (iy1 - iy0)
  const lumas = new Float64Array(samples)
  let k = 0
  for (let y = iy0; y < iy1; y++) {
    const rowOff = y * w * 4
    for (let x = ix0; x < ix1; x++) {
      const o = rowOff + x * 4
      const r = rgba[o]
      const g = rgba[o + 1]
      const b = rgba[o + 2]
      const l = rec709Luma(r, g, b)
      sumR += r
      sumG += g
      sumB += b
      sumL += l
      lumas[k++] = l
    }
  }
  lumas.sort()
  const r = sumR / samples
  const g = sumG / samples
  const b = sumB / samples
  const luma = sumL / samples
  return {
    r,
    g,
    b,
    luma,
    medianLuma: percentile(lumas, 0.5),
    p10Luma: percentile(lumas, 0.1),
    p90Luma: percentile(lumas, 0.9),
    rb: r / Math.max(b, 1),
    samples,
    rect: { x0, y0, x1, y1 },
    pixels: { x0: ix0, y0: iy0, x1: ix1, y1: iy1 },
  }
}

/**
 * Measures all boxes required for `mode` (`'dusk'` or `'day'`) and derived awning/wall contrast ratios.
 * Optional `boxOverrides` merges onto the mode's own boxes (`CLAY_TONE_BOXES` or `CLAY_TONE_DAY_MID_BOXES`) so alternate camera framings stay supported.
 */
export function measureClayFrame(rgba, w, h, mode = 'dusk', boxOverrides = null) {
  if (mode !== 'dusk' && mode !== 'day') {
    throw new Error(`measureClayFrame: expected mode 'dusk' or 'day', got ${JSON.stringify(mode)}`)
  }
  const rectMap = { ...defaultBoxes(mode), ...boxOverrides }
  const keys = mode === 'dusk' ? DUSK_BOX_KEYS : DAY_BOX_KEYS
  const boxes = {}
  for (const key of keys) {
    boxes[key] = measureBox(rgba, w, h, rectMap[key])
  }
  const awningRatio = boxes.awningLip.luma > 1e-6 ? boxes.awningUnder.luma / boxes.awningLip.luma : Infinity
  const wallFootRatio = boxes.wallMid.luma > 1e-6 ? boxes.wallFoot.luma / boxes.wallMid.luma : Infinity
  return {
    mode,
    width: w,
    height: h,
    boxes,
    ratios: { awningRatio, wallFootRatio },
  }
}

/**
 * Evaluates measured Clay St frame metrics against fixed reference bounds (`CLAY_TONE_BOUNDS`).
 * Returns `{ ok, mode, checks, failures }`.
 */
export function judgeClayTone(metrics, mode = metrics?.mode ?? 'dusk', bounds = CLAY_TONE_BOUNDS) {
  if (mode !== 'dusk' && mode !== 'day') {
    throw new Error(`judgeClayTone: expected mode 'dusk' or 'day', got ${JSON.stringify(mode)}`)
  }
  if (!metrics?.boxes || !metrics?.ratios) {
    throw new Error('judgeClayTone: invalid metrics object')
  }
  const { boxes, ratios } = metrics
  const checks = []
  const push = (id, label, value, bound, ok) => {
    checks.push({ id, label, value, bound, ok: Boolean(ok) && Number.isFinite(value) })
  }

  if (mode === 'dusk') {
    push(
      'shopPavement.luma',
      'shopPavement luma',
      boxes.shopPavement.luma,
      `>= ${bounds.shopPavementLumaMin}`,
      boxes.shopPavement.luma >= bounds.shopPavementLumaMin,
    )
    push(
      'shopPavement.rb',
      'shopPavement R/B',
      boxes.shopPavement.rb,
      `>= ${bounds.shopPavementRbMin.toFixed(2)}`,
      boxes.shopPavement.rb >= bounds.shopPavementRbMin,
    )
    push(
      'awayPavement.luma',
      'awayPavement luma',
      boxes.awayPavement.luma,
      `${bounds.awayPavementLumaMin}..${bounds.awayPavementLumaMax}`,
      boxes.awayPavement.luma >= bounds.awayPavementLumaMin && boxes.awayPavement.luma <= bounds.awayPavementLumaMax,
    )
  } else {
    push(
      'dayRoad.luma',
      'dayRoad luma',
      boxes.dayRoad.luma,
      `${bounds.dayRoadLumaMin}..${bounds.dayRoadLumaMax}`,
      boxes.dayRoad.luma >= bounds.dayRoadLumaMin && boxes.dayRoad.luma <= bounds.dayRoadLumaMax,
    )
    push(
      'dayWall.luma',
      'dayWall luma',
      boxes.dayWall.luma,
      `< ${bounds.dayWallLumaMax}`,
      boxes.dayWall.luma < bounds.dayWallLumaMax,
    )
  }

  push(
    'awningRatio',
    'awningUnder / awningLip',
    ratios.awningRatio,
    `<= ${bounds.awningRatioMax.toFixed(2)}`,
    boxes.awningLip.luma > 0 && ratios.awningRatio <= bounds.awningRatioMax,
  )
  push(
    'wallFootRatio',
    'wallFoot / wallMid',
    ratios.wallFootRatio,
    `<= ${bounds.wallFootRatioMax.toFixed(2)}`,
    boxes.wallMid.luma > 0 && ratios.wallFootRatio <= bounds.wallFootRatioMax,
  )

  const failures = checks.filter((c) => !c.ok)
  return { ok: failures.length === 0, mode, checks, failures }
}

function formatReport(label, path, metrics, verdict) {
  const lines = [`clay-tone [${label}] ${path} (${metrics.width}x${metrics.height}): ${verdict.ok ? 'PASS' : 'FAIL'}`]
  for (const [name, m] of Object.entries(metrics.boxes)) {
    lines.push(
      `  box   ${name.padEnd(14)} L=${m.luma.toFixed(1).padStart(5)} (med ${m.medianLuma.toFixed(1).padStart(5)}) ` +
        `RGB=${m.r.toFixed(0).padStart(3)}/${m.g.toFixed(0).padStart(3)}/${m.b.toFixed(0).padStart(3)} ` +
        `R/B=${m.rb.toFixed(2)} n=${m.samples}`,
    )
  }
  for (const c of verdict.checks) {
    const val = Number.isFinite(c.value) ? c.value.toFixed(2) : String(c.value)
    lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'}  ${c.label.padEnd(24)} ${val.padStart(6)}  (bound ${c.bound})`)
  }
  return lines.join('\n')
}

function fillRect(rgba, w, h, rect, rgb) {
  const { x0, y0, x1, y1 } = normalizeRect(rect)
  const ix0 = Math.max(0, Math.floor(x0 * w))
  const ix1 = Math.min(w, Math.ceil(x1 * w))
  const iy0 = Math.max(0, Math.floor(y0 * h))
  const iy1 = Math.min(h, Math.ceil(y1 * h))
  for (let y = iy0; y < iy1; y++) {
    const rowOff = y * w * 4
    for (let x = ix0; x < ix1; x++) {
      const o = rowOff + x * 4
      rgba[o] = rgb[0]
      rgba[o + 1] = rgb[1]
      rgba[o + 2] = rgb[2]
      rgba[o + 3] = 255
    }
  }
}

function makeSyntheticFrame(w, h, fills, bg = [40, 40, 44], boxes = CLAY_TONE_BOXES) {
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bg[0]
    rgba[i + 1] = bg[1]
    rgba[i + 2] = bg[2]
    rgba[i + 3] = 255
  }
  for (const [key, rgb] of Object.entries(fills)) {
    fillRect(rgba, w, h, boxes[key], rgb)
  }
  return rgba
}

function encodePngWithFilter(w, h, rgba, filterType) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = w * 4
  const raw = Buffer.alloc(h * (stride + 1))
  for (let y = 0; y < h; y++) {
    const dst = y * (stride + 1)
    raw[dst] = filterType
    for (let i = 0; i < stride; i++) {
      const cur = rgba[y * stride + i]
      const a = i >= 4 ? rgba[y * stride + i - 4] : 0
      const b = y > 0 ? rgba[(y - 1) * stride + i] : 0
      const c = y > 0 && i >= 4 ? rgba[(y - 1) * stride + i - 4] : 0
      let pred = 0
      if (filterType === 1) pred = a
      else if (filterType === 2) pred = b
      else if (filterType === 3) pred = (a + b) >> 1
      else if (filterType === 4) pred = paethPredictor(a, b, c)
      raw[dst + 1 + i] = (cur - pred) & 255
    }
  }
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

function runSelfTest() {
  let passed = 0
  const ok = (what, fn) => {
    fn()
    passed++
    console.log(`ok - ${what}`)
  }

  const refDuskColors = {
    shopPavement: [148, 112, 92], // luma ~118.2, R/B ~1.61
    awayPavement: [78, 72, 74],   // luma ~73.4
    awningLip: [140, 130, 120],   // luma ~131.4
    awningUnder: [46, 42, 38],    // luma ~42.6 -> ratio ~0.32
    wallMid: [100, 98, 96],       // luma ~98.3
    wallFoot: [62, 60, 58],       // luma ~60.3 -> ratio ~0.61
  }

  ok('1. pre-WS3 dark-pavement dusk frame fails shopPavement luma, R/B, and awayPavement luma', () => {
    const rgba = makeSyntheticFrame(320, 180, {
      shopPavement: [16, 17, 22], // luma ~17.1, R/B ~0.73
      awayPavement: [17, 20, 26], // luma ~19.8
      awningLip: [120, 117, 108],
      awningUnder: [88, 78, 60],  // ratio ~0.67
      wallMid: [76, 78, 74],
      wallFoot: [68, 70, 66],     // ratio ~0.90
    })
    const metrics = measureClayFrame(rgba, 320, 180, 'dusk')
    const verdict = judgeClayTone(metrics, 'dusk')
    assert.equal(verdict.ok, false)
    const failedIds = new Set(verdict.failures.map((f) => f.id))
    assert.ok(failedIds.has('shopPavement.luma'), 'shopPavement luma must fail')
    assert.ok(failedIds.has('shopPavement.rb'), 'shopPavement R/B must fail')
    assert.ok(failedIds.has('awayPavement.luma'), 'awayPavement luma must fail')
    assert.ok(failedIds.has('awningRatio'), 'flat awning underside must fail')
    assert.ok(failedIds.has('wallFootRatio'), 'flat wall foot must fail')
  })

  ok('2. reference-matching dusk frame passes every bound', () => {
    const rgba = makeSyntheticFrame(320, 180, refDuskColors)
    const metrics = measureClayFrame(rgba, 320, 180, 'dusk')
    const verdict = judgeClayTone(metrics, 'dusk')
    assert.equal(verdict.ok, true, `expected PASS, got failures: ${JSON.stringify(verdict.failures)}`)
    assert.equal(verdict.failures.length, 0)
    assert.ok(metrics.boxes.shopPavement.luma >= CLAY_TONE_BOUNDS.shopPavementLumaMin)
    assert.ok(metrics.boxes.shopPavement.rb >= CLAY_TONE_BOUNDS.shopPavementRbMin)
    assert.ok(metrics.ratios.awningRatio <= CLAY_TONE_BOUNDS.awningRatioMax)
    assert.ok(metrics.ratios.wallFootRatio <= CLAY_TONE_BOUNDS.wallFootRatioMax)
  })

  ok('3. bright/unshaded awning underside (ratio = 0.85) fails awningRatio <= 0.45 only', () => {
    const rgba = makeSyntheticFrame(320, 180, {
      ...refDuskColors,
      awningLip: [100, 100, 100],
      awningUnder: [85, 85, 85],
    })
    const metrics = measureClayFrame(rgba, 320, 180, 'dusk')
    const verdict = judgeClayTone(metrics, 'dusk')
    assert.equal(verdict.ok, false)
    assert.ok(Math.abs(metrics.ratios.awningRatio - 0.85) < 1e-6)
    assert.deepEqual(verdict.failures.map((f) => f.id), ['awningRatio'])
  })

  ok('4. flat wall base (ratio = 0.96) fails wallFootRatio <= 0.75 only', () => {
    const rgba = makeSyntheticFrame(320, 180, {
      ...refDuskColors,
      wallMid: [100, 100, 100],
      wallFoot: [96, 96, 96],
    })
    const metrics = measureClayFrame(rgba, 320, 180, 'dusk')
    const verdict = judgeClayTone(metrics, 'dusk')
    assert.equal(verdict.ok, false)
    assert.ok(Math.abs(metrics.ratios.wallFootRatio - 0.96) < 1e-6)
    assert.deepEqual(verdict.failures.map((f) => f.id), ['wallFootRatio'])
  })

  ok('5. PNG encode/decode round-trip matches raw RGBA measurements within 0 LSB across all filters', () => {
    const w = 160
    const h = 90
    const raw = makeSyntheticFrame(w, h, refDuskColors)
    // Add deterministic per-pixel variation so every PNG filter predictor is exercised non-trivially.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4
        raw[o] = Math.min(255, Math.max(0, raw[o] + ((x * 7 + y * 3) % 5) - 2))
        raw[o + 1] = Math.min(255, Math.max(0, raw[o + 1] + ((x * 5 + y * 11) % 5) - 2))
        raw[o + 2] = Math.min(255, Math.max(0, raw[o + 2] + ((x * 13 + y * 2) % 5) - 2))
      }
    }
    const rawMetrics = measureClayFrame(raw, w, h, 'dusk')

    const png = encodePngRgba(w, h, raw)
    const decoded = decodePngRgba(png)
    assert.equal(decoded.w, w)
    assert.equal(decoded.h, h)
    assert.equal(decoded.rgba.length, raw.length)
    for (let i = 0; i < raw.length; i++) {
      assert.equal(decoded.rgba[i], raw[i], `byte ${i} mismatch after encodePngRgba/decodePngRgba`)
    }
    const pngMetrics = measureClayFrame(decoded.rgba, decoded.w, decoded.h, 'dusk')
    for (const key of DUSK_BOX_KEYS) {
      assert.equal(pngMetrics.boxes[key].r, rawMetrics.boxes[key].r, `${key}.r exact match`)
      assert.equal(pngMetrics.boxes[key].g, rawMetrics.boxes[key].g, `${key}.g exact match`)
      assert.equal(pngMetrics.boxes[key].b, rawMetrics.boxes[key].b, `${key}.b exact match`)
      assert.equal(pngMetrics.boxes[key].luma, rawMetrics.boxes[key].luma, `${key}.luma exact match`)
    }

    // Exercise PNG scanline filters 1..4 (Sub, Up, Average, Paeth) as emitted by real browsers/encoders.
    for (const filterType of [1, 2, 3, 4]) {
      const fPng = encodePngWithFilter(w, h, raw, filterType)
      const fDec = decodePngRgba(fPng)
      for (let i = 0; i < raw.length; i++) {
        assert.equal(fDec.rgba[i], raw[i], `filter ${filterType} byte ${i} mismatch`)
      }
    }
  })

  ok('6. day-mode bounds pass healthy street and fail crushed road, blown road, and clipped wall', () => {
    const dayFrame = (fills) => makeSyntheticFrame(320, 180, fills, undefined, CLAY_TONE_DAY_MID_BOXES)
    const goodDay = {
      dayRoad: [96, 94, 90],
      dayWall: [165, 148, 122],
      awningLip: [180, 170, 160],
      awningUnder: [55, 52, 50],
      wallMid: [120, 120, 118],
      wallFoot: [78, 78, 76],
    }
    const passVerdict = judgeClayTone(measureClayFrame(dayFrame(goodDay), 320, 180, 'day'), 'day')
    assert.equal(passVerdict.ok, true)

    const crushed = judgeClayTone(
      measureClayFrame(dayFrame({ ...goodDay, dayRoad: [20, 20, 22] }), 320, 180, 'day'),
      'day',
    )
    assert.deepEqual(crushed.failures.map((f) => f.id), ['dayRoad.luma'])

    const blown = judgeClayTone(
      measureClayFrame(dayFrame({ ...goodDay, dayRoad: [170, 170, 168] }), 320, 180, 'day'),
      'day',
    )
    assert.deepEqual(blown.failures.map((f) => f.id), ['dayRoad.luma'])

    const clipped = judgeClayTone(
      measureClayFrame(dayFrame({ ...goodDay, dayWall: [242, 240, 238] }), 320, 180, 'day'),
      'day',
    )
    assert.deepEqual(clipped.failures.map((f) => f.id), ['dayWall.luma'])
  })

  ok('7. normalized UV boxes scale identically across 1280x720, 1920x1080, and 3384x1289 and support custom overrides', () => {
    for (const [w, h] of [[1280, 720], [1920, 1080], [3384, 1289]]) {
      const rgba = makeSyntheticFrame(w, h, refDuskColors)
      const metrics = measureClayFrame(rgba, w, h, 'dusk')
      const verdict = judgeClayTone(metrics, 'dusk')
      assert.equal(verdict.ok, true, `resolution ${w}x${h} should pass`)
      assert.ok(Math.abs(metrics.boxes.shopPavement.luma - rec709Luma(148, 112, 92)) < 1e-6, `${w}x${h} exact shopPavement`)
      assert.ok(Math.abs(metrics.ratios.awningRatio - rec709Luma(46, 42, 38) / rec709Luma(140, 130, 120)) < 1e-6)
    }

    // Custom box override (supports both {x0,y0,x1,y1} and [x0,y0,x1,y1] tuple forms).
    const customBoxes = { shopPavement: [0.40, 0.40, 0.50, 0.50] }
    const mergedBoxes = { ...CLAY_TONE_BOXES, ...customBoxes }
    const rgba = makeSyntheticFrame(160, 90, refDuskColors, [10, 10, 10], mergedBoxes)
    const defaultJudge = judgeClayTone(measureClayFrame(rgba, 160, 90, 'dusk'), 'dusk')
    const overrideJudge = judgeClayTone(measureClayFrame(rgba, 160, 90, 'dusk', customBoxes), 'dusk')
    assert.equal(defaultJudge.ok, false, 'default box sees dark bg when scene moved')
    assert.equal(overrideJudge.ok, true, 'custom box override tracks moved patch')
  })

  ok('8. rejects corrupt PNGs, invalid rects, and pitch-black zero-luma reference denominators', () => {
    assert.throws(() => decodePngRgba(Buffer.from('not-a-png')), /invalid PNG signature/)
    assert.throws(() => decodePngRgba(encodePngRgba(4, 4, new Uint8Array(64)).subarray(0, 40)), /truncated|missing/)
    assert.throws(() => measureBox(new Uint8Array(64), 4, 4, { x0: 0.5, y0: 0.2, x1: 0.3, y1: 0.4 }), /invalid normalized rect/)
    assert.throws(() => measureClayFrame(new Uint8Array(64), 4, 4, 'midnight'), /expected mode/)

    const pitchBlack = new Uint8Array(160 * 90 * 4)
    const blackVerdict = judgeClayTone(measureClayFrame(pitchBlack, 160, 90, 'dusk'), 'dusk')
    assert.equal(blackVerdict.ok, false)
    assert.equal(blackVerdict.failures.length, 5, 'all 5 dusk checks fail on a pitch-black frame (never 0/0 pass)')
  })

  ok('9. each camera pose keeps its own boxes: a day frame is never read through the dusk set', () => {
    assert.deepEqual(Object.keys(CLAY_TONE_BOXES), [...DUSK_BOX_KEYS])
    assert.deepEqual([...Object.keys(CLAY_TONE_DAY_MID_BOXES)].sort(), [...DAY_BOX_KEYS].sort())
    const blank = new Uint8Array(1920 * 1080 * 4)
    for (const [mode, boxes] of [['dusk', CLAY_TONE_BOXES], ['day', CLAY_TONE_DAY_MID_BOXES]]) {
      const measured = measureClayFrame(blank, 1920, 1080, mode).boxes
      for (const [key, box] of Object.entries(boxes)) assert.deepEqual(measured[key].rect, { ...box }, `${mode} ${key}`)
      // Foot and mid compare one stone under one light only where they share their columns, with a gap between them.
      assert.equal(boxes.wallFoot.x0, boxes.wallMid.x0, mode)
      assert.equal(boxes.wallFoot.x1, boxes.wallMid.x1, mode)
      assert.ok(boxes.wallMid.y1 < boxes.wallFoot.y0, mode)
    }
  })

  console.log(`clay-tone: ${passed} passed`)
}

function parseCli(argv) {
  const opts = { dusk: null, day: null, boxes: null, json: false, selfTest: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`missing value for ${a}`)
      }
      return argv[++i]
    }
    if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--json') opts.json = true
    else if (a === '--self-test' || a === '--self-check') opts.selfTest = true
    else if (a === '--dusk') opts.dusk = next()
    else if (a.startsWith('--dusk=')) opts.dusk = a.slice('--dusk='.length)
    else if (a === '--day') opts.day = next()
    else if (a.startsWith('--day=')) opts.day = a.slice('--day='.length)
    else if (a === '--boxes') opts.boxes = next()
    else if (a.startsWith('--boxes=')) opts.boxes = a.slice('--boxes='.length)
    else throw new Error(`unknown option: ${a}`)
  }
  return opts
}

function runCli(argv) {
  const usage =
    'Usage: node engine/test/clay-tone.mjs [--dusk <start.png>] [--day <day.png>] [--boxes <override.json>] [--json] [--self-test]'
  let opts
  try {
    opts = parseCli(argv)
  } catch (err) {
    console.error(`${err.message}\n${usage}`)
    process.exit(2)
  }
  if (opts.help) {
    console.log(usage)
    process.exit(0)
  }
  if (opts.selfTest || (!opts.dusk && !opts.day)) {
    runSelfTest()
    return
  }

  let boxOverrides = null
  if (opts.boxes) {
    const parsed = JSON.parse(readFileSync(opts.boxes, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error(`--boxes must point to a JSON object of box overrides: ${opts.boxes}`)
      process.exit(2)
    }
    boxOverrides = parsed
  }

  const results = []
  let allOk = true
  for (const [mode, filePath] of [['dusk', opts.dusk], ['day', opts.day]]) {
    if (!filePath) continue
    const decoded = decodePngRgba(readFileSync(filePath))
    const metrics = measureClayFrame(decoded.rgba, decoded.w, decoded.h, mode, boxOverrides)
    const verdict = judgeClayTone(metrics, mode)
    if (!verdict.ok) allOk = false
    results.push({ mode, path: filePath, metrics, verdict })
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: allOk, bounds: CLAY_TONE_BOUNDS, results }, null, 2))
  } else {
    for (const r of results) console.log(formatReport(r.mode, r.path, r.metrics, r.verdict))
  }
  process.exit(allOk ? 0 : 1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2))
}

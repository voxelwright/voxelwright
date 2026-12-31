// PNG comparisons are entirely offline. Only capture loads the SF server and browser kit.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { sfPageParts } from '../sf/page-html.ts'

interface Shot {
  name: string
  route: string
  at: [number, number | null, number]
  look: [number, number]
  hour: number
  weather: 'clear' | 'rain'
  headlights: boolean
  size: string
  threshold: { maxDeltaEP95: number; minSsim: number }
}

const defaults = { maxDeltaEP95: 2.3, minSsim: 0.99 }

// Two captures of one build are never quite equal. Leaves blow about, stones settle on
// a heap, and thin window frames, bounced light and ambient occlusion keep some noise.
// Each limit is about 1.3 times the worst difference that eight captures of one build
// showed on an RTX 4090 (2026-12-30, 1920x1080, Ultra; 12 pairs of runs):
//
//                     worst p95 ΔE   worst SSIM
//   clay-noon              1.69        0.9839
//   clay-golden            2.04        0.9847
//   clay-night             2.11        0.9893
//   clay-rain              3.06        0.9816    drops and wet ground
//   clay-headlights        2.26        0.9869
//   bay-underwater         0.00        1.0000    the same bytes every time
//   tower-rubble           3.34        0.9709    loose stones lie elsewhere
//
// Measure again before widening one. A pair far outside this table is a fault in the
// capture or the page, not noise: one golden hour at 5.2 had the HUD's plates in it, and
// is left out here.
function clay(name: string, hour: number, maxDeltaEP95: number, minSsim: number, weather: Shot['weather'] = 'clear', headlights = false): Shot {
  return { name, route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour, weather, headlights,
    size: '1920x1080', threshold: { maxDeltaEP95, minSsim } }
}

export const LOOK_DEV_SHOTS: readonly Shot[] = [
  clay('clay-noon', 12, 2.2, .979), clay('clay-golden', 18, 2.6, .98), clay('clay-night', 23, 2.7, .986),
  clay('clay-rain', 13, 4, .976, 'rain'), clay('clay-headlights', 23, 2.9, .983, 'clear', true),
  { ...clay('bay-underwater', 12, .5, .999), route: 'bay', at: [53017.06, -1.01, 69453.84], look: [170, 0] },
  { ...clay('tower-rubble', 15.6, 4.3, .962), route: 'tower', at: [53047, null, 67336], look: [178, 2] },
]

function pixels(width: number, height: number) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || width * height > 64 * 1024 * 1024) {
    throw Error('Invalid image size (limit 64 megapixels)')
  }
  return width * height
}

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
function chunk(type: string, data: Buffer) {
  const buf = Buffer.alloc(data.length + 12)
  buf.writeUInt32BE(data.length)
  buf.write(type, 4)
  data.copy(buf, 8)
  buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4)
  return buf
}

export function encodePng(rgba: Uint8Array, width: number, height: number) {
  if (rgba.length !== 4 * pixels(width, height)) throw Error('Wrong RGBA length')
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = width * 4
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c)
  return da <= db && da <= dc ? a : db <= dc ? b : c
}

export function decodePng(buf: Buffer) {
  if (!buf.subarray(0, 8).equals(signature)) throw Error('Invalid PNG signature')
  let width = 0, height = 0, channels = 0, ended = false
  const parts: Buffer[] = []
  for (let pos = 8; pos + 12 <= buf.length;) {
    const length = buf.readUInt32BE(pos), end = pos + 8 + length
    const type = buf.toString('latin1', pos + 4, pos + 8)
    if (end + 4 > buf.length || crc32(buf.subarray(pos + 4, end)) !== buf.readUInt32BE(end)) throw Error('Damaged PNG ' + type)
    const data = buf.subarray(pos + 8, end)
    if (type === 'IHDR') {
      if (pos !== 8 || length !== 13 || data[8] !== 8 || ![2, 6].includes(data[9]) || data[10] || data[11] || data[12]) {
        throw Error('Expected an 8-bit RGB or RGBA non-interlaced PNG')
      }
      width = data.readUInt32BE()
      height = data.readUInt32BE(4)
      pixels(width, height)
      channels = data[9] === 2 ? 3 : 4
    } else if (type === 'IDAT') parts.push(data)
    else if (type === 'IEND') { ended = length === 0; break }
    else if (/^[A-Z]/.test(type) && type !== 'PLTE') throw Error('Unsupported PNG chunk ' + type)
    pos = end + 4
  }
  if (!channels || !parts.length || !ended) throw Error('Incomplete PNG')
  const stride = width * channels + 1, size = height * stride
  const bytes = inflateSync(Buffer.concat(parts), { maxOutputLength: size })
  if (bytes.length !== size) throw Error('Invalid PNG scanline length')
  const rgba = Buffer.alloc(width * height * 4, 255)
  let dest = 0
  for (let y = 0; y < height; y++) {
    const filter = bytes[y * stride]
    if (filter > 4) throw Error('Unknown PNG filter')
    for (let x = 0; x < stride - 1; x++) {
      const i = y * stride + x + 1
      const a = x >= channels ? bytes[i - channels] : 0
      const b = y ? bytes[i - stride] : 0
      const c = y && x >= channels ? bytes[i - stride - channels] : 0
      const prediction = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c)
      bytes[i] += prediction
      rgba[dest++] = bytes[i]
      if (channels === 3 && dest % 4 === 3) dest++
    }
  }
  return { rgba, width, height }
}

const linear = Float64Array.from({ length: 256 }, (_, i) => {
  const s = i / 255
  return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4
})

export function srgbToLinear(v: number): number {
  const s = Math.max(0, Math.min(1, v))
  return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4
}

function labCurve(t: number) {
  return t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116
}

// D65 reference white. Subtract the transformed XYZ components before
// applying the linear part of Lab, avoiding allocations in the pixel loop.
export function deltaE76(a: Uint8Array, b: Uint8Array, i: number) {
  const r = linear[a[i]], g = linear[a[i + 1]], blue = linear[a[i + 2]]
  const u = linear[b[i]], v = linear[b[i + 1]], w = linear[b[i + 2]]
  const x = (r: number, g: number, b: number) => labCurve((.4124564 * r + .3575761 * g + .1804375 * b) / .95047)
  const y = (r: number, g: number, b: number) => labCurve(.2126729 * r + .7151522 * g + .072175 * b)
  const z = (r: number, g: number, b: number) => labCurve((.0193339 * r + .119192 * g + .9503041 * b) / 1.08883)
  const dx = x(r, g, blue) - x(u, v, w), dy = y(r, g, blue) - y(u, v, w), dz = z(r, g, blue) - z(u, v, w)
  return Math.hypot(116 * dy, 500 * (dx - dy), 200 * (dy - dz))
}

export function rec709Luma(rgba: Uint8Array, i: number) {
  return .2126 * rgba[i] + .7152 * rgba[i + 1] + .0722 * rgba[i + 2]
}

export function compareRgbaImages(base: Uint8Array, cand: Uint8Array, width: number, height: number, { threshold = defaults.maxDeltaEP95 } = {}) {
  const totalPixels = pixels(width, height)
  if (base.length !== 4 * totalPixels || cand.length !== base.length) throw Error('Wrong RGBA length')
  if (!Number.isFinite(threshold) || threshold < 0) throw Error('Expected a nonnegative threshold')
  const errMap = new Float32Array(totalPixels)
  let differingPixels = 0, maxAbsChannel = 0, absolute = 0, squared = 0
  let above = 0, sum = 0, maxPerceptualErr = 0, minBlockSsim = 1, weighted = 0
  const c1 = (.01 * 255) ** 2, c2 = (.03 * 255) ** 2
  for (let by = 0; by < height; by += 8) for (let bx = 0; bx < width; bx += 8) {
    let a = 0, b = 0, aa = 0, bb = 0, ab = 0, n = 0
    for (let y = by; y < Math.min(height, by + 8); y++) for (let x = bx; x < Math.min(width, bx + 8); x++) {
      const p = y * width + x, i = 4 * p
      const l = rec709Luma(base, i), r = rec709Luma(cand, i)
      a += l; b += r; aa += l * l; bb += r * r; ab += l * r; n++
      // RGBA equality includes alpha. Colour metrics use the screenshot RGB samples.
      let peak = Math.abs(base[i + 3] - cand[i + 3])
      for (let k = i; k < i + 3; k++) {
        const d = Math.abs(base[k] - cand[k])
        absolute += d
        squared += d * d
        peak = Math.max(peak, d)
      }
      if (!peak) continue
      differingPixels++
      maxAbsChannel = Math.max(maxAbsChannel, peak)
      const err = deltaE76(base, cand, i)
      errMap[p] = err
      if (err > threshold) above++
      sum += err
      maxPerceptualErr = Math.max(maxPerceptualErr, err)
    }
    a /= n; b /= n
    const similarity = (2 * a * b + c1) * (2 * (ab / n - a * b) + c2)
      / ((a * a + b * b + c1) * ((aa / n - a * a) + (bb / n - b * b) + c2))
    const score = Math.max(0, Math.min(1, similarity))
    minBlockSsim = Math.min(minBlockSsim, score)
    weighted += score * n
  }
  const p95PerceptualErr = differingPixels <= Math.floor(totalPixels * .05) ? 0 : errMap.slice().sort()[Math.ceil(totalPixels * .95) - 1]
  return { ssim: weighted / totalPixels, minBlockSsim, meanPerceptualErr: sum / totalPixels, p95PerceptualErr,
    maxPerceptualErr, pctAboveThreshold: 100 * above / totalPixels, differingPixels, totalPixels, maxAbsChannel,
    maeRgb: absolute / (3 * totalPixels), psnrDb: squared ? 10 * Math.log10(255 ** 2 * 3 * totalPixels / squared) : Infinity, errMap }
}

interface Crop { x: number; y: number; w: number; h: number }
interface CropOptions { cropSize?: number; maxCrops?: number }

// Summed-area table gives the exact score for every possible crop origin in constant time.
export function findWorstDiffRegions(errMap: ArrayLike<number>, width: number, height: number, { cropSize = 256, maxCrops = 3 }: CropOptions = {}) {
  if (errMap.length !== pixels(width, height) || ![cropSize, maxCrops].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid crop parameters')
  const w = Math.min(width, cropSize), h = Math.min(height, cropSize)
  const stride = width + 1, area = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y++) {
    let row = 0
    for (let x = 0; x < width; x++) {
      row += errMap[y * width + x]
      const i = y * stride + x + 1
      area[i + stride] = area[i] + row
    }
  }
  const crops: Crop[] = []
  while (crops.length < maxCrops) {
    let best = 0, next: Crop | undefined
    for (let y = 0; y <= height - h; y++) for (let x = 0; x <= width - w; x++) {
      const i = y * stride + x, j = i + h * stride
      const score = area[j + w] - area[j] - (area[i + w] - area[i])
      if (score <= best || crops.some(c => Math.abs(c.x - x) < w && Math.abs(c.y - y) < h)) continue
      best = score
      next = { x, y, w, h }
    }
    if (!next) break
    crops.push(next)
  }
  return crops
}

interface Pair {
  base: Uint8Array
  cand: Uint8Array
  width: number
  height: number
  errMap?: Float32Array
  crops?: Crop[]
}

export function buildContactSheet(pairs: Pair[], opts: CropOptions = {}) {
  const rows = pairs.flatMap(pair => {
    const { base, cand, width, height } = pair
    const errMap = pair.errMap ?? compareRgbaImages(base, cand, width, height).errMap
    const crops = pair.crops ?? findWorstDiffRegions(errMap, width, height, opts)
    return crops.map(crop => ({ ...pair, crop, errMap }))
  })
  if (!rows.length) throw Error('No crops for contact sheet')
  const column = Math.max(...rows.map(row => row.crop.w))
  const height = rows.reduce((n, row) => n + row.crop.h, 0)
  const sheet = Buffer.alloc(4 * pixels(3 * column, height))
  let top = 0
  for (const { base, cand, width, crop, errMap } of rows) {
    for (let y = 0; y < crop.h; y++) {
      const start = (crop.y + y) * width + crop.x
      const dest = (top + y) * column * 12
      sheet.set(base.subarray(start * 4, (start + crop.w) * 4), dest)
      sheet.set(cand.subarray(start * 4, (start + crop.w) * 4), dest + 4 * column)
      for (let x = 0; x < crop.w; x++) {
        const i = dest + 8 * column + x * 4
        const gain = Math.round(32 * errMap[start + x])
        sheet[i] = Math.min(255, gain)
        sheet[i + 1] = Math.min(255, Math.max(0, gain - 255))
        sheet[i + 3] = 255
      }
    }
    top += crop.h
  }
  return encodePng(sheet, 3 * column, height)
}

export interface ImageToneSummary {
  readonly width: number
  readonly height: number
  readonly meanLuma: number
  readonly medianLuma: number
  readonly p05Luma: number
  readonly p95Luma: number
  readonly contrastStops: number
  readonly crushedPct: number
  readonly clippedPct: number
}

export function summarizeImageTone(rgba: Uint8Array, width: number, height: number): ImageToneSummary {
  const total = pixels(width, height)
  if (rgba.length !== 4 * total) throw Error('Wrong RGBA length')
  const hist = new Uint32Array(256)
  let sumLuma = 0, crushed = 0, clipped = 0
  for (let p = 0; p < total; p++) {
    const i = 4 * p
    const y = rec709Luma(rgba, i) / 255
    sumLuma += y
    if (y < 0.01) crushed++
    if (y >= 0.99) clipped++
    hist[Math.max(0, Math.min(255, Math.round(y * 255)))]++
  }
  const quantile = (q: number): number => {
    const target = Math.max(1, Math.ceil(total * q))
    let acc = 0
    for (let b = 0; b < 256; b++) {
      acc += hist[b]
      if (acc >= target) return b / 255
    }
    return 1
  }
  const p05Luma = quantile(0.05)
  const medianLuma = quantile(0.50)
  const p95Luma = quantile(0.95)
  const p05Lin = srgbToLinear(p05Luma)
  const p95Lin = srgbToLinear(p95Luma)
  const contrastStops = Math.log2(Math.max(p95Lin, 1e-4) / Math.max(p05Lin, 1e-4))
  return {
    width,
    height,
    meanLuma: sumLuma / total,
    medianLuma,
    p05Luma,
    p95Luma,
    contrastStops,
    crushedPct: 100 * crushed / total,
    clippedPct: 100 * clipped / total,
  }
}

export interface RgbaPanel {
  readonly rgba: Uint8Array
  readonly width: number
  readonly height: number
}

export interface ReferenceRow {
  readonly name: string
  readonly panels: readonly RgbaPanel[]
}

export interface ReferenceSheetOptions {
  readonly panelWidth?: number
  readonly panelHeight?: number
  readonly gap?: number
  readonly pad?: number
  readonly background?: readonly [number, number, number, number]
}

const DEFAULT_SHEET_BG: readonly [number, number, number, number] = [18, 20, 24, 255]

/** Aspect-preserving area-averaged (downscale) / bilinear (upscale) fit with letterboxing. */
export function fitImageToPanel(
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  panelW: number,
  panelH: number,
  bg: readonly [number, number, number, number] = DEFAULT_SHEET_BG,
): Uint8Array {
  if (rgba.length !== 4 * pixels(srcW, srcH)) throw Error('Wrong RGBA length')
  const outPixels = pixels(panelW, panelH)
  const out = Buffer.alloc(4 * outPixels)
  for (let i = 0; i < out.length; i += 4) {
    out[i] = bg[0]; out[i + 1] = bg[1]; out[i + 2] = bg[2]; out[i + 3] = bg[3]
  }
  const scale = Math.min(panelW / srcW, panelH / srcH)
  const dstW = Math.max(1, Math.min(panelW, Math.round(srcW * scale)))
  const dstH = Math.max(1, Math.min(panelH, Math.round(srcH * scale)))
  const offX = Math.floor((panelW - dstW) / 2)
  const offY = Math.floor((panelH - dstH) / 2)
  const downscale = dstW < srcW || dstH < srcH
  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * srcH / dstH
    const sy1 = (dy + 1) * srcH / dstH
    const yCenter = (dy + 0.5) * srcH / dstH - 0.5
    const yLo = Math.max(0, Math.min(srcH - 1, Math.floor(yCenter)))
    const yHi = Math.max(0, Math.min(srcH - 1, yLo + 1))
    const fy = Math.max(0, Math.min(1, yCenter - yLo))
    for (let dx = 0; dx < dstW; dx++) {
      const dstIdx = 4 * ((offY + dy) * panelW + (offX + dx))
      if (downscale) {
        const sx0 = dx * srcW / dstW
        const sx1 = (dx + 1) * srcW / dstW
        const ix0 = Math.max(0, Math.floor(sx0))
        const ix1 = Math.min(srcW - 1, Math.ceil(sx1) - 1)
        const iy0 = Math.max(0, Math.floor(sy0))
        const iy1 = Math.min(srcH - 1, Math.ceil(sy1) - 1)
        let r = 0, g = 0, b = 0, a = 0, wSum = 0
        for (let iy = iy0; iy <= iy1; iy++) {
          const wy = Math.min(iy + 1, sy1) - Math.max(iy, sy0)
          if (wy <= 0) continue
          for (let ix = ix0; ix <= ix1; ix++) {
            const wx = Math.min(ix + 1, sx1) - Math.max(ix, sx0)
            if (wx <= 0) continue
            const w = wx * wy
            const si = 4 * (iy * srcW + ix)
            r += rgba[si] * w
            g += rgba[si + 1] * w
            b += rgba[si + 2] * w
            a += rgba[si + 3] * w
            wSum += w
          }
        }
        const inv = wSum > 0 ? 1 / wSum : 1
        out[dstIdx] = Math.round(r * inv)
        out[dstIdx + 1] = Math.round(g * inv)
        out[dstIdx + 2] = Math.round(b * inv)
        out[dstIdx + 3] = Math.round(a * inv)
      } else {
        const xCenter = (dx + 0.5) * srcW / dstW - 0.5
        const xLo = Math.max(0, Math.min(srcW - 1, Math.floor(xCenter)))
        const xHi = Math.max(0, Math.min(srcW - 1, xLo + 1))
        const fx = Math.max(0, Math.min(1, xCenter - xLo))
        const i00 = 4 * (yLo * srcW + xLo)
        const i10 = 4 * (yLo * srcW + xHi)
        const i01 = 4 * (yHi * srcW + xLo)
        const i11 = 4 * (yHi * srcW + xHi)
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy
        for (let c = 0; c < 4; c++) {
          out[dstIdx + c] = Math.round(rgba[i00 + c] * w00 + rgba[i10 + c] * w10 + rgba[i01 + c] * w01 + rgba[i11 + c] * w11)
        }
      }
    }
  }
  return out
}

export function buildReferenceContactSheet(rows: readonly ReferenceRow[], opts: ReferenceSheetOptions = {}): Buffer {
  if (!rows.length) throw Error('No rows for reference contact sheet')
  const cols = rows[0].panels.length
  if (cols < 2 || rows.some(r => r.panels.length !== cols)) throw Error('Every reference row must have the same number of panels (>= 2)')
  const panelWidth = opts.panelWidth ?? Math.min(640, Math.max(...rows.map(r => r.panels[0].width)))
  const panelHeight = opts.panelHeight ?? Math.min(360, Math.max(...rows.map(r => r.panels[0].height)))
  const gap = opts.gap ?? 8
  const pad = opts.pad ?? 8
  if (![panelWidth, panelHeight].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid panel dimensions')
  if (![gap, pad].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid sheet spacing')
  const bg = opts.background ?? DEFAULT_SHEET_BG
  const sheetW = 2 * pad + cols * panelWidth + (cols - 1) * gap
  const sheetH = 2 * pad + rows.length * panelHeight + (rows.length - 1) * gap
  const sheet = Buffer.alloc(4 * pixels(sheetW, sheetH))
  for (let i = 0; i < sheet.length; i += 4) {
    sheet[i] = bg[0]; sheet[i + 1] = bg[1]; sheet[i + 2] = bg[2]; sheet[i + 3] = bg[3]
  }
  for (let r = 0; r < rows.length; r++) {
    const top = pad + r * (panelHeight + gap)
    for (let c = 0; c < cols; c++) {
      const panel = rows[r].panels[c]
      const fitted = fitImageToPanel(panel.rgba, panel.width, panel.height, panelWidth, panelHeight, bg)
      const left = pad + c * (panelWidth + gap)
      for (let y = 0; y < panelHeight; y++) {
        const srcOff = y * panelWidth * 4
        const dstOff = ((top + y) * sheetW + left) * 4
        sheet.set(fitted.subarray(srcOff, srcOff + panelWidth * 4), dstOff)
      }
    }
  }
  return encodePng(sheet, sheetW, sheetH)
}

declare global {
  var pinLookDevClock: (minute: number) => Promise<void>
  /** Draw exactly this many frames, each one finished on the GPU before the next begins. With `rest`, stop on the last. */
  var stepLookDev: (frames: number, rest?: boolean) => Promise<void>
}

// Like the postcard rig, use real time for loading, then a fixed step per
// presented frame. All callbacks for the same animation frame see one time.
// Once `stepLookDev` is called, animation frames run only when it lets one go.
function installClock() {
  const now = performance.now.bind(performance)
  const request = requestAnimationFrame.bind(globalThis)
  const cancel = cancelAnimationFrame.bind(globalThis)
  const later = setTimeout.bind(globalThis), forget = clearTimeout.bind(globalThis)
  const held = new Map<number, FrameRequestCallback>()
  let stepping = false, ticket = 0
  const frame = 1000 / 60 // while stepping, 40 ms: no lock of the frame pacer skips a frame that long
  let base = 0, last = -1, began = 0, seed = 2883
  performance.now = () => base ? base + Math.min(now() - began, frame * .98) : now()
  function tick(timestamp: number) {
    if (base && last !== timestamp) {
      last = timestamp
      began = now()
      base += stepping ? 40 : frame
    }
    return base || timestamp
  }
  globalThis.requestAnimationFrame = callback => {
    if (!stepping) return request(timestamp => callback(tick(timestamp)))
    held.set(--ticket, callback)
    return ticket
  }
  globalThis.cancelAnimationFrame = id => { if (!held.delete(id)) cancel(id) }
  // Nothing below waits for ever. 20 s of real time is twice what the page gives its physics worker.
  const within = <T>(work: Promise<T>, missing: string) => new Promise<T>((resolve, reject) => {
    const timer = later(() => reject(Error(missing + ' in 20 s')), 20000)
    work.then(resolve, reject).finally(() => forget(timer))
  })
  const nextFrame = (draw: (timestamp: number) => void) => within(new Promise<void>((resolve, reject) => request(timestamp => {
    try { draw(timestamp); resolve() } catch (error) { reject(error) }
  })), 'No animation frame came')
  const release = () => nextFrame(timestamp => {
    const callbacks = [...held.values()], at = tick(timestamp)
    held.clear()
    for (const callback of callbacks) callback(at)
  })
  // The physics worker answers in its own time. A step waits for that answer, so
  // the same blow brings down the same rubble in every run.
  const movers = new Map<Worker, boolean>()
  let answered = () => {}
  Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, { apply(post, worker: Worker, args: [message: unknown]) {
    const [message] = args
    if (message && typeof message === 'object' && 'tick' in message) {
      if (!movers.has(worker)) worker.addEventListener('message', ({ data }) => {
        if (!data?.step) return
        movers.set(worker, false)
        answered()
      })
      movers.set(worker, true)
    }
    Reflect.apply(post, worker, args)
  } })
  const settled = async () => {
    while ([...movers.values()].some(Boolean)) await new Promise<void>(resolve => { answered = resolve })
  }
  const physics = () => within(settled(), 'The physics worker did not answer')
  globalThis.stepLookDev = async (frames, rest = false) => {
    const e = globalThis.engine
    // Frames asked for before stepping began still run by themselves.
    if (!stepping) { stepping = true; await nextFrame(() => {}) }
    for (let i = 0; i < frames; i++) {
      const painted = globalThis.__vwMirrorFlush(10000), before = e.drawnFrames()
      // The frame pacer can let a refresh go by without drawing.
      for (let tries = 0; e.drawnFrames() === before; tries++) {
        if (tries === 30) throw Error('The page stopped drawing')
        await release()
      }
      await physics()
      if (!await painted) throw Error('The GPU did not finish a frame in 10 s')
    }
    if (!rest) return
    e.resting = true
    stepping = false
    const callbacks = [...held.values()]
    held.clear()
    for (const callback of callbacks) requestAnimationFrame(callback)
  }
  Math.random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  globalThis.pinLookDevClock = async minute => {
    // The page would take a step asked for before the clock jumps for one that stalled.
    await physics()
    const { clock, services } = globalThis.engine.runtime
    const target = services.env.started + minute * 60000
    if (target < performance.now()) throw Error('Shot exceeded its clock budget')
    base = target
    began = now()
    seed = 2883
    clock.setEpoch(1800000000 + minute * 60 - clock.worldCursor)
  }
}

// Use the showroom path and the same persistent lamp state as the postcard rig.
// The view is in metres and degrees, the car API in cells and radians.
async function stageHeadlights() {
  const e = globalThis.engine, { x, z, yaw } = e.pose
  const cx = Math.round(x * 10 + 100 * Math.sin(yaw)), cz = Math.round(z * 10 - 100 * Math.cos(yaw))
  const car = await e.carSummon.remake({ model: 'valor_duelist', color: 'Red' },
    { x: cx, y: e.feet(cx, cz), z: cz, yaw: yaw + Math.PI }, null, undefined, true)
  if (!car || !e.march?.localLights) throw Error('Could not stage the headlight car')
  e.march.localLights.recordVehicleEmitters = true
  return { id: car.id, cx, cz }
}

// Blow a hole and step until the rubble rests. `bodies` counts what still moves.
// `dropping` also counts the pieces asleep on the heap, which never return to the
// town: it stops changing, but never reaches zero. The blow lights no fire. One
// in the shops burns for minutes and has the sun's maps redrawn all that time.
async function blastTower() {
  const e = globalThis.engine, began = Date.now()
  let hit: unknown, answered = false, calm = 0, dropping = -1
  const blast = e.blast(32, false).then(at => { hit = at; answered = true })
  await globalThis.stepLookDev(1)
  while (calm < 25) {
    if (Date.now() - began > 90000) throw Error('Timeout 90000ms exceeded')
    await globalThis.stepLookDev(1)
    if (answered && !hit) throw Error('Tower blast missed')
    const { wanted, stale } = e.world?.stats ?? {}, sun = e.march?.sun
    const still = answered && !e.settling && e.bodies === 0 && !e.burning && e.dropping === dropping && !wanted && !stale && !sun?.undrawn && !sun?.spoiled && e.march?.shadeDrawn.wanted
    calm = still ? calm + 1 : 0
    dropping = e.dropping
  }
  await blast
}

function engineState() {
  const e = globalThis.engine
  if (!e) return null
  const stats = e.world?.stats, sun = e.march?.sun
  return { settling: e.settling, dropping: e.dropping, bodies: e.bodies, burning: e.burning, wanted: stats?.wanted, stale: stats?.stale,
    undrawn: sun?.undrawn, spoiled: sun?.spoiled, frames: e.drawnFrames?.(), resting: e.resting }
}

// The fine skin can replace the initial pieces while it loads.
function lightCar(id: number) {
  const e = globalThis.engine, car = e.alive.things.find(c => c.id === id)
  if (!car) throw Error('Headlight car disappeared')
  car.parked = false
  const { body, worn } = e.alive.pieces(car)
  const lamps = [0, 0, 1, car.motor.front + 1]
  for (const piece of [body, ...worn]) if (piece) {
    Object.defineProperty(piece, 'lamps', { configurable: true, get: () => lamps, set() {} })
  }
}

// Everything that moves with time or with the number of frames drawn starts from
// the same place in every run, as far as the page lets it: rain falls by the
// world's own time, and the noise of ambient occlusion repeats every 64 frames.
// Leaves in the wind and the small stones on a heap still lie elsewhere each time.
async function drawPicture() {
  const e = globalThis.engine, { clock } = e.runtime
  await globalThis.pinLookDevClock(15)
  e.tempo.rate = 0
  await globalThis.stepLookDev(4)
  // The rain has fallen for as long as the city took to load. Run it on to a round
  // time, over ten seconds in which wires and banners come to hang in one wind.
  const left = Math.ceil(clock.simTime / 300 + .01) * 300 - clock.simTime
  e.tempo.rate = left / 10
  await globalThis.stepLookDev(250)
  e.tempo.rate = 0
  await globalThis.stepLookDev(64 - e.drawnFrames() % 64)
  await globalThis.pinLookDevClock(20)
  e.taa?.reset()
  e.gi?.reset()
  e.restir?.reset()
  await globalThis.stepLookDev(64, true)
}

function captureCommit(dist: string, overlay: boolean) {
  if (overlay) {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() : null
  }
  const { realmJson } = sfPageParts(readFileSync(join(dist, 'sf/index.html'), 'utf8'))
  const realm: unknown = realmJson && JSON.parse(realmJson)
  return realm && typeof realm === 'object' && 'commit' in realm && typeof realm.commit === 'string' ? realm.commit : null
}

async function capture(dist: string, shots: readonly Shot[], out: string, overlay: boolean, json: boolean) {
  // Remove stale outputs for requested shots and manifest before starting a new run,
  // so a failure on the first shot cannot leave older PNGs looking current.
  rmSync(join(out, 'manifest.json'), { force: true })
  for (const shot of shots) rmSync(join(out, shot.name + '.png'), { force: true })
  const paths: string[] = []
  const current: unknown = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const release = current && typeof current === 'object' && 'release' in current && typeof current.release === 'string' ? current.release : null
  const manifest = { dist, overlay, commit: captureCommit(dist, overlay), release, paths }
  const [{ here, launchChrome, turn, shotBuffer }, { mirrorPage }, { settleStreet }] = await Promise.all([
    import('../test/kit.mjs'), import('../test/lib/mirror.ts'), import('../sf/street-frame.ts'),
  ])
  async function takeShot(browser: import('playwright').Browser, url: string, shot: Shot) {
    const [width, height] = shot.size.split('x').map(Number)
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const errors: string[] = []
    let stage = 'loading the city'
    try {
      await mirrorPage(context)
      page.on('pageerror', error => errors.push(error.message))
      const [x, y, z] = shot.at
      // hwui=0: the HUD's plates are drawn on the canvas, where the style below cannot hide them.
      // The underwater pipeline bypasses the normal shade-selection readiness
      // flags. Settle above water first, then wait for a real submerged draw.
      const startY = shot.route === 'bay' ? 5 : y ?? 120
      const query = new URLSearchParams({ at: [x, startY, z].join(','), look: shot.look.join(','), walk: '0',
        first: '0', arrival: '0', intro: '0', street: '0', boards: '0', people: '0', rest: '0', hwui: '0',
        hour: String(shot.hour), rain: shot.weather === 'rain' ? '1' : '0', scale: '1', sound: '0' })
      await page.addInitScript(installClock)
      await page.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
      await page.goto(url + '/sf/index.html?' + query, { waitUntil: 'domcontentloaded', timeout: 120000 })
      await page.waitForFunction(headlights => {
        const e = globalThis.engine
        return document.documentElement.dataset.failed === '1' || (e?.seen?.whole > 0 && (!headlights || Boolean(e.carSummon)))
      }, shot.headlights, { timeout: 120000 })
      await page.evaluate((s: Shot) => {
        if (document.documentElement.dataset.failed === '1') throw Error('SF failed to start')
        const e = globalThis.engine, [x, y, z] = s.at
        e.realmControls?.fold(true)
        e.me.walk(false)
        Object.assign(e.pose, { x, y: s.route === 'bay' ? 5 : y ?? e.ground(x, z) + 3, z, yaw: s.look[0] * Math.PI / 180, pitch: s.look[1] * Math.PI / 180 })
        e.world?.noteTeleport()
        e.hour = s.hour
        e.rain = s.weather === 'rain' ? 1 : 0
        e.scale = 1
        e.fog = 0
      }, shot)
      await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' })
      stage = 'settling the street'
      await settleStreet(page)
      await page.evaluate(() => globalThis.pinLookDevClock(10))
      if (shot.route === 'tower') {
        stage = 'waiting for the rubble to rest'
        await page.evaluate(blastTower)
      }
      if (shot.headlights) {
        stage = 'staging the headlights'
        const mark = await page.evaluate(stageHeadlights)
        await page.waitForFunction(id => {
          const { alive } = globalThis.engine, car = alive.things.find(c => c.id === id)
          if (!car) throw Error('Headlight car disappeared')
          const skin = alive.heroStatus(car)
          if (skin.status === 'failed') throw Error(skin.error ?? 'Headlight car mesh failed')
          return skin.status === 'ready'
        }, mark.id, { timeout: 60000 })
        await page.evaluate(lightCar, mark.id)
        await page.waitForFunction(({ cx, cz }) => globalThis.engine.march?.localLights?.vehicleEmitters()
          .some(lamp => lamp.role === 'head' && Math.hypot(lamp.base[0] - cx, lamp.base[2] - cz) < 15),
        mark, { timeout: 30000 })
      }
      if (shot.route === 'bay' && y !== null) {
        stage = 'going under water'
        const before = await page.evaluate(depth => {
          globalThis.engine.pose.y = depth
          return globalThis.engine.drawnFrames()
        }, y)
        await page.waitForFunction(frame => globalThis.engine.march?.under && globalThis.engine.drawnFrames() >= frame + 8, before)
      }
      stage = 'drawing the picture'
      await page.evaluate(drawPicture)
      // The page rests on the last frame it drew, so no newer one can come.
      const png = await shotBuffer(page, { requireCanvas: true, within: 1000 })
      if (errors.length) throw Error(errors.join(', '))
      return png
    } catch (error) {
      // A page that hangs cannot answer either.
      const state = await Promise.race([page.evaluate(engineState).catch(() => null), new Promise(resolve => { setTimeout(resolve, 5000, null).unref() })])
      const thrown = errors.length ? ', page errors: ' + errors.join(', ') : ''
      throw Error(`${shot.name}: ${stage}: ${error instanceof Error ? error.message : String(error)} (engine ${JSON.stringify(state)}${thrown})`)
    } finally { await context.close() }
  }

  const unlock = await turn()
  try {
    const site = overlay
      ? await import('../test/sf-overlay.mjs').then(server => server.overlay(dist, here))
      : await import('../player/serve.ts').then(server => server.plain(dist))
    try {
      const browser: import('playwright').Browser = await launchChrome()
      try {
        for (const shot of shots) {
          const png = await takeShot(browser, site.url, shot)
          const path = join(out, shot.name + '.png')
          writeFileSync(path, png)
          paths.push(path)
          writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
          if (!json) process.stdout.write(path + '\n')
        }
      } finally { await browser.close() }
    } finally { site.stop() }
  } finally { unlock() }
  if (json) process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
}

function matches(base: string, cand: string, selected?: readonly Shot[]) {
  const directory = statSync(base).isDirectory()
  if (directory !== statSync(cand).isDirectory()) throw Error('Supply either two PNGs or two directories')
  if (!directory) {
    if (selected && selected.length !== 1) throw Error('Choose one shot for a PNG pair')
    return [{ base, cand, name: selected?.[0].name ?? basename(base, '.png') }]
  }
  const names = selected?.map(s => s.name) ?? [...new Set([...readdirSync(base), ...readdirSync(cand)]
    .filter(file => file.endsWith('.png')).map(file => basename(file, '.png')))].sort()
  if (!names.length) throw Error('No PNG pairs found')
  return names.map(name => ({ name, base: join(base, name + '.png'), cand: join(cand, name + '.png') }))
}

interface Limits { maxDeltaEP95?: number; minSsim?: number; maxDeltaE?: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePanelSize(spec: string | undefined): { panelWidth?: number; panelHeight?: number } {
  if (spec === undefined) return {}
  const match = /^(\d+)x(\d+)$/.exec(spec.trim())
  if (!match) throw Error('Expected --panel <W>x<H>, e.g. 640x360')
  const panelWidth = Number(match[1]), panelHeight = Number(match[2])
  pixels(panelWidth, panelHeight)
  return { panelWidth, panelHeight }
}

function readPhotoManifest(photoDir: string): Map<string, string> {
  const manifestPath = join(photoDir, 'manifest.json')
  const map = new Map<string, string>()
  if (!existsSync(manifestPath)) return map
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!isRecord(parsed)) throw Error('Reference photo manifest.json must be a JSON object')
  const entries = isRecord(parsed.shots) ? parsed.shots : parsed
  for (const [shot, target] of Object.entries(entries)) {
    if (typeof target !== 'string' || !target.trim()) continue
    map.set(shot, target.trim())
  }
  return map
}

function indexPngDir(dir: string): { pngs: Map<string, string>; nonPng: string[] } {
  const pngs = new Map<string, string>()
  const nonPng: string[] = []
  for (const entry of readdirSync(dir)) {
    const ext = extname(entry).toLowerCase()
    if (ext === '.png') pngs.set(basename(entry, extname(entry)), join(dir, entry))
    else if (['.jpg', '.jpeg', '.webp', '.heic', '.avif', '.bmp'].includes(ext)) nonPng.push(entry)
  }
  return { pngs, nonPng }
}

export function assertNotOverwritingInputs(outPath: string, inputPaths: Iterable<string>): void {
  const outAbs = resolve(outPath)
  const outStat = statSync(outPath, { throwIfNoEntry: false })
  let outParentReal: string | undefined
  try {
    outParentReal = realpathSync(dirname(outAbs))
  } catch {
    outParentReal = undefined
  }
  const outCanonical = outParentReal ? join(outParentReal, basename(outAbs)) : undefined
  for (const input of inputPaths) {
    const inAbs = resolve(input)
    if (outAbs === inAbs) throw Error(`Output would overwrite input ${outPath}`)
    const inStat = statSync(input, { throwIfNoEntry: false })
    if (outStat && inStat && outStat.dev === inStat.dev && outStat.ino === inStat.ino) {
      throw Error(`Output "${outPath}" would overwrite input "${input}" (same file, symlink, or hardlink)`)
    }
    if (outCanonical && inStat) {
      try {
        if (realpathSync(input) === outCanonical) {
          throw Error(`Output "${outPath}" would overwrite input "${input}"`)
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('would overwrite')) throw err
      }
    }
  }
}

function readPngFile(path: string) {
  try {
    return decodePng(readFileSync(path))
  } catch (err) {
    throw Error(`${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function resolveReferenceMatches(
  names: readonly string[],
  referencePath: string,
): { matched: Map<string, string>; manifestPath?: string } {
  if (!existsSync(referencePath)) throw Error('Reference photo path not found: ' + referencePath)
  const stat = statSync(referencePath)
  const matched = new Map<string, string>()
  if (!stat.isDirectory()) {
    if (extname(referencePath).toLowerCase() !== '.png') {
      throw Error('Reference photo must be a PNG file (convert JPEG/HEIC/WebP to .png first): ' + referencePath)
    }
    if (names.length !== 1) throw Error('Supply a reference photo directory when matching multiple shots')
    matched.set(names[0], referencePath)
    return { matched }
  }
  const { pngs, nonPng } = indexPngDir(referencePath)
  const manifestPath = join(referencePath, 'manifest.json')
  const hasManifest = existsSync(manifestPath)
  const manifest = readPhotoManifest(referencePath)
  if (!pngs.size && !manifest.size) {
    if (nonPng.length) {
      throw Error(`Reference directory has non-PNG photos (${nonPng.slice(0, 3).join(', ')}); convert them to .png first`)
    }
    throw Error('No PNG reference photos found in ' + referencePath)
  }
  for (const name of names) {
    const mapped = manifest.get(name)
    if (mapped) {
      const target = resolve(referencePath, mapped)
      if (!existsSync(target)) throw Error(`Reference manifest entry for ${name} not found: ${target}`)
      if (extname(target).toLowerCase() !== '.png') throw Error(`Reference photo for ${name} must be a PNG: ${target}`)
      matched.set(name, target)
      continue
    }
    const direct = pngs.get(name)
    if (!direct) {
      const hint = nonPng.length ? ` (found non-PNG files: ${nonPng.slice(0, 3).join(', ')}; convert to .png)` : ''
      throw Error(`Missing reference PNG for shot "${name}" in ${referencePath}${hint}`)
    }
    matched.set(name, direct)
  }
  return { matched, manifestPath: hasManifest ? manifestPath : undefined }
}

function matchRenderToPhotos(renders: string, photos: string, selected?: readonly Shot[]) {
  if (!existsSync(renders)) throw Error('Renders path not found: ' + renders)
  if (!existsSync(photos)) throw Error('Reference photos path not found: ' + photos)
  const renderIsDir = statSync(renders).isDirectory()
  const photoIsDir = statSync(photos).isDirectory()
  if (renderIsDir !== photoIsDir) throw Error('Supply either two PNGs or two directories for --renders and --photos')
  if (!renderIsDir) {
    if (selected && selected.length !== 1) throw Error('Choose one shot for a single PNG pair')
    if (extname(renders).toLowerCase() !== '.png' || extname(photos).toLowerCase() !== '.png') {
      throw Error('Reference mode requires PNG files (convert JPEG/HEIC/WebP photos to .png first)')
    }
    return {
      pairs: [{ name: selected?.[0].name ?? basename(renders, extname(renders)), render: renders, photo: photos }],
      manifestPath: undefined,
    }
  }
  const { pngs: renderPngs } = indexPngDir(renders)
  const names = selected?.map(s => s.name) ?? [...renderPngs.keys()].sort()
  if (!names.length) throw Error('No render PNGs found in ' + renders)
  const { matched: photoMap, manifestPath } = resolveReferenceMatches(names, photos)
  return {
    pairs: names.map(name => {
      const render = renderPngs.get(name)
      if (!render) throw Error(`Missing render PNG for shot "${name}" in ${renders}`)
      const photo = photoMap.get(name)
      if (!photo) throw Error(`Missing reference PNG for shot "${name}" in ${photos}`)
      return { name, render, photo }
    }),
    manifestPath,
  }
}

function compare(
  files: ReturnType<typeof matches>,
  { maxDeltaEP95, minSsim, maxDeltaE }: Limits,
  sheet?: string,
  refPhotos?: Map<string, string>,
  referenceSheet?: string,
  panelOpts?: { panelWidth?: number; panelHeight?: number },
) {
  const pairs: Pair[] = []
  const refRows: ReferenceRow[] = []
  const shots = files.map(({ base, cand, name }, index) => {
    const { width, height, rgba } = readPngFile(base)
    const candidate = readPngFile(cand)
    if (width !== candidate.width || height !== candidate.height) throw Error('Image sizes differ for ' + name)
    const preset = LOOK_DEV_SHOTS.find(s => s.name === name)?.threshold ?? defaults
    const threshold = { maxDeltaEP95: maxDeltaEP95 ?? preset.maxDeltaEP95, minSsim: minSsim ?? preset.minSsim, maxDeltaE }
    const { errMap, ...stats } = compareRgbaImages(rgba, candidate.rgba, width, height, { threshold: threshold.maxDeltaEP95 })
    const pass = stats.p95PerceptualErr <= threshold.maxDeltaEP95 && stats.ssim >= threshold.minSsim
      && (maxDeltaE === undefined || stats.maxPerceptualErr <= maxDeltaE)
    const crops = stats.maxPerceptualErr ? findWorstDiffRegions(errMap, width, height) : []
    if (stats.differingPixels && !crops.length) {
      // Alpha-only changes have zero Lab error. Locate them with the alpha difference.
      for (let i = 0; i < errMap.length; i++) errMap[i] = Math.abs(rgba[4 * i + 3] - candidate.rgba[4 * i + 3])
      crops.push(...findWorstDiffRegions(errMap, width, height))
    }
    if (sheet && (crops.length || (index === files.length - 1 && !pairs.length))) {
      // A completely identical comparison still produces one reference triptych.
      if (!crops.length) crops.push({ x: 0, y: 0, w: Math.min(256, width), h: Math.min(256, height) })
      pairs.push({ base: rgba, cand: candidate.rgba, width, height, crops, errMap })
    }
    const refPath = refPhotos?.get(name)
    let reference: {
      readonly photo: string
      readonly baseTone: ImageToneSummary
      readonly candTone: ImageToneSummary
      readonly photoTone: ImageToneSummary
      readonly deltaCandMeanLuma: number
      readonly deltaCandMedianLuma: number
      readonly deltaCandContrastStops: number
    } | undefined
    if (refPath) {
      const photoImg = readPngFile(refPath)
      const baseTone = summarizeImageTone(rgba, width, height)
      const candTone = summarizeImageTone(candidate.rgba, width, height)
      const photoTone = summarizeImageTone(photoImg.rgba, photoImg.width, photoImg.height)
      reference = {
        photo: refPath,
        baseTone,
        candTone,
        photoTone,
        deltaCandMeanLuma: candTone.meanLuma - photoTone.meanLuma,
        deltaCandMedianLuma: candTone.medianLuma - photoTone.medianLuma,
        deltaCandContrastStops: candTone.contrastStops - photoTone.contrastStops,
      }
      if (referenceSheet) {
        refRows.push({
          name,
          panels: [
            { rgba, width, height },
            { rgba: candidate.rgba, width: candidate.width, height: candidate.height },
            { rgba: photoImg.rgba, width: photoImg.width, height: photoImg.height },
          ],
        })
      }
    }
    return {
      name, width, height, pass, threshold, ...stats, maxDeltaE: stats.maxPerceptualErr,
      pctOverThreshold: stats.pctAboveThreshold, crops, ...(reference ? { reference } : {}),
    }
  })
  return {
    report: { pass: shots.every(s => s.pass), shots },
    png: sheet ? buildContactSheet(pairs) : undefined,
    refPng: referenceSheet && refRows.length ? buildReferenceContactSheet(refRows, panelOpts) : undefined,
  }
}

const usage = `node engine/perf/look-dev.ts list [--shots <csv>] [--json]
  compare --base <dir-or-png> --cand <dir-or-png> [--shots <csv>] [--contact-sheet <out.png>]
          [--reference <photo-dir-or-png>] [--reference-sheet <out.png>] [--panel <WxH>]
          [--max-err N] [--max-delta-e N] [--min-ssim N] [--json] [--out <report.json>]
  reference --renders <dir-or-png> --photos <dir-or-png> --out <contact.png> [--shots <csv>] [--panel <WxH>] [--json]
  capture --dist <dir> --out <shots-dir> [--overlay] [--shots <csv>] [--json]
Compare gates p95 Lab ΔE76 (--max-err) and mean 8x8 SSIM (--min-ssim). Each shot has its own
limits, set from the noise between captures of one build ("list" prints them); other PNGs
get 2.3 and 0.99.
--max-delta-e also caps the worst pixel. PSNR is null in JSON for exact RGB.
--reference adds luminance/tone summaries against real PNG photos; --reference-sheet writes the
aspect-preserving [Base | Cand | Reference] contact sheet without replacing --contact-sheet.
Capture serves the built files. --overlay uses checkout code and Wasm over the built assets.
Exit 0 pass, 1 regression, 2 argument or I/O error.`

function prepare(path: string, directory = false) {
  if (existsSync(path) && !(directory ? statSync(path).isDirectory() : statSync(path).isFile())) {
    throw Error('Expected output ' + (directory ? 'directory' : 'file') + ': ' + path)
  }
  mkdirSync(directory ? path : dirname(path), { recursive: true })
  accessSync(existsSync(path) ? path : dirname(path), constants.W_OK)
}

async function main(args: string[]) {
  const string = { type: 'string' } as const
  const { positionals, values: opts } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, shots: string, dist: string, out: string,
    base: string, cand: string, overlay: { type: 'boolean' }, 'contact-sheet': string, 'reference-sheet': string,
    'max-err': string, 'max-delta-e': string, 'min-ssim': string,
    reference: string, renders: string, photos: string, panel: string,
  } })
  if (opts.help) return console.log(usage)
  const [mode] = positionals
  if (positionals.length !== 1 || !['compare', 'list', 'capture', 'reference'].includes(mode)) throw Error(usage)
  const allowedByMode: Record<string, readonly string[]> = {
    list: ['shots', 'json'],
    capture: ['shots', 'json', 'dist', 'out', 'overlay'],
    compare: ['shots', 'json', 'base', 'cand', 'out', 'contact-sheet', 'reference-sheet', 'max-err', 'max-delta-e', 'min-ssim', 'reference', 'panel'],
    reference: ['shots', 'json', 'renders', 'photos', 'out', 'panel'],
  }
  const allowed = allowedByMode[mode]
  for (const [key, value] of Object.entries(opts)) {
    if (typeof value === 'string' && !value.trim()) throw Error('Empty --' + key)
    if (!allowed.includes(key)) throw Error('Unexpected --' + key)
  }
  const selected = opts.shots?.split(',').map(name => {
    const shot = LOOK_DEV_SHOTS.find(s => s.name === name.trim())
    if (!shot) throw Error('Unknown shot ' + name)
    return shot
  })
  const shots = selected ?? LOOK_DEV_SHOTS
  if (new Set(shots).size !== shots.length) throw Error('Duplicate shots')
  function emit(report: object, summary: string) {
    const payload = JSON.stringify(report, null, 2) + '\n'
    process.stdout.write(opts.json ? payload : summary + '\n')
    return payload
  }
  if (mode === 'list') {
    emit(shots, shots.map(s => `${s.name} ${s.size} hour=${s.hour} ${s.weather} headlights=${s.headlights} maxDeltaEP95=${s.threshold.maxDeltaEP95} minSsim=${s.threshold.minSsim}`).join('\n'))
    return
  }
  if (mode === 'capture') {
    if (!opts.dist || !opts.out || !existsSync(join(opts.dist, 'sf/current.json'))) throw Error('capture requires --dist <built SF directory> and --out <shots directory>')
    prepare(opts.out, true)
    console.log = console.error
    return capture(resolve(opts.dist), shots, opts.out, Boolean(opts.overlay), Boolean(opts.json))
  }
  if (mode === 'reference') {
    if (!opts.renders || !opts.photos || !opts.out) throw Error('reference requires --renders <dir-or-png>, --photos <dir-or-png>, and --out <contact.png>')
    const panelOpts = parsePanelSize(opts.panel)
    const { pairs: matched, manifestPath } = matchRenderToPhotos(opts.renders, opts.photos, selected)
    const protectedInputs = [
      ...matched.flatMap(m => [m.render, m.photo]),
      ...(manifestPath ? [manifestPath] : []),
    ]
    assertNotOverwritingInputs(opts.out, protectedInputs)
    prepare(opts.out)
    assertNotOverwritingInputs(opts.out, protectedInputs)
    const rows: ReferenceRow[] = []
    const pairs = matched.map(({ name, render, photo }) => {
      const renderImg = readPngFile(render)
      const photoImg = readPngFile(photo)
      const renderTone = summarizeImageTone(renderImg.rgba, renderImg.width, renderImg.height)
      const photoTone = summarizeImageTone(photoImg.rgba, photoImg.width, photoImg.height)
      rows.push({
        name,
        panels: [
          { rgba: renderImg.rgba, width: renderImg.width, height: renderImg.height },
          { rgba: photoImg.rgba, width: photoImg.width, height: photoImg.height },
        ],
      })
      return {
        name,
        render,
        photo,
        renderTone,
        photoTone,
        deltaMeanLuma: renderTone.meanLuma - photoTone.meanLuma,
        deltaMedianLuma: renderTone.medianLuma - photoTone.medianLuma,
        deltaContrastStops: renderTone.contrastStops - photoTone.contrastStops,
      }
    })
    const sheetPng = buildReferenceContactSheet(rows, panelOpts)
    const sheetMeta = decodePng(sheetPng)
    const report = { out: opts.out, width: sheetMeta.width, height: sheetMeta.height, pairs }
    emit(report, pairs.map(p => [
      p.name,
      `render=${p.renderTone.width}x${p.renderTone.height}(mean=${p.renderTone.meanLuma.toFixed(3)},p50=${p.renderTone.medianLuma.toFixed(3)},stops=${p.renderTone.contrastStops.toFixed(2)})`,
      `photo=${p.photoTone.width}x${p.photoTone.height}(mean=${p.photoTone.meanLuma.toFixed(3)},p50=${p.photoTone.medianLuma.toFixed(3)},stops=${p.photoTone.contrastStops.toFixed(2)})`,
      `Δmean=${(p.deltaMeanLuma >= 0 ? '+' : '') + p.deltaMeanLuma.toFixed(3)}`,
      `Δstops=${(p.deltaContrastStops >= 0 ? '+' : '') + p.deltaContrastStops.toFixed(2)}`,
    ].join(' ')).join('\n'))
    writeFileSync(opts.out, sheetPng)
    return
  }
  if (!opts.base || !opts.cand) throw Error('compare requires --base and --cand')
  const panelOpts = parsePanelSize(opts.panel)
  const maxDeltaEP95 = opts['max-err'] === undefined ? undefined : Number(opts['max-err'])
  const maxDeltaE = opts['max-delta-e'] === undefined ? undefined : Number(opts['max-delta-e'])
  if (maxDeltaE !== undefined && (!Number.isFinite(maxDeltaE) || maxDeltaE < 0)) throw Error('Expected --max-delta-e >= 0')
  const minSsim = opts['min-ssim'] === undefined ? undefined : Number(opts['min-ssim'])
  if (maxDeltaEP95 !== undefined && (!Number.isFinite(maxDeltaEP95) || maxDeltaEP95 < 0)) throw Error('Expected --max-err >= 0')
  if (minSsim !== undefined && !(minSsim >= 0 && minSsim <= 1)) throw Error('Expected --min-ssim in [0,1]')
  const sheet = opts['contact-sheet']
  const refSheet = opts['reference-sheet']
  if (refSheet && !opts.reference) throw Error('--reference-sheet requires --reference <photo-dir-or-png>')
  const outputs = [opts.out, sheet, refSheet].filter((p): p is string => Boolean(p))
  if (new Set(outputs.map(p => resolve(p))).size !== outputs.length) {
    throw Error('Choose separate paths for --out, --contact-sheet, and --reference-sheet')
  }
  const files = matches(opts.base, opts.cand, selected)
  const refResolved = opts.reference ? resolveReferenceMatches(files.map(f => f.name), opts.reference) : undefined
  const protectedInputs = [
    ...files.flatMap(f => [f.base, f.cand]),
    ...(refResolved ? [...refResolved.matched.values(), ...(refResolved.manifestPath ? [refResolved.manifestPath] : [])] : []),
  ]
  for (const path of outputs) {
    assertNotOverwritingInputs(path, protectedInputs)
    prepare(path)
    assertNotOverwritingInputs(path, protectedInputs)
  }
  const { report, png, refPng } = compare(files, { maxDeltaEP95, minSsim, maxDeltaE }, sheet, refResolved?.matched, refSheet, panelOpts)
  const json = emit(report, report.shots.map(s => [
    s.pass ? 'PASS' : 'FAIL', s.name, `SSIM=${s.ssim.toFixed(6)}`, `minBlock=${s.minBlockSsim.toFixed(6)}`,
    `ΔE mean/p95=${s.meanPerceptualErr.toFixed(3)}/${s.p95PerceptualErr.toFixed(3)}`,
    `maxDeltaE=${s.maxDeltaE.toFixed(3)}`, `pctOverThreshold=${s.pctOverThreshold.toFixed(4)}%`,
    `pixels=${s.differingPixels}/${s.totalPixels}`, `maxChannel=${s.maxAbsChannel}`,
    `MAE=${s.maeRgb.toFixed(3)}`, `PSNR=${s.psnrDb.toFixed(2)} dB`,
    ...(s.reference ? [`refΔmean=${(s.reference.deltaCandMeanLuma >= 0 ? '+' : '') + s.reference.deltaCandMeanLuma.toFixed(3)}`] : []),
  ].join(' ')).join('\n'))
  if (opts.out) writeFileSync(opts.out, json)
  if (sheet && png) writeFileSync(sheet, png)
  if (refSheet && refPng) writeFileSync(refSheet, refPng)
  if (!report.pass) process.exitCode = 1
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error('look-dev:', error instanceof Error ? error.message : error); process.exitCode = 2 }
}

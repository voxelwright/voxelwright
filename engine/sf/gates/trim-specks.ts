// Gate (#584, defect m2): no light specks on the dark grille and intake trim. The patrol's upper grille bars showed
// 1 px wide, 4-5 px tall white ticks (gt.json m2: (493-550,402-422), (730-783,405-412) on its podium front); a blob
// filter tuned to the grille's slats never sees them. Reads the full-resolution front frames the capture already has
// (`podium-white-front`, `podium-black-front`, the patrol's `patrol-livery-front`), inside the car's own `grille`
// crop box (sf/hero-vehicles.ts `workbench.crops`, scaled to the frame): 1 px ticks are 4-5 px tall at 1280 x 720, so
// the 4x `--crops` renders are not needed (a speck there is 4 px wide and reads the same; this gate is for the frame).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writePng } from '../detail.ts'
import { resolveShotRoiCrops } from '../workbench-suites.ts'
import { lumaAt, readShot } from './lamp-frames.ts'
import type { Frame, PixelBox } from './lamp-frames.ts'
import type { Picture } from '../shapes.ts'
import type { Gate } from './run.ts'

/** Most specks the trim may show per 1000 trim pixels. Source: the clean steiner and Richter grilles read 0 and the patrol's ticks 0.03-0.06 (one tick in 64,000 trim pixels is 0.016), so any tick fails. */
export const MAX_SPECKS_PER_K = 0.01
/** A trim pixel's neighbourhood median (radius `MEDIAN_RADIUS`) is at most this luma (0..255): dark plastic, not paint, chrome or glass. */
export const TRIM_MEDIAN_MAX = 70
export const MEDIAN_RADIUS = 2
/** A speck pixel is this much brighter than its neighbourhood median. At 25 the Richter's kidney slats and sensor read as specks; at 35 the clean steiner and Richter read 0 and about half the patrol's ticks (the dimmest stand 25-35 over) are found. */
export const SPECK_MARGIN = 35
/** A pixel that is merely lit (this much over the median) near a speck makes it part of a highlight, not an isolated speck. */
export const NEIGHBOUR_MARGIN = 20
export const NEIGHBOUR_RADIUS = 3
/**
 * A speck is a short thin run: at most 2 px wide, 3-6 px tall (the patrol's ticks are 4-5; the Richter's kidney slat
 * edges read 8) and at least twice as tall as wide, on a dark ground: the mean luma of the 2 px ring round it is at most
 * `SPECK_RING_MAX` (the patrol's ticks sit on 24-33, the Richter's slat fragment on 56). Fitted to the patrol, the
 * Richter and the steiner; a car whose trim is dark and fine-grained may need them re-read.
 */
export const SPECK_MAX_WIDTH = 2
export const SPECK_HEIGHT = Object.freeze([3, 6] as const)
export const SPECK_RING_MAX = 40

/** The frames read, with the shot whose crop boxes frame them and the crop's name. */
export const TRIM_FRAMES = Object.freeze([
  { shot: 'podium-white-front', cropShot: 'podium-white-front', roi: 'grille' },
  { shot: 'podium-black-front', cropShot: 'podium-white-front', roi: 'grille' },
  { shot: 'patrol-livery-front', cropShot: 'patrol-livery-front', roi: 'livery-grille' },
])

/** The median of the `(2r + 1)` square round (x, y) of the luma plane `lum`. */
function medianAt(lum: ArrayLike<number>, width: number, x: number, y: number, r: number) {
  const a: number[] = []
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) a.push(lum[(y + dy) * width + x + dx])
  a.sort((p, q) => p - q)
  return a[a.length >> 1]
}

/** A speck's box: its first pixel, and how many it is wide and tall. */
export interface Speck { x: number; y: number; w: number; h: number }
/** `trim` is how many pixels of dark trim were read, and `perK` the specks for each thousand of them. */
export interface SpeckCount { trim: number; specks: Speck[]; perK: number }
/** What is used here of a crop box (workbench-suites.ts `resolveShotRoiCrops`). Pixels of the shot. */
interface ShotCrop { roi: string; x: number; y: number; w: number; h: number }
/** One of `TRIM_FRAMES`, read. */
interface TrimRead extends SpeckCount { shot: string; img: Frame; box: PixelBox }

/**
 * The isolated light specks on the dark trim inside `box` (`[x0, y0, x1, y1]`) of an RGBA frame:
 * `{ trim, specks: [{ x, y, w, h }], perK }`. The box is read one median radius inside its edge.
 */
export function trimSpecks(img: Picture, box: PixelBox): SpeckCount {
  const { width, height } = img
  const lum = new Float32Array(width * height)
  for (let i = 0; i < width * height; i++) lum[i] = lumaAt(img.data, i * 4)
  const r = MEDIAN_RADIUS
  const x0 = Math.max(box[0], r), y0 = Math.max(box[1], r), x1 = Math.min(box[2], width - r), y1 = Math.min(box[3], height - r)
  const over = new Float32Array(width * height)
  let trim = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const m = medianAt(lum, width, x, y, r)
      if (m > TRIM_MEDIAN_MAX) { over[y * width + x] = -1; continue }
      trim++
      over[y * width + x] = lum[y * width + x] - m
    }
  }
  const lit = (x: number, y: number, margin: number) => x >= x0 && x < x1 && y >= y0 && y < y1 && over[y * width + x] >= margin
  const seen = new Uint8Array(width * height)
  const specks: Speck[] = []
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (seen[y * width + x] || !lit(x, y, SPECK_MARGIN)) continue
      // Two numbers for each pixel, so while there is one there is the other.
      const stack = [x, y]
      seen[y * width + x] = 1
      let bx0 = x, bx1 = x, by0 = y, by1 = y
      while (stack.length) {
        const cy = stack.pop()!, cx = stack.pop()!
        bx0 = Math.min(bx0, cx); bx1 = Math.max(bx1, cx); by0 = Math.min(by0, cy); by1 = Math.max(by1, cy)
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx, ny = cy + dy
          if (seen[ny * width + nx] || !lit(nx, ny, SPECK_MARGIN)) continue
          seen[ny * width + nx] = 1
          stack.push(nx, ny)
        }
      }
      const w = bx1 - bx0 + 1, h = by1 - by0 + 1
      if (w > SPECK_MAX_WIDTH || h < SPECK_HEIGHT[0] || h > SPECK_HEIGHT[1] || h < 2 * w) continue
      let ring = 0, ringN = 0
      for (let yy = by0 - 2; yy <= by1 + 2; yy++) for (let xx = bx0 - 2; xx <= bx1 + 2; xx++) { if (xx >= bx0 && xx <= bx1 && yy >= by0 && yy <= by1) continue; ring += lum[yy * width + xx]; ringN++ }
      if (ring / ringN > SPECK_RING_MAX) continue
      let alone = true
      for (let yy = by0 - NEIGHBOUR_RADIUS; alone && yy <= by1 + NEIGHBOUR_RADIUS; yy++) {
        for (let xx = bx0 - NEIGHBOUR_RADIUS; xx <= bx1 + NEIGHBOUR_RADIUS; xx++) {
          if (xx >= bx0 && xx <= bx1 && yy >= by0 && yy <= by1) continue
          if (lit(xx, yy, NEIGHBOUR_MARGIN)) { alone = false; break }
        }
      }
      if (alone) specks.push({ x: bx0, y: by0, w, h })
    }
  }
  return { trim, specks, perK: trim ? (specks.length / trim) * 1000 : 0 }
}

function overlay(img: Picture, box: PixelBox, specks: readonly Speck[], file: string) {
  const S = 3, [x0, y0, x1, y1] = box, w = (x1 - x0) * S, h = (y1 - y0) * S
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = ((y0 + (y / S | 0)) * img.width + x0 + (x / S | 0)) * 4, o = (y * w + x) * 4; out[o] = img.data[i]; out[o + 1] = img.data[i + 1]; out[o + 2] = img.data[i + 2]; out[o + 3] = 255 }
  for (const s of specks) {
    for (let y = (s.y - 3 - y0) * S; y < (s.y + s.h + 3 - y0) * S; y++) for (let x = (s.x - 3 - x0) * S; x < (s.x + s.w + 3 - x0) * S; x++) {
      const edge = y < (s.y - 2 - y0) * S || y >= (s.y + s.h + 2 - y0) * S || x < (s.x - 2 - x0) * S || x >= (s.x + s.w + 2 - x0) * S
      if (!edge || x < 0 || y < 0 || x >= w || y >= h) continue
      const o = (y * w + x) * 4; out[o] = 255; out[o + 1] = 0; out[o + 2] = 255
    }
  }
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, writePng(w, h, out))
  return file
}

export const gate: Gate<'capture', number> = {
  id: 'trim-specks',
  defects: ['m2'],
  reads: 'capture',
  // Blocking: old real frames fail and the current patrol's 1 speck is real.
  blocking: true,
  async run({ id, captureDir }) {
    const reads: TrimRead[] = []
    for (const f of TRIM_FRAMES) {
      const img = readShot(captureDir, f.shot)
      if (!img) continue
      const crop = resolveShotRoiCrops(id, f.cropShot, img.width, img.height).find((c: ShotCrop) => c.roi === f.roi)
      if (!crop) continue
      reads.push({ ...f, img, box: [crop.x, crop.y, crop.x + crop.w, crop.y + crop.h], ...trimSpecks(img, [crop.x, crop.y, crop.x + crop.w, crop.y + crop.h]) })
    }
    if (!reads.length) return { status: 'unmeasured', measure: null, limit: MAX_SPECKS_PER_K, where: null, note: `no front frame with a "grille" crop box for "${id}" (${TRIM_FRAMES.map((f) => f.shot).join(', ')})` }
    const worst = reads.reduce((a, b) => (b.perK > a.perK ? b : a))
    const note = reads.map((r) => `${r.shot}: ${r.specks.length} specks in ${r.trim} trim px (${r.perK.toFixed(3)} per 1000)`).join('; ')
    if (worst.perK > MAX_SPECKS_PER_K) {
      return { status: 'fail', measure: worst.perK, limit: MAX_SPECKS_PER_K, where: overlay(worst.img, worst.box, worst.specks, join(captureDir, 'gates', `trim-specks-${worst.shot}.png`)), note }
    }
    return { status: 'pass', measure: worst.perK, limit: MAX_SPECKS_PER_K, where: null, note }
  },
}

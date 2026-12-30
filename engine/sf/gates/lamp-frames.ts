// Reading lamps off captured frames (#584), shared by the lamp gates (night-lamps.ts, night-spill.ts,
// lamp-signature.mjs). A frame is `{ width, height, data }` (RGBA, sf/detail.ts `readPng`). Pure functions over
// pixels; the gates own the limits.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPng } from '../detail.ts'
import type { Bytes, Picture } from '../shapes.ts'

/** A picture of a capture, and its file. */
export interface Frame extends Picture { file: string }
/** Left, top, right and bottom in pixels. The right and the bottom one are outside. */
export type PixelBox = [x0: number, y0: number, x1: number, y1: number]
/** The same as shares of the frame, 0 to 1. */
export type FrameBox = readonly [x0: number, y0: number, x1: number, y1: number]
/** Reads the RGBA pixel whose red is at `i`. */
export type PixelValue = (data: Bytes, i: number) => number
export type PixelTest = (data: Bytes, i: number) => boolean
/** Lit pixels that hang together: how many, their middle, and the box round them (its last pixels inside). */
export interface LitBlob { area: number; cx: number; cy: number; x0: number; y0: number; x1: number; y1: number }

/** The frame `<name>.png` of a capture directory, or null when the capture has none. */
export function readShot(captureDir: string, name: string): Frame | null {
  const file = join(captureDir ?? '', `${name}.png`)
  return captureDir && existsSync(file) ? { file, ...readPng(readFileSync(file)) } : null
}

export const lumaAt: PixelValue = (data, i) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
/** How far red leads green and blue at the pixel starting at `i` (0 when it does not). */
export const redLead: PixelValue = (data, i) => Math.max(0, data[i] - Math.max(data[i + 1], data[i + 2]))
/** How far blue leads red and green. */
export const blueLead: PixelValue = (data, i) => Math.max(0, data[i + 2] - Math.max(data[i], data[i + 1]))

/** A box in pixels from fractions of the frame: `[x0, y0, x1, y1]`, clamped, x1 and y1 exclusive. */
export function boxOf(img: Pick<Picture, 'width' | 'height'>, [fx0, fy0, fx1, fy1]: FrameBox): PixelBox {
  const clamp = (v: number, hi: number) => Math.max(0, Math.min(hi, Math.round(v)))
  return [clamp(fx0 * img.width, img.width), clamp(fy0 * img.height, img.height), clamp(fx1 * img.width, img.width), clamp(fy1 * img.height, img.height)]
}

/**
 * The 8-connected blobs of the pixels in `box` for which `test(data, pixelIndex)` holds, each
 * `{ area, cx, cy, x0, y0, x1, y1 }` (bounding box inclusive), those of `minArea` pixels or more.
 */
export function blobsIn(img: Picture, box: PixelBox, test: PixelTest, minArea = 1): LitBlob[] {
  const { width, data } = img, [bx0, by0, bx1, by1] = box
  const seen = new Uint8Array(width * img.height), out: LitBlob[] = [], stack: number[] = []
  for (let y = by0; y < by1; y++) {
    for (let x = bx0; x < bx1; x++) {
      if (seen[y * width + x] || !test(data, (y * width + x) * 4)) continue
      let area = 0, sx = 0, sy = 0, x0 = x, y0 = y, x1 = x, y1 = y
      seen[y * width + x] = 1
      // Two numbers for each pixel, so while there is one there is the other.
      stack.push(x, y)
      while (stack.length) {
        const cy = stack.pop()!, cx = stack.pop()!
        area++; sx += cx; sy += cy
        if (cx < x0) x0 = cx
        if (cx > x1) x1 = cx
        if (cy < y0) y0 = cy
        if (cy > y1) y1 = cy
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx, ny = cy + dy
            if (nx < bx0 || nx >= bx1 || ny < by0 || ny >= by1 || seen[ny * width + nx] || !test(data, (ny * width + nx) * 4)) continue
            seen[ny * width + nx] = 1
            stack.push(nx, ny)
          }
        }
      }
      if (area >= minArea) out.push({ area, cx: sx / area, cy: sy / area, x0, y0, x1, y1 })
    }
  }
  return out
}

/** The mean of `value(data, i)` over the pixels of `box` that `skip` (when given) does not name. */
export function meanIn(img: Picture, box: PixelBox, value: PixelValue, skip?: (x: number, y: number) => boolean): number {
  const [x0, y0, x1, y1] = box
  let sum = 0, n = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (skip?.(x, y)) continue
      sum += value(img.data, (y * img.width + x) * 4)
      n++
    }
  }
  return n ? sum / n : 0
}

/**
 * The best overlap (intersection over union, 0..1) of a lit mask with its mirror image about a vertical axis within
 * `slack` pixels of `axis` (a car seen from one end is centred on the frame, but not to the pixel), over the columns
 * of `box`; each lit pixel counts as the `grow` pixels round it, so a one pixel wobble is no fault.
 */
export function mirrorOverlap(img: Picture, box: PixelBox, test: PixelTest, axis: number, slack = 6, grow = 1): number {
  const [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0
  const lit = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) lit[y * w + x] = test(img.data, ((y0 + y) * img.width + x0 + x) * 4) ? 1 : 0
  const fat = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!lit[y * w + x]) continue
      for (let dy = -grow; dy <= grow; dy++) for (let dx = -grow; dx <= grow; dx++) {
        const nx = x + dx, ny = y + dy
        if (nx >= 0 && nx < w && ny >= 0 && ny < h) fat[ny * w + nx] = 1
      }
    }
  }
  let best = 0
  for (let a2 = Math.round(2 * (axis - slack)); a2 <= Math.round(2 * (axis + slack)); a2++) {
    let both = 0, either = 0
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const mx = a2 - (x0 + x) - x0
        const a = lit[y * w + x], b = mx >= 0 && mx < w ? lit[y * w + mx] : 0
        const af = fat[y * w + x], bf = mx >= 0 && mx < w ? fat[y * w + mx] : 0
        if ((a && bf) || (b && af)) both++
        if (a || b) either++
      }
    }
    if (either) best = Math.max(best, both / either)
  }
  return best
}

// Gate (#584, defect m21): at night the left and right lamps' bloom match. Reads the on-axis night frames
// (`night-head-on`, `night-tail-on`: sf/workbench-shots.ts `NIGHT_SHOTS`), where the camera sits on the car's axis so
// the two lamps are the same distance away; the off-axis `city-night-front` view is not read, its near lamp is larger
// by perspective (the Richter's own ratio there is 0.55).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writePng } from '../detail.ts'
import { boxOf, readShot, redLead } from './lamp-frames.ts'
import { NIGHT_FRAME } from './night-frame.ts'
import type { Frame, PixelBox, PixelTest } from './lamp-frames.ts'
import type { Picture } from '../shapes.ts'
import type { Gate } from './run.ts'

/**
 * The least a car's smaller side may bloom, as a share of its larger (area of lit pixels). Source: the on-axis captures
 * of 2026-12-05: patrol, Richter, steiner, rove and adler read 0.91-0.97 at their worse end, pious 0.49 (its right
 * headlamp blooms twice its left) and furia 0.20 (its left tail lamp is a smaller pair of rings). Peak brightness is
 * not read: every headlamp saturates to 255 and the tail's peak wobbles with reflections (steiner 0.73 at area 0.96).
 */
export const MIN_BLOOM_RATIO = 0.8
/** The least lit pixels a lamp pair may bloom in all: fewer reads as lamps that are not lit. */
export const MIN_BLOOM_AREA = 40
/** A headlamp's bloom pixel: every channel at or above this (white). */
export const HEAD_BLOOM_MIN = 215
/** A tail lamp's bloom pixel: red at or above this, leading green and blue by `TAIL_RED_LEAD`. */
export const TAIL_RED_MIN = 150
export const TAIL_RED_LEAD = 70

const headLit: PixelTest = (d, i) => Math.min(d[i], d[i + 1], d[i + 2]) >= HEAD_BLOOM_MIN
const tailLit: PixelTest = (d, i) => d[i] >= TAIL_RED_MIN && redLead(d, i) >= TAIL_RED_LEAD

/** The end of the car that a frame shows. */
export type CarEnd = 'head' | 'tail'
/** Lit pixels on each side, in the box that was read. */
export interface BloomSides { left: number; right: number; box: PixelBox; ratio: number }

/**
 * The bloom of one frame: lit pixels on each side of the car's axis (the frame's middle column) within the lamp
 * rows, `{ left, right, ratio }`. `ratio` is the smaller over the larger, 0 when neither side blooms.
 */
export function bloomSides(img: Picture, kind: CarEnd): BloomSides {
  const box = boxOf(img, NIGHT_FRAME[kind].lamps)
  const axis = img.width / 2
  const test = kind === 'head' ? headLit : tailLit
  const sides = { left: 0, right: 0 }
  // Per pixel, not per blob: a bar lamp is one blob across the axis and must count half on each side.
  const [x0, y0, x1, y1] = box
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4
      if (!test(img.data, i)) continue
      if (x < axis) sides.left++
      else sides.right++
    }
  }
  const hi = Math.max(sides.left, sides.right)
  return { ...sides, box, ratio: hi ? Math.min(sides.left, sides.right) / hi : 0 }
}

function overlay(img: Picture, kind: CarEnd, box: PixelBox, file: string) {
  const out = new Uint8Array(img.data)
  const test = kind === 'head' ? headLit : tailLit
  const [x0, y0, x1, y1] = box
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4
      if (!test(img.data, i)) continue
      const left = x < img.width / 2
      out[i] = left ? 0 : 255; out[i + 1] = 255; out[i + 2] = left ? 255 : 0
    }
  }
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, writePng(img.width, img.height, out))
  return file
}

export const gate: Gate<'capture', number> = {
  id: 'night-lamps',
  defects: ['m21'],
  reads: 'capture',
  // Blocking: fails Pious 0.49 and Furia 0.20 (overlays viewed, both real) and an old patrol with no bloom.
  blocking: true,
  async run({ captureDir }) {
    const parts: (BloomSides & { kind: CarEnd; shot: string; img: Frame })[] = []
    for (const [kind, shot] of [['head', 'night-head-on'], ['tail', 'night-tail-on']] as const) {
      const img = readShot(captureDir, shot)
      if (img) parts.push({ kind, shot, img, ...bloomSides(img, kind) })
    }
    if (!parts.length) return { status: 'unmeasured', measure: null, limit: MIN_BLOOM_RATIO, where: null, note: 'no night-head-on or night-tail-on frame in the capture (sf/gates/night-shots.ts makes the spec)' }
    const worst = parts.reduce((a, b) => (b.ratio < a.ratio ? b : a))
    const note = parts.map((p) => `${p.shot}: left ${p.left} px, right ${p.right} px, ratio ${p.ratio.toFixed(2)}`).join('; ')
    const small = parts.find((p) => p.left + p.right < MIN_BLOOM_AREA)
    if (small || worst.ratio < MIN_BLOOM_RATIO) {
      const bad = small ?? worst
      return { status: 'fail', measure: small ? 0 : worst.ratio, limit: MIN_BLOOM_RATIO, where: overlay(bad.img, bad.kind, bad.box, join(captureDir, 'gates', `night-lamps-${bad.shot}.png`)), note }
    }
    return { status: 'pass', measure: worst.ratio, limit: MIN_BLOOM_RATIO, where: null, note }
  },
}

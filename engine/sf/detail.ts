// A kept car's detail atlas (#257). A shelf car's cells are a copy, 2.5 cm and 256 colours, of the five-view sheet it
// was made from (its left and right sides, front, rear and top, each a parallel view): a headlamp is a dozen cells, a
// badge two, a door's seam a stair. Here the sheet itself is laid over the car's outside look, four texels to a cell,
// and kept as one picture beside the cells; the page projects it back onto the look (page/pieces.ts `detailAt`).
//
// A texel says how far it replaces the cells' own colour. On paint, not at all: paint is the engine's (a repaint must
// change it, and its clear coat mirrors the street), but for the thin dark lines in it, the seams of doors, bonnet and
// boot, which darken it. On glass it is a dark pane, drawn only where a cell that is not glass stands in the sheet's
// glass (the cells' own glass is seen through, and is not drawn by its colour): a pane's edge is then the sheet's, not
// a stair. On everything else (lamps, grilles, badges, trim, handles) it is the sheet.
//
// Where its lamps and its panes are is kept too, a texel to a cell, in the corner of the picture the views leave free
// (red: how much of the cell is a lamp; green: how much a pane; blue: how far into the look that view first meets a
// cell, so that a view is laid only on what it sees). The page lights a lamp where this says one is, as
// bright as the sheet is there, so a lit lamp has the shape of its lens and not of the cells under it; and it has a
// pane mirror the street as the car's glass does.
//
// The sheet comes with a map of what each pixel is, in flat colours (the bench's material map). The views are found on
// the sheet by what they show, as the bench's own reader finds them, and each is fitted to the look's outline seen the
// same way. Then the cells are made to agree with the picture (`rebase`): a cell is paint where the picture says
// paint, a lamp wherever the picture has any of a lamp, and glass only where the picture has glass.
//
// No dependencies: PNGs are read and written here with node:zlib.
import { deflateSync, inflateSync } from 'node:zlib'
import type { BrandId } from '../page/brands.ts'
import { loadBadge, stampAtlasBadge, type AtlasSlot } from './badges.ts'
import type { Bytes, DeepPicture, Floats, IsPaint, Kinds, Mask, Picture, Vec3, WheelWell } from './shapes.ts'
import { standingOut } from './standing-out.ts'

/** A picture that is only read: RGBA, eight bits a sample, in bytes of any kind. */
export interface Sheet { width: number; height: number; data: Uint8Array }
/** What hangs together in a mask: its box, both ends within it. */
interface Box { x0: number; y0: number; x1: number; y1: number }
/** One of a sheet's five views: its box on the sheet, its mask there and its middle on the sheet. */
export interface SheetView { x0: number; y0: number; w: number; h: number; m: Mask; cx: number; cy: number }
/** A look's outline from one way, in cells: the whole grid, its mask, and the box of what is in it (`x1` and `y1` are one past the end). */
interface Outline extends Box { W: number; H: number; m: Mask }
/** How a view is laid over an outline: a stretch, a shift in cells, and how well the two then agree (0 to 1). */
interface Fit { iou: number; sx: number; sy: number; dx: number; dy: number }
/** A view over the look, in texels: its colours (RGB, 0 to 255), how much of the sheet's thing each has, and its class on the material map. */
interface PlacedView { W: number; H: number; col: Floats; m: Floats; cls: Bytes }
/** What each texel of a view is, rows as the atlas has them, and the wheels it shows (in cells). */
export interface ViewClasses { W: number; H: number; cls: Uint8Array; wells: WheelWell[] }
export type LookClasses = Record<AtlasSlot, ViewClasses>

/** Texels to a cell of the finest outside look. */
const T = 4
/** One layer of the atlas, and where each view lies in it (page/pieces.ts `detailAt` reads the same places). */
export const DETAIL_SIZE: readonly [width: number, height: number] = [1416, 1040]
const SLOTS: Record<AtlasSlot, readonly [x: number, y: number, w: number, h: number]> = { right: [0, 0, 1024, 320], left: [0, 328, 1024, 320], top: [0, 656, 1024, 384], front: [1032, 0, 384, 320], rear: [1032, 328, 384, 320] }
/** Where the lamps and panes are kept: the whole layout again from here, a texel to a cell. */
const LAMPS = [1032, 656]
/** The material map's flat colours, by class. */
const CLASS = [[255, 0, 0], [0, 0, 255], [0, 255, 0], [255, 255, 0], [255, 255, 255], [255, 0, 255], [0, 0, 0]]
const PAINT = 0, GLASS = 1, TRIM = 2, METAL = 3, LAMP = 4, BADGE = 5, RUBBER = 6, WHEEL = 7, NONE = 255
/**
 * The dark a seam darkens paint toward and the dark of a wheel's arch; and what the sheet's glass is drawn as: black
 * round its edge, as the band fired round the edge of a car's glass is (PANE), and within that the dark of a tinted
 * window (CLEAR). The page tells the band from the rest by how dark the green is (page/pieces.ts `detailAt`). sRGB.
 */
const SEAM = [12, 12, 14], ARCH = [14, 14, 16], PANE = [9, 10, 12], CLEAR = [34, 50, 58]
/** How wide the black band round a pane is, in texels (4.5 cm), and over how many it ends. */
const BAND = 7, BAND_EDGE = 1.5
/** A seam is a line: as long as this at least, in texels (15 cm), and no wider on the whole than this. */
const SEAM_LONG = 24, SEAM_WIDE = 6
/** A lamp this far down a view (of its height, from the top) is a reflector or a fog lamp, and does not light. */
const LAMPS_ABOVE = 0.62

// ── PNG ──
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c } return t })()
const crc = (bytes: Uint8Array) => { let c = -1; for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0 }
const paeth = (a: number, b: number, c: number) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c }

/**
 * An RGB or RGBA PNG (8 or 16 bits a sample, not interlaced) as its rows unfiltered: `{ width, height, depth, channels,
 * raw }`, `raw` the samples' bytes as stored (16-bit samples big-endian).
 */
function unfilterPng(bytes: Uint8Array): { width: number; height: number; depth: number; channels: number; raw: Bytes } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), parts: Uint8Array[] = []
  let at = 8, width = 0, height = 0, depth = 0, channels = 0
  while (at < bytes.length) {
    const n = view.getUint32(at), name = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7])
    if (name === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12)
      depth = bytes[at + 16]
      if ((depth !== 8 && depth !== 16) || (bytes[at + 17] !== 6 && bytes[at + 17] !== 2) || bytes[at + 20]) throw new Error('a PNG here is 8- or 16-bit RGB or RGBA, not interlaced')
      channels = bytes[at + 17] === 6 ? 4 : 3
    } else if (name === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + n))
    else if (name === 'IEND') break
    at += 12 + n
  }
  // Filters work on bytes, a pixel's worth back (`bpp` bytes), whatever the sample depth.
  const bpp = channels * depth / 8, stride = width * bpp, raw = inflateSync(Buffer.concat(parts)), out = new Uint8Array(stride * height)
  if (raw.length < (stride + 1) * height) throw new Error(`PNG data is ${raw.length} bytes, ${width}x${height} wants ${(stride + 1) * height}`)
  const zero = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1), f = raw[from], o = y * stride, prev = y ? out.subarray(o - stride, o) : zero
    if (f === 0) { out.set(raw.subarray(from + 1, from + 1 + stride), o); continue }
    if (f === 2) { // the normal bake writes every row using the Up filter
      for (let i = 0; i < stride; i++) out[o + i] = raw[from + 1 + i] + prev[i]
      continue
    }
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[o + i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      out[o + i] = raw[from + 1 + i] + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : 0)
    }
  }
  return { width, height, depth, channels, raw: out }
}

/** An RGB or RGBA PNG as { width, height, data } (RGBA, 8 bits: a 16-bit PNG's samples are rounded to 8). */
export function readPng(bytes: Uint8Array): Picture {
  const { width, height, depth, channels, raw } = unfilterPng(bytes)
  if (depth === 8 && channels === 4) return { width, height, data: raw }
  const data = new Uint8Array(width * height * 4)
  for (let t = 0, o = 0; t < width * height; t++, o += 4) {
    for (let c = 0; c < 4; c++) {
      if (c >= channels) { data[o + c] = 255; continue }
      const s = t * channels + c
      data[o + c] = depth === 8 ? raw[s] : Math.round((raw[s * 2] << 8 | raw[s * 2 + 1]) / 257)
    }
  }
  return { width, height, data }
}

/** An RGB or RGBA PNG at full precision as { width, height, depth, data } (RGBA, Uint16Array 0..65535; an 8-bit PNG's samples times 257). */
export function readPng16(bytes: Uint8Array): DeepPicture {
  const { width, height, depth, channels, raw } = unfilterPng(bytes), data = new Uint16Array(width * height * 4)
  for (let t = 0, o = 0; t < width * height; t++, o += 4) {
    for (let c = 0; c < 4; c++) {
      if (c >= channels) { data[o + c] = 65535; continue }
      const s = t * channels + c
      data[o + c] = depth === 8 ? raw[s] * 257 : raw[s * 2] << 8 | raw[s * 2 + 1]
    }
  }
  return { width, height, depth, data }
}

/** RGBA as a PNG, each row filtered the way that leaves it smallest. */
export function writePng(width: number, height: number, data: Uint8Array, level = 9): Buffer<ArrayBuffer> {
  const stride = width * 4, raw = Buffer.alloc((stride + 1) * height), tries = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride))
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride), up = y ? data.subarray((y - 1) * stride, y * stride) : null, sums = [0, 0, 0, 0, 0]
    for (let i = 0; i < stride; i++) {
      const v = row[i], a = i >= 4 ? row[i - 4] : 0, b = up ? up[i] : 0, c = up && i >= 4 ? up[i - 4] : 0
      const each = [v, v - a, v - b, v - ((a + b) >> 1), v - paeth(a, b, c)]
      for (let f = 0; f < 5; f++) { const e = each[f] & 255; tries[f][i] = e; sums[f] += e < 128 ? e : 256 - e }
    }
    let best = 0
    for (let f = 1; f < 5; f++) if (sums[f] < sums[best]) best = f
    raw[y * (stride + 1)] = best
    raw.set(tries[best], y * (stride + 1) + 1)
  }
  const chunk = (name: string, body: Buffer) => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32BE(body.length, 0); out.write(name, 4, 'latin1'); body.copy(out, 8)
    out.writeUInt32BE(crc(out.subarray(4, 8 + body.length)), 8 + body.length)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level })), chunk('IEND', Buffer.alloc(0))])
}

// ── The five views of a sheet ──
/** A mask's part within a box, stretched to a square of `side`, for comparing outlines. */
const square = (p: SheetView, flip: boolean, side = 64) => {
  const out = new Uint8Array(side * side)
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const sx = Math.min(p.w - 1, Math.floor(((flip ? side - 1 - x : x) + 0.5) / side * p.w)), sy = Math.min(p.h - 1, Math.floor((y + 0.5) / side * p.h))
    out[y * side + x] = p.m[sy * p.w + sx]
  }
  return out
}
/** How alike two outlines are once both are stretched to one square (1: the same), less where one is wider for its height than the other. */
const same = (a: SheetView, b: SheetView, flip: boolean) => {
  const A = square(a, false), B = square(b, flip)
  let both = 0, either = 0
  for (let i = 0; i < A.length; i++) { both += A[i] & B[i]; either += A[i] | B[i] }
  const ra = a.w / a.h, rb = b.w / b.h
  return (both / Math.max(1, either)) * Math.min(ra / rb, rb / ra) ** 2
}

/**
 * The five views of a sheet with a see-through ground, named: { left, right, front, rear, top }, each its box on the
 * sheet and its mask there. Two pairs of views show one outline mirrored (the sides; front and rear): the view left
 * over is the one from above, and the pair met first in reading order is the sides (the bench's reader, sheet5.py `cut`).
 */
export function cutSheet(img: Sheet): Record<AtlasSlot, SheetView> {
  const { width: W, height: H, data } = img, fg = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) fg[i] = data[i * 4 + 3] >= 128 ? 1 : 0
  // Thin parts stay with their view: the parts are those of the sheet a little swollen.
  const r = Math.max(2, Math.round(0.004 * Math.max(W, H))), across = new Uint8Array(W * H), wide = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = 0; for (let k = Math.max(0, x - r); k <= Math.min(W - 1, x + r) && !v; k++) v = fg[y * W + k]; across[y * W + x] = v }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = 0; for (let k = Math.max(0, y - r); k <= Math.min(H - 1, y + r) && !v; k++) v = across[k * W + x]; wide[y * W + x] = v }
  const label = new Int32Array(W * H), stack = new Int32Array(W * H), found: (Box & { id: number; area: number; sx: number; sy: number })[] = []
  for (let start = 0; start < W * H; start++) {
    if (!wide[start] || label[start]) continue
    const id = found.length + 1, p = { x0: W, y0: H, x1: 0, y1: 0, area: 0, sx: 0, sy: 0 }
    let top = 0
    stack[top++] = start; label[start] = id
    while (top) {
      const i = stack[--top], x = i % W, y = (i - x) / W
      if (fg[i]) { p.area++; p.sx += x; p.sy += y; if (x < p.x0) p.x0 = x; if (x > p.x1) p.x1 = x; if (y < p.y0) p.y0 = y; if (y > p.y1) p.y1 = y }
      if (x > 0 && wide[i - 1] && !label[i - 1]) { label[i - 1] = id; stack[top++] = i - 1 }
      if (x < W - 1 && wide[i + 1] && !label[i + 1]) { label[i + 1] = id; stack[top++] = i + 1 }
      if (y > 0 && wide[i - W] && !label[i - W]) { label[i - W] = id; stack[top++] = i - W }
      if (y < H - 1 && wide[i + W] && !label[i + W]) { label[i + W] = id; stack[top++] = i + W }
    }
    found.push({ ...p, id })
  }
  const parts = found.filter((p) => p.area > 0.003 * W * H).sort((a, b) => b.area - a.area).slice(0, 5).map((p) => {
    const w = p.x1 - p.x0 + 1, h = p.y1 - p.y0 + 1, m = new Uint8Array(w * h)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (p.y0 + y) * W + p.x0 + x; m[y * w + x] = fg[i] && label[i] === p.id ? 1 : 0 }
    return { x0: p.x0, y0: p.y0, w, h, m, cx: p.sx / p.area, cy: p.sy / p.area }
  })
  if (parts.length < 5) throw new Error(`${parts.length} views found on the sheet, five wanted`)
  let best: { s: number; t: number; p: [number, number]; q: [number, number] } | null = null
  for (let t = 0; t < 5; t++) {
    const o = [0, 1, 2, 3, 4].filter((i) => i !== t)
    for (const [a, b, c, d] of [[o[0], o[1], o[2], o[3]], [o[0], o[2], o[1], o[3]], [o[0], o[3], o[1], o[2]]]) {
      const s = Math.max(same(parts[a], parts[b], true), same(parts[a], parts[b], false)) + Math.max(same(parts[c], parts[d], true), same(parts[c], parts[d], false))
        + (parts[t].cy > Math.max(...o.map((k) => parts[k].cy)) ? 0.15 : 0)                    // a nudge toward the layout asked for
      if (!best || s > best.s) best = { s, t, p: [a, b], q: [c, d] }
    }
  }
  const first = (pair: [number, number]) => [Math.round((parts[pair[0]].cy + parts[pair[1]].cy) / 2 / (0.12 * H)), (parts[pair[0]].cx + parts[pair[1]].cx) / 2]
  let { p, q } = best!   // (the first way tried is kept, so there is a best)
  const fp = first(p), fq = first(q)
  if (fq[0] < fp[0] || (fq[0] === fp[0] && fq[1] < fp[1])) [p, q] = [q, p]
  p.sort((a, b) => parts[a].cx - parts[b].cx); q.sort((a, b) => parts[a].cx - parts[b].cx)
  return { left: parts[p[0]], right: parts[p[1]], front: parts[q[0]], rear: parts[q[1]], top: parts[best!.t] }
}

// ── A view over the look ──
/** How each view is turned into the look's own space: its columns run with +x (the sides, the top) or +z (front and rear). */
const TURN: Record<AtlasSlot, readonly [flipX: boolean, flipY: boolean]> = { right: [false, false], left: [true, false], top: [true, true], front: [true, false], rear: [false, false] }
const OUTLINE: Record<AtlasSlot, 'side' | 'top' | 'end'> = { right: 'side', left: 'side', top: 'top', front: 'end', rear: 'end' }

/** The look's outlines: from the side (x across, y down from its top), from an end (z across, y down), from above (x across, z down). */
function outlines(kinds: ArrayLike<number>, [w, h, d]: Readonly<Vec3>): Record<'side' | 'end' | 'top', Outline> {
  // (Each gets its box in the second loop below.)
  const side = { W: w, H: h, m: new Uint8Array(w * h) } as Outline, end = { W: d, H: h, m: new Uint8Array(d * h) } as Outline, top = { W: w, H: d, m: new Uint8Array(w * d) } as Outline
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0, i = (y * d + z) * w; x < w; x++, i++) if (kinds[i]) { side.m[(h - 1 - y) * w + x] = 1; end.m[(h - 1 - y) * d + z] = 1; top.m[z * w + x] = 1 }
  for (const o of [side, end, top]) {
    o.x0 = o.W; o.y0 = o.H; o.x1 = 0; o.y1 = 0
    for (let y = 0; y < o.H; y++) for (let x = 0; x < o.W; x++) if (o.m[y * o.W + x]) { if (x < o.x0) o.x0 = x; if (x >= o.x1) o.x1 = x + 1; if (y < o.y0) o.y0 = y; if (y >= o.y1) o.y1 = y + 1 }
  }
  return { side, end, top }
}

/** Where a view's box lies over an outline, in cells, for a stretch and a shift: its feet kept on the ground. */
const boxOf = (o: Box, sx: number, sy: number, dx: number, dy: number) => {
  const bw = Math.round((o.x1 - o.x0) * sx), bh = Math.round((o.y1 - o.y0) * sy)
  return { bw, bh, x0: o.x0 + dx - Math.floor((bw - (o.x1 - o.x0)) / 2), y0: o.y1 - bh + dy }
}

/** The stretch and shift under which a view's mask agrees best with the look's outline (most in both over most in either). */
function fit(part: SheetView, [flipX, flipY]: readonly [boolean, boolean], o: Outline): Fit {
  let best = { iou: -1 } as Fit   // (the first way tried is better than this, and brings the rest)
  const at = (u: number, v: number) => part.m[Math.min(part.h - 1, Math.floor((flipY ? 1 - v : v) * part.h)) * part.w + Math.min(part.w - 1, Math.floor((flipX ? 1 - u : u) * part.w))]
  for (const sx of [0.97, 0.985, 1, 1.015, 1.03]) for (const sy of [0.97, 0.985, 1, 1.015, 1.03]) {
    const { bw, bh } = boxOf(o, sx, sy, 0, 0), m = new Uint8Array(bw * bh)
    let area = 0
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) area += m[y * bw + x] = at((x + 0.5) / bw, (y + 0.5) / bh)
    for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) {
      const b = boxOf(o, sx, sy, dx, dy)
      let both = 0, hull = 0
      for (let y = 0; y < o.H; y++) for (let x = 0; x < o.W; x++) {
        if (!o.m[y * o.W + x]) continue
        hull++
        const mx = x - b.x0, my = y - b.y0
        if (mx >= 0 && my >= 0 && mx < bw && my < bh && m[my * bw + mx]) both++
      }
      const iou = both / Math.max(1, hull + area - both)
      if (iou > best.iou) best = { iou, sx, sy, dx, dy }
    }
  }
  return best
}

/**
 * A view laid over its outline at T texels a cell: for each texel its colour, how much of the sheet's thing is there
 * (0..1) and what the material map says it is (NONE where the sheet has nothing).
 */
function place(sheet: Sheet, part: SheetView, mats: Sheet, matPart: SheetView, turn: readonly [boolean, boolean], o: Outline, how: Fit): PlacedView {
  const W = o.W * T, H = o.H * T, col = new Float32Array(W * H * 3), m = new Float32Array(W * H), cls = new Uint8Array(W * H).fill(NONE)
  const b = boxOf(o, how.sx, how.sy, how.dx, how.dy), [flipX, flipY] = turn
  for (let ty = 0; ty < H; ty++) for (let tx = 0; tx < W; tx++) {
    let u = ((tx + 0.5) / T - b.x0) / b.bw, v = ((ty + 0.5) / T - b.y0) / b.bh
    if (u < 0 || v < 0 || u >= 1 || v >= 1) continue
    if (flipX) u = 1 - u
    if (flipY) v = 1 - v
    // The sheet's own pixels, blended by how much of each is the thing (so that its ground bleeds into nothing).
    const fx = u * part.w - 0.5, fy = v * part.h - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0
    let r = 0, g = 0, bl = 0, sum = 0
    for (let k = 0; k < 4; k++) {
      const px = x0 + (k & 1), py = y0 + (k >> 1)
      if (px < 0 || py < 0 || px >= part.w || py >= part.h || !part.m[py * part.w + px]) continue
      const wt = (k & 1 ? ax : 1 - ax) * (k >> 1 ? ay : 1 - ay), i = ((part.y0 + py) * sheet.width + part.x0 + px) * 4
      r += sheet.data[i] * wt; g += sheet.data[i + 1] * wt; bl += sheet.data[i + 2] * wt; sum += wt
    }
    const t = ty * W + tx
    m[t] = sum
    if (sum < 1e-3) continue
    col[t * 3] = r / sum; col[t * 3 + 1] = g / sum; col[t * 3 + 2] = bl / sum
    // The map's view is cut on its own, and may be a few pixels another size: read at the same place across it.
    const mx = Math.min(matPart.w - 1, Math.floor(u * matPart.w)), my = Math.min(matPart.h - 1, Math.floor(v * matPart.h))
    if (!matPart.m[my * matPart.w + mx]) continue
    const i = ((matPart.y0 + my) * mats.width + matPart.x0 + mx) * 4
    let near = 0, least = Infinity
    for (let c = 0; c < CLASS.length; c++) { const e = (mats.data[i] - CLASS[c][0]) ** 2 + (mats.data[i + 1] - CLASS[c][1]) ** 2 + (mats.data[i + 2] - CLASS[c][2]) ** 2; if (e < least) { least = e; near = c } }
    cls[t] = near
  }
  return { W, H, col, m, cls }
}

/** The most (or least) of a field within `r` texels each way, over the texels of a mask only. */
function spread(field: Float32Array, mask: Uint8Array, W: number, H: number, r: number, most: boolean) {
  const none = most ? -Infinity : Infinity, pick = most ? Math.max : Math.min, a = new Float32Array(W * H), out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = none; for (let k = Math.max(0, x - r); k <= Math.min(W - 1, x + r); k++) if (mask[y * W + k]) v = pick(v, field[y * W + k]); a[y * W + x] = v }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = none; for (let k = Math.max(0, y - r); k <= Math.min(H - 1, y + r); k++) v = pick(v, a[k * W + x]); out[y * W + x] = v }
  return out
}

/** How far each texel of a mask lies inside it: its way to the nearest texel that is not of it (or to the view's edge), in texels. */
function depthIn(mask: Uint8Array, W: number, H: number) {
  const far = new Float32Array(W * H), at = (x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : far[y * W + x])
  for (let i = 0; i < W * H; i++) far[i] = mask[i] ? 1e6 : 0
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (far[y * W + x]) far[y * W + x] = Math.min(far[y * W + x], at(x - 1, y) + 1, at(x, y - 1) + 1, at(x - 1, y - 1) + 1.414, at(x + 1, y - 1) + 1.414)
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) if (far[y * W + x]) far[y * W + x] = Math.min(far[y * W + x], at(x + 1, y) + 1, at(x, y + 1) + 1, at(x + 1, y + 1) + 1.414, at(x - 1, y + 1) + 1.414)
  return far
}

interface MaskPart extends Box { texels: number[]; /** Their rows, added up. */ sy: number }
/** The parts of a mask that hang together (by sides and corners): for each its texels, its box and its middle. */
function partsOf(mask: Uint8Array, W: number, H: number): MaskPart[] {
  const seen = new Uint8Array(W * H), stack = new Int32Array(W * H), parts: MaskPart[] = []
  for (let start = 0; start < W * H; start++) {
    if (!mask[start] || seen[start]) continue
    const p: MaskPart = { texels: [], x0: W, y0: H, x1: 0, y1: 0, sy: 0 }
    let top = 0
    stack[top++] = start; seen[start] = 1
    while (top) {
      const i = stack[--top], x = i % W, y = (i - x) / W
      p.texels.push(i); p.sy += y
      if (x < p.x0) p.x0 = x; if (x > p.x1) p.x1 = x; if (y < p.y0) p.y0 = y; if (y > p.y1) p.y1 = y
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
        const px = x + a, py = y + b
        if (px < 0 || py < 0 || px >= W || py >= H) continue
        const j = py * W + px
        if (mask[j] && !seen[j]) { seen[j] = 1; stack[top++] = j }
      }
    }
    parts.push(p)
  }
  return parts
}

/**
 * A tail lamp drawn anew within its own outline on the sheet, as the Richter K3 wears them (the owner's ask,
 * #257): a smoked lens, and in it one band of red light that runs along its upper edge from the tailgate, round its
 * outer end and back along its lower edge, with a fainter loop within it where the lens is deep, at the car's
 * corner. `inner` says which end is the tailgate's (1: the high columns, -1: the low, 0: neither, a side's view of
 * it), where the band is left open. The page lights a lamp as bright as its picture is, so lit it is that band.
 */
function loopLamp(col: Float32Array, part: MaskPart, W: number, H: number, inner: number) {
  const LENS = [34, 10, 12], BAND = [215, 28, 26], CORE = [255, 96, 72], FAINT = [120, 16, 18]
  const mask = new Uint8Array(W * H)
  for (const t of part.texels) mask[t] = 1
  const deep = depthIn(mask, W, H), wide = part.x1 - part.x0 + 1
  // (The band as thick as the lamp is deep: a third of the way from its edge to its middle, as the car's bars are.)
  let most = 0
  for (const t of part.texels) most = Math.max(most, deep[t])
  for (const t of part.texels) {
    const x = t % W, along = inner > 0 ? (part.x1 - x) / wide : inner < 0 ? (x - part.x0) / wide : 1, d = deep[t] / most
    let c = LENS
    if (along > 0.14 && d >= 0.08 && d < 0.46) c = d >= 0.18 && d < 0.36 ? CORE : BAND
    else if (along > 0.55 && d >= 0.66 && d < 0.8) c = FAINT
    col[t * 3] = c[0]; col[t * 3 + 1] = c[1]; col[t * 3 + 2] = c[2]
  }
}

/** What `detailOf` takes. */
export interface DetailSource {
  kinds: ArrayLike<number>
  size: Readonly<Vec3>
  sheet: Sheet
  mats: Sheet
  paint: IsPaint
  feet?: readonly number[]
  badges?: boolean
  brand?: BrandId | null
  tail?: string | null
}
/** How many cells `rebase` changed, by why. */
export type RebaseCounts = Record<'paint' | 'unlamp' | 'unglass' | 'glass' | 'cut' | 'flush' | 'arch' | 'well', number>
/** What `detailOf` gives. */
export interface Detail {
  /** The atlas as a PNG, and its pixels. */
  png: Buffer<ArrayBuffer>
  rgba: Bytes
  kinds: Kinds
  /** By view: how well it agreed with the look's outline, 0 to 1. */
  fit: Record<string, number>
  counts: RebaseCounts
  /** The paint's own colour on the sheet, sRGB. */
  body: number[]
  /** The atlas's PNG again, for the cells as they have come to be. */
  pictureOf: (cells: ArrayLike<number>) => Buffer<ArrayBuffer>
}

/**
 * The detail atlas of a look and the look's cells made to agree with it.
 *   kinds, size   the finest outside look (x fastest, then z, then y), front toward +x
 *   sheet, mats   the five-view sheet and its material map (`readPng`)
 *   paint         which kinds are paint
 *   feet          where its wheels stand along x, in the look's cells
 *   badges        false to leave badges out (the map's badge class is then paint)
 *   brand         optional `'marconi' | 'richter'`: always erases the source sheet's original badge pixels to paint,
 *                 and when `badges !== false` stamps the fictional brand emblem onto `front`, `rear`, and `top`
 *   tail          'loop' to draw its tail lamps anew as a smoked lens with a looped light in it (`loopLamp`)
 * Gives { png, kinds, fit, counts }: the atlas (straight alpha, sRGB), the cells, how well each view agreed with the
 * look's outline, and what was changed.
 */
export function detailOf({ kinds, size, sheet, mats, paint, feet = [], badges = true, brand = null, tail = null }: DetailSource): Detail {
  const [w, h, d] = size
  if (w * T > SLOTS.right[2] || h * T > SLOTS.right[3] || d * T > SLOTS.front[2]) throw new Error(`a look of ${size.join(' x ')} cells does not fit the atlas`)
  const badgeImg = brand && badges ? loadBadge(brand) : null
  const views = cutSheet(sheet), matViews = cutSheet(mats), outline = outlines(kinds, size), placed: Partial<Record<AtlasSlot, PlacedView>> = {}, fits: Record<string, number> = {}
  for (const name of Object.keys(SLOTS) as AtlasSlot[]) {
    const o = outline[OUTLINE[name]], how = fit(views[name], TURN[name], o)
    fits[name] = +how.iou.toFixed(3)
    placed[name] = place(sheet, views[name], mats, matViews[name], TURN[name], o, how)
  }
  // The paint's own colour on the sheet: the middle of what the map calls paint.
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
  let painted = 0
  for (const v of Object.values(placed)) for (let t = 0; t < v.W * v.H; t++) if (v.cls[t] === PAINT && v.m[t] > 0.9) { painted++; for (let c = 0; c < 3; c++) hist[c][Math.round(v.col[t * 3 + c])]++ }
  const body = hist.map((hc) => { let n = 0; for (let v = 0; v < 256; v++) { n += hc[v]; if (n * 2 >= painted) return v } return 0 })
  const hued = Math.max(...body) - Math.min(...body) > 60, hue = body.indexOf(Math.max(...body))

  const atlas = new Uint8Array(DETAIL_SIZE[0] * DETAIL_SIZE[1] * 4), classes = {} as LookClasses   // (every view's is put in by the loop below)
  for (const [name, v] of Object.entries(placed) as [AtlasSlot, PlacedView][]) {
    const { W, H, col, m, cls } = v, n = W * H, lum = new Float32Array(n), isPaint = new Uint8Array(n)
    // Locate original hood/trunk/nose badge spots before erasing real-world badges.
    const badgeSpots: { cx: number; cy: number; sizePx: number; sizePy: number }[] = []
    if (badgeImg && (name === 'front' || name === 'rear' || name === 'top')) {
      const badgeMask = new Uint8Array(n)
      for (let t = 0; t < n; t++) if (m[t] > 0.5 && cls[t] === BADGE) badgeMask[t] = 1
      for (const p of partsOf(badgeMask, W, H)) {
        if (p.texels.length < 16) continue
        const px = (p.x0 + p.x1) * 0.5, py = (p.y0 + p.y1) * 0.5
        // Skip roof antennae (e.g. SUV shark-fin in rear top edge or rear of top view) and off-center trim.
        if (name === 'top') {
          if (Math.abs(py - H * 0.5) > H * 0.2 || px < W * 0.6) continue
        } else {
          if (Math.abs(px - W * 0.5) > W * 0.2 || py < H * 0.18 || py > H * 0.85) continue
        }
        const bw = p.x1 - p.x0 + 1, bh = p.y1 - p.y0 + 1
        const cx = px + 0.5
        const cy = name === 'top' ? py + 0.5 : H - 0.5 - py
        const span = Math.max(bw, bh)
        if (brand === 'marconi') {
          const sizePx = Math.max(18, Math.round(span * 1.25))
          badgeSpots.push({ cx, cy, sizePx, sizePy: sizePx })
        } else {
          const sizePx = Math.max(16, Math.round(span * 1.04))
          const sizePy = name === 'front' ? Math.max(12, Math.round(Math.max(bh, bw * 0.74) * 1.04)) : sizePx
          badgeSpots.push({ cx, cy, sizePx, sizePy })
        }
      }
    }
    for (let t = 0; t < n; t++) {
      if (m[t] <= 0.5) { cls[t] = NONE; continue }
      const r = col[t * 3], g = col[t * 3 + 1], b = col[t * 3 + 2]
      lum[t] = (r * 0.299 + g * 0.587 + b * 0.114) / 255
      if (cls[t] === BADGE && (!badges || brand)) cls[t] = PAINT
      // Trim of the paint's own colour is paint too (a mirror's cap, a handle): the engine's own, so that a repaint
      // takes it. On a car painted a hue it is told by the hue; on a grey one by how near the grey it is.
      if (cls[t] === TRIM) {
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
        if (hued ? (mx - mn) / Math.max(mx, 1) > 0.3 && [r, g, b].indexOf(mx) === hue : Math.max(Math.abs(r - body[0]), Math.abs(g - body[1]), Math.abs(b - body[2])) < 30) cls[t] = PAINT
      }
      isPaint[t] = cls[t] === PAINT ? 1 : 0
    }
    // A lamp low on the car (a reflector, a fog lamp in the bumper) is drawn as the sheet has it and does not light:
    // from here on it is trim. (Not from above, where only the lamps at its corners show.)
    if (name !== 'top') {
      const lampMask = new Uint8Array(n)
      let topRow = H, footRow = 0
      for (let t = 0; t < n; t++) { if (cls[t] === LAMP) lampMask[t] = 1; if (cls[t] !== NONE) { const y = Math.floor(t / W); if (y < topRow) topRow = y; if (y > footRow) footRow = y } }
      for (const part of partsOf(lampMask, W, H)) if (part.sy / part.texels.length > topRow + (footRow - topRow) * LAMPS_ABOVE) for (const t of part.texels) cls[t] = TRIM
    }
    // Its tail lamps drawn anew, where asked: every lamp the rear's view has, and those at the rear end of a side's
    // or the top's (their columns run from the rear).
    if (tail === 'loop' && name !== 'front') {
      const lampMask = new Uint8Array(n)
      for (let t = 0; t < n; t++) if (cls[t] === LAMP) lampMask[t] = 1
      for (const part of partsOf(lampMask, W, H)) {
        const middle = (part.x0 + part.x1) / 2
        if (name === 'rear') loopLamp(col, part, W, H, middle < W / 2 ? 1 : -1)
        else if (middle < W * 0.3) loopLamp(col, part, W, H, 0)
      }
    }
    // Wheels are the engine's own: where the sheet has one, the dark of the arch behind it is drawn and not the wheel
    // (a cell standing in the sheet's arch is then arch, and the arch's edge is the sheet's). A side's wheel is the
    // map's rubber and metal round where a foot stands, from the ground to the top of the tyre in the lower half;
    // and above the hub the arch is drawn a cell wider than the sheet has it, whatever is there, so that the stepped
    // edge of the cells' own arch is lost in it.
    const wheel = new Uint8Array(n), round = (c: number) => c === RUBBER || c === METAL, wells: WheelWell[] = []
    if (OUTLINE[name] === 'side') for (const foot of feet) {
      const cx = Math.round(foot * T)
      if (cx < 0 || cx >= W) continue
      let ground = H - 1, top = H - 1
      while (ground > 0 && !round(cls[ground * W + cx])) ground--
      for (let y = ground; y > H * 0.45; y--) if (round(cls[y * W + cx])) top = y
      const radius = (ground - top + 1) / 2, cy = ground - radius, reach = radius + T
      let hubX = 0, hubY = 0, rim = 0
      for (let y = Math.max(0, Math.floor(cy - reach)); y < H; y++) for (let x = Math.max(0, Math.floor(cx - reach)); x <= Math.min(W - 1, Math.ceil(cx + reach)); x++) if ((x - cx) ** 2 + (y - cy) ** 2 < reach * reach && (y < cy ? cls[y * W + x] !== NONE : round(cls[y * W + x]))) {
        wheel[y * W + x] = 1
        if (cls[y * W + x] === METAL) { hubX += x; hubY += y; rim++ }
      }
      // The wheel itself within its arch: round the middle of its rim, as far as the ground (in cells, up from the foot).
      if (rim > 20) wells.push({ x: (hubX / rim + 0.5) / T, y: (H - hubY / rim - 0.5) / T, r: (ground + 0.5 - hubY / rim) / T })
    }
    // Seams: paint darker than all the paint within a few texels of it either side, a thin dark line and not a shade.
    // Not at the view's own edge, where the sheet's outline is dark against its ground.
    const shut = spread(spread(lum, isPaint, W, H, 3, true), isPaint, W, H, 3, false), all = new Uint8Array(n).fill(1), within = spread(m, all, W, H, 4, false)
    const seam = new Float32Array(n), seamMask = new Uint8Array(n)
    for (let t = 0; t < n; t++) if (isPaint[t] && !wheel[t] && within[t] > 0.5) { seam[t] = Math.max(0, Math.min(0.85, ((shut[t] - lum[t]) / Math.max(shut[t], 0.08) - 0.1) * 4)); if (seam[t] > 0.1) seamMask[t] = 1 }
    // (A seam is a long thin line. The dark edge of a mirrored cloud, the shade under a crease, a blot: not drawn.)
    for (const part of partsOf(seamMask, W, H)) {
      const long = Math.max(part.x1 - part.x0, part.y1 - part.y0) + 1
      let fat = 0
      for (const t of part.texels) {
        const x = t % W, y = (t - x) / W
        if (x >= 2 && x + 2 < W && y >= 2 && y + 2 < H && seamMask[t - 2] && seamMask[t + 2] && seamMask[t - 2 * W] && seamMask[t + 2 * W]) fat++
      }
      if (long < SEAM_LONG || part.texels.length > long * SEAM_WIDE || fat > part.texels.length * 0.12) for (const t of part.texels) seamMask[t] = 0
    }
    // (What is left of a seam's faint edge goes with it: only texels beside a kept one are drawn.)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x
      if (!seam[t] || seamMask[t]) continue
      let beside = false
      for (let b = -1; b <= 1 && !beside; b++) for (let a = -1; a <= 1 && !beside; a++) { const px = x + a, py = y + b; beside = px >= 0 && py >= 0 && px < W && py < H && seamMask[py * W + px] === 1 }
      if (!beside) seam[t] = 0
    }
    // The black band round each pane, from how deep in the sheet's glass a texel lies.
    const glassMask = new Uint8Array(n)
    for (let t = 0; t < n; t++) glassMask[t] = cls[t] === GLASS && !wheel[t] ? 1 : 0
    const deep = depthIn(glassMask, W, H)
    // A thing's edge on the sheet is a texel of it and the paint beside it mixed. Drawn as it is, on a car painted
    // another colour it was a rim of the first colour round every lamp, badge and handle. So such a texel is taken
    // apart: it is the thing's own colour (that of the texels of it within, beside this one), as much of it as is
    // not the sheet's paint.
    const fringe = new Uint8Array(n), thing = (t: number) => cls[t] !== NONE && cls[t] !== PAINT && cls[t] !== GLASS && !wheel[t]
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x
      if (!thing(t)) continue
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const px = x + a, py = y + b; if (px >= 0 && py >= 0 && px < W && py < H && isPaint[py * W + px]) fringe[t] = 1 }
    }
    const [sx, sy] = SLOTS[name]
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const t = y * W + x
      let r = 0, g = 0, b = 0, a = 0
      if (cls[t] === NONE) a = 0
      else if (wheel[t]) { a = 1; [r, g, b] = ARCH }
      else if (isPaint[t]) { a = seam[t]; [r, g, b] = SEAM }
      else if (cls[t] === GLASS) {
        const band = Math.max(0, Math.min(1, (BAND + BAND_EDGE - deep[t]) / (2 * BAND_EDGE)))
        a = 1; r = CLEAR[0] + (PANE[0] - CLEAR[0]) * band; g = CLEAR[1] + (PANE[1] - CLEAR[1]) * band; b = CLEAR[2] + (PANE[2] - CLEAR[2]) * band
      } else if (OUTLINE[name] === 'end' && cls[t] === RUBBER) a = 0     // (a tyre seen end on: the engine's own, as from the side)
      else {
        a = Math.min(1, m[t]); r = col[t * 3]; g = col[t * 3 + 1]; b = col[t * 3 + 2]
        if (fringe[t]) {
          let wr = 0, wg = 0, wb = 0, count = 0
          for (let q = -1; q <= 1; q++) for (let p = -1; p <= 1; p++) { const px = x + p, py = y + q; if (px < 0 || py < 0 || px >= W || py >= H) continue; const j = py * W + px; if (thing(j) && !fringe[j]) { wr += col[j * 3]; wg += col[j * 3 + 1]; wb += col[j * 3 + 2]; count++ } }
          if (count) {
            wr /= count; wg /= count; wb /= count
            const dr = body[0] - wr, dg = body[1] - wg, db = body[2] - wb, span = dr * dr + dg * dg + db * db
            const paintShare = span > 400 ? Math.max(0, Math.min(1, ((r - wr) * dr + (g - wg) * dg + (b - wb) * db) / span)) : 0
            a *= 1 - paintShare; r = wr; g = wg; b = wb
          }
        }
      }
      if (a <= 0) continue
      // Rows run with +y in the atlas (with +z for the view from above), as the page reads them.
      const o = ((sy + (name === 'top' ? y : H - 1 - y)) * DETAIL_SIZE[0] + sx + x) * 4
      atlas[o] = Math.round(r); atlas[o + 1] = Math.round(g); atlas[o + 2] = Math.round(b); atlas[o + 3] = Math.round(a * 255)
    }
    if (badgeImg && badgeSpots.length) {
      for (const spot of badgeSpots) stampAtlasBadge(atlas, DETAIL_SIZE[0], name, W, H, badgeImg, spot.cx, spot.cy, spot.sizePx, spot.sizePy)
    }
    // What each texel is, rows as the atlas has them, for the cells below.
    const kept = new Uint8Array(n)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) kept[(name === 'top' ? y : H - 1 - y) * W + x] = wheel[y * W + x] ? WHEEL : cls[y * W + x]
    classes[name] = { W, H, cls: kept, wells }
    // Its lamps and panes, a texel to a cell: how much of the cell the map calls a lamp, and how much glass.
    for (let cy = 0; cy < H / T; cy++) for (let cx = 0; cx < W / T; cx++) {
      let lamp = 0, pane = 0
      for (let b = 0; b < T; b++) for (let a = 0; a < T; a++) { const k = kept[(cy * T + b) * W + cx * T + a]; if (k === LAMP) lamp++; else if (k === GLASS) pane++ }
      const o = ((LAMPS[1] + sy / T + cy) * DETAIL_SIZE[0] + LAMPS[0] + sx / T + cx) * 4
      atlas[o] = Math.round((lamp / (T * T)) * 255); atlas[o + 1] = Math.round((pane / (T * T)) * 255); atlas[o + 3] = 255
    }
  }
  const based = rebase(kinds, size, classes, paint)
  // How far in each view's first cell lies (`depths`), for the cells as they are here; and again for the cells as
  // they come to be (`pictureOf`: a look is worked on after its picture is laid, its mirrors made, its skin hollowed).
  const pictureOf = (cells: ArrayLike<number>) => { depths(atlas, cells, size); return writePng(DETAIL_SIZE[0], DETAIL_SIZE[1], atlas) }
  return { png: pictureOf(based.kinds), rgba: atlas, kinds: based.kinds, fit: fits, counts: based.counts, body, pictureOf }
}

/**
 * How far into the look each view first meets a cell, written beside its lamps and panes (blue; in cells, 255 where
 * it meets none). A view is one picture of the whole car from one side, and laid on by where a face is across it, it
 * went through the car: the mirror's picture lay on the door behind the mirror too, the roof's on a sill. The page
 * lays a view only on what that view sees: a face no deeper in than this, give or take the cells its corners may be
 * moved (page/pieces.ts `detailView`).
 */
function depths(atlas: Uint8Array, kinds: ArrayLike<number>, [w, h, d]: Readonly<Vec3>) {
  const first = (n: number, cell: (t: number) => number) => { for (let t = 0; t < n; t++) if (kinds[cell(t)]) return t; return 255 }
  const VIEW: Record<AtlasSlot, [U: number, V: number, depth: (u: number, v: number) => number]> = {
    right: [w, h, (u: number, v: number) => first(d, (t: number) => (v * d + d - 1 - t) * w + u)],
    left: [w, h, (u: number, v: number) => first(d, (t: number) => (v * d + t) * w + u)],
    top: [w, d, (u: number, v: number) => first(h, (t: number) => ((h - 1 - t) * d + v) * w + u)],
    front: [d, h, (u: number, v: number) => first(w, (t: number) => (v * d + u) * w + w - 1 - t)],
    rear: [d, h, (u: number, v: number) => first(w, (t: number) => (v * d + u) * w + t)],
  }
  for (const [name, [U, V, depth]] of Object.entries(VIEW) as [AtlasSlot, (typeof VIEW)[AtlasSlot]][]) {
    const [sx, sy] = SLOTS[name]
    for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) atlas[((LAMPS[1] + sy / T + v) * DETAIL_SIZE[0] + LAMPS[0] + sx / T + u) * 4 + 2] = Math.min(255, depth(u, v))
  }
}

/**
 * The look's cells made to agree with the picture laid over them. Each outside cell is asked what the picture shows
 * on it, in the views it faces (as page/pieces.ts weighs them, by the slope of the shape round the cell), the two
 * sides of the car answering as one so that it stays the same either side:
 *   - a cell that is not glass or lamp, with any paint in the picture, is paint (a seam, a badge, a lamp's rim as
 *     the cells had them: the picture draws its own, finer, and what shows of the cell is only where the picture
 *     has paint);
 *   - a lamp is a lamp only where the picture has all but a tenth of it lamp: the picture says where a lamp is and
 *     how it shines, finer than cells can, and a lamp cell under the picture's paint would show at the lamp's edge.
 *     (Those within the lens stay, for whatever looks for a car's lamps in its cells, and for the car drawn before
 *     its picture has come.)
 *   - glass is glass only where the picture has it wholly glass: round a pane's edge the cells are paint or trim,
 *     and the picture draws the pane's own edge across them, where cells would step, and a black band within it, as
 *     a car's glass has, over where the glass begins. A cell that is not glass and stands wholly in the picture's
 *     glass is glass, and one that stands before the car's own glass is taken away. A pane set back from its
 *     frame is brought out flush with it.
 *   - a cell within a wheel's arch as the side's picture has it is the arch's dark lining, and round the wheel
 *     itself the arch is cut back to a well.
 */
export function rebase(kinds: ArrayLike<number>, [w, h, d]: Readonly<Vec3>, classes: LookClasses, paint: IsPaint): { kinds: Kinds; counts: RebaseCounts } {
  const MAT_GLASS = 11, MAT_LAMP = 15, W = w + 2, D = d + 2, Hh = h + 2, sy = W * D, N = W * D * Hh, mat = (k: number) => k & 15
  const counts = { paint: 0, unlamp: 0, unglass: 0, glass: 0, cut: 0, flush: 0, arch: 0, well: 0 }, LINING = 14 | (14 << 8)
  /** Whether a place is the outside air of these cells (or beyond them), filled from round them. */
  const airOf = (cells: ArrayLike<number>) => {
    const solid = new Uint8Array(N), air = new Uint8Array(N), queue = new Int32Array(N)
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if (cells[(y * d + z) * w + x]) solid[((y + 1) * D + z + 1) * W + x + 1] = 1
    let head = 0, tail = 0
    queue[tail++] = 0; air[0] = 1
    while (head < tail) {
      const i = queue[head++], x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / sy)
      for (const [ok, j] of [[x > 0, i - 1], [x < W - 1, i + 1], [z > 0, i - W], [z < D - 1, i + W], [y > 0, i - sy], [y < Hh - 1, i + sy]] satisfies [boolean, number][]) if (ok && !solid[j] && !air[j]) { air[j] = 1; queue[tail++] = j }
    }
    return (x: number, y: number, z: number) => x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d || air[((y + 1) * D + z + 1) * W + x + 1] === 1
  }
  let outside = airOf(kinds)
  const out = Uint16Array.from(kinds)
  // The bench stood a door's skin up before the lower half of its window, a fin a cell or two thick (of glass, once
  // sf/sculpt-cars.ts has seen it is no door) with the pane set back behind it across a gap. Where the picture's
  // side has glass, what stands so before the car's own glass is taken away, and the pane is seen to its foot.
  // (Asked of the cells themselves and the side's picture: a fin has air both sides, and no slope.)
  const sideHas = (x: number, y: number, z: number, glass: boolean) => {
    const c = classes[z >= d / 2 ? 'right' : 'left']
    let n = 0
    for (let q = 0; q < T * T; q++) { const k = c.cls[(y * T + (q >> 2)) * c.W + x * T + (q & 3)]; if (glass ? k === GLASS : k !== PAINT && k !== NONE) n++ }
    return n >= T * T / 2
  }
  // (Before a pillar too, which the picture has dark between two panes: where it has glass within a pillar's width.)
  const sideGlass = (x: number, y: number, z: number) => {
    if (sideHas(x, y, z, true)) return 1
    if (!sideHas(x, y, z, false)) return 0
    for (let a = 1; a <= 10; a++) if ((x - a >= 0 && sideHas(x - a, y, z, true)) || (x + a < w && sideHas(x + a, y, z, true))) return 2
    return 0
  }
  // (Again while any is cut: a pocket shut in behind a fin is the outside air's once the fin beside it is gone.)
  for (let cut = 1; cut > 0;) {
    cut = 0
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = (y * d + z) * w + x, k = kinds[i], window = k ? sideGlass(x, y, z) : 0
      if (!window) continue
      const inward = z >= d / 2 ? -1 : 1
      let t = 1, gap = 0
      while (t <= 2 && kinds[i + inward * t * w]) t++
      // (The gap is the outside air's, open above: the cabin's own air behind a true pane is not one.)
      while (gap < 6 && z + inward * (t + gap) >= 0 && z + inward * (t + gap) < d && !kinds[i + inward * (t + gap) * w] && outside(x, y, z + inward * (t + gap))) gap++
      // (And the pane beyond the gap may wear a cell or two of its own trim.)
      let far = t + gap
      while (far < t + gap + 2 && z + inward * far >= 0 && z + inward * far < d && kinds[i + inward * far * w] && mat(kinds[i + inward * far * w]) !== MAT_GLASS) far++
      const end = z + inward * far
      if (gap >= 1 && end >= 0 && end < d && (window === 2 ? kinds[i + inward * (t + gap) * w] !== 0 : mat(kinds[i + inward * far * w]) === MAT_GLASS)) { out[i] = 0; counts.cut++; cut++ }
    }
    kinds = Uint16Array.from(out)
    outside = airOf(kinds)
  }
  // A pane is set back from its frame by a cell or three, as the bench cut it (and where a fin stood, by more). The
  // wall round it, between the frame's face and the pane's, is a stair wherever the frame runs aslant: teeth round
  // every window. A car's glass lies flush with its frame, so each pane is brought out to it: seen from each side and
  // each end, a skin is stretched across each of the picture's panes from the faces of what stands round it (as a
  // soap film lies across a ring), and where the car's own glass lies behind that skin, glass is laid up to it.
  // (Not counting its wing mirrors, which stand before a window's corner and are no part of its frame.)
  const proud = new Set<number>()
  standingOut(kinds, [w, h, d]).forEach((cells, side) => { for (const [x, y, t] of cells) proud.add((y * d + (side === 0 ? t : d - 1 - t)) * w + x) })
  const SEEN = {
    left: { U: w, V: h, far: d >> 1, cell: (u: number, v: number, t: number) => (v * d + t) * w + u },
    right: { U: w, V: h, far: d >> 1, cell: (u: number, v: number, t: number) => (v * d + d - 1 - t) * w + u },
    front: { U: d, V: h, far: w >> 1, cell: (u: number, v: number, t: number) => (v * d + u) * w + w - 1 - t },
    rear: { U: d, V: h, far: w >> 1, cell: (u: number, v: number, t: number) => (v * d + u) * w + t },
  }
  // (A pane is one both sides' pictures have, and both halves of an end's, so that the car stays the same either side.)
  const glassIn = (c: ViewClasses, u: number, v: number) => { let n = 0; for (let q = 0; q < T * T; q++) if (c.cls[(v * T + (q >> 2)) * c.W + u * T + (q & 3)] === GLASS) n++; return n === T * T }
  for (const [name, { U, V, far, cell }] of Object.entries(SEEN) as [keyof typeof SEEN, (typeof SEEN)[keyof typeof SEEN]][]) {
    const c = classes[name], twin = name === 'left' ? classes.right : name === 'right' ? classes.left : null, first = new Int16Array(U * V).fill(-1), pane = new Uint8Array(U * V)
    let skin = new Float32Array(U * V), next = new Float32Array(U * V), panes = 0
    for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) {
      let t = 0
      while (t < far && (!kinds[cell(u, v, t)] || proud.has(cell(u, v, t)))) t++
      if (t === far) continue
      first[v * U + u] = t; skin[v * U + u] = t
      if (glassIn(c, u, v) && (twin ? glassIn(twin, u, v) : glassIn(c, U - 1 - u, v)) && mat(kinds[cell(u, v, t)]) === MAT_GLASS) { pane[v * U + u] = 1; panes++ }
    }
    if (!panes) continue
    for (let turn = 0; turn < 600; turn++) {
      next.set(skin)
      for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) {
        const i = v * U + u
        if (!pane[i]) continue
        let sum = 0, n = 0
        if (u > 0 && first[i - 1] >= 0) { sum += skin[i - 1]; n++ }
        if (u < U - 1 && first[i + 1] >= 0) { sum += skin[i + 1]; n++ }
        if (v > 0 && first[i - U] >= 0) { sum += skin[i - U]; n++ }
        if (v < V - 1 && first[i + U] >= 0) { sum += skin[i + U]; n++ }
        if (n) next[i] = sum / n
      }
      const was = skin; skin = next; next = was
    }
    for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) {
      const i = v * U + u
      if (!pane[i]) continue
      const glass = kinds[cell(u, v, first[i])]
      for (let t = Math.max(Math.round(skin[i]), first[i] - 6); t < first[i]; t++) if (!out[cell(u, v, t)]) { out[cell(u, v, t)] = glass; counts.flush++ }
    }
  }
  kinds = Uint16Array.from(out)
  outside = airOf(kinds)
  // What the picture shows on a cell: its shares of paint, glass, lamp, anything else, how much of it has a picture
  // at all, and how much of it is glass in the view it looks along most.
  const shares = new Map<number, Floats>(), R = 3
  const view = (name: AtlasSlot, u: number, v: number, wt: number, into: Float32Array) => {
    const c = classes[name]
    let glass = 0
    for (let b = 0; b < T; b++) for (let a = 0; a < T; a++) {
      const k = c.cls[(v * T + b) * c.W + u * T + a]
      if (k === NONE) continue
      into[4] += wt / 16
      into[k === PAINT ? 0 : k === GLASS ? 1 : k === LAMP ? 2 : 3] += wt / 16
      if (k === GLASS) glass++
    }
    if (wt > into[6]) { into[6] = wt; into[5] = glass / 16 }
  }
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = (y * d + z) * w + x
    if (!kinds[i] || !(outside(x - 1, y, z) || outside(x + 1, y, z) || outside(x, y - 1, z) || outside(x, y + 1, z) || outside(x, y, z - 1) || outside(x, y, z + 1))) continue
    // Which way the shape looks here: toward the outside air round the cell.
    let nx = 0, ny = 0, nz = 0
    for (let b = -R; b <= R; b++) for (let c = -R; c <= R; c++) for (let a = -R; a <= R; a++) if (outside(x + a, y + b, z + c)) { nx += a; ny += b; nz += c }
    const l = Math.hypot(nx, ny, nz)
    if (l < 1e-6) continue
    nx /= l; ny /= l; nz /= l
    const wt = [Math.abs(nz) ** 6, Math.max(ny, 0) ** 6, Math.max(nx, 0) ** 6, Math.max(-nx, 0) ** 6], sum = wt[0] + wt[1] + wt[2] + wt[3]
    if (sum < 1e-4) continue
    const s = new Float32Array(7)
    if (wt[0] / sum > 0.02) view(nz > 0 ? 'right' : 'left', x, y, wt[0] / sum, s)
    if (wt[1] / sum > 0.02) view('top', x, z, wt[1] / sum, s)
    if (wt[2] / sum > 0.02) view('front', z, y, wt[2] / sum, s)
    if (wt[3] / sum > 0.02) view('rear', z, y, wt[3] / sum, s)
    shares.set(i, s)
  }
  // The kinds it is made of: its paint and its dark trim.
  const count = (ok: IsPaint) => { const n = new Map<number, number>(); for (const i of shares.keys()) { const k = kinds[i]; if (ok(k)) n.set(k, (n.get(k) ?? 0) + 1) } return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] }
  const paintKind = count((k) => paint(k))
  const trimKind = count((k: number) => !paint(k) && mat(k) !== MAT_GLASS && mat(k) !== MAT_LAMP && ((k >> 8) & 255) >= 12 && ((k >> 8) & 255) <= 15) ?? (9 | (14 << 8))
  // (`i` is always one of the cells in `shares`.)
  const both = (i: number) => { const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d)), own = shares.get(i)!, other = shares.get((y * d + (d - 1 - z)) * w + x); return other ? own.map((v, k) => (v + other[k]) / 2) : own }
  // A cell that is not glass and stands wholly in the picture's glass (a slab within a window) is glass, as dark as
  // the glass nearest it.
  for (const i of shares.keys()) {
    if (!kinds[i] || mat(kinds[i]) === MAT_GLASS) continue
    const s = both(i)
    if (s[4] < 0.5 || s[1] < 0.98 * s[4]) continue
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    let glass = 0
    for (let r = 1; r <= 4 && !glass; r++) for (let b = -r; b <= r && !glass; b++) for (let c = -r; c <= r && !glass; c++) for (let a = -r; a <= r && !glass; a++) {
      const px = x + a, py = y + b, pz = z + c
      if (px >= 0 && py >= 0 && pz >= 0 && px < w && py < h && pz < d && mat(kinds[(py * d + pz) * w + px]) === MAT_GLASS) glass = kinds[(py * d + pz) * w + px]
    }
    if (glass) { out[i] = glass; counts.glass++ }
  }
  kinds = Uint16Array.from(out)
  for (const [i] of shares) {
    const s = both(i)
    if (s[4] < 0.5 || paintKind === undefined || !kinds[i]) continue
    // What shows of a cell under the picture is only where the picture has paint (all else it draws over): so a
    // cell with any paint in the picture is paint, and one with none is trim.
    const k = kinds[i], shown = s[0] > 0.02 * s[4] ? paintKind : trimKind
    // (Glass at a pane's edge: glass the picture does not have wholly as glass, in the view the cell looks along
    // most: a window's top under the roof's rail is the side's to say, not the roof's. The picture's black band
    // round the pane covers where glass and what is not glass then meet, a cell or so within it.)
    if (mat(k) === MAT_GLASS) { if (s[5] < 0.99) { out[i] = shown; counts.unglass++ } }
    else if (mat(k) === MAT_LAMP) { if (s[2] < 0.9 * s[4]) { out[i] = shown; counts.unlamp++ } }
    else if (k !== paintKind && s[0] > 0.02 * s[4]) { out[i] = paintKind; counts.paint++ }
  }
  // Wholly within a wheel's arch as the side's picture has it, a cell is the arch's dark lining whichever way it
  // looks: the picture is laid on what looks sideways, and what looks down into the arch would be teeth of paint.
  // (A cell the arch's edge crosses stays paint: the picture draws the edge across it.)
  // (Asked of both sides' pictures together, so that the car stays the same either side.)
  const wheels = (x: number, y: number) => { let n = 0; for (const c of [classes.left, classes.right]) for (let q = 0; q < T * T; q++) if (c.cls[(y * T + (q >> 2)) * c.W + x * T + (q & 3)] === WHEEL) n++; return n }
  for (const i of shares.keys()) {
    const k = out[i], x = i % w, y = Math.floor(i / (w * d))
    if (!k || mat(k) === MAT_GLASS || mat(k) === MAT_LAMP || k === LINING) continue
    if (wheels(x, y) === 2 * T * T) { out[i] = LINING; counts.arch++ }
  }
  // And the arch is a well, not a wall: what stands in the picture's arch round the wheel itself is taken away as
  // deep as a wheel is wide, so that the wheel the page draws stands in a hollow with the arch's edge before it, and
  // not flush in a black disc. What is laid bare is the well's lining. (The wheel's own cells stay: the page finds
  // its wheels by them, and cuts them out itself, page/wheels.ts.)
  const DEEP = 13, cut = new Set<number>()
  for (const well of classes.right.wells ?? []) {
    const wx = Math.floor(well.x), wy = Math.floor(well.y)
    let face = 0
    while (face < d / 2 && !out[(wy * d + face) * w + wx]) face++
    const R = Math.ceil(well.r * 1.6)
    for (let y = 0; y <= Math.min(h - 1, wy + R); y++) for (let x = Math.max(0, wx - R); x <= Math.min(w - 1, wx + R); x++) {
      if ((x + 0.5 - well.x) ** 2 + (y + 0.5 - well.y) ** 2 <= (well.r + 1) ** 2 || wheels(x, y) < 2 * T * T) continue
      for (let t = 0; t < face + DEEP && t < d / 2; t++) for (const z of [t, d - 1 - t]) { const i = (y * d + z) * w + x; if (out[i]) cut.add(i) }
    }
  }
  for (const i of cut) out[i] = 0
  for (const i of cut) {
    const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
      const px = x + a, py = y + b, pz = z + c
      if (px < 0 || py < 0 || pz < 0 || px >= w || py >= h || pz >= d) continue
      const j = (py * d + pz) * w + px
      if (out[j] && !shares.has(j) && mat(out[j]) !== MAT_GLASS && mat(out[j]) !== MAT_LAMP) out[j] = LINING
      // (Where the well meets the hollow of the car, a wall of lining: the car's inside stays shut.)
      else if (!out[j] && !cut.has(j) && Math.abs(a) + Math.abs(b) + Math.abs(c) === 1 && !outside(px, py, pz)) out[j] = LINING
    }
  }
  counts.well = cut.size
  return { kinds: out, counts }
}

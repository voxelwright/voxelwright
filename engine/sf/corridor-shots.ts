#!/usr/bin/env node
// The six race corridors of San Francisco, photographed before and after a change, on one sheet: `before | after`
// for each view, with what the render buffers say changed beside it, so that a pull request is signed off in ten
// seconds by looking at one picture. The cameras are sf/corridor-views.json.
//
//   node engine/sf/corridor-shots.ts --validate
//       Checks the six cameras (shape, ranges, inside San Francisco, each near its map anchor). No browser.
//   node engine/sf/corridor-shots.ts --capture --out DIR [--dist DIR] [--view ID ...] [--preset FILE] [--settle-ms 2500]
//       Drives engine/studio/mcp.mjs (the voxelwright-game MCP server): spawns a headless SF session, flies to each
//       camera, sets its hour and weather, waits for the world to settle, and keeps DIR/<id>.png (the canvas),
//       DIR/<id>.json (the camera, the scene, the pose the engine reports, and where the full render-buffer capture
//       was written) and DIR/manifest.json. --preset applies a Race Tuner preset (page/race-tuner.ts, as exported by
//       its drawer) before the first view, so an agent can check a human's tuning across all six corridors.
//   node engine/sf/corridor-shots.ts --compare --before DIR --after DIR [--sheet FILE] [--fail-on-change]
//       Stitches DIR/contact-sheet.png and writes report.json: per view the bufferCapture deltas (game_debug
//       bufferDiff's rmse and p99 for geometry, lighting and temporal flicker, with its default limits) and the
//       8-bit pixel RMSE of the two pictures. --fail-on-change exits 2 when any view is classified as changed.
//   node engine/sf/corridor-shots.ts --capture --out DIR --before BEFORE_DIR
//       Both: capture DIR, then compare it with BEFORE_DIR.
//   node engine/sf/corridor-shots.ts --selftest
//       The PNG codec, the sheet and the diff on synthetic frames. No browser, no GPU.
//
// The usual loop: capture on main into one folder, capture the branch into another, compare, open the sheet.
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { diffBufferCaptures, type BufferCapture, type Signal } from '../studio/buffer-qa.ts'
import type { BufferMetric } from '../page/buffer-qa.ts'
import { latLonToWorldM } from './places.ts'

const here = dirname(fileURLToPath(import.meta.url))
const VIEWS_PATH = join(here, 'corridor-views.json')
export const VIEW_SCHEMA = 'voxelwright.corridor-views/1'
export const VIEW_COUNT = 6
const WEATHERS = ['clear', 'overcast', 'fog', 'rain']

// ── The cameras ──

type Range = [min: number, max: number]
interface Weather { hour: number; weather: string; /** 0 to 1. */ fog: number; rain: number }
/** One camera of corridor-views.json, whose `about` says what its numbers are. */
export interface CorridorView {
  id: string
  title: string
  camera: [x: number, y: number, z: number, yaw: number, pitch: number, fov: number]
  groundM: number
  eyeM: number
  scene: Weather
  anchor: { name: string; lat: number; lon: number; radiusM: number }
}
/** corridor-views.json, or the file that `--views` names. `validateViews` checks it before anything is done with it. */
export interface CorridorViews { schema: string; bounds: { lat: Range; lon: Range; y: Range }; size: [width: number, height: number]; views: CorridorView[] }
/** A camera that is well formed, and how far it is from where a map has it. */
export interface ViewRow { id: string; camera: CorridorView['camera']; awayM: number | null; radiusM: number | null }

export function loadViews(path = VIEWS_PATH): CorridorViews {
  return JSON.parse(readFileSync(path, 'utf8'))
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const metres = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[1] - b[1])

/** World-metre box (x, z) of the document's lat/lon bounds, in the frame the cameras are in. */
export function worldBounds(bounds: Pick<CorridorViews['bounds'], 'lat' | 'lon'>): { x: Range; z: Range } {
  const corners = [bounds.lat[0], bounds.lat[1]].flatMap((lat) => [bounds.lon[0], bounds.lon[1]].map((lon) => latLonToWorldM(lat, lon)))
  return { x: [Math.min(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[0]))], z: [Math.min(...corners.map((c) => c[1])), Math.max(...corners.map((c) => c[1]))] }
}

/** Every problem with the views document, and a row per view for printing. Nothing is thrown: a bad file is a list. */
export function validateViews(doc: CorridorViews | null | undefined): { problems: string[]; rows: ViewRow[] } {
  const problems: string[] = []
  const rows: ViewRow[] = []
  const bad = (id: string, what: string) => problems.push(`${id}: ${what}`)
  if (!doc || doc.schema !== VIEW_SCHEMA) return { problems: [`schema must be "${VIEW_SCHEMA}"`], rows }
  const b = doc.bounds
  const boundsOk = b && [b.lat, b.lon, b.y].every((r) => Array.isArray(r) && r.length === 2 && r.every(finite) && r[0] < r[1])
  if (!boundsOk) return { problems: ['bounds needs lat, lon and y as [min, max]'], rows }
  const box = worldBounds(b)
  if (!Array.isArray(doc.size) || doc.size.length !== 2 || !doc.size.every((n) => Number.isInteger(n) && n > 0)) problems.push('size must be [width, height] in whole pixels')
  const views = Array.isArray(doc.views) ? doc.views : []
  if (views.length !== VIEW_COUNT) problems.push(`needs exactly ${VIEW_COUNT} views, has ${views.length}`)
  const seen = new Set<string>()
  for (const v of views) {
    const id = typeof v?.id === 'string' ? v.id : '(no id)'
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) bad(id, 'id must be lower-case words joined by hyphens')
    if (seen.has(id)) bad(id, 'id is used twice')
    seen.add(id)
    if (typeof v.title !== 'string' || !v.title.trim()) bad(id, 'needs a title')
    const c = v.camera
    if (!Array.isArray(c) || c.length !== 6 || !c.every(finite)) { bad(id, 'camera must be [x, y, z, yaw, pitch, fov], six numbers'); continue }
    const [x, y, z, yaw, pitch, fov] = c
    if (x < box.x[0] || x > box.x[1] || z < box.z[0] || z > box.z[1]) bad(id, `camera x, z (${x}, ${z}) is outside San Francisco's box (x ${box.x.map(Math.round)}, z ${box.z.map(Math.round)}): metres, not cells?`)
    if (y < b.y[0] || y > b.y[1]) bad(id, `camera y ${y} is outside ${b.y[0]} to ${b.y[1]} m`)
    if (!(yaw > -180 && yaw <= 180)) bad(id, `yaw ${yaw} must be in (-180, 180] degrees`)
    if (!(pitch >= -90 && pitch <= 90)) bad(id, `pitch ${pitch} must be in -90 to 90 degrees`)
    if (!(fov >= 10 && fov <= 120)) bad(id, `fov ${fov} must be in 10 to 120 degrees`)
    if (!finite(v.groundM) || !finite(v.eyeM) || v.eyeM <= 0 || Math.abs(y - (v.groundM + v.eyeM)) > 0.05) bad(id, `y must be groundM + eyeM (${v.groundM} + ${v.eyeM})`)
    const s = v.scene
    if (!s || !(s.hour >= 0 && s.hour <= 24) || !WEATHERS.includes(s.weather) || !(s.fog >= 0 && s.fog <= 1) || !(s.rain >= 0 && s.rain <= 1)) bad(id, 'scene needs hour 0-24, weather clear|overcast|fog|rain, fog and rain 0-1')
    const a = v.anchor
    let away: number | null = null
    if (!a || !finite(a.lat) || !finite(a.lon) || !(a.radiusM > 0)) bad(id, 'anchor needs lat, lon and radiusM')
    else if (a.lat < b.lat[0] || a.lat > b.lat[1] || a.lon < b.lon[0] || a.lon > b.lon[1]) bad(id, `anchor ${a.lat}, ${a.lon} is outside San Francisco's bounds`)
    else {
      away = metres([x, z], latLonToWorldM(a.lat, a.lon))
      if (away > a.radiusM) bad(id, `camera is ${Math.round(away)} m from its anchor "${a.name}" (allowed ${a.radiusM} m)`)
    }
    rows.push({ id, camera: c, awayM: away === null ? null : Math.round(away), radiusM: a?.radiusM ?? null })
  }
  return { problems, rows }
}

// ── PNG, with nothing but zlib ──

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** Three bytes a pixel, rows from the top. */
export interface RgbPicture { width: number; height: number; rgb: Buffer<ArrayBuffer> }

/** An 8-bit, non-interlaced RGB or RGBA PNG (what the canvas capture writes) as { width, height, rgb }. */
export function decodePng(buf: Buffer): RgbPicture {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG')
  let at = 8, width = 0, height = 0, depth = 0, type = -1, interlace = 0
  const idat: Buffer[] = []
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at), tag = buf.toString('latin1', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len)
    if (tag === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12] }
    else if (tag === 'IDAT') idat.push(data)
    else if (tag === 'IEND') break
    at += 12 + len
  }
  if (depth !== 8 || interlace !== 0 || (type !== 2 && type !== 6)) throw new Error(`unsupported PNG (bit depth ${depth}, colour type ${type}, interlace ${interlace}): need 8-bit RGB or RGBA`)
  const bpp = type === 2 ? 3 : 4, stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  if (raw.length !== (stride + 1) * height) throw new Error('PNG data has the wrong length')
  const px = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[row + i - bpp] : 0, up = y ? px[row - stride + i] : 0, ul = y && i >= bpp ? px[row - stride + i - bpp] : 0
      let p = raw[src + i]
      if (f === 1) p += a
      else if (f === 2) p += up
      else if (f === 3) p += (a + up) >> 1
      else if (f === 4) { const q = a + up - ul, pa = Math.abs(q - a), pb = Math.abs(q - up), pc = Math.abs(q - ul); p += pa <= pb && pa <= pc ? a : pb <= pc ? up : ul }
      else if (f !== 0) throw new Error(`PNG filter ${f}`)
      px[row + i] = p & 255
    }
  }
  const rgb = Buffer.alloc(width * height * 3)
  for (let i = 0, o = 0; i < width * height; i++, o += 3) { rgb[o] = px[i * bpp]; rgb[o + 1] = px[i * bpp + 1]; rgb[o + 2] = px[i * bpp + 2] }
  return { width, height, rgb }
}

export function encodePng({ width, height, rgb }: RgbPicture) {
  const chunk = (tag: string, data: Uint8Array) => {
    const head = Buffer.alloc(8), tail = Buffer.alloc(4)
    head.writeUInt32BE(data.length, 0); head.write(tag, 4, 'latin1')
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3)
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))])
}

/** Root mean square of the 8-bit channel differences, as a fraction of full scale, or null where the sizes differ. */
export function pixelRmse(a: RgbPicture, b: RgbPicture) {
  if (a.width !== b.width || a.height !== b.height) return null
  let sum = 0
  for (let i = 0; i < a.rgb.length; i++) { const d = a.rgb[i] - b.rgb[i]; sum += d * d }
  return Math.sqrt(sum / a.rgb.length) / 255
}

// ── The sheet ──

// 5 x 7 capitals, digits and the few marks the sheet uses; each glyph is seven rows of five bits.
const FONT = Object.fromEntries(Object.entries({
  A: '0e 11 11 1f 11 11 11', B: '1e 11 11 1e 11 11 1e', C: '0e 11 10 10 10 11 0e', D: '1e 11 11 11 11 11 1e', E: '1f 10 10 1e 10 10 1f', F: '1f 10 10 1e 10 10 10',
  G: '0e 11 10 17 11 11 0f', H: '11 11 11 1f 11 11 11', I: '0e 04 04 04 04 04 0e', J: '07 02 02 02 02 12 0c', K: '11 12 14 18 14 12 11', L: '10 10 10 10 10 10 1f',
  M: '11 1b 15 15 11 11 11', N: '11 11 19 15 13 11 11', O: '0e 11 11 11 11 11 0e', P: '1e 11 11 1e 10 10 10', Q: '0e 11 11 11 15 12 0d', R: '1e 11 11 1e 14 12 11',
  S: '0f 10 10 0e 01 01 1e', T: '1f 04 04 04 04 04 04', U: '11 11 11 11 11 11 0e', V: '11 11 11 11 11 0a 04', W: '11 11 11 15 15 15 0a', X: '11 11 0a 04 0a 11 11',
  Y: '11 11 0a 04 04 04 04', Z: '1f 01 02 04 08 10 1f', 0: '0e 11 13 15 19 11 0e', 1: '04 0c 04 04 04 04 0e', 2: '0e 11 01 02 04 08 1f', 3: '1f 02 04 02 01 11 0e',
  4: '02 06 0a 12 1f 02 02', 5: '1f 10 1e 01 01 11 0e', 6: '06 08 10 1e 11 11 0e', 7: '1f 01 02 04 08 08 08', 8: '0e 11 11 0e 11 11 0e', 9: '0e 11 11 0f 01 02 0c',
  '.': '00 00 00 00 00 0c 0c', ':': '00 0c 0c 00 0c 0c 00', '-': '00 00 00 1f 00 00 00', '|': '04 04 04 04 04 04 04', '/': '01 01 02 04 08 10 10', '%': '18 19 02 04 08 13 03',
  '(': '02 04 08 08 08 04 02', ')': '08 04 02 02 02 04 08', ',': '00 00 00 00 0c 04 08', '+': '00 04 04 1f 04 04 00', '=': '00 00 1f 00 1f 00 00', '?': '0e 11 01 02 04 00 04', ' ': '00 00 00 00 00 00 00',
}).map(([k, v]) => [k, v.split(' ').map((h) => parseInt(h, 16))]))

const hex = (s: string) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16))
export const COLOURS = { back: hex('#0d1017'), text: hex('#e8ecff'), dim: hex('#8b93ad'), clean: hex('#5fd38d'), changed: hex('#ff7a59'), missing: hex('#4a5068'), plate: hex('#05070c') }

export const canvas = (width: number, height: number, fill: number[]): RgbPicture => {
  const rgb = Buffer.alloc(width * height * 3)
  for (let i = 0; i < rgb.length; i += 3) { rgb[i] = fill[0]; rgb[i + 1] = fill[1]; rgb[i + 2] = fill[2] }
  return { width, height, rgb }
}
export const rect = (img: RgbPicture, x0: number, y0: number, w: number, h: number, c: number[]) => {
  // (whole pixels only: a fractional index would write into a neighbouring row)
  x0 = Math.round(x0); y0 = Math.round(y0); w = Math.round(w); h = Math.round(h)
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) { const o = (y * img.width + x) * 3; img.rgb[o] = c[0]; img.rgb[o + 1] = c[1]; img.rgb[o + 2] = c[2] }
}
export const textWidth = (s: string, scale: number) => s.length * 6 * scale - scale
export function text(img: RgbPicture, x: number, y: number, s: string, c: number[], scale = 1) {
  let cx = x
  for (const ch of s.toUpperCase()) {
    const rows = FONT[ch] ?? FONT['?']
    for (let r = 0; r < 7; r++) for (let col = 0; col < 5; col++) if (rows[r] & (1 << (4 - col))) rect(img, cx + col * scale, y + r * scale, scale, scale, c)
    cx += 6 * scale
  }
}
/** `src` shrunk to w x h by averaging the source pixels under each new pixel. */
export function shrink(src: { width: number; height: number; rgb: ArrayLike<number> }, w: number, h: number) {
  const out = canvas(w, h, COLOURS.back), sx = src.width / w, sy = src.height / h
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx))
      let r = 0, g = 0, b = 0, n = 0
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const o = (yy * src.width + xx) * 3; r += src.rgb[o]; g += src.rgb[o + 1]; b += src.rgb[o + 2]; n++ }
      const o = (y * w + x) * 3
      out.rgb[o] = Math.round(r / n); out.rgb[o + 1] = Math.round(g / n); out.rgb[o + 2] = Math.round(b / n)
    }
  }
  return out
}
export function blit(dst: RgbPicture, src: RgbPicture, x0: number, y0: number) {
  for (let y = 0; y < src.height; y++) src.rgb.copy(dst.rgb, ((y0 + y) * dst.width + x0) * 3, y * src.width * 3, (y + 1) * src.width * 3)
}

export const THUMB = [400, 225]
const SHEET = { margin: 12, gap: 6, head: 40, title: 30, columns: 2 }

const f3 = (n: number | null | undefined) => (n === null || n === undefined ? '-' : n.toFixed(n >= 0.1 ? 2 : 3))
/** How far one signal moved between two captures. A signal that could not be measured has no numbers. */
export type SignalDelta = Partial<BufferMetric> & { status?: string }
export interface BufferVerdict { classification: string; changes: Signal[]; geometry: SignalDelta; lighting: SignalDelta; flicker: SignalDelta | null }
/** One view before and after. `pixelRmse` is null where a picture is missing or the sizes differ, `buffers` where a side has no capture. */
export interface ViewVerdict { id: string; title: string; status: 'missing' | 'clean' | 'changed'; pixelRmse: number | null; buffers: BufferVerdict | null; notes: string[] }
/** What the sheet shows of a view. */
export interface SheetEntry extends Pick<ViewVerdict, 'title' | 'status' | 'pixelRmse' | 'buffers'> { before: RgbPicture | null; after: RgbPicture | null }

/** The metrics line under a view's title: the buffers' deltas where there are some, else the pixels'. */
export function metricsLine(entry: Pick<ViewVerdict, 'pixelRmse' | 'buffers'>) {
  const parts: string[] = []
  if (entry.buffers) {
    const { geometry, lighting } = entry.buffers
    parts.push(`GEO ${f3(geometry?.rmse)}/${f3(geometry?.p99)}`, `LIGHT ${f3(lighting?.rmse)}/${f3(lighting?.p99)}`)
    if (entry.buffers.flicker) parts.push(`FLICKER ${f3(entry.buffers.flicker.rmse)}`)
  }
  parts.push(`PIXELS ${f3(entry.pixelRmse)}`)
  return parts.join('  ')
}

/**
 * The contact sheet: a title row, then the views in pairs of columns, each `before | after` under its name and
 * its numbers. `entries`: [{ title, before: image|null, after: image|null, status, pixelRmse, buffers }].
 */
/** Where the i-th view's cell (its title, and its before | after pair) starts on the sheet. */
export function cellOrigin(i: number) {
  const { margin, gap, head, title, columns } = SHEET, [tw, th] = THUMB
  return { x: margin + (i % columns) * (tw * 2 + gap + margin), y: title + margin + Math.floor(i / columns) * (head + th + margin) }
}

export function renderSheet(entries: readonly SheetEntry[], heading: string) {
  const [tw, th] = THUMB, { margin, gap, head, title, columns } = SHEET
  const pairW = tw * 2 + gap, rows = Math.ceil(entries.length / columns), cellH = head + th + margin
  const sheet = canvas(margin + columns * (pairW + margin), title + margin + rows * cellH, COLOURS.back)
  text(sheet, margin, 10, heading, COLOURS.text, 2)
  entries.forEach((e, i) => {
    const { x, y } = cellOrigin(i)
    const colour = COLOURS[e.status] ?? COLOURS.dim
    rect(sheet, x, y, 4, head - 6, colour)
    text(sheet, x + 10, y, `${i + 1} ${e.title}`, COLOURS.text, 2)
    text(sheet, x + 10, y + 20, `${e.status.toUpperCase()}  ${metricsLine(e)}`, colour, 1)
    ;([['BEFORE', e.before], ['AFTER', e.after]] satisfies [label: string, picture: RgbPicture | null][]).forEach(([label, img], k) => {
      const ix = x + k * (tw + gap), iy = y + head
      if (img) blit(sheet, shrink(img, tw, th), ix, iy)
      else { rect(sheet, ix, iy, tw, th, COLOURS.missing); text(sheet, ix + 12, iy + th / 2 - 7, `NO ${label} PICTURE`, COLOURS.text, 2) }
      rect(sheet, ix, iy, textWidth(label, 1) + 10, 15, COLOURS.plate)
      text(sheet, ix + 5, iy + 4, label, COLOURS.dim, 1)
    })
  })
  return sheet
}

// ── Comparing two captures ──

/** What `captureViews` writes beside a view's picture. */
interface ShotMeta { id: string; title: string; camera: CorridorView['camera']; scene: Weather; pose: Pose | null; settled: boolean; /** The file with the render buffers. */ bufferCapture: string | null; notes: string[] }
/** A view as it lies in a folder of captures. The self-test writes less of `meta`. */
export interface Shot { meta: Partial<ShotMeta> | null; image: RgbPicture | null }

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))
/** The game writes these (game_debug bufferCapture), with the capture at the top or under `capture`. diffBufferCaptures refuses what it cannot compare. */
const readCapture = (path: string): BufferCapture => { const j = readJson(path) as BufferCapture & { capture?: BufferCapture }; return j.capture && typeof j.capture === 'object' ? j.capture : j }

function loadShot(dir: string, id: string): Shot {
  const meta = join(dir, `${id}.json`), png = join(dir, `${id}.png`)
  return {
    meta: existsSync(meta) ? readJson(meta) as ShotMeta : null,
    image: existsSync(png) ? decodePng(readFileSync(png)) : null,
  }
}

/** One view's verdict from its two shots: the buffers' deltas (game_debug bufferDiff's own) and the pictures' RMSE. */
export function compareShot(view: Pick<CorridorView, 'id' | 'title'>, before: Shot, after: Shot): ViewVerdict {
  const entry: ViewVerdict = { id: view.id, title: view.title, status: 'missing', pixelRmse: null, buffers: null, notes: [] }
  if (!before.image || !after.image) { entry.notes.push(`no ${!before.image ? 'before' : 'after'} picture`); return entry }
  entry.pixelRmse = pixelRmse(before.image, after.image)
  if (entry.pixelRmse === null) entry.notes.push(`pictures differ in size (${before.image.width} x ${before.image.height} against ${after.image.width} x ${after.image.height})`)
  const paths = [before.meta?.bufferCapture, after.meta?.bufferCapture]
  if (paths.every((p): p is string => typeof p === 'string' && existsSync(p))) {
    try {
      const d = diffBufferCaptures(readCapture(paths[0]), readCapture(paths[1]))
      const sig = (name: string) => d.assessments.find((a) => a.signal === name)
      entry.buffers = {
        classification: d.classification,
        changes: d.changes,
        geometry: { ...d.geometry, status: sig('geometry')?.status },
        lighting: { ...d.lighting, status: sig('lighting')?.status },
        flicker: d.temporalFlicker ? { ...d.temporalFlicker, status: sig('temporal-flicker')?.status } : null,
      }
    } catch (err) { entry.notes.push(`bufferDiff failed: ${err instanceof Error ? err.message : String(err)}`) }
  } else entry.notes.push('no bufferCapture for one side: judged by pixels only')
  entry.status = entry.buffers ? (entry.buffers.classification === 'clean' ? 'clean' : 'changed') : entry.pixelRmse === 0 ? 'clean' : 'changed'
  return entry
}

export interface CompareOptions { views: readonly CorridorView[]; /** Two folders of captures. */ before: string; after: string; /** The picture to write, with report.json beside it. */ sheet: string; heading?: string }
export interface CorridorReport { schema: string; before: string; after: string; sheet: string; /** Ids. */ changed: string[]; missing: string[]; views: ViewVerdict[] }

export function compareDirs({ views, before, after, sheet, heading = 'SF RACE CORRIDORS' }: CompareOptions): CorridorReport {
  const shots = views.map((v) => ({ view: v, before: loadShot(before, v.id), after: loadShot(after, v.id) }))
  const entries = shots.map((s) => compareShot(s.view, s.before, s.after))
  const png = renderSheet(entries.map((e, i) => ({ ...e, before: shots[i].before.image, after: shots[i].after.image })), heading)
  mkdirSync(dirname(sheet), { recursive: true })
  writeFileSync(sheet, encodePng(png))
  const report = {
    schema: 'voxelwright.corridor-report/1', before: resolve(before), after: resolve(after), sheet: resolve(sheet),
    changed: entries.filter((e) => e.status === 'changed').map((e) => e.id), missing: entries.filter((e) => e.status === 'missing').map((e) => e.id), views: entries,
  }
  writeFileSync(join(dirname(sheet), 'report.json'), JSON.stringify(report, null, 2) + '\n')
  return report
}

// ── Capture, through the voxelwright-game MCP server ──

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Pose { x: number; y: number; z: number }
/** What the server sends back for a request, by its id. Nothing here checks it against the protocol. */
interface RpcAnswer {
  id?: number
  error?: { message: string }
  result?: { content?: { type: string; text?: string }[]; structuredContent?: ToolAnswer; isError?: boolean; tools?: { name: string }[] }
}
/** What this file reads of the tools' answers. Each tool gives its own few of these, and more. */
export interface ToolAnswer {
  /** game_session_spawn has one or the other. */
  sessionId?: string
  id?: string
  /** game_snapshot, with `save`. */
  screenshotPath?: string
  /** game_status. */
  pose?: Pose | null
  camera?: { pose?: Pose | null }
  /** game_debug bufferCapture. */
  available?: boolean
  capturePath?: string
  /** The Race Tuner's set_preset. */
  preset?: { name?: string }
  warnings?: string[]
  wiring?: unknown
  [more: string]: unknown
}
export type McpClient = ReturnType<typeof mcpClient>

/** A client of `node engine/studio/mcp.mjs` over stdio: JSON-RPC lines out, lines back. */
export function mcpClient() {
  const child = spawn(process.execPath, [join(here, '..', 'studio', 'mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], cwd: join(here, '..', '..') })
  const waiting = new Map<number | undefined, (answer: RpcAnswer) => void>()
  let next = 1
  createInterface({ input: child.stdout }).on('line', (line) => {
    let m: RpcAnswer
    try { m = JSON.parse(line) } catch { return }
    waiting.get(m.id)?.(m)
  })
  const exited = new Promise((r) => child.once('exit', r))
  const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 120_000) => new Promise<RpcAnswer>((resolveRpc, reject) => {
    const id = next++
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out after ${timeoutMs} ms`)) }, timeoutMs)
    waiting.set(id, (m) => { clearTimeout(timer); waiting.delete(id); resolveRpc(m) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  return {
    async init() {
      const r = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'corridor-shots', version: '1' } })
      if (r.error) throw new Error(`MCP initialize: ${r.error.message}`)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    },
    async call(name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<ToolAnswer> {
      const r = await rpc('tools/call', { name, arguments: args }, timeoutMs)
      if (r.error) throw new Error(`${name}: ${r.error.message}`)
      const text = r.result?.content?.find((c) => c.type === 'text')?.text ?? ''
      if (r.result?.isError) throw new Error(`${name}: ${text}`)
      return r.result?.structuredContent ?? (text ? JSON.parse(text) : {})
    },
    async tools() { return (await rpc('tools/list', {})).result?.tools?.map((t) => t.name) ?? [] },
    async close() {
      child.stdin.end()
      await Promise.race([exited, sleep(10_000)])
      if (child.exitCode === null) child.kill('SIGTERM')
    },
  }
}

export interface CaptureOptions {
  views: readonly CorridorView[]
  size: CorridorViews['size']
  /** The folder to write. */
  out: string
  /** A built city, or the one the server has. */
  dist?: string
  /** A Race Tuner preset's file. */
  preset?: string
  settleMs?: number
  client?: McpClient
}
/** What `captureViews` writes as manifest.json. */
export interface CaptureManifest {
  schema: string
  createdAt: string
  size: CorridorViews['size']
  views: { id: string; notes: string[] }[]
  preset?: { file: string; name?: string; warnings: string[]; wiring: unknown }
}

export async function captureViews({ views, size, out, dist, preset, settleMs = 2500, client = mcpClient() }: CaptureOptions): Promise<CaptureManifest> {
  mkdirSync(out, { recursive: true })
  await client.init()
  let sessionId: string | undefined
  const manifest: CaptureManifest = { schema: 'voxelwright.corridor-manifest/1', createdAt: new Date().toISOString(), size, views: [] }
  try {
    const first = views[0], [x, y, z, yaw, pitch] = first.camera
    const spawned = await client.call('game_session_spawn', {
      realm: 'sf', viewport: size, at: [x, y, z], look: [yaw, pitch], hour: first.scene.hour,
      ...(dist ? { distDir: resolve(dist) } : {}),
    }, 660_000)
    sessionId = spawned.sessionId ?? spawned.id
    if (!sessionId) throw new Error(`game_session_spawn gave no session: ${JSON.stringify(spawned).slice(0, 300)}`)
    await client.call('game_act', { sessionId, action: 'explore' }, 180_000)
    if (preset) {
      const tool = 'game_ext_race_tuner_set_preset'
      if (!(await client.tools()).includes(tool)) throw new Error(`--preset needs the page to mount the Race Tuner (${tool} is not advertised by this session)`)
      const applied = await client.call(tool, { sessionId, preset: readFileSync(preset, 'utf8') })
      manifest.preset = { file: resolve(preset), name: applied.preset?.name, warnings: applied.warnings ?? [], wiring: applied.wiring }
    }
    for (const v of views) {
      const [cx, cy, cz, cyaw, cpitch, fov] = v.camera, s = v.scene
      await client.call('game_camera', { sessionId, at: [cx, cy, cz], look: [cyaw, cpitch], fov, mode: 'flying' })
      await client.call('game_world', { sessionId, hour: s.hour, weather: s.weather, fog: s.fog, rain: s.rain, scale: 1 })
      let settled = true
      try { await client.call('game_wait_for', { sessionId, settled: true, timeoutMs: 60_000 }, 90_000) } catch { settled = false }
      await sleep(settleMs) // lighting and temporal filters converge over a few frames after the world stops changing
      const snap = await client.call('game_snapshot', { sessionId, save: true, canvasOnly: true }, 120_000)
      if (!snap.screenshotPath) throw new Error(`${v.id}: game_snapshot saved no picture`)
      const picture = decodePng(readFileSync(snap.screenshotPath))
      const notes: string[] = []
      if (picture.width !== size[0] || picture.height !== size[1]) notes.push(`picture is ${picture.width} x ${picture.height}, not ${size[0]} x ${size[1]}`)
      if (!settled) notes.push('the world had not settled after 60 s')
      const status = await client.call('game_status', { sessionId })
      const buffers = await client.call('game_debug', { sessionId, action: 'bufferCapture' }, 120_000)
      if (!buffers.available) notes.push('the renderer could not read its buffers back: judged by pixels only')
      const pose = status.pose ?? status.camera?.pose ?? null
      if (pose && [pose.x, pose.y, pose.z].every(finite) && Math.hypot(pose.x - cx, pose.y - cy, pose.z - cz) > 2) notes.push(`the camera is ${Math.hypot(pose.x - cx, pose.y - cy, pose.z - cz).toFixed(1)} m from where it was sent (inside something solid?)`)
      copyFileSync(snap.screenshotPath, join(out, `${v.id}.png`))
      const meta: ShotMeta = { id: v.id, title: v.title, camera: v.camera, scene: s, pose, settled, bufferCapture: buffers.available ? buffers.capturePath! : null, notes }
      writeFileSync(join(out, `${v.id}.json`), JSON.stringify(meta, null, 2) + '\n')
      manifest.views.push({ id: v.id, notes })
      console.log(`${v.id}: ${v.id}.png${notes.length ? `  (${notes.join('; ')})` : ''}`)
    }
  } finally {
    if (sessionId) await client.call('game_session_close', { sessionId }).catch(() => {})
    await client.close()
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

// ── The self-test: codec, sheet and diff on synthetic frames ──

function synthetic(width: number, height: number, seed: number, tweak = 0): RgbPicture {
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 3
    rgb[o] = (x * 255 / width + seed * 17) & 255; rgb[o + 1] = (y * 255 / height + seed * 31) & 255; rgb[o + 2] = Math.min(255, ((x ^ y) & 63) * 4 + tweak)
  }
  return { width, height, rgb }
}
const frame = (value: number, albedo = 0.5) => ({ width: 2, height: 2, samples: Array.from({ length: 4 }, () => [value, value, value, albedo, albedo, albedo, 0, 0, 0]).flat() })

export function selfTest() {
  const failures: string[] = []
  const check = (ok: boolean, what: string) => { if (!ok) failures.push(what) }
  const dir = mkdtempSync(join(tmpdir(), 'corridor-selftest-'))
  try {
    const img = synthetic(97, 41, 3)
    const back = decodePng(encodePng(img))
    check(back.width === 97 && back.height === 41 && back.rgb.equals(img.rgb), 'a PNG survives encode then decode exactly')
    check(pixelRmse(img, back) === 0 && pixelRmse(img, synthetic(97, 41, 3, 40))! > 0 && pixelRmse(img, synthetic(10, 10, 3)) === null, 'pixel RMSE is 0, positive, and null across sizes')

    const { views, size } = loadViews()
    const [before, after] = ['before', 'after'].map((n) => { const d = join(dir, n); mkdirSync(d); return d })
    views.forEach((v, i) => {
      const changed = i % 2 === 1 // views 2, 4 and 6 change
      writeFileSync(join(before, `${v.id}.png`), encodePng(synthetic(size[0], size[1], i)))
      writeFileSync(join(after, `${v.id}.png`), encodePng(synthetic(size[0], size[1], i, changed ? 60 : 0)))
      for (const [d, f] of [[before, frame(0.25)], [after, changed ? frame(0.5, 0.75) : frame(0.25)]] satisfies [dir: string, buffers: ReturnType<typeof frame>][]) {
        writeFileSync(join(d, `${v.id}.buffers.json`), JSON.stringify(f))
        writeFileSync(join(d, `${v.id}.json`), JSON.stringify({ id: v.id, bufferCapture: join(d, `${v.id}.buffers.json`) }))
      }
    })
    rmSync(join(after, `${views[5].id}.png`)) // a missing picture is reported, not skipped
    const sheet = join(dir, 'out', 'contact-sheet.png')
    const report = compareDirs({ views, before, after, sheet })
    const sheetPng = decodePng(readFileSync(sheet))
    const [tw, th] = THUMB
    check(sheetPng.width >= SHEET.columns * tw * 2 && sheetPng.height >= Math.ceil(views.length / SHEET.columns) * th, `the sheet holds ${views.length} before|after pairs at ${sheetPng.width} x ${sheetPng.height}`)
    check(report.views.length === VIEW_COUNT, 'a verdict per view')
    check(report.views[0].status === 'clean' && report.views[0].buffers!.geometry.rmse === 0 && report.views[0].pixelRmse === 0, 'an unchanged view is clean with zero deltas')
    check(report.views[1].status === 'changed' && report.views[1].buffers!.geometry.rmse! > 0 && report.views[1].pixelRmse! > 0, 'a changed view is changed, with buffer and pixel deltas')
    check(report.views[5].status === 'missing' && report.missing.length === 1, 'a view with no picture is missing')
    check(JSON.stringify(report.changed) === JSON.stringify([views[1].id, views[3].id]), `exactly the changed views are listed (${report.changed})`)
    check(existsSync(join(dirname(sheet), 'report.json')), 'report.json is written beside the sheet')
    // A view's cell is its own: a placeholder for a missing picture must not mark any other cell.
    const full = (missing: boolean) => renderSheet(views.map((v, i) => ({ title: v.title, before: synthetic(64, 36, i), after: missing && i === 5 ? null : synthetic(64, 36, i, 9), status: 'clean', pixelRmse: 0, buffers: null })), 'X')
    const [whole, gap] = [full(false), full(true)], last = cellOrigin(5)
    let strayed = 0
    for (let y = 0; y < whole.height; y++) for (let x = 0; x < whole.width; x++) {
      if (x >= last.x && y >= last.y) continue
      const o = (y * whole.width + x) * 3
      if (whole.rgb[o] !== gap.rgb[o] || whole.rgb[o + 1] !== gap.rgb[o + 1] || whole.rgb[o + 2] !== gap.rgb[o + 2]) strayed++
    }
    check(strayed === 0, `a missing picture marks only its own cell (${strayed} stray pixels)`)
    const lit = sheetPng.rgb.some((v, i) => i % 3 === 0 && v !== COLOURS.back[0])
    check(lit, 'the sheet is not blank')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  return failures
}

// ── Command line ──

function printTable(report: CorridorReport) {
  for (const e of report.views) console.log(`${e.status.padEnd(8)} ${e.id.padEnd(28)} ${metricsLine(e)}${e.notes.length ? `  [${e.notes.join('; ')}]` : ''}`)
  console.log(`sheet: ${report.sheet}\nreport: ${join(dirname(report.sheet), 'report.json')}`)
}

async function main() {
  const { values } = parseArgs({
    options: {
      validate: { type: 'boolean' }, capture: { type: 'boolean' }, compare: { type: 'boolean' }, selftest: { type: 'boolean' },
      views: { type: 'string' }, out: { type: 'string' }, dist: { type: 'string' }, view: { type: 'string', multiple: true }, preset: { type: 'string' },
      before: { type: 'string' }, after: { type: 'string' }, sheet: { type: 'string' }, 'settle-ms': { type: 'string' }, 'fail-on-change': { type: 'boolean' },
    },
    strict: true,
  })
  const modes = (['validate', 'capture', 'compare', 'selftest'] as const).filter((m) => values[m])
  if (!modes.length) throw new Error('Say what to do: --validate, --capture, --compare or --selftest (see the top of this file)')
  if (values.selftest) {
    const failures = selfTest()
    for (const f of failures) console.error(`FAIL ${f}`)
    console.log(failures.length ? `corridor-shots selftest: ${failures.length} failed` : 'corridor-shots selftest: codec, sheet and diff ok')
    process.exitCode = failures.length ? 1 : 0
    return
  }
  const doc = loadViews(values.views ? resolve(values.views) : VIEWS_PATH)
  const { problems, rows } = validateViews(doc)
  if (values.validate) {
    for (const r of rows) console.log(`ok   ${r.id.padEnd(28)} camera ${r.camera.join(', ')}  ${r.awayM === null ? '' : `${r.awayM} m from its anchor (within ${r.radiusM} m)`}`)
    for (const p of problems) console.error(`FAIL ${p}`)
    console.log(problems.length ? `corridor views: ${problems.length} problem(s)` : `corridor views: all ${rows.length} cameras are valid San Francisco coordinates`)
    process.exitCode = problems.length ? 1 : 0
    return
  }
  if (problems.length) throw new Error(`The views file is not valid (run --validate):\n  ${problems.join('\n  ')}`)
  let views = doc.views
  if (values.view?.length) {
    for (const id of values.view) if (!views.some((v) => v.id === id)) throw new Error(`No view "${id}"; the views are ${views.map((v) => v.id).join(', ')}`)
    views = views.filter((v) => values.view!.includes(v.id))
  }
  let after = values.after
  if (values.capture) {
    if (!values.out) throw new Error('--capture needs --out DIR')
    await captureViews({ views, size: doc.size, out: resolve(values.out), dist: values.dist, preset: values.preset, settleMs: Number(values['settle-ms'] ?? 2500) })
    after = values.out
    if (!values.before) return
  }
  if (values.compare || values.before) {
    if (!values.before || !after) throw new Error('--compare needs --before DIR and --after DIR')
    const sheet = resolve(values.sheet ?? join(after, 'contact-sheet.png'))
    const report = compareDirs({ views, before: values.before, after, sheet, heading: `SF RACE CORRIDORS  ${basename(resolve(values.before)).toUpperCase()} | ${basename(resolve(after)).toUpperCase()}` })
    printTable(report)
    if (values['fail-on-change'] && (report.changed.length || report.missing.length)) process.exitCode = 2
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1 })
}

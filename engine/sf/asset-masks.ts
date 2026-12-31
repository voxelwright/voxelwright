// Generalized 5-view semantic part masks for baked mesh assets (#630).
//
// Stores human- & model-editable PNG masks (`front.png`, `rear.png`, `left.png`, `right.png`, `top.png`),
// `mask.json`, and a human-readable contact sheet (`sheet.png`) alongside a GLB or preset so asset
// classification does not depend on brittle single-material colour/roughness heuristics.
//
// Coordinates: `{front,rear,left,right,top}.png` use bottom-up `(x, y)` rows matching `detailAt` / `vData`
// `(tx, ty)` pixel coordinates 1:1 (`0,0` is bottom-left); `sheet.png` flips each view upright for visual
// inspection with a legend strip.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng, writePng } from './detail.ts'
import type { Bytes, Mask } from './shapes.ts'

export interface MaskClass { id: number; name: string; aliases: string[]; /** Its colour in the PNGs. */ rgba: number[]; bakeClass: number }
export interface ViewSize { W: number; H: number }
/** A view's mask: a `MASK_ID` a pixel, rows from the bottom. */
export interface DecodedMask extends ViewSize { mask: Mask }
/** A view's PNG, rows from the bottom. */
interface MaskPicture extends ViewSize { data: Bytes }
/** For a car whose real lamps differ side to side: the least ratio a view may have, and why (lamp-mirror.ts). */
export type LampAllowances = Record<string, { min: number; why?: string }>
/** `mask.json`, which stands beside the PNGs. `writeSemanticMasks` writes it and `patchSemanticMask` starts one. */
export interface MaskManifest {
  version: number
  mode: string
  assetId?: string
  assetType?: string
  yAxis?: string
  views: Record<string, ViewSize>
  classes?: Record<string, Pick<MaskClass, 'id' | 'rgba' | 'aliases'>>
  lampMirror?: LampAllowances
}
/** A view as the bake classified it: a bake class a pixel in `cls`, or a `MASK_ID` in `maskCls` where a reviewed mask said. */
export interface ClassifiedView extends ViewSize {
  cls: ArrayLike<number>
  /** The material picture, RGBA: the third channel is metal. */
  mr?: ArrayLike<number> | null
  badgeSpot?: { cx: number; cy: number; sizePx: number; sizePy: number } | null
  /** `[x0, x1, y0, y1]`. */
  plateRect?: number[] | null
  maskCls?: ArrayLike<number> | null
}
/** What `patchSemanticMask` painted. */
export interface PatchedMask { ok: true; dir: string; view: string; class: string; classId: number; patchedPixels: number; width: number; height: number }
/**
 * What to paint on a view: one of the four shapes, in pixels from the bottom left, and the class. The workbench passes
 * on what a request holds (serve/workbench.ts), so what is `unknown` is taken for what its comment says where it is read.
 */
export interface MaskPatch {
  view?: string
  /** A class's name, alias or id: `resolveMaskClass` checks it. */
  cls?: unknown
  class?: unknown
  /** `rect`, `circle`, `polygon` or `flood`. Left out, it is the shape that is given. */
  op?: string
  /** `[x0, y0, x1, y1]`. */
  rect?: unknown
  /** `[x, y, radius]`. */
  circle?: unknown
  /** `[x, y]` for each corner. */
  polygon?: unknown
  /** `[x, y]`, where a flood starts. */
  seed?: unknown
  /** A number. */
  radius?: unknown
  mode?: string
  assetId?: string
  assetType?: string
  /** A `ViewSize` by view, for a view without a PNG yet. */
  viewDims?: unknown
}

export const MASK_VIEWS = ['front', 'rear', 'left', 'right', 'top']

// Bake class numeric IDs (must match `bake-mesh.mjs` exports)
const BAKE_PAINT = 0
const BAKE_GLASS = 1
const BAKE_TRIM = 2
const BAKE_METAL = 3
const BAKE_LAMP = 4
const BAKE_BADGE = 5
const BAKE_RUBBER = 6
const BAKE_WHEEL = 7
const BAKE_NONE = 255

export const MASK_ID = {
  NONE: 0,
  PAINT: 1,
  ALBEDO: 1,
  TRIM: 2,
  GLASS: 3,
  LAMP: 4,
  EMISSIVE: 4,
  WHEEL: 5,
  CHROME: 6,
  METAL: 6,
  RUBBER: 7,
  BADGE: 8,
  PLATE: 9,
}

export const MASK_CLASSES: MaskClass[] = [
  { id: 0, name: 'NONE', aliases: ['EMPTY', 'VOID'], rgba: [0, 0, 0, 0], bakeClass: BAKE_NONE },
  { id: 1, name: 'PAINT', aliases: ['ALBEDO'], rgba: [230, 57, 70, 255], bakeClass: BAKE_PAINT },
  { id: 2, name: 'TRIM', aliases: ['MATTE'], rgba: [58, 134, 255, 255], bakeClass: BAKE_TRIM },
  { id: 3, name: 'GLASS', aliases: [], rgba: [0, 245, 212, 255], bakeClass: BAKE_GLASS },
  { id: 4, name: 'LAMP', aliases: ['EMISSIVE'], rgba: [255, 190, 11, 255], bakeClass: BAKE_LAMP },
  { id: 5, name: 'WHEEL', aliases: [], rgba: [155, 93, 229, 255], bakeClass: BAKE_WHEEL },
  { id: 6, name: 'CHROME', aliases: ['METAL'], rgba: [216, 226, 220, 255], bakeClass: BAKE_METAL },
  { id: 7, name: 'RUBBER', aliases: ['TYRE'], rgba: [92, 71, 66, 255], bakeClass: BAKE_RUBBER },
  { id: 8, name: 'BADGE', aliases: [], rgba: [255, 0, 110, 255], bakeClass: BAKE_BADGE },
  { id: 9, name: 'PLATE', aliases: [], rgba: [46, 196, 182, 255], bakeClass: BAKE_TRIM },
]

const BY_ID = new Map(MASK_CLASSES.map((c) => [c.id, c]))
const BY_NAME = new Map<string, MaskClass>()
for (const c of MASK_CLASSES) {
  BY_NAME.set(c.name, c)
  for (const alias of c.aliases) BY_NAME.set(alias, c)
}

export function resolveMaskClass(cls: unknown): MaskClass {
  if (typeof cls === 'number' && BY_ID.has(cls)) return BY_ID.get(cls)!
  if (typeof cls === 'string') {
    const key = cls.trim().toUpperCase()
    if (/^\d+$/.test(key) && BY_ID.has(Number(key))) return BY_ID.get(Number(key))!
    if (BY_NAME.has(key)) return BY_NAME.get(key)!
  }
  const valid = MASK_CLASSES.map((c) => c.aliases.length ? `${c.name}(${c.aliases.join('/')})` : c.name).join(', ')
  throw new Error(`Unknown semantic mask class "${String(cls)}". Expected one of: ${valid}`)
}

export function maskClassName(id: number) {
  return BY_ID.get(id)?.name ?? 'NONE'
}

export function bakeClassToMaskId(bakeCls: number, isChrome = false) {
  if (bakeCls === BAKE_NONE) return MASK_ID.NONE
  if (bakeCls === BAKE_PAINT) return MASK_ID.PAINT
  if (bakeCls === BAKE_GLASS) return MASK_ID.GLASS
  if (bakeCls === BAKE_LAMP) return MASK_ID.LAMP
  if (bakeCls === BAKE_WHEEL) return MASK_ID.WHEEL
  if (bakeCls === BAKE_RUBBER) return MASK_ID.RUBBER
  if (bakeCls === BAKE_BADGE) return MASK_ID.BADGE
  if (bakeCls === BAKE_METAL || (bakeCls === BAKE_TRIM && isChrome)) return MASK_ID.CHROME
  if (bakeCls === BAKE_TRIM) return MASK_ID.TRIM
  return MASK_ID.NONE
}

function writeAtomic(filePath: string, data: Uint8Array | string) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, filePath)
}

function snapPixelToMaskId(r: number, g: number, b: number, a: number, tol = 90) {
  if (a < 128) return MASK_ID.NONE
  let bestId = MASK_ID.NONE
  let bestDist = Infinity
  for (let i = 1; i < MASK_CLASSES.length; i++) {
    const c = MASK_CLASSES[i]
    const dist = Math.hypot(r - c.rgba[0], g - c.rgba[1], b - c.rgba[2])
    if (dist < bestDist) {
      bestDist = dist
      bestId = c.id
    }
  }
  return bestDist <= tol ? bestId : MASK_ID.NONE
}

function renderContactSheet(dir: string, viewMap: Record<string, MaskPicture>) {
  const present = MASK_VIEWS.filter((v) => viewMap[v])
  if (!present.length) return
  const pad = 12
  const legendH = 28
  const topRow = ['front', 'rear'].filter((v) => viewMap[v])
  const midRow = ['left', 'right'].filter((v) => viewMap[v])
  const botRow = ['top'].filter((v) => viewMap[v])
  const rows = [topRow, midRow, botRow].filter((r) => r.length > 0)
  const rowW = (r: string[]) => r.reduce((s, v, idx) => s + viewMap[v].W + (idx ? pad : 0), 0)
  const sheetW = Math.max(460, ...rows.map(rowW)) + pad * 2
  const rowH = (r: string[]) => Math.max(...r.map((v) => viewMap[v].H))
  const sheetH = legendH + pad + rows.reduce((s, r) => s + rowH(r) + pad, 0)
  const rgba = new Uint8Array(sheetW * sheetH * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 20; rgba[i + 1] = 22; rgba[i + 2] = 28; rgba[i + 3] = 255
  }
  // Color legend bar across the top
  const swatchW = Math.floor((sheetW - pad * 2) / (MASK_CLASSES.length - 1))
  for (let ci = 1; ci < MASK_CLASSES.length; ci++) {
    const [cr, cg, cb] = MASK_CLASSES[ci].rgba
    const sx0 = pad + (ci - 1) * swatchW
    const sx1 = Math.min(sheetW - pad, sx0 + swatchW - 4)
    for (let y = 6; y < legendH - 6; y++) {
      for (let x = sx0; x < sx1; x++) {
        const o = (y * sheetW + x) * 4
        rgba[o] = cr; rgba[o + 1] = cg; rgba[o + 2] = cb; rgba[o + 3] = 255
      }
    }
  }
  let curY = legendH + pad
  for (const r of rows) {
    let curX = pad
    const rh = rowH(r)
    for (const name of r) {
      const { W, H, data } = viewMap[name]
      for (let y = 0; y < H; y++) {
        const srcY = H - 1 - y // Flip vertically so sheet.png appears right-side up
        for (let x = 0; x < W; x++) {
          const so = (srcY * W + x) * 4
          const doIdx = ((curY + y) * sheetW + (curX + x)) * 4
          const a = data[so + 3]
          if (a >= 128) {
            rgba[doIdx] = data[so]; rgba[doIdx + 1] = data[so + 1]; rgba[doIdx + 2] = data[so + 2]; rgba[doIdx + 3] = 255
          } else {
            rgba[doIdx] = 34; rgba[doIdx + 1] = 38; rgba[doIdx + 2] = 46; rgba[doIdx + 3] = 255
          }
        }
      }
      curX += W + pad
    }
    curY += rh + pad
  }
  writeAtomic(join(dir, 'sheet.png'), writePng(sheetW, sheetH, rgba))
}

/**
 * Exports 5-view semantic mask PNGs (`front/rear/left/right/top.png`), `mask.json`, and visual `sheet.png`.
 */
export function writeSemanticMasks(dir: string, classified: Record<string, ClassifiedView | null | undefined>, meta: { mode?: string; assetId?: string; id?: string; assetType?: string } = {}) {
  const outDir = resolve(dir)
  mkdirSync(outDir, { recursive: true })
  const viewDims: Record<string, ViewSize> = {}
  const viewPngBuffers: Record<string, MaskPicture> = {}
  for (const name of MASK_VIEWS) {
    const v = classified[name]
    if (!v) continue
    const { W, H, cls, mr, badgeSpot, plateRect } = v
    viewDims[name] = { W, H }
    const rgba = new Uint8Array(W * H * 4)
    for (let t = 0; t < W * H; t++) {
      const isChrome = !!(mr && mr[t * 4 + 2] >= 140)
      const maskId = v.maskCls ? v.maskCls[t] : bakeClassToMaskId(cls[t], isChrome)
      const c = BY_ID.get(maskId) ?? MASK_CLASSES[0]
      const o = t * 4
      rgba[o] = c.rgba[0]; rgba[o + 1] = c.rgba[1]; rgba[o + 2] = c.rgba[2]; rgba[o + 3] = c.rgba[3]
    }
    if (!v.maskCls && badgeSpot) {
      const [br, bg, bb, ba] = BY_ID.get(MASK_ID.BADGE)!.rgba
      const rx = Math.max(2, Math.round(badgeSpot.sizePx * 0.48))
      const ry = Math.max(2, Math.round(badgeSpot.sizePy * 0.48))
      for (let y = Math.max(0, Math.floor(badgeSpot.cy - ry)); y <= Math.min(H - 1, Math.ceil(badgeSpot.cy + ry)); y++) {
        const dy = (y + 0.5 - badgeSpot.cy) / ry
        for (let x = Math.max(0, Math.floor(badgeSpot.cx - rx)); x <= Math.min(W - 1, Math.ceil(badgeSpot.cx + rx)); x++) {
          const dx = (x + 0.5 - badgeSpot.cx) / rx
          const t = y * W + x
          if (dx * dx + dy * dy <= 1 && cls[t] !== BAKE_NONE) {
            const o = t * 4
            rgba[o] = br; rgba[o + 1] = bg; rgba[o + 2] = bb; rgba[o + 3] = ba
          }
        }
      }
    }
    if (!v.maskCls && plateRect) {
      const [pr, pg, pb, pa] = BY_ID.get(MASK_ID.PLATE)!.rgba
      const [px0, px1, py0, py1] = plateRect
      for (let y = Math.max(0, py0); y <= Math.min(H - 1, py1); y++) {
        for (let x = Math.max(0, px0); x <= Math.min(W - 1, px1); x++) {
          const t = y * W + x
          if (cls[t] === BAKE_NONE) continue
          const o = t * 4
          rgba[o] = pr; rgba[o + 1] = pg; rgba[o + 2] = pb; rgba[o + 3] = pa
        }
      }
    }
    writeAtomic(join(outDir, `${name}.png`), writePng(W, H, rgba))
    viewPngBuffers[name] = { W, H, data: rgba }
  }
  const manifest: MaskManifest = {
    version: 1,
    mode: meta.mode === 'override' ? 'override' : 'full',
    assetId: meta.assetId ?? meta.id ?? 'asset',
    assetType: meta.assetType ?? 'vehicle',
    yAxis: 'bottom-up (matches detailAtlas tx,ty)',
    views: viewDims,
    classes: Object.fromEntries(MASK_CLASSES.map((c) => [c.name, { id: c.id, rgba: c.rgba, aliases: c.aliases }])),
  }
  writeAtomic(join(outDir, 'mask.json'), JSON.stringify(manifest, null, 2))
  renderContactSheet(outDir, viewPngBuffers)
  return { dir: outDir, manifest }
}

/** Read the canonical mask palette from one bottom-up PNG. */
export function decodeSemanticMask(bytes: Uint8Array): DecodedMask {
  const { width: W, height: H, data } = readPng(bytes)
  const mask = new Uint8Array(W * H)
  for (let t = 0; t < mask.length; t++) {
    const o = t * 4
    mask[t] = snapPixelToMaskId(data[o], data[o + 1], data[o + 2], data[o + 3])
  }
  return { W, H, mask }
}

/**
 * Loads semantic masks from `dir`. Transparent pixels (`alpha < 128`) become `0` (`NONE` in `full` mode,
 * or "fall through to automatic classifier" in `override` mode).
 */
export function readSemanticMasks(dir: string, viewDims: Record<string, ViewSize> | null = null) {
  const maskDir = resolve(dir)
  if (!existsSync(maskDir)) return null
  const jsonPath = join(maskDir, 'mask.json')
  let meta: MaskManifest = { version: 1, mode: 'override', views: {} }
  if (existsSync(jsonPath)) {
    meta = JSON.parse(readFileSync(jsonPath, 'utf8'))
  }
  const mode = meta.mode === 'full' ? 'full' : 'override'
  const views: Record<string, DecodedMask> = {}
  let foundAny = false
  for (const name of MASK_VIEWS) {
    const pngPath = join(maskDir, `${name}.png`)
    if (!existsSync(pngPath)) continue
    foundAny = true
    const view = decodeSemanticMask(readFileSync(pngPath))
    if (viewDims?.[name]) {
      const exp = viewDims[name]
      if (view.W !== exp.W || view.H !== exp.H) {
        throw new Error(`Semantic mask ${pngPath} is ${view.W}x${view.H}, expected ${exp.W}x${exp.H} to match baked view "${name}".`)
      }
    }
    views[name] = view
  }
  if (!foundAny) return null
  return { mode, meta, views }
}

function pointInPolygon(x: number, y: number, poly: number[][]) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1]
    const xj = poly[j][0], yj = poly[j][1]
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-9) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/**
 * Surgically paints a semantic class onto `<dir>/<view>.png` using `rect`, `circle`, `polygon`, or `flood`.
 * Automatically initializes an `override` mask directory when `dir/mask.json` does not yet exist.
 */
export function patchSemanticMask(dir: string, opts: MaskPatch): PatchedMask {
  const maskDir = resolve(dir)
  const view = String(opts.view ?? '')
  if (!MASK_VIEWS.includes(view)) {
    throw new Error(`Invalid mask view "${view}". Expected one of: ${MASK_VIEWS.join(', ')}`)
  }
  const clsEntry = resolveMaskClass(opts.cls ?? opts.class)
  const op = String(opts.op ?? (opts.rect ? 'rect' : opts.circle ? 'circle' : opts.polygon ? 'polygon' : opts.seed ? 'flood' : ''))
  if (!['rect', 'circle', 'polygon', 'flood'].includes(op)) {
    throw new Error(`Invalid mask patch op "${op}". Expected rect, circle, polygon, or flood.`)
  }

  mkdirSync(maskDir, { recursive: true })
  const jsonPath = join(maskDir, 'mask.json')
  let meta: MaskManifest = existsSync(jsonPath)
    ? JSON.parse(readFileSync(jsonPath, 'utf8'))
    : {
        version: 1,
        mode: opts.mode === 'full' ? 'full' : 'override',
        assetId: opts.assetId ?? 'asset',
        assetType: opts.assetType ?? 'vehicle',
        yAxis: 'bottom-up (matches detailAtlas tx,ty)',
        views: {},
        classes: Object.fromEntries(MASK_CLASSES.map((c) => [c.name, { id: c.id, rgba: c.rgba, aliases: c.aliases }])),
      }

  const pngPath = join(maskDir, `${view}.png`)
  let W = (opts.viewDims as MaskManifest['views'] | undefined)?.[view]?.W ?? meta.views?.[view]?.W ?? 0
  let H = (opts.viewDims as MaskManifest['views'] | undefined)?.[view]?.H ?? meta.views?.[view]?.H ?? 0
  let rgba: Uint8Array<ArrayBuffer>
  if (existsSync(pngPath)) {
    const png = readPng(readFileSync(pngPath))
    W = png.width
    H = png.height
    rgba = Uint8Array.from(png.data)
  } else {
    if (!W || !H) {
      throw new Error(`Mask PNG ${pngPath} does not exist yet and no viewDims.{${view}: {W, H}} were provided. Run --export-masks or bake with --provenance first.`)
    }
    rgba = new Uint8Array(W * H * 4)
  }

  meta.views[view] = { W, H }
  const [cr, cg, cb, ca] = clsEntry.rgba
  let patchedPixels = 0
  const paint = (t: number) => {
    const o = t * 4
    rgba[o] = cr; rgba[o + 1] = cg; rgba[o + 2] = cb; rgba[o + 3] = ca
    patchedPixels++
  }

  if (op === 'rect') {
    const [rx0, ry0, rx1, ry1] = opts.rect as number[] // `op: 'rect'` without one throws here
    const x0 = Math.max(0, Math.min(W - 1, Math.floor(Math.min(rx0, rx1))))
    const x1 = Math.max(0, Math.min(W - 1, Math.ceil(Math.max(rx0, rx1))))
    const y0 = Math.max(0, Math.min(H - 1, Math.floor(Math.min(ry0, ry1))))
    const y1 = Math.max(0, Math.min(H - 1, Math.ceil(Math.max(ry0, ry1))))
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) paint(y * W + x)
    }
  } else if (op === 'circle') {
    const cx = Number((opts.circle as number[] | undefined)?.[0] ?? (opts.seed as number[] | undefined)?.[0])
    const cy = Number((opts.circle as number[] | undefined)?.[1] ?? (opts.seed as number[] | undefined)?.[1])
    const r = Math.max(0.5, Number((opts.circle as number[] | undefined)?.[2] ?? opts.radius ?? 4))
    const r2 = r * r
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) {
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r2) paint(y * W + x)
      }
    }
  } else if (op === 'polygon') {
    const poly = (opts.polygon as number[][] | undefined) ?? []
    if (poly.length < 3) throw new Error('polygon patch requires at least 3 [x, y] vertices')
    const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1])
    const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(W - 1, Math.ceil(Math.max(...xs)))
    const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(H - 1, Math.ceil(Math.max(...ys)))
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (pointInPolygon(x + 0.5, y + 0.5, poly)) paint(y * W + x)
      }
    }
  } else if (op === 'flood') {
    const sx = Math.max(0, Math.min(W - 1, Math.round((opts.seed as number[] | undefined)?.[0] ?? 0)))
    const sy = Math.max(0, Math.min(H - 1, Math.round((opts.seed as number[] | undefined)?.[1] ?? 0)))
    const maxR = opts.radius ? Math.max(1, Number(opts.radius)) : Infinity
    const maxR2 = maxR * maxR
    const startIdx = sy * W + sx
    const targetId = snapPixelToMaskId(rgba[startIdx * 4], rgba[startIdx * 4 + 1], rgba[startIdx * 4 + 2], rgba[startIdx * 4 + 3])
    const seen = new Uint8Array(W * H)
    const q = [startIdx]
    seen[startIdx] = 1
    for (let head = 0; head < q.length; head++) {
      const t = q[head], x = t % W, y = (t - x) / W
      paint(t)
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
        if ((nx - sx) ** 2 + (ny - sy) ** 2 > maxR2) continue
        const j = ny * W + nx
        if (seen[j]) continue
        const idJ = snapPixelToMaskId(rgba[j * 4], rgba[j * 4 + 1], rgba[j * 4 + 2], rgba[j * 4 + 3])
        if (idJ === targetId) {
          seen[j] = 1
          q.push(j)
        }
      }
    }
  }

  writeAtomic(pngPath, writePng(W, H, rgba))
  writeAtomic(jsonPath, JSON.stringify(meta, null, 2))
  const sheetViews: Record<string, MaskPicture> = {}
  for (const name of MASK_VIEWS) {
    const p = join(maskDir, `${name}.png`)
    if (!existsSync(p)) continue
    const png = name === view ? { width: W, height: H, data: rgba } : readPng(readFileSync(p))
    sheetViews[name] = { W: png.width, H: png.height, data: png.data }
  }
  renderContactSheet(maskDir, sheetViews)
  return { ok: true, dir: maskDir, view, class: clsEntry.name, classId: clsEntry.id, patchedPixels, width: W, height: H }
}

// ── CLI entry point ──

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const cmd = process.argv[2]
  const dir = process.argv[3]
  const arg = (name: string, fb = '') => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fb }
  if (cmd === 'inspect' && dir) {
    const loaded = readSemanticMasks(dir)
    if (!loaded) { console.error(`No semantic masks found in ${resolve(dir)}`); process.exit(1) }
    const summary: Record<string, ViewSize & { counts: Record<string, number> }> = {}
    for (const [name, v] of Object.entries(loaded.views)) {
      const counts: Record<string, number> = {}
      for (let i = 0; i < v.mask.length; i++) {
        const cn = maskClassName(v.mask[i])
        counts[cn] = (counts[cn] || 0) + 1
      }
      summary[name] = { W: v.W, H: v.H, counts }
    }
    console.log(JSON.stringify({ mode: loaded.mode, assetId: loaded.meta.assetId, views: summary }, null, 2))
  } else if (cmd === 'patch' && dir) {
    const view = arg('view')
    const cls = arg('class')
    const op = arg('op', '')
    const rectStr = arg('rect')
    const circleStr = arg('circle')
    const polyStr = arg('polygon')
    const seedStr = arg('seed')
    const res = patchSemanticMask(dir, {
      view,
      cls,
      op: op || undefined,
      ...(rectStr ? { rect: rectStr.split(',').map(Number) } : {}),
      ...(circleStr ? { circle: circleStr.split(',').map(Number) } : {}),
      ...(polyStr ? { polygon: JSON.parse(polyStr) } : {}),
      ...(seedStr ? { seed: seedStr.split(',').map(Number) } : {}),
      ...(arg('radius') ? { radius: Number(arg('radius')) } : {}),
    })
    console.log(JSON.stringify(res, null, 2))
  } else {
    console.error('usage: node sf/asset-masks.ts inspect <dir> | patch <dir> --view <front|rear|left|right|top> --class <cls> --rect x0,y0,x1,y1')
    process.exit(1)
  }
}

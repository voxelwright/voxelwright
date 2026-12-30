// Fictional vehicle brand badge assets and atlas stamping (#569).
// Loads transparent RGBA PNG emblems from engine/sf/badges/<brand>.png and composites them onto
// a car's detail atlas (sf/detail.ts, sf/bake-mesh.mjs) with area-averaged downsampling so thin
// chrome rings and hairlines stay crisp at 0.625 cm/texel.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { BRAND_IDS, brandForCar as uiBrandForCar, type BrandId } from '../page/brands.ts'
import type { Picture } from './shapes.ts'

const here = dirname(fileURLToPath(import.meta.url))
const BADGE_DIR = join(here, 'badges')

/** Supported fictional car brands whose emblems ship in engine/sf/badges/. */
export const BRANDS: readonly string[] = BRAND_IDS

/** A view of a car in its detail atlas. */
export type AtlasSlot = 'right' | 'left' | 'top' | 'front' | 'rear'

/** Detail atlas slot rectangles [x, y, w, h] matching sf/detail.ts & page/pieces.ts. */
export const ATLAS_SLOTS: Record<AtlasSlot, [x: number, y: number, w: number, h: number]> = {
  right: [0, 0, 1024, 320],
  left: [0, 328, 1024, 320],
  top: [0, 656, 1024, 384],
  front: [1032, 0, 384, 320],
  rear: [1032, 328, 384, 320],
}

/** Maps a vehicle library or fleet id to its fictional brand emblem, or null if none. */
export function brandForCar(id: string | null | undefined): BrandId | null {
  return uiBrandForCar(id)?.id ?? null
}

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Minimal zero-dependency 8-bit RGB/RGBA PNG reader for badge assets. */
function decodePng(bytes: Uint8Array): Picture {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const parts: Uint8Array[] = []
  let at = 8, width = 0, height = 0, bpp = 0
  while (at < bytes.length) {
    const n = view.getUint32(at)
    const name = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7])
    if (name === 'IHDR') {
      width = view.getUint32(at + 8)
      height = view.getUint32(at + 12)
      if (bytes[at + 16] !== 8 || (bytes[at + 17] !== 6 && bytes[at + 17] !== 2) || bytes[at + 20]) {
        throw new Error('badge PNG must be non-interlaced 8-bit RGB or RGBA')
      }
      bpp = bytes[at + 17] === 6 ? 4 : 3
    } else if (name === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + n))
    else if (name === 'IEND') break
    at += 12 + n
  }
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(parts))
  const data = new Uint8Array(width * height * 4)
  const line = new Uint8Array(stride), prev = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1), f = raw[from]
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      line[i] = raw[from + 1 + i] + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : 0)
    }
    for (let x = 0, o = y * width * 4; x < width; x++, o += 4) {
      data[o] = line[x * bpp]
      data[o + 1] = line[x * bpp + 1]
      data[o + 2] = line[x * bpp + 2]
      data[o + 3] = bpp === 4 ? line[x * bpp + 3] : 255
    }
    prev.set(line)
  }
  return { width, height, data }
}

/** A brand's emblem: straight alpha, sRGB. */
export interface BadgePicture extends Picture { brand: BrandId }

const cache = new Map<BrandId, BadgePicture>()

/**
 * Loads a cached transparent RGBA badge image for `'marconi'` or `'richter'`.
 * Returns `{ brand, width, height, data }` where `data` is straight-alpha RGBA sRGB.
 */
export function loadBadge(brand: BrandId): BadgePicture {
  if (!BRANDS.includes(brand)) throw new Error(`unknown badge brand "${brand}" (expected ${BRANDS.join(' or ')})`)
  if (!cache.has(brand)) {
    const bytes = readFileSync(join(BADGE_DIR, `${brand}.png`))
    cache.set(brand, { brand, ...decodePng(bytes) })
  }
  return cache.get(brand)!   // (put there above, if it was not there already)
}

/**
 * Samples a badge image at normalized UV `(u, v)` in `[0, 1]^2` with bilinear interpolation
 * in premultiplied alpha so transparent borders never bleed dark RGB into edges.
 */
function sampleBadgePremul(badge: Picture, u: number, v: number): [r: number, g: number, b: number, a: number] {
  if (u < 0 || v < 0 || u >= 1 || v >= 1) return [0, 0, 0, 0]
  const fx = u * badge.width - 0.5, fy = v * badge.height - 0.5
  const x0 = Math.floor(fx), y0 = Math.floor(fy)
  const ax = fx - x0, ay = fy - y0
  let pr = 0, pg = 0, pb = 0, pa = 0
  for (let k = 0; k < 4; k++) {
    const px = x0 + (k & 1), py = y0 + (k >> 1)
    if (px < 0 || py < 0 || px >= badge.width || py >= badge.height) continue
    const wt = (k & 1 ? ax : 1 - ax) * (k >> 1 ? ay : 1 - ay)
    const i = (py * badge.width + px) * 4
    const a = badge.data[i + 3] / 255
    pr += badge.data[i] * a * wt
    pg += badge.data[i + 1] * a * wt
    pb += badge.data[i + 2] * a * wt
    pa += a * wt
  }
  return [pr, pg, pb, pa]
}

/**
 * Maps slot-local normalized offset `(dx, dy)` in `[-1, 1]^2` around the badge center into
 * upright, viewer-oriented badge UV `(bu, bv)` for `front`, `rear`, or `top`.
 *
 * Atlas orientation (verified against page/pieces.ts `detailAt` & sf/detail.ts):
 * - `front`: atlas u runs car `-z..+z`, atlas v runs `+y` upward. Standing in front looking `-x`,
 *   viewer's right is `-z` (decreasing u) and viewer's down is `-y` (decreasing v).
 * - `rear`: atlas u runs car `-z..+z`, atlas v runs `+y` upward. Standing behind looking `+x`,
 *   viewer's right is `+z` (increasing u) and viewer's down is `-y` (decreasing v).
 * - `top`: atlas u runs car `-x..+x` (rear to nose), atlas v runs `-z..+z` (left to right).
 *   Standing in front of the hood looking toward `-x`, badge top is toward `-x` (decreasing u)
 *   and viewer's right is car `-z` (decreasing v).
 */
function slotUv(slot: AtlasSlot, dx: number, dy: number): [u: number, v: number] {
  if (slot === 'front') return [(1 - dx) * 0.5, (1 - dy) * 0.5]
  if (slot === 'rear') return [(1 + dx) * 0.5, (1 - dy) * 0.5]
  if (slot === 'top') return [(1 - dy) * 0.5, (1 + dx) * 0.5]
  return [(1 + dx) * 0.5, (1 - dy) * 0.5]
}

/**
 * Stamps `badge` onto a view slot (`'front' | 'rear' | 'top'`) in a straight-alpha RGBA detail atlas.
 *
 *   atlas          Uint8Array RGBA detail atlas buffer
 *   atlasW         atlas pixel width (e.g. DETAIL_SIZE[0] = 1416)
 *   slot           'front' | 'rear' | 'top' (or 'left' | 'right')
 *   viewW, viewH   active view dimensions in texels within the slot
 *   badge          loaded badge `{ width, height, data }` from `loadBadge(brand)`
 *   cx, cy         badge center in slot-local atlas coordinates
 *   sizePx         target stamp width in atlas texels (square by default)
 *   sizePy         optional target stamp height in atlas texels (defaults to `sizePx`)
 *
 * Returns the number of atlas texels updated.
 */
export function stampAtlasBadge(atlas: Uint8Array, atlasW: number, slot: AtlasSlot, viewW: number, viewH: number, badge: Picture | null | undefined, cx: number, cy: number, sizePx: number, sizePy = sizePx): number {
  const rect = ATLAS_SLOTS[slot]
  if (!rect) throw new Error(`unknown atlas slot "${slot}"`)
  if (!badge || sizePx <= 0 || sizePy <= 0) return 0
  const [sx, sy, sw, sh] = rect
  const maxW = Math.min(viewW, sw), maxH = Math.min(viewH, sh)
  const halfX = sizePx * 0.5, halfY = sizePy * 0.5
  const x0 = Math.max(0, Math.floor(cx - halfX))
  const x1 = Math.min(maxW - 1, Math.ceil(cx + halfX))
  const y0 = Math.max(0, Math.floor(cy - halfY))
  const y1 = Math.min(maxH - 1, Math.ceil(cy + halfY))

  // 4x4 supersampled box filter per destination texel keeps thin chrome rings & hairlines crisp.
  const SUB = 4, INV_N = 1 / (SUB * SUB)
  let stamped = 0
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let pr = 0, pg = 0, pb = 0, pa = 0
      for (let syi = 0; syi < SUB; syi++) {
        const dy = ((y + (syi + 0.5) / SUB) - cy) / halfY
        for (let sxi = 0; sxi < SUB; sxi++) {
          const dx = ((x + (sxi + 0.5) / SUB) - cx) / halfX
          const [bu, bv] = slotUv(slot, dx, dy)
          const s = sampleBadgePremul(badge, bu, bv)
          pr += s[0]; pg += s[1]; pb += s[2]; pa += s[3]
        }
      }
      const sa = Math.min(1, pa * INV_N)
      if (sa < 1e-3) continue
      const sr = (pr * INV_N) / sa
      const sg = (pg * INV_N) / sa
      const sb = (pb * INV_N) / sa
      const o = ((sy + y) * atlasW + sx + x) * 4
      const da = (atlas[o + 3] / 255) * (1 - sa)
      const outA = sa + da
      if (outA > 1e-4) {
        atlas[o] = Math.max(0, Math.min(255, Math.round((sr * sa + atlas[o] * da) / outA)))
        atlas[o + 1] = Math.max(0, Math.min(255, Math.round((sg * sa + atlas[o + 1] * da) / outA)))
        atlas[o + 2] = Math.max(0, Math.min(255, Math.round((sb * sa + atlas[o + 2] * da) / outA)))
        atlas[o + 3] = Math.max(0, Math.min(255, Math.round(Math.min(1, outA) * 255)))
        stamped++
      }
    }
  }
  return stamped
}

/** Where a badge goes on an atlas: `stampAtlasBadge`'s arguments of the same names. */
export interface BadgePlacement { slot: AtlasSlot; viewW: number; viewH: number; cx: number; cy: number; sizePx: number; sizePy?: number }

/**
 * Stamps a brand's emblem at multiple `{ slot, viewW, viewH, cx, cy, sizePx, sizePy? }` placements.
 * Shared helper for both `sf/detail.ts` and `sf/bake-mesh.mjs`.
 */
export function stampBrandBadges(atlas: Uint8Array, atlasW: number, brand: BrandId | null | undefined, placements: readonly BadgePlacement[] | null | undefined): number {
  if (!brand || !placements?.length) return 0
  const badge = loadBadge(brand)
  let total = 0
  for (const p of placements) {
    total += stampAtlasBadge(atlas, atlasW, p.slot, p.viewW, p.viewH, badge, p.cx, p.cy, p.sizePx, p.sizePy ?? p.sizePx)
  }
  return total
}

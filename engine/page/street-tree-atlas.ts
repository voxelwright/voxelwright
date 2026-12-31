// Deterministic procedural PBR texture atlas for realistic SF street trees (#2647).
// Synthesizes two mipmapped rgba8unorm textures on CPU (< 8 ms, zero network fetches, zero external assets):
//   - albedoTex:    sRGB base albedo/tint (RGB) + coverage-preserving alpha mask (A)
//   - normRoughTex: tangent-space normal XY (RG = 0.5 + 0.5*n.xy), roughness (B), micro-AO / translucency (A)
//
// 4x2 power-of-two tile grid (each tile aligns exactly on mip boundaries down to 1x2 texels):
//   Row 0: 0 broadleaf/plane sprig, 1 ficus glossy oval sprig, 2 gum/eucalyptus drooping sprig, 3 cypress needle spray
//   Row 1: 4 palm frond pinnae,     5 rough fissured bark (tileable), 6 tree-well soil+leaves (tileable), 7 concrete rim (tileable)

export type TreeAtlasTier = 'desktop' | 'phone'

export const TREE_ATLAS_COLS = 4
export const TREE_ATLAS_ROWS = 2
export const TREE_ATLAS_TILE_COUNT = TREE_ATLAS_COLS * TREE_ATLAS_ROWS

/** Atlas dimensions per performance tier: desktop 512x512 (~2.80 MB for 2 mipmapped textures), phone 256x256 (~0.70 MB). */
export const TREE_ATLAS_SIZES: Record<TreeAtlasTier, number> = {
  desktop: 512,
  phone: 256,
}

/** Semantic tile indices in the 4x2 atlas (col = idx & 3, row = idx >> 2). */
export const TREE_ATLAS_TILE = {
  broadleaf: 0,
  ficus: 1,
  gum: 2,
  cypress: 3,
  palm: 4,
  bark: 5,
  soil: 6,
  concrete: 7,
} as const

/** Alpha threshold used by both Castano coverage-preserving mip downsampling and the WGSL foliage alpha-clip shader. */
export const TREE_ALPHA_CUTOFF = 0.45

/** Tile inner gutter fraction (1/16 on each side -> inner span is 14/16 = 0.875 of each tile). */
export const TREE_ATLAS_GUTTER_FRAC = 1 / 16

export interface TreeAtlasMip {
  readonly level: number
  readonly width: number
  readonly height: number
  readonly albedo: Uint8Array<ArrayBuffer>
  readonly normRough: Uint8Array<ArrayBuffer>
}

export interface TreeAtlasCpuData {
  readonly size: number
  readonly mipCount: number
  readonly mips: readonly TreeAtlasMip[]
  /** Exact combined GPU byte size of both full-mip rgba8unorm textures. */
  readonly totalBytes: number
  /** Reference mip-0 alpha coverage fraction (>= TREE_ALPHA_CUTOFF) per foliage tile (0..4). */
  readonly foliageCoverage: readonly number[]
}

export interface TreeAtlasGpu {
  readonly size: number
  readonly mipCount: number
  readonly bytes: number
  readonly albedoTex: GPUTexture
  readonly normRoughTex: GPUTexture
  readonly albedoView: GPUTextureView
  readonly normRoughView: GPUTextureView
  readonly sampler: GPUSampler
  destroy(): void
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const clampByte = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0)
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}

// Precomputed sRGB <-> linear LUTs (zero Math.pow calls during texture synthesis or mip generation).
const SRGB_TO_LIN = new Float32Array(256)
for (let i = 0; i < 256; i++) SRGB_TO_LIN[i] = (i / 255) ** 2.2
const LIN_LUT_MAX = 4095
const LIN_TO_SRGB = new Uint8Array(LIN_LUT_MAX + 1)
for (let i = 0; i <= LIN_LUT_MAX; i++) LIN_TO_SRGB[i] = Math.round((i / LIN_LUT_MAX) ** (1 / 2.2) * 255)
const linToSrgbByte = (lin: number): number =>
  lin <= 0 ? 0 : lin >= 1 ? 255 : LIN_TO_SRGB[(lin * LIN_LUT_MAX + 0.5) | 0]

// Fast integer hash -> [0, 1), plus 256-entry permutation LUT for zero-modulo periodic noise.
function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) * (1 / 4294967296)
}
const PERM = new Uint8Array(512)
const VAL_LUT = new Float32Array(256)
for (let i = 0; i < 256; i++) {
  const p = (Math.imul(i, 167) + 43) & 255
  PERM[i] = PERM[i + 256] = p
  VAL_LUT[i] = hash2(i, p, 991)
}

// Fast power-of-two periodic 2D value noise (zero modulo/division; px and py must be powers of two).
function periodicNoise(u: number, v: number, px: number, py: number, seed: number): number {
  const mx = px - 1, my = py - 1
  const fx = u * px
  const fy = v * py
  const x0 = fx | 0
  const y0 = fy | 0
  const tx = fx - x0
  const ty = fy - y0
  const sx = tx * tx * (3 - 2 * tx)
  const sy = ty * ty * (3 - 2 * ty)
  const ix0 = x0 & mx, ix1 = (x0 + 1) & mx
  const iy0 = y0 & my, iy1 = (y0 + 1) & my
  const s = seed & 255
  const py0 = PERM[(iy0 + s) & 255]
  const py1 = PERM[(iy1 + s) & 255]
  const a = VAL_LUT[PERM[(ix0 + py0) & 255]]
  const b = VAL_LUT[PERM[(ix1 + py0) & 255]]
  const c = VAL_LUT[PERM[(ix0 + py1) & 255]]
  const d = VAL_LUT[PERM[(ix1 + py1) & 255]]
  const ab = a + (b - a) * sx
  const cd = c + (d - c) * sx
  return ab + (cd - ab) * sy
}

function periodicFbm3(u: number, v: number, px: number, py: number, seed: number): number {
  return (
    periodicNoise(u, v, px, py, seed) * 0.57 +
    periodicNoise(u, v, px << 1, py << 1, seed + 53) * 0.29 +
    periodicNoise(u, v, px << 2, py << 2, seed + 109) * 0.14
  )
}

interface TileCanvas {
  readonly tw: number
  readonly th: number
  readonly x0: number
  readonly y0: number
  readonly stride: number
  readonly alb: Uint8Array<ArrayBuffer>
  readonly nr: Uint8Array<ArrayBuffer>
}

function makeTileCanvas(
  tileIdx: number,
  size: number,
  alb: Uint8Array<ArrayBuffer>,
  nr: Uint8Array<ArrayBuffer>,
): TileCanvas {
  const tw = size / TREE_ATLAS_COLS
  const th = size / TREE_ATLAS_ROWS
  return { tw, th, x0: (tileIdx & 3) * tw, y0: (tileIdx >> 2) * th, stride: size, alb, nr }
}

/** Alpha-over stamps one pixel into a foliage tile (linear RGB -> sRGB LUT, unit normal XY, rough, translucency). */
function blendPixel(
  tc: TileCanvas,
  lx: number,
  ly: number,
  linR: number,
  linG: number,
  linB: number,
  alpha: number,
  nx: number,
  ny: number,
  rough: number,
  trans: number,
): void {
  const o = ((tc.y0 + ly) * tc.stride + (tc.x0 + lx)) * 4
  const alb = tc.alb
  const nr = tc.nr
  const a = alpha > 1 ? 1 : alpha
  const prevA = alb[o + 3] * (1 / 255)
  const outA = a + prevA * (1 - a)
  if (outA <= 1e-4) return
  if (prevA <= 0.005 || a >= 0.995) {
    alb[o] = linToSrgbByte(linR)
    alb[o + 1] = linToSrgbByte(linG)
    alb[o + 2] = linToSrgbByte(linB)
    alb[o + 3] = clampByte(outA * 255)
    const nLen2 = nx * nx + ny * ny
    const nScale = nLen2 > 0.9025 ? 0.95 / Math.sqrt(nLen2) : 1
    nr[o] = clampByte((nx * nScale * 0.5 + 0.5) * 255)
    nr[o + 1] = clampByte((ny * nScale * 0.5 + 0.5) * 255)
    nr[o + 2] = clampByte(rough * 255)
    nr[o + 3] = clampByte(trans * 255)
    return
  }
  const wNew = a / outA
  const wOld = 1 - wNew
  alb[o] = linToSrgbByte(linR * wNew + SRGB_TO_LIN[alb[o]] * wOld)
  alb[o + 1] = linToSrgbByte(linG * wNew + SRGB_TO_LIN[alb[o + 1]] * wOld)
  alb[o + 2] = linToSrgbByte(linB * wNew + SRGB_TO_LIN[alb[o + 2]] * wOld)
  alb[o + 3] = clampByte(outA * 255)

  const bNx = nx * wNew + (nr[o] * (1 / 127.5) - 1) * wOld
  const bNy = ny * wNew + (nr[o + 1] * (1 / 127.5) - 1) * wOld
  const nLen2 = bNx * bNx + bNy * bNy
  const nScale = nLen2 > 0.9025 ? 0.95 / Math.sqrt(nLen2) : 1
  nr[o] = clampByte((bNx * nScale * 0.5 + 0.5) * 255)
  nr[o + 1] = clampByte((bNy * nScale * 0.5 + 0.5) * 255)
  nr[o + 2] = clampByte((rough * wNew + nr[o + 2] * (1 / 255) * wOld) * 255)
  nr[o + 3] = clampByte((trans * wNew + nr[o + 3] * (1 / 255) * wOld) * 255)
}

/** Draws a tapered olive-green palm rachis midrib segment inside the tile gutter (used strictly on palm fronds). */
function drawPalmRachis(
  tc: TileCanvas,
  ux0: number,
  uy0: number,
  ux1: number,
  uy1: number,
  r0: number,
  r1: number,
): void {
  const px0 = ux0 * tc.tw, py0 = uy0 * tc.th
  const px1 = ux1 * tc.tw, py1 = uy1 * tc.th
  const dx = px1 - px0, dy = py1 - py0
  const len2 = Math.max(dx * dx + dy * dy, 1e-4)
  const invLen = 1 / Math.sqrt(len2)
  const tx = dx * invLen, ty = dy * invLen
  const rad0 = r0 * tc.tw, rad1 = r1 * tc.tw
  const gx = Math.max(2, Math.ceil(tc.tw * TREE_ATLAS_GUTTER_FRAC))
  const gy = Math.max(2, Math.ceil(tc.th * TREE_ATLAS_GUTTER_FRAC))
  const pad = Math.ceil(Math.max(rad0, rad1) + 2)
  const minX = Math.max(gx, Math.floor(Math.min(px0, px1) - pad))
  const maxX = Math.min(tc.tw - 1 - gx, Math.ceil(Math.max(px0, px1) + pad))
  const minY = Math.max(gy, Math.floor(Math.min(py0, py1) - pad))
  const maxY = Math.min(tc.th - 1 - gy, Math.ceil(Math.max(py0, py1) + pad))

  for (let y = minY; y <= maxY; y++) {
    const ry = y + 0.5 - py0
    for (let x = minX; x <= maxX; x++) {
      const rx = x + 0.5 - px0
      const t = clamp01((rx * dx + ry * dy) / len2)
      const cx = rx - dx * t, cy = ry - dy * t
      const rad = rad0 + (rad1 - rad0) * t
      const lim = rad + 1.1
      const d2 = cx * cx + cy * cy
      if (d2 > lim * lim) continue
      const dist = Math.sqrt(d2)
      const alpha = 1 - smoothstep(rad - 0.6, rad + 0.9, dist)
      if (alpha <= 0.004) continue
      const perp = (cx * -ty + cy * tx) / Math.max(rad, 0.5)
      const nx = -ty * perp * 0.65
      const ny = tx * perp * 0.65
      const light = (0.74 + 0.26 * Math.sqrt(Math.max(0, 1 - perp * perp))) * (1 - 0.22 * t * t)
      // Natural olive-green fibrous palm stalk tapering smoothly into darker frond tip (never bright reddish-brown)
      blendPixel(tc, x, y, 0.44 * light, 0.52 * light, 0.26 * light, alpha, nx, ny, 0.68, 0.24)
    }
  }
}

interface LeafStamp {
  readonly cx: number
  readonly cy: number
  readonly angle: number
  readonly len: number
  readonly wid: number
  readonly kind: 0 | 1 | 2 | 3 | 4 // 0=lobed, 1=oval, 2=willow, 3=needle, 4=pinna
  readonly tintR: number
  readonly tintG: number
  readonly tintB: number
  readonly rough: number
  readonly trans: number
  readonly serration: number
  readonly curve: number
}

// Fast smooth bump for midrib/vein ridges (approximates exp(-x) without transcendental call).
const fastFalloff = (x: number): number => 1 / (1 + x + 0.5 * x * x)

/** Rasterizes a single botanical leaf blade into its tight AABB with veins, cup normal, serration, and AO. */
function drawLeaf(tc: TileCanvas, lf: LeafStamp): void {
  const ox = lf.cx * tc.tw
  const oy = lf.cy * tc.th
  const lenPx = lf.len * tc.tw
  const widPx = lf.wid * tc.tw
  const invLen = 1 / lenPx
  const invWid = 1 / widPx
  const ca = Math.cos(lf.angle)
  const sa = Math.sin(lf.angle)
  const gx = Math.max(2, Math.ceil(tc.tw * TREE_ATLAS_GUTTER_FRAC))
  const gy = Math.max(2, Math.ceil(tc.th * TREE_ATLAS_GUTTER_FRAC))
  // Tight oriented AABB of the leaf segment from (0..lenPx) x (-widPx..widPx)
  const ex = ox + ca * lenPx, ey = oy + sa * lenPx
  const padW = widPx * (1.25 + Math.abs(lf.curve)) + 2
  const minX = Math.max(gx, Math.floor(Math.min(ox, ex) - padW))
  const maxX = Math.min(tc.tw - 1 - gx, Math.ceil(Math.max(ox, ex) + padW))
  const minY = Math.max(gy, Math.floor(Math.min(oy, ey) - padW))
  const maxY = Math.min(tc.th - 1 - gy, Math.ceil(Math.max(oy, ey) + padW))
  const kind = lf.kind

  for (let y = minY; y <= maxY; y++) {
    const dy = y + 0.5 - oy
    const dySa = dy * sa
    const dyCa = dy * ca
    for (let x = minX; x <= maxX; x++) {
      const dx = x + 0.5 - ox
      const along = (dx * ca + dySa) * invLen
      if (along < -0.05 || along > 1.05) continue
      const t = along < 0 ? 0 : along > 1 ? 1 : along
      const across = (-dx * sa + dyCa) * invWid - lf.curve * t * t
      const absV = across < 0 ? -across : across

      // Smooth parabolic arch 4*t*(1-t) approximates sin(pi*t) closely with zero trig calls.
      const arch = 4 * t * (1 - t)
      const archSoft = Math.sqrt(arch)
      let halfW = 0
      if (kind === 0) {
        // 5-lobed London plane / broadleaf contour
        const lobePhase = t * 5.2 - 0.36
        const lobeFrac = lobePhase - Math.floor(lobePhase)
        const lobeWave = 0.76 + 0.28 * (1 - 4 * (lobeFrac - 0.5) * (lobeFrac - 0.5))
        const toothFrac = (t * 14) - Math.floor(t * 14)
        const teeth = 1 + lf.serration * (1 - 4 * (toothFrac - 0.5) * (toothFrac - 0.5))
        halfW = (archSoft * 0.65 + arch * 0.35) * lobeWave * teeth * (1 - 0.14 * t)
      } else if (kind === 1) {
        // Full glossy ficus/magnolia oval blade
        halfW = (archSoft * 0.62 + arch * 0.38) * (0.96 + 0.10 * (1 - 2 * Math.abs(t - 0.42)))
      } else if (kind === 2) {
        // Narrow arching eucalyptus/gum lance blade
        halfW = (arch * 0.72 + archSoft * 0.28) * (1.08 - 0.34 * t)
      } else if (kind === 3) {
        // Feathery cypress needle spray fan with crisp jagged edge notches
        const nf = (t * 9.5 + absV * 1.4)
        const nFrac = nf - Math.floor(nf)
        const notch = 0.72 + 0.30 * (1 - 2 * Math.abs(nFrac - 0.5))
        halfW = archSoft * (0.72 + 0.42 * t) * notch
      } else {
        // Crisp tapered palm leaflet (pinna): smooth spear tapering cleanly to a fine pointed tip (halfW(1) = 0).
        halfW = (0.46 + 0.82 * arch) * (1 - t * t)
      }

      if (along < 0) halfW *= Math.max(0, 1 + along * 20)
      else if (along > 1) halfW *= Math.max(0, 1 - (along - 1) * 20)

      const marginPx = (halfW - absV) * widPx
      if (marginPx < -1.0) continue
      const alpha = marginPx >= 0.85 ? 1 : smoothstep(-0.9, 0.85, marginPx)
      if (alpha <= 0.004) continue

      const vNorm = absV / (halfW > 0.08 ? halfW : 0.08)
      const vNormC = vNorm > 1 ? 1 : vNorm
      const midrib = fastFalloff(absV * absV * 44)
      const latP = t * 10.5 - absV * 2.2
      const latD = latP - Math.round(latP)
      const lateral = fastFalloff(latD * latD * 32) * (1 - vNormC * 0.65)
      const vein = midrib * 0.85 + lateral * 0.35

      const signV = across >= 0 ? 1 : -1
      const localNx = 0.36 * (t - 0.45)
      const localNy = signV * (0.42 * vNormC + 0.18 * midrib * (1 - vNormC) + lateral * 0.12)
      const nx = localNx * ca - localNy * sa
      const ny = localNx * sa + localNy * ca

      const tipDark = kind === 4 ? 1 - 0.16 * smoothstep(0.55, 1.0, t) : 1
      const baseAo = (0.76 + 0.24 * (t > 0.55 ? 1 : t / 0.55)) * tipDark
      const shade = baseAo * (1 + 0.08 * vNormC - 0.06 * midrib)
      const veinWarm = (vein > 1 ? 1 : vein) * (kind === 4 ? 0.05 * (1 - 0.75 * t) : 0.08)
      const linR = clamp01(lf.tintR * shade + veinWarm * 0.9)
      const linG = clamp01(lf.tintG * shade + veinWarm * 1.1)
      const linB = clamp01(lf.tintB * shade + veinWarm * 0.3)

      const rough = clamp01(lf.rough + vein * 0.05 - vNormC * 0.03)
      const trans = clamp01(lf.trans * (0.68 + 0.36 * vNormC) * (1 - 0.42 * midrib))
      blendPixel(tc, x, y, linR, linG, linB, alpha, nx, ny, rough, trans)
    }
  }
}

/** Fast 2-pass cardinal RGB dilation into transparent edge pixels so bilinear filtering never bleeds dark fringes. */
function dilateFoliageRgb(tc: TileCanvas): void {
  const { tw, th, x0, y0, stride, alb, nr } = tc
  const filled = new Uint8Array(tw * th)
  const next = new Uint8Array(tw * th)
  for (let y = 0; y < th; y++) {
    const rowAlb = (y0 + y) * stride + x0
    const rowM = y * tw
    for (let x = 0; x < tw; x++) {
      filled[rowM + x] = alb[(rowAlb + x) * 4 + 3] > 10 ? 1 : 0
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    next.set(filled)
    for (let y = 1; y < th - 1; y++) {
      const rowM = y * tw
      const rowAlb = (y0 + y) * stride + x0
      for (let x = 1; x < tw - 1; x++) {
        if (filled[rowM + x]) continue
        let rS = 0, gS = 0, bS = 0, nxS = 0, nyS = 0, roS = 0, trS = 0, cnt = 0
        if (filled[rowM + x - 1]) {
          const no = (rowAlb + x - 1) * 4
          rS += alb[no]; gS += alb[no + 1]; bS += alb[no + 2]; nxS += nr[no]; nyS += nr[no + 1]; roS += nr[no + 2]; trS += nr[no + 3]; cnt++
        }
        if (filled[rowM + x + 1]) {
          const no = (rowAlb + x + 1) * 4
          rS += alb[no]; gS += alb[no + 1]; bS += alb[no + 2]; nxS += nr[no]; nyS += nr[no + 1]; roS += nr[no + 2]; trS += nr[no + 3]; cnt++
        }
        if (filled[rowM - tw + x]) {
          const no = (rowAlb - stride + x) * 4
          rS += alb[no]; gS += alb[no + 1]; bS += alb[no + 2]; nxS += nr[no]; nyS += nr[no + 1]; roS += nr[no + 2]; trS += nr[no + 3]; cnt++
        }
        if (filled[rowM + tw + x]) {
          const no = (rowAlb + stride + x) * 4
          rS += alb[no]; gS += alb[no + 1]; bS += alb[no + 2]; nxS += nr[no]; nyS += nr[no + 1]; roS += nr[no + 2]; trS += nr[no + 3]; cnt++
        }
        if (cnt > 0) {
          const inv = 1 / cnt
          const o = (rowAlb + x) * 4
          alb[o] = (rS * inv + 0.5) | 0
          alb[o + 1] = (gS * inv + 0.5) | 0
          alb[o + 2] = (bS * inv + 0.5) | 0
          nr[o] = (nxS * inv + 0.5) | 0
          nr[o + 1] = (nyS * inv + 0.5) | 0
          nr[o + 2] = (roS * inv + 0.5) | 0
          nr[o + 3] = (trS * inv + 0.5) | 0
          next[rowM + x] = 1
        }
      }
    }
    filled.set(next)
  }
}

/**
 * Paints a dense, organically clustered botanical leaf spray of `count` fine individual leaves (~8-15 cm real-world
 * scale) layered back-to-front with zero painted brown twigs (3D dark-bark boughs supply all visible woody limbs).
 */
function paintFineLeafCluster(
  tc: TileCanvas,
  cfg: {
    readonly count: number
    readonly kind: 0 | 1 | 2 | 3
    readonly seed: number
    readonly lenMin: number
    readonly lenMax: number
    readonly widMin: number
    readonly widMax: number
    readonly baseR: number
    readonly baseG: number
    readonly baseB: number
    readonly rough: number
    readonly trans: number
    readonly serration: number
    readonly droopBias: number // 0 = radial outward rosette, 1 = hanging eucalyptus spray
    readonly curveAmt: number
  },
): void {
  // 5 organic sub-cluster focal nodes arranged cleanly inside the inner tile region for natural leafy clumps
  const hubs: readonly [number, number, number][] = [
    [0.50, 0.52, 0.24],
    [0.33, 0.42, 0.18],
    [0.67, 0.44, 0.18],
    [0.38, 0.67, 0.17],
    [0.62, 0.66, 0.17],
  ]

  // Sort strictly back-to-front by layer index so deeper shadowed interior leaves sit beneath sunlit outer blades.
  for (let i = 0; i < cfg.count; i++) {
    const layer = i / Math.max(1, cfg.count - 1) // 0 = deep interior shadow, 1 = front sunlit outer foliage
    const h0 = hash2(i, 1, cfg.seed)
    const h1 = hash2(i, 2, cfg.seed)
    const h2 = hash2(i, 3, cfg.seed)
    const h3 = hash2(i, 4, cfg.seed)
    const h4 = hash2(i, 5, cfg.seed)
    const h5 = hash2(i, 6, cfg.seed)

    const hub = hubs[i % hubs.length]
    const theta = (i * 2.399963229728653) + (h0 - 0.5) * 0.65
    // Keep outer leaves well inside tile gutters so silhouettes stay organically feathery with zero clipped boxes
    const radialFrac = Math.sqrt(0.08 + 0.88 * h1)
    const spreadR = hub[2] * (0.72 + 0.36 * layer)
    const cx = clamp01(hub[0] + Math.cos(theta) * spreadR * radialFrac)
    const cy = clamp01(hub[1] + Math.sin(theta) * spreadR * radialFrac * (cfg.droopBias > 0.5 ? 1.18 : 0.96))

    // Outward leaf pointing angle relative to tile center (or gracefully drooping downward for eucalyptus)
    const outAngle = Math.atan2(cy - 0.48, cx - 0.50) + (h2 - 0.5) * 1.15
    const droopAngle = Math.PI * 0.5 + (cx - 0.50) * 1.15 + (h2 - 0.5) * 0.68
    const angle = outAngle * (1 - cfg.droopBias) + droopAngle * cfg.droopBias

    const len = cfg.lenMin + (cfg.lenMax - cfg.lenMin) * (0.35 + 0.65 * h3)
    const wid = cfg.widMin + (cfg.widMax - cfg.widMin) * (0.35 + 0.65 * h4)

    // Back-to-front micro-AO & natural leaf-to-leaf olive/forest/sage botanical variation
    const depthShade = 0.50 + 0.50 * (0.35 * layer + 0.65 * Math.sqrt(layer))
    const warmShift = (h5 - 0.5) * 0.14
    const valShift = 0.90 + 0.20 * h0
    const shade = depthShade * valShift

    const curve = cfg.droopBias > 0.5
      ? (cx < 0.5 ? -1 : 1) * cfg.curveAmt * (0.6 + 0.6 * h3)
      : (h3 - 0.5) * 2 * cfg.curveAmt

    drawLeaf(tc, {
      cx,
      cy,
      angle,
      len,
      wid,
      kind: cfg.kind,
      tintR: clamp01(shade * (cfg.baseR + warmShift * 0.85)),
      tintG: clamp01(shade * (cfg.baseG + warmShift * 0.45)),
      tintB: clamp01(shade * (cfg.baseB - warmShift * 0.55)),
      rough: cfg.rough,
      trans: clamp01(cfg.trans * (0.72 + 0.28 * layer)),
      serration: cfg.serration,
      curve,
    })
  }
  dilateFoliageRgb(tc)
}

function paintBroadleafTile(tc: TileCanvas): void {
  // 56 finely scaled overlapping lobed/serrated broadleaf & London plane leaves (~10-15 cm real-world scale, zero brown twigs)
  paintFineLeafCluster(tc, {
    count: 56,
    kind: 0,
    seed: 101,
    lenMin: 0.145,
    lenMax: 0.215,
    widMin: 0.072,
    widMax: 0.104,
    baseR: 0.80,
    baseG: 0.90,
    baseB: 0.72,
    rough: 0.64,
    trans: 0.88,
    serration: 0.09,
    droopBias: 0.0,
    curveAmt: 0.08,
  })
}

function paintFicusTile(tc: TileCanvas): void {
  // 68 dense overlapping fine glossy oval ficus/magnolia leaves (zero brown twigs)
  paintFineLeafCluster(tc, {
    count: 68,
    kind: 1,
    seed: 202,
    lenMin: 0.120,
    lenMax: 0.180,
    widMin: 0.056,
    widMax: 0.082,
    baseR: 0.72,
    baseG: 0.89,
    baseB: 0.70,
    rough: 0.52,
    trans: 0.76,
    serration: 0.0,
    droopBias: 0.0,
    curveAmt: 0.06,
  })
}

function paintGumTile(tc: TileCanvas): void {
  // 58 fine narrow sickle-curved drooping eucalyptus willow leaves in airy silvery blue-green sprays
  paintFineLeafCluster(tc, {
    count: 58,
    kind: 2,
    seed: 303,
    lenMin: 0.175,
    lenMax: 0.275,
    widMin: 0.036,
    widMax: 0.052,
    baseR: 0.74,
    baseG: 0.90,
    baseB: 0.84,
    rough: 0.66,
    trans: 0.82,
    serration: 0.0,
    droopBias: 0.84,
    curveAmt: 0.24,
  })
}

function paintCypressTile(tc: TileCanvas): void {
  // 62 layered feathery coastal Monterey cypress needle fan clusters (zero brown twigs)
  paintFineLeafCluster(tc, {
    count: 62,
    kind: 3,
    seed: 404,
    lenMin: 0.135,
    lenMax: 0.205,
    widMin: 0.064,
    widMax: 0.092,
    baseR: 0.68,
    baseG: 0.86,
    baseB: 0.80,
    rough: 0.76,
    trans: 0.56,
    serration: 0.0,
    droopBias: 0.10,
    curveAmt: 0.06,
  })
}

function paintPalmTile(tc: TileCanvas): void {
  // Keep rachis and all pointed pinnae strictly inside the tile interior (uy in [0.105, 0.868]) so alpha hits
  // 0.0 well inside the gutter on all 4 sides across mips 0..2, eliminating any pale horizontal cut-end band.
  drawPalmRachis(tc, 0.50, 0.112, 0.50, 0.805, 0.024, 0.003)

  const pairs = 24
  for (let i = 0; i < pairs; i++) {
    const t = i / (pairs - 1)
    const cy = 0.125 + t * 0.670
    const env = Math.sqrt(Math.max(0.04, 4 * (0.06 + 0.88 * t) * (1 - (0.06 + 0.88 * t))))
    const tipShrink = 1 - 0.62 * t * t
    const len = (0.22 + 0.30 * env) * tipShrink
    const wid = (0.032 + 0.012 * env) * (1 - 0.30 * t * t)
    const splayDeg = 44 + 24 * t
    // Lush sunlit mid-frond tapering to deeper botanical green at the outer drooping tip (zero pale highlight band).
    const shade = 0.76 + 0.14 * env - 0.14 * t * t
    for (const side of [-1, 1] as const) {
      const h = hash2(i, side + 2, 505)
      const angleDeg = side > 0 ? splayDeg + (h - 0.5) * 5 : 180 - splayDeg + (h - 0.5) * 5
      drawLeaf(tc, {
        cx: 0.50 + side * 0.010, cy, angle: (angleDeg * Math.PI) / 180, len, wid, kind: 4,
        tintR: shade * (0.78 + (h - 0.5) * 0.06), tintG: shade * (0.90 + (h - 0.5) * 0.05), tintB: shade * (0.70 - (h - 0.5) * 0.04),
        rough: 0.56, trans: 0.82 * (1 - 0.15 * t), serration: 0, curve: side * -0.12 * (0.6 + 0.4 * env),
      })
    }
  }
  for (const [deg, len, wid] of [[78, 0.112, 0.021], [90, 0.128, 0.022], [102, 0.112, 0.021]] as const) {
    drawLeaf(tc, {
      cx: 0.50, cy: 0.790, angle: (deg * Math.PI) / 180, len, wid, kind: 4,
      tintR: 0.60, tintG: 0.74, tintB: 0.54, rough: 0.58, trans: 0.72, serration: 0, curve: 0,
    })
  }
  dilateFoliageRgb(tc)
}

/** Writes periodic heightfield + packed sRGB/rough/AO into tile + wrapped 1/16 gutter (zero per-pixel object allocs). */
function finalizeSeamlessTile(
  tc: TileCanvas,
  gx: number,
  gy: number,
  iw: number,
  ih: number,
  heightBuf: Float32Array,
  rByte: Uint8Array,
  gByte: Uint8Array,
  bByte: Uint8Array,
  roughByte: Uint8Array,
  aoByte: Uint8Array,
  normalStrength: number,
): void {
  const { tw, th, x0, y0, stride, alb, nr } = tc
  for (let ly = 0; ly < th; ly++) {
    const iy = (((ly - gy) % ih) + ih) % ih
    const iyPrev = iy > 0 ? iy - 1 : ih - 1
    const iyNext = iy + 1 < ih ? iy + 1 : 0
    const rowCur = iy * iw
    const rowPrev = iyPrev * iw
    const rowNext = iyNext * iw
    const outRow = (y0 + ly) * stride + x0
    for (let lx = 0; lx < tw; lx++) {
      const ix = (((lx - gx) % iw) + iw) % iw
      const ixPrev = ix > 0 ? ix - 1 : iw - 1
      const ixNext = ix + 1 < iw ? ix + 1 : 0
      const k = rowCur + ix

      const dhdx = (heightBuf[rowCur + ixNext] - heightBuf[rowCur + ixPrev]) * normalStrength
      const dhdy = (heightBuf[rowNext + ix] - heightBuf[rowPrev + ix]) * normalStrength
      const invL = 1 / Math.sqrt(dhdx * dhdx + dhdy * dhdy + 1)

      const o = (outRow + lx) * 4
      alb[o] = rByte[k]
      alb[o + 1] = gByte[k]
      alb[o + 2] = bByte[k]
      alb[o + 3] = 255

      nr[o] = clampByte((-dhdx * invL * 0.5 + 0.5) * 255)
      nr[o + 1] = clampByte((-dhdy * invL * 0.5 + 0.5) * 255)
      nr[o + 2] = roughByte[k]
      nr[o + 3] = aoByte[k]
    }
  }
}

function paintBarkTile(tc: TileCanvas): void {
  const gx = Math.max(1, Math.round(tc.tw * TREE_ATLAS_GUTTER_FRAC))
  const gy = Math.max(1, Math.round(tc.th * TREE_ATLAS_GUTTER_FRAC))
  const iw = tc.tw - 2 * gx, ih = tc.th - 2 * gy
  const n = iw * ih
  const heightBuf = new Float32Array(n)
  const rByte = new Uint8Array(n), gByte = new Uint8Array(n), bByte = new Uint8Array(n)
  const roughByte = new Uint8Array(n), aoByte = new Uint8Array(n)

  for (let iy = 0; iy < ih; iy++) {
    const v = (iy + 0.5) / ih
    const row = iy * iw
    for (let ix = 0; ix < iw; ix++) {
      const u = (ix + 0.5) / iw
      const warpU = u + 1 + (periodicNoise(u, v, 4, 4, 17) - 0.5) * 0.085
      const wu = warpU - (warpU | 0)
      const ridge1 = Math.abs(periodicNoise(wu, v, 16, 4, 37) * 2 - 1)
      const ridge2 = Math.abs(periodicNoise((wu + 0.13) - ((wu + 0.13) | 0), v, 32, 8, 71) * 2 - 1)
      const plate = periodicFbm3(wu, v, 8, 8, 113)
      const lenticel = smoothstep(0.76, 0.94, periodicNoise(u, v, 8, 32, 151))
      const fine = periodicNoise(u, v, 32, 32, 193)

      const furrow = smoothstep(0.08, 0.58, ridge1 * 0.68 + ridge2 * 0.32)
      const h = clamp01(furrow * 0.72 + plate * 0.18 + fine * 0.10 - lenticel * 0.22)
      const ao = clamp01(0.34 + 0.66 * smoothstep(0.08, 0.72, h))
      const val = 0.42 + 0.54 * h
      const warm = 0.96 + 0.08 * plate

      const k = row + ix
      heightBuf[k] = h
      rByte[k] = linToSrgbByte(val * warm * 1.04)
      gByte[k] = linToSrgbByte(val * 0.97)
      bByte[k] = linToSrgbByte(val * 0.88)
      roughByte[k] = clampByte(clamp01(0.94 - 0.10 * furrow + (fine - 0.5) * 0.04) * 255)
      aoByte[k] = clampByte(ao * 255)
    }
  }
  finalizeSeamlessTile(tc, gx, gy, iw, ih, heightBuf, rByte, gByte, bByte, roughByte, aoByte, 5.5)
}

function paintSoilTile(tc: TileCanvas): void {
  const gx = Math.max(1, Math.round(tc.tw * TREE_ATLAS_GUTTER_FRAC))
  const gy = Math.max(1, Math.round(tc.th * TREE_ATLAS_GUTTER_FRAC))
  const iw = tc.tw - 2 * gx, ih = tc.th - 2 * gy
  const n = iw * ih
  const heightBuf = new Float32Array(n)
  const colR = new Float32Array(n), colG = new Float32Array(n), colB = new Float32Array(n)
  const roughBuf = new Float32Array(n), aoBuf = new Float32Array(n)

  for (let iy = 0; iy < ih; iy++) {
    const v = (iy + 0.5) / ih
    const row = iy * iw
    for (let ix = 0; ix < iw; ix++) {
      const u = (ix + 0.5) / iw
      const coarse = periodicFbm3(u, v, 8, 16, 21)
      const grain = periodicNoise(u, v, 32, 64, 83)
      const pebble = smoothstep(0.78, 0.94, periodicNoise(u, v, 16, 32, 149))
      const h = clamp01(coarse * 0.52 + grain * 0.28 + pebble * 0.20)
      const k = row + ix
      heightBuf[k] = h
      // Rich dark urban loam / organic mulch (~0.10-0.16 linear -> ~0.35-0.44 sRGB, never charcoal black!)
      colR[k] = 0.092 + 0.064 * coarse + 0.034 * pebble
      colG[k] = 0.072 + 0.050 * coarse + 0.030 * pebble
      colB[k] = 0.052 + 0.036 * coarse + 0.026 * pebble
      roughBuf[k] = clamp01(0.92 - 0.06 * pebble + (grain - 0.5) * 0.04)
      aoBuf[k] = clamp01(0.62 + 0.36 * h)
    }
  }

  // Stamp 28 crisp small scattered fallen leaf flecks directly into their tight periodic bounding boxes.
  for (let i = 0; i < 28; i++) {
    const fu = hash2(i, 1, 709)
    const fv = hash2(i, 2, 719)
    const rad = 0.026 + 0.024 * hash2(i, 3, 727)
    const ang = hash2(i, 4, 733) * Math.PI * 2
    const dry = hash2(i, 5, 739)
    const ca = Math.cos(ang), sa = Math.sin(ang)
    const radPxX = Math.ceil(rad * iw * 1.2)
    const radPxY = Math.ceil(rad * ih * 0.65)
    const cx = Math.floor(fu * iw), cy = Math.floor(fv * ih)
    const lr = 0.19 + 0.15 * dry, lg = 0.15 + 0.09 * (1 - dry * 0.35), lb = 0.060 + 0.035 * dry
    for (let oy = -radPxY; oy <= radPxY; oy++) {
      const iy = (((cy + oy) % ih) + ih) % ih
      const dv = (oy / ih) * 2
      const row = iy * iw
      for (let ox = -radPxX; ox <= radPxX; ox++) {
        const du = ox / iw
        const lx = (du * ca + dv * sa) / rad
        const ly = (-du * sa + dv * ca) / (rad * 0.52)
        const d2 = lx * lx + ly * ly
        if (d2 >= 1) continue
        const ix = (((cx + ox) % iw) + iw) % iw
        const w = smoothstep(1, 0.55, d2)
        const k = row + ix
        colR[k] += (lr - colR[k]) * w
        colG[k] += (lg - colG[k]) * w
        colB[k] += (lb - colB[k]) * w
        heightBuf[k] = clamp01(heightBuf[k] + 0.14 * w)
        roughBuf[k] += (0.74 - roughBuf[k]) * w
        aoBuf[k] += (0.86 - aoBuf[k]) * w
      }
    }
  }

  const rByte = new Uint8Array(n), gByte = new Uint8Array(n), bByte = new Uint8Array(n)
  const roughByte = new Uint8Array(n), aoByte = new Uint8Array(n)
  for (let k = 0; k < n; k++) {
    rByte[k] = linToSrgbByte(colR[k])
    gByte[k] = linToSrgbByte(colG[k])
    bByte[k] = linToSrgbByte(colB[k])
    roughByte[k] = clampByte(roughBuf[k] * 255)
    aoByte[k] = clampByte(aoBuf[k] * 255)
  }
  finalizeSeamlessTile(tc, gx, gy, iw, ih, heightBuf, rByte, gByte, bByte, roughByte, aoByte, 4.2)
}

function paintConcreteTile(tc: TileCanvas): void {
  const gx = Math.max(1, Math.round(tc.tw * TREE_ATLAS_GUTTER_FRAC))
  const gy = Math.max(1, Math.round(tc.th * TREE_ATLAS_GUTTER_FRAC))
  const iw = tc.tw - 2 * gx, ih = tc.th - 2 * gy
  const n = iw * ih
  const heightBuf = new Float32Array(n)
  const rByte = new Uint8Array(n), gByte = new Uint8Array(n), bByte = new Uint8Array(n)
  const roughByte = new Uint8Array(n), aoByte = new Uint8Array(n)

  for (let iy = 0; iy < ih; iy++) {
    const v = (iy + 0.5) / ih
    const row = iy * iw
    for (let ix = 0; ix < iw; ix++) {
      const u = (ix + 0.5) / iw
      const macro = periodicFbm3(u, v, 4, 8, 31)
      const broom = periodicNoise(u, v, 8, 64, 97)
      const agg = periodicNoise(u, v, 32, 64, 163)
      const darkSpeck = smoothstep(0.80, 0.96, periodicNoise(u, v, 16, 32, 211))
      const h = clamp01(0.45 + (macro - 0.5) * 0.25 + (broom - 0.5) * 0.18 + (agg - 0.5) * 0.22 - darkSpeck * 0.12)
      // Light weathered SF sidewalk concrete (~0.36 linear -> ~0.63 sRGB dry, cleanly framing recessed dark soil)
      const base = 0.365 + (macro - 0.5) * 0.065 + (agg - 0.5) * 0.036 - darkSpeck * 0.048
      const k = row + ix
      heightBuf[k] = h
      rByte[k] = linToSrgbByte(base * 1.01)
      gByte[k] = linToSrgbByte(base * 1.00)
      bByte[k] = linToSrgbByte(base * 0.96)
      roughByte[k] = clampByte(clamp01(0.80 + (agg - 0.5) * 0.08 + darkSpeck * 0.05) * 255)
      aoByte[k] = clampByte(clamp01(0.86 + 0.14 * h) * 255)
    }
  }
  finalizeSeamlessTile(tc, gx, gy, iw, ih, heightBuf, rByte, gByte, bByte, roughByte, aoByte, 2.4)
}

/** Measures alpha coverage fraction (>= cutoff) inside a foliage tile's inner region. */
function measureTileCoverage(
  alb: Uint8Array<ArrayBuffer>,
  w: number,
  tileIdx: number,
  tw: number,
  th: number,
  alphaScale: number,
): number {
  const x0 = (tileIdx & 3) * tw
  const y0 = (tileIdx >> 2) * th
  const gx = Math.floor(tw * TREE_ATLAS_GUTTER_FRAC)
  const gy = Math.floor(th * TREE_ATLAS_GUTTER_FRAC)
  const ix0 = x0 + gx, ix1 = Math.max(ix0 + 1, x0 + tw - gx)
  const iy0 = y0 + gy, iy1 = Math.max(iy0 + 1, y0 + th - gy)
  const thresh = (TREE_ALPHA_CUTOFF * 255) / alphaScale
  let pass = 0
  let total = 0
  if (ix1 - ix0 <= 16) {
    for (let y = iy0; y < iy1; y++) {
      const yNext = y + 1 < iy1 ? y + 1 : iy1 - 1
      for (let x = ix0; x < ix1; x++) {
        const xNext = x + 1 < ix1 ? x + 1 : ix1 - 1
        const a00 = alb[(y * w + x) * 4 + 3]
        const a10 = alb[(y * w + xNext) * 4 + 3]
        const a01 = alb[(yNext * w + x) * 4 + 3]
        const a11 = alb[(yNext * w + xNext) * 4 + 3]
        const t0 = a00 * 0.75 + a10 * 0.25, t1 = a00 * 0.25 + a10 * 0.75
        const b0 = a01 * 0.75 + a11 * 0.25, b1 = a01 * 0.25 + a11 * 0.75
        if (t0 * 0.75 + b0 * 0.25 >= thresh) pass++
        if (t1 * 0.75 + b1 * 0.25 >= thresh) pass++
        if (t0 * 0.25 + b0 * 0.75 >= thresh) pass++
        if (t1 * 0.25 + b1 * 0.75 >= thresh) pass++
        total += 4
      }
    }
  } else {
    for (let y = iy0; y < iy1; y++) {
      const rowOff = y * w
      for (let x = ix0; x < ix1; x++) {
        if (alb[(rowOff + x) * 4 + 3] >= thresh) pass++
        total++
      }
    }
  }
  return total > 0 ? pass / total : 0
}

/** Castano coverage-preserving mip alpha rescaling for foliage tiles 0..4 so distant canopies never thin out. */
function preserveFoliageMipCoverage(
  alb: Uint8Array<ArrayBuffer>,
  w: number,
  h: number,
  refCoverage: readonly number[],
): void {
  const tw = w / TREE_ATLAS_COLS
  const th = h / TREE_ATLAS_ROWS
  if (tw < 2 || th < 2) return
  for (let tileIdx = 0; tileIdx <= TREE_ATLAS_TILE.palm; tileIdx++) {
    const target = refCoverage[tileIdx]
    if (target <= 0.001) continue
    let lo = 0.5
    let hi = 4.0
    for (let it = 0; it < 8; it++) {
      const mid = 0.5 * (lo + hi)
      if (measureTileCoverage(alb, w, tileIdx, tw, th, mid) < target) lo = mid
      else hi = mid
    }
    const scale = 0.5 * (lo + hi)
    const x0 = (tileIdx & 3) * tw
    const y0 = (tileIdx >> 2) * th
    for (let y = y0; y < y0 + th; y++) {
      const rowOff = y * w
      for (let x = x0; x < x0 + tw; x++) {
        const o = (rowOff + x) * 4 + 3
        alb[o] = clampByte(alb[o] * scale)
      }
    }
  }
}

/** Downsamples one mip level in linear RGB (alpha-weighted on foliage tiles) with renormalized tangent normals. */
function downsampleMip(prev: TreeAtlasMip, level: number, refCoverage: readonly number[]): TreeAtlasMip {
  const nw = Math.max(1, prev.width >> 1)
  const nh = Math.max(1, prev.height >> 1)
  const pw = prev.width
  const alb = new Uint8Array(nw * nh * 4)
  const nr = new Uint8Array(nw * nh * 4)
  const pAlb = prev.albedo
  const pNr = prev.normRough

  for (let y = 0; y < nh; y++) {
    const sy0 = y * 2
    const sy1 = sy0 + 1 < prev.height ? sy0 + 1 : prev.height - 1
    const r0 = sy0 * pw
    const r1 = sy1 * pw
    const outRow = y * nw
    for (let x = 0; x < nw; x++) {
      const sx0 = x * 2
      const sx1 = sx0 + 1 < pw ? sx0 + 1 : pw - 1
      const i00 = (r0 + sx0) * 4
      const i10 = (r0 + sx1) * 4
      const i01 = (r1 + sx0) * 4
      const i11 = (r1 + sx1) * 4

      const a00 = pAlb[i00 + 3]
      const a10 = pAlb[i10 + 3]
      const a01 = pAlb[i01 + 3]
      const a11 = pAlb[i11 + 3]
      const aSum = a00 + a10 + a01 + a11

      let w00: number, w10: number, w01: number, w11: number
      if (aSum > 0) {
        const inv = 1 / aSum
        w00 = a00 * inv; w10 = a10 * inv; w01 = a01 * inv; w11 = a11 * inv
      } else {
        w00 = 0.25; w10 = 0.25; w01 = 0.25; w11 = 0.25
      }

      const linR = SRGB_TO_LIN[pAlb[i00]] * w00 + SRGB_TO_LIN[pAlb[i10]] * w10 + SRGB_TO_LIN[pAlb[i01]] * w01 + SRGB_TO_LIN[pAlb[i11]] * w11
      const linG = SRGB_TO_LIN[pAlb[i00 + 1]] * w00 + SRGB_TO_LIN[pAlb[i10 + 1]] * w10 + SRGB_TO_LIN[pAlb[i01 + 1]] * w01 + SRGB_TO_LIN[pAlb[i11 + 1]] * w11
      const linB = SRGB_TO_LIN[pAlb[i00 + 2]] * w00 + SRGB_TO_LIN[pAlb[i10 + 2]] * w10 + SRGB_TO_LIN[pAlb[i01 + 2]] * w01 + SRGB_TO_LIN[pAlb[i11 + 2]] * w11

      const nx = (pNr[i00] * w00 + pNr[i10] * w10 + pNr[i01] * w01 + pNr[i11] * w11) * (1 / 127.5) - 1
      const ny = (pNr[i00 + 1] * w00 + pNr[i10 + 1] * w10 + pNr[i01 + 1] * w01 + pNr[i11 + 1] * w11) * (1 / 127.5) - 1
      const nLen2 = nx * nx + ny * ny
      const nScale = nLen2 > 0.9025 ? 0.95 / Math.sqrt(nLen2) : 1

      const o = (outRow + x) * 4
      alb[o] = linToSrgbByte(linR)
      alb[o + 1] = linToSrgbByte(linG)
      alb[o + 2] = linToSrgbByte(linB)
      alb[o + 3] = (aSum * 0.25 + 0.5) | 0

      nr[o] = clampByte((nx * nScale * 0.5 + 0.5) * 255)
      nr[o + 1] = clampByte((ny * nScale * 0.5 + 0.5) * 255)
      nr[o + 2] = (pNr[i00 + 2] * w00 + pNr[i10 + 2] * w10 + pNr[i01 + 2] * w01 + pNr[i11 + 2] * w11 + 0.5) | 0
      nr[o + 3] = (pNr[i00 + 3] * w00 + pNr[i10 + 3] * w10 + pNr[i01 + 3] * w01 + pNr[i11 + 3] * w11 + 0.5) | 0
    }
  }

  preserveFoliageMipCoverage(alb, nw, nh, refCoverage)
  return { level, width: nw, height: nh, albedo: alb, normRough: nr }
}

const cachedAtlasCpu = new Map<number, TreeAtlasCpuData>()

/** Deterministically generates (and caches by size) the full mipmapped CPU PBR tree atlas. */
export function buildStreetTreeAtlasData(size: number): TreeAtlasCpuData {
  if (!Number.isInteger(size) || size < 64 || (size & (size - 1)) !== 0) {
    throw new RangeError(`street-tree atlas size must be a power of two >= 64 (got ${size})`)
  }
  const hit = cachedAtlasCpu.get(size)
  if (hit) return hit

  const alb0 = new Uint8Array(size * size * 4)
  const nr0 = new Uint8Array(size * size * 4)
  // Fill default flat tangent normal (0, 0, 1) and mid roughness/translucency using a 32-bit view.
  new Uint32Array(nr0.buffer).fill(0xa0a08080)

  paintBroadleafTile(makeTileCanvas(TREE_ATLAS_TILE.broadleaf, size, alb0, nr0))
  paintFicusTile(makeTileCanvas(TREE_ATLAS_TILE.ficus, size, alb0, nr0))
  paintGumTile(makeTileCanvas(TREE_ATLAS_TILE.gum, size, alb0, nr0))
  paintCypressTile(makeTileCanvas(TREE_ATLAS_TILE.cypress, size, alb0, nr0))
  paintPalmTile(makeTileCanvas(TREE_ATLAS_TILE.palm, size, alb0, nr0))
  paintBarkTile(makeTileCanvas(TREE_ATLAS_TILE.bark, size, alb0, nr0))
  paintSoilTile(makeTileCanvas(TREE_ATLAS_TILE.soil, size, alb0, nr0))
  paintConcreteTile(makeTileCanvas(TREE_ATLAS_TILE.concrete, size, alb0, nr0))

  const tw0 = size / TREE_ATLAS_COLS
  const th0 = size / TREE_ATLAS_ROWS
  const foliageCoverage: number[] = []
  for (let t = 0; t <= TREE_ATLAS_TILE.palm; t++) {
    foliageCoverage.push(measureTileCoverage(alb0, size, t, tw0, th0, 1))
  }

  const mipCount = Math.floor(Math.log2(size)) + 1
  const mips: TreeAtlasMip[] = [{ level: 0, width: size, height: size, albedo: alb0, normRough: nr0 }]
  let totalBytes = alb0.byteLength + nr0.byteLength
  for (let level = 1; level < mipCount; level++) {
    const next = downsampleMip(mips[level - 1], level, foliageCoverage)
    mips.push(next)
    totalBytes += next.albedo.byteLength + next.normRough.byteLength
  }

  const built: TreeAtlasCpuData = { size, mipCount, mips, totalBytes, foliageCoverage }
  cachedAtlasCpu.set(size, built)
  return built
}

/** Creates and uploads both mipmapped PBR tree atlas textures + trilinear sampler for the requested tier. */
export function createStreetTreeAtlas(device: GPUDevice, tier: TreeAtlasTier): TreeAtlasGpu {
  const size = TREE_ATLAS_SIZES[tier]
  const cpu = buildStreetTreeAtlasData(size)

  const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  const albedoTex = device.createTexture({
    label: 'street-trees-albedo-atlas',
    size: [size, size],
    mipLevelCount: cpu.mipCount,
    format: 'rgba8unorm',
    usage,
  })
  const normRoughTex = device.createTexture({
    label: 'street-trees-norm-rough-atlas',
    size: [size, size],
    mipLevelCount: cpu.mipCount,
    format: 'rgba8unorm',
    usage,
  })

  for (const mip of cpu.mips) {
    const layout: GPUTexelCopyBufferLayout = { bytesPerRow: mip.width * 4, rowsPerImage: mip.height }
    const extent: [number, number] = [mip.width, mip.height]
    device.queue.writeTexture({ texture: albedoTex, mipLevel: mip.level }, mip.albedo, layout, extent)
    device.queue.writeTexture({ texture: normRoughTex, mipLevel: mip.level }, mip.normRough, layout, extent)
  }

  const sampler = device.createSampler({
    label: 'street-trees-atlas-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    maxAnisotropy: tier === 'desktop' ? 4 : 1,
  })

  const albedoView = albedoTex.createView({ label: 'street-trees-albedo-atlas' })
  const normRoughView = normRoughTex.createView({ label: 'street-trees-norm-rough-atlas' })
  let destroyed = false

  return {
    size,
    mipCount: cpu.mipCount,
    bytes: cpu.totalBytes,
    albedoTex,
    normRoughTex,
    albedoView,
    normRoughView,
    sampler,
    destroy() {
      if (destroyed) return
      destroyed = true
      albedoTex.destroy()
      normRoughTex.destroy()
    },
  }
}

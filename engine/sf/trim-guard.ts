// Pure, zero-dependency bake-time seam guard for vehicle exterior shells (#262, #630).
//
// Catches two concrete visual regressions before a baked vehicle reaches WebGPU:
//   1. `LINING_KIND` (`MAT_ROOFING`, material 14) leaking onto exterior painted-adjacent skin /
//      wheel-arch lips (where `pieces.ts` disables detail-atlas projection `stuff != 14u` and
//      punches black stair-step notches beside painted fenders).
//   2. `TRIM_KIND` (`MAT_PLASTER | (14 << 8)`, material 9) leaking onto exterior painted seams,
//      outside declared dark trim zones, or under transparent (`alpha < alphaMin`) detail-atlas
//      texels (where repainted light cars show raw dark charcoal 2.5 cm blocks).

import type { CoarseRuns, IsPaint } from './shapes.ts'

/** The five views of a detail atlas. */
type AtlasView = 'right' | 'left' | 'top' | 'front' | 'rear'
/** Where each view starts in the atlas, in texels. */
export type AtlasSlots = Readonly<Record<AtlasView, readonly number[]>>
/** A box of cells, both ends included. */
export interface ZoneBox { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }
export type ZoneTest = (x: number, y: number, z: number) => boolean
/** What says which cells are the car's paint: `isPaint`, else the palette's roles, else `paintKind`, else steel. */
interface PaintSource { palette?: number[]; roles?: string[]; paintKind?: number; isPaint?: IsPaint }
export interface TrimCheckOptions extends PaintSource {
  /** A kind for each cell of `size`: along, up, across. */
  kinds: ArrayLike<number>
  size: number[]
  /** Lining at or below this height is expected. */
  underbodyY?: number
  allowedTrimZones?: ZoneBox[] | ZoneTest | null
  allowedLiningZones?: ZoneBox[] | ZoneTest | null
  detailRgba?: ArrayLike<number> | null
  detailSize?: number[] | null
  detailSlots?: AtlasSlots
  texPerCell?: number
  atlasAlphaMin?: number
  checkTrimPaintSeam?: boolean
  maxExteriorPaintAdjLining?: number
  maxTrimOnPaintedSeam?: number
  maxTrimOutsideZone?: number
  maxTrimUnderTransparentAtlas?: number
  /** At most this many violations are listed. All are counted. */
  maxSamples?: number
}
export interface TrimViolation { x: number; y: number; z: number; kind: number; reason: string; atlasAlpha?: number }
/** What the audit reads of a baked car's record: its outside look. */
export interface SeamRecord { looks?: (CoarseRuns & { size: number[] })[] }

export const MAT_PLASTER = 9
export const MAT_GLASS = 11
export const MAT_STEEL = 12
export const MAT_ROOFING = 14
export const MAT_LAMP = 15

export const TRIM_KIND = MAT_PLASTER | (14 << 8)
export const LINING_KIND = MAT_ROOFING | (14 << 8)

export const DEFAULT_DETAIL_SLOTS: AtlasSlots = Object.freeze({
  right: [0, 0],
  left: [0, 328],
  top: [0, 656],
  front: [1032, 0],
  rear: [1032, 328],
})

const DIRS6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
]

/** Decodes LEB128 base64 RLE `runs` + `palette` (matching `sf/cars.ts` / `sf/bake-mesh.mjs`) into `Uint16Array`. */
export function decodeRuns(runs: string, palette: ArrayLike<number>, count: number) {
  const bytes = Buffer.from(runs, 'base64')
  const cells = new Uint16Array(count)
  let i = 0
  let at = 0
  const leb = () => {
    let v = 0
    let s = 1
    let b = 0
    do {
      b = bytes[i++]
      v += (b & 127) * s
      s *= 128
    } while (b & 128)
    return v
  }
  while (i < bytes.length && at < count) {
    const runLen = leb()
    const palIdx = leb()
    const end = Math.min(count, at + runLen)
    cells.fill(palette[palIdx] ?? 0, at, end)
    at = end
  }
  return cells
}

/**
 * 6-connected exterior air flood from a 1-cell padded border around `[w, h, d]`.
 * Returns a `Uint8Array` of length `w * h * d` where `1` means exterior air reachable from outside.
 */
export function findOutsideAir(kinds: ArrayLike<number>, [w, h, d]: number[]) {
  const W = w + 2
  const D = d + 2
  const H = h + 2
  const sy = W * D
  const N = W * D * H
  const solid = new Uint8Array(N)
  const air = new Uint8Array(N)
  const queue = new Int32Array(N)
  const strideY = w * d

  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      const rowOff = y * strideY + z * w
      const padOff = (y + 1) * sy + (z + 1) * W + 1
      for (let x = 0; x < w; x++) {
        if (kinds[rowOff + x]) solid[padOff + x] = 1
      }
    }
  }

  let head = 0
  let tail = 0
  queue[tail++] = 0
  air[0] = 1
  while (head < tail) {
    const i = queue[head++]
    const x = i % W
    const z = Math.floor(i / W) % D
    const y = Math.floor(i / sy)
    if (x > 0 && !solid[i - 1] && !air[i - 1]) { air[i - 1] = 1; queue[tail++] = i - 1 }
    if (x < W - 1 && !solid[i + 1] && !air[i + 1]) { air[i + 1] = 1; queue[tail++] = i + 1 }
    if (z > 0 && !solid[i - W] && !air[i - W]) { air[i - W] = 1; queue[tail++] = i - W }
    if (z < D - 1 && !solid[i + W] && !air[i + W]) { air[i + W] = 1; queue[tail++] = i + W }
    if (y > 0 && !solid[i - sy] && !air[i - sy]) { air[i - sy] = 1; queue[tail++] = i - sy }
    if (y < H - 1 && !solid[i + sy] && !air[i + sy]) { air[i + sy] = 1; queue[tail++] = i + sy }
  }

  const out = new Uint8Array(w * h * d)
  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      const rowOff = y * strideY + z * w
      const padOff = (y + 1) * sy + (z + 1) * W + 1
      for (let x = 0; x < w; x++) {
        out[rowOff + x] = air[padOff + x]
      }
    }
  }
  return out
}

function makeZoneMatcher(zones: ZoneBox[] | ZoneTest | null): ZoneTest | null {
  if (!zones) return null
  if (typeof zones === 'function') return zones
  if (Array.isArray(zones)) {
    return (x: number, y: number, z: number) => {
      for (const b of zones) {
        if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 && z >= b.z0 && z <= b.z1) return true
      }
      return false
    }
  }
  return null
}

function buildPaintPredicate({ palette, roles, paintKind, isPaint }: PaintSource): IsPaint {
  if (typeof isPaint === 'function') return isPaint
  if (Array.isArray(palette) && Array.isArray(roles)) {
    const paintKinds = new Set<number>()
    for (let i = 0; i < palette.length; i++) {
      if (roles[i] === 'paint' && palette[i]) paintKinds.add(palette[i])
    }
    if (paintKinds.size > 0) return (k) => paintKinds.has(k)
  }
  if (typeof paintKind === 'number' && paintKind > 0) return (k: number) => k === paintKind
  // Fallback: MAT_STEEL is the standard painted exterior car body material.
  return (k: number) => k !== 0 && (k & 15) === MAT_STEEL
}

/**
 * Samples the max detail-atlas alpha across the 4x4 texel footprint of cell `(x, y, z)` in its
 * primary outward-facing view slot (`right`, `left`, `top`, `front`, `rear`).
 */
function sampleAtlasAlpha(detailRgba: ArrayLike<number>, detailWidth: number, detailHeight: number, slots: AtlasSlots, texPerCell: number, x: number, y: number, z: number, exposedMask: number) {
  // Choose primary exposed view: +Z right, -Z left, +Y top, +X front, -X rear.
  let view: AtlasView | null = null
  let u = 0
  let v = 0
  if (exposedMask & 16) { view = 'right'; u = x; v = y }
  else if (exposedMask & 32) { view = 'left'; u = x; v = y }
  else if (exposedMask & 4) { view = 'top'; u = x; v = z }
  else if (exposedMask & 1) { view = 'front'; u = z; v = y }
  else if (exposedMask & 2) { view = 'rear'; u = z; v = y }
  if (!view || !slots[view]) return null

  const [sx, sy] = slots[view]
  let maxA = 0
  let sampled = 0
  for (let dy = 0; dy < texPerCell; dy++) {
    const py = sy + v * texPerCell + dy
    if (py < 0 || py >= detailHeight) continue
    for (let dx = 0; dx < texPerCell; dx++) {
      const px = sx + u * texPerCell + dx
      if (px < 0 || px >= detailWidth) continue
      const a = detailRgba[(py * detailWidth + px) * 4 + 3]
      if (a > maxA) maxA = a
      sampled++
    }
  }
  return sampled > 0 ? maxA : null
}

/**
 * Audits an exterior voxel shell for `LINING_KIND` (`MAT_ROOFING`) leakage on painted-adjacent
 * exterior surfaces (such as arch lips) and `TRIM_KIND` (`MAT_PLASTER`) leakage onto painted seams,
 * outside dark trim zones, or under transparent detail-atlas texels.
 */
export function checkTrimAndLiningSeams({
  kinds,
  size,
  palette,
  roles,
  paintKind,
  isPaint: isPaintOpt,
  underbodyY = 5,
  allowedTrimZones = null,
  allowedLiningZones = null,
  detailRgba = null,
  detailSize = null,
  detailSlots = DEFAULT_DETAIL_SLOTS,
  texPerCell = 4,
  atlasAlphaMin = 32,
  checkTrimPaintSeam = true,
  maxExteriorPaintAdjLining = 0,
  maxTrimOnPaintedSeam = 0,
  maxTrimOutsideZone = 0,
  maxTrimUnderTransparentAtlas = 0,
  maxSamples = 32,
}: TrimCheckOptions) {
  if (!kinds || !Array.isArray(size) || size.length !== 3) {
    throw new Error('checkTrimAndLiningSeams requires { kinds, size: [w, h, d] }')
  }
  const [w, h, d] = size
  const total = w * h * d
  if (kinds.length !== total) {
    throw new Error(`kinds length ${kinds.length} does not match size ${size.join('x')} (${total})`)
  }

  const strideY = w * d
  const isPaint = buildPaintPredicate({ palette, roles, paintKind, isPaint: isPaintOpt })
  const inAllowedTrim = makeZoneMatcher(allowedTrimZones)
  const inAllowedLining = makeZoneMatcher(allowedLiningZones)
  const extAir = findOutsideAir(kinds, size)

  const isExtAir = (x: number, y: number, z: number) => (
    x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d || extAir[y * strideY + z * w + x] === 1
  )

  // First pass: mark exterior-exposed cells and their outward face bitmask.
  // Bitmask: 1=+X, 2=-X, 4=+Y, 8=-Y, 16=+Z, 32=-Z.
  const exposed = new Uint8Array(total)
  const counts = {
    exteriorCells: 0,
    paintCells: 0,
    trimCells: 0,
    liningCells: 0,
    liningOnPaintedSeam: 0,
    trimOnPaintedSeam: 0,
    trimOutsideZone: 0,
    trimUnderTransparentAtlas: 0,
  }

  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      const row = y * strideY + z * w
      for (let x = 0; x < w; x++) {
        const i = row + x
        const k = kinds[i]
        if (!k) continue
        let mask = 0
        if (isExtAir(x + 1, y, z)) mask |= 1
        if (isExtAir(x - 1, y, z)) mask |= 2
        if (isExtAir(x, y + 1, z)) mask |= 4
        if (isExtAir(x, y - 1, z)) mask |= 8
        if (isExtAir(x, y, z + 1)) mask |= 16
        if (isExtAir(x, y, z - 1)) mask |= 32
        if (!mask) continue
        exposed[i] = mask
        counts.exteriorCells++
        if (isPaint(k)) counts.paintCells++
        else if ((k & 15) === MAT_ROOFING) counts.liningCells++
        else if ((k & 15) === MAT_PLASTER) counts.trimCells++
      }
    }
  }

  const touchesExteriorPaint = (x: number, y: number, z: number) => {
    for (const [dx, dy, dz] of DIRS6) {
      const xx = x + dx
      const yy = y + dy
      const zz = z + dz
      if (xx < 0 || yy < 0 || zz < 0 || xx >= w || yy >= h || zz >= d) continue
      const j = yy * strideY + zz * w + xx
      if (exposed[j] && isPaint(kinds[j])) return true
    }
    return false
  }

  const violations: TrimViolation[] = []
  const pushViolation = (x: number, y: number, z: number, kind: number, reason: string, extra: { atlasAlpha: number } | undefined = undefined) => {
    if (violations.length < maxSamples) {
      violations.push(extra ? { x, y, z, kind, reason, ...extra } : { x, y, z, kind, reason })
    }
  }

  const hasAtlas = Boolean(detailRgba && Array.isArray(detailSize) && detailSize.length === 2)

  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      const row = y * strideY + z * w
      for (let x = 0; x < w; x++) {
        const i = row + x
        const mask = exposed[i]
        if (!mask) continue
        const k = kinds[i]
        if (isPaint(k)) continue
        const mat = k & 15

        if (mat === MAT_ROOFING) {
          // Pure downward-facing underbody floor (`mask === 8`) and cells at/below `underbodyY` are expected lining.
          const strictlyDownward = mask === 8
          if (y > underbodyY && !strictlyDownward && touchesExteriorPaint(x, y, z)) {
            if (!inAllowedLining || !inAllowedLining(x, y, z)) {
              counts.liningOnPaintedSeam++
              pushViolation(x, y, z, k, 'lining-on-painted-seam')
            }
          }
          continue
        }

        if (mat === MAT_PLASTER) {
          const allowedTrim = inAllowedTrim ? inAllowedTrim(x, y, z) : false
          if (inAllowedTrim && !allowedTrim) {
            counts.trimOutsideZone++
            pushViolation(x, y, z, k, 'trim-outside-dark-zone')
          }
          if (checkTrimPaintSeam && !allowedTrim && touchesExteriorPaint(x, y, z)) {
            counts.trimOnPaintedSeam++
            pushViolation(x, y, z, k, 'trim-on-painted-seam')
          }
          if (hasAtlas) {
            // `hasAtlas` says that both are there.
            const maxAlpha = sampleAtlasAlpha(detailRgba!, detailSize![0], detailSize![1], detailSlots, texPerCell, x, y, z, mask)
            if (maxAlpha !== null && maxAlpha < atlasAlphaMin) {
              counts.trimUnderTransparentAtlas++
              pushViolation(x, y, z, k, 'trim-under-transparent-atlas', { atlasAlpha: maxAlpha })
            }
          }
        }
      }
    }
  }

  const ok =
    counts.liningOnPaintedSeam <= maxExteriorPaintAdjLining &&
    counts.trimOnPaintedSeam <= maxTrimOnPaintedSeam &&
    counts.trimOutsideZone <= maxTrimOutsideZone &&
    counts.trimUnderTransparentAtlas <= maxTrimUnderTransparentAtlas

  const summary = ok
    ? `clean exterior seams (${counts.exteriorCells} exterior cells, ${counts.paintCells} paint, ${counts.trimCells} trim, ${counts.liningCells} lining)`
    : `seam leakage detected: liningOnPaintedSeam=${counts.liningOnPaintedSeam}, trimOnPaintedSeam=${counts.trimOnPaintedSeam}, trimOutsideZone=${counts.trimOutsideZone}, trimUnderTransparentAtlas=${counts.trimUnderTransparentAtlas}`

  return { ok, counts, violations, summary }
}

/** Runs `checkTrimAndLiningSeams` directly on a baked vehicle JSON record (`record.looks[0]`). */
export function auditBakedCarSeams(record: SeamRecord | null | undefined, opts: Partial<TrimCheckOptions> = {}) {
  const look = record?.looks?.[0]
  if (!look || !Array.isArray(look.size) || !Array.isArray(look.palette) || typeof look.runs !== 'string') {
    throw new Error('auditBakedCarSeams requires a baked vehicle record with looks[0] { size, palette, runs }')
  }
  const [w, h, d] = look.size
  const kinds = decodeRuns(look.runs, look.palette, w * h * d)
  return checkTrimAndLiningSeams({
    kinds,
    size: look.size,
    palette: look.palette,
    roles: look.roles,
    ...opts,
  })
}

/** Throws an Error with exact counts and sample coordinates when seam leakage exceeds bounds. */
export function assertCleanTrimSeams(input: SeamRecord | TrimCheckOptions, opts: Partial<TrimCheckOptions> = {}) {
  // Only a car's record has looks. Anything else is the check's own options, which it looks through itself.
  const report = input && typeof input === 'object' && Array.isArray((input as SeamRecord).looks)
    ? auditBakedCarSeams(input as SeamRecord, opts)
    : checkTrimAndLiningSeams({ ...(input as TrimCheckOptions), ...opts })
  if (!report.ok) {
    const sample = report.violations
      .slice(0, 6)
      .map((v) => `(${v.x},${v.y},${v.z}) kind=${v.kind} [${v.reason}]`)
      .join(', ')
    throw new Error(`${report.summary}${sample ? ` — e.g. ${sample}` : ''}`)
  }
  return report
}

/**
 * Fine-skin destruction utilities (#584): 2.5 cm analytic carving/cropping, detachable panel stripping,
 * and per-zone / full window glass shattering with baked-surface preservation and remapping.
 *
 * Coordinate conventions:
 * - Fine voxel linear index: `(y * d + z) * w + x` for `size = [w, h, d]`.
 * - Coarse occupancy bitmask (`maskBits`): `(my * md + mz) * mw + mx` for `maskSize = [mw, mh, md]`.
 * - Baked surface stream (`surface`): flat `[cornerIdx, smoothWord, ...]` pairs where
 *   `cornerIdx = (cy * (d + 1) + cz) * (w + 1) + cx`.
 * - Analytic `cutParams` and `coarseBox` are in coarse body cells (fine cell center = `(f + 0.5) / per`).
 * - Returned glass shard `centroids` are in fine grid coordinates `[0..w, 0..h, 0..d]`.
 */
import { outsideAir } from './voxel-shell.ts'
import { filterCarvedSurface } from './wheel-carve.ts'

export const MAT_PLASTER = 9
export const MAT_GLASS = 11
export const MAT_STEEL = 12
export const MAT_ROOFING = 14
export const MAT_LAMP = 15
const POLISHED_BIT = 128

export const CUT_NONE = 0
export const CUT_SPHERE = 1
export const CUT_PLANE = 2
export const CUT_CAPSULE = 3

export type SkinVec3 = readonly [number, number, number]
export type WindowZone = 0 | 1 | 2 | 3
export type VehicleFront = 0 | 1 | 2 | 3

export type CoarseBox =
  | readonly [number, number, number, number, number, number]
  | { readonly min: SkinVec3; readonly max: SkinVec3 }

export interface ClipFineSkinOptions {
  kinds: Uint16Array
  size: SkinVec3
  per: number
  surface?: Uint32Array
  maskBits: Uint32Array
  maskOffset: SkinVec3
  maskSize: SkinVec3
  cutKind: number
  cutParams: readonly number[]
  crop: boolean
}

export interface ClipFineSkinResult {
  kinds: Uint16Array<ArrayBuffer>
  size: [number, number, number]
  surface?: Uint32Array<ArrayBuffer>
  texOffset: [number, number, number]
  lowDelta: [number, number, number]
  removedCount: number
}

export interface StripSkinResult {
  kinds: Uint16Array<ArrayBuffer>
  surface?: Uint32Array<ArrayBuffer>
  removedCount: number
}

export interface StripGlassResult extends StripSkinResult {
  /** Geometric centroid `[fx, fy, fz]` (in fine grid coordinates) for each shattered glass cluster. */
  centroids: [number, number, number][]
  /** Tight fine-grid bounding box of the removed glass voxels, when `removedCount > 0`. */
  dirty?: { low: [number, number, number]; size: [number, number, number] }
}

const finite = (v: number) => Number.isFinite(v)

/**
 * Filters a baked surface stream against `carvedMask` via `filterCarvedSurface` and remaps surviving
 * corner indices into a tightly cropped `[nw, nh, nd]` sub-grid starting at `[fx0, fy0, fz0]`.
 */
function remapCroppedSurface(
  surface: Uint32Array,
  origSize: SkinVec3,
  carvedMask: Uint8Array,
  croppedKinds: Uint16Array,
  cropOrigin: SkinVec3,
  cropSize: SkinVec3,
  removedCount: number,
): Uint32Array<ArrayBuffer> {
  if (surface.length < 2) return new Uint32Array(0)
  const filtered = removedCount > 0 ? filterCarvedSurface(surface, origSize, carvedMask) : surface
  const [w, , d] = origSize
  const [fx0, fy0, fz0] = cropOrigin
  const [nw, nh, nd] = cropSize
  if (fx0 === 0 && fy0 === 0 && fz0 === 0 && nw === origSize[0] && nh === origSize[1] && nd === origSize[2]) {
    return removedCount > 0 ? (filtered as Uint32Array<ArrayBuffer>) : filtered.slice()
  }
  const cw = w + 1
  const cd = d + 1
  const ncw = nw + 1
  const ncd = nd + 1
  const out = new Uint32Array(filtered.length)
  let n = 0
  for (let i = 0; i + 1 < filtered.length; i += 2) {
    const cIdx = filtered[i]
    const cx = cIdx % cw
    const rem = (cIdx - cx) / cw
    const cz = rem % cd
    const cy = (rem - cz) / cd
    const ncx = cx - fx0
    const ncy = cy - fy0
    const ncz = cz - fz0
    if (ncx < 0 || ncx > nw || ncy < 0 || ncy > nh || ncz < 0 || ncz > nd) continue
    // Drop orphaned corners in empty corners of the cropped bounding box.
    let touchesSolid = false
    for (let dy = -1; dy <= 0 && !touchesSolid; dy++) {
      const yy = ncy + dy
      if (yy < 0 || yy >= nh) continue
      for (let dz = -1; dz <= 0 && !touchesSolid; dz++) {
        const zz = ncz + dz
        if (zz < 0 || zz >= nd) continue
        const row = (yy * nd + zz) * nw
        for (let dx = -1; dx <= 0; dx++) {
          const xx = ncx + dx
          if (xx >= 0 && xx < nw && croppedKinds[row + xx] !== 0) {
            touchesSolid = true
            break
          }
        }
      }
    }
    if (!touchesSolid) continue
    out[n++] = (ncy * ncd + ncz) * ncw + ncx
    out[n++] = filtered[i + 1]
  }
  return out.slice(0, n)
}

/**
 * Clips a fine-voxel skin against a coarse occupancy bitmask (`maskBits`) and an exact 2.5 cm
 * analytic cut primitive (`1=sphere`, `2=plane`, `3=capsule`), optionally cropping tightly to
 * occupied fine bounds and filtering/remapping baked `surface` corners.
 */
export function clipFineSkin(opts: ClipFineSkinOptions): ClipFineSkinResult {
  const { kinds, size, per, surface, maskBits, maskOffset, maskSize, cutKind, cutParams, crop } = opts
  const [w, h, d] = size
  const [mw, mh, md] = maskSize
  if (w <= 0 || h <= 0 || d <= 0 || !finite(per) || per <= 0 || kinds.length < w * h * d) {
    return {
      kinds: new Uint16Array(0),
      size: [0, 0, 0],
      ...(surface !== undefined ? { surface: new Uint32Array(0) } : {}),
      texOffset: [0, 0, 0],
      lowDelta: [0, 0, 0],
      removedCount: 0,
    }
  }

  const total = w * h * d
  const outKinds = new Uint16Array(total)
  const carvedMask = new Uint8Array(total)
  const invPer = 1 / per
  const ox = finite(maskOffset[0]) ? maskOffset[0] : 0
  const oy = finite(maskOffset[1]) ? maskOffset[1] : 0
  const oz = finite(maskOffset[2]) ? maskOffset[2] : 0

  // Pre-unpack analytic cut primitive (coordinates in coarse body cells).
  let activeCut = CUT_NONE
  let p0 = 0, p1 = 0, p2 = 0, p3 = 0, p4 = 0, p5 = 0, p6 = 0
  let invAb2 = 0
  let planeHalfSpace = false

  if (cutKind === CUT_SPHERE && cutParams.length >= 4) {
    const cx = cutParams[0], cy = cutParams[1], cz = cutParams[2], r = cutParams[3]
    if (finite(cx + cy + cz + r) && r > 0) {
      activeCut = CUT_SPHERE
      p0 = cx; p1 = cy; p2 = cz; p3 = r * r
    }
  } else if (cutKind === CUT_PLANE && cutParams.length >= 6) {
    const px = cutParams[0], py = cutParams[1], pz = cutParams[2]
    const nx = cutParams[3], ny = cutParams[4], nz = cutParams[5]
    const nLen = Math.hypot(nx, ny, nz)
    if (finite(px + py + pz + nx + ny + nz) && nLen > 1e-8) {
      const invN = 1 / nLen
      const ux = nx * invN, uy = ny * invN, uz = nz * invN
      const half = cutParams.length >= 7 && finite(cutParams[6]) ? cutParams[6] : 0
      if (half > 0) {
        activeCut = CUT_PLANE
        p0 = px; p1 = py; p2 = pz; p3 = ux; p4 = uy; p5 = uz; p6 = half
      } else {
        activeCut = CUT_PLANE
        planeHalfSpace = true
        p0 = px; p1 = py; p2 = pz; p3 = ux; p4 = uy; p5 = uz
      }
    }
  } else if (cutKind === CUT_CAPSULE && cutParams.length >= 7) {
    const ax = cutParams[0], ay = cutParams[1], az = cutParams[2]
    const bx = cutParams[3], by = cutParams[4], bz = cutParams[5], r = cutParams[6]
    if (finite(ax + ay + az + bx + by + bz + r) && r > 0) {
      activeCut = CUT_CAPSULE
      const abx = bx - ax, aby = by - ay, abz = bz - az
      const ab2 = abx * abx + aby * aby + abz * abz
      invAb2 = ab2 > 1e-12 ? 1 / ab2 : 0
      p0 = ax; p1 = ay; p2 = az; p3 = abx; p4 = aby; p5 = abz; p6 = r * r
    }
  }

  const maskHas = (ax: number, ay: number, az: number): boolean => {
    if (ax < 0 || ax >= mw || ay < 0 || ay >= mh || az < 0 || az >= md) return false
    const bit = (ay * md + az) * mw + ax
    const word = bit >>> 5
    return word < maskBits.length && ((maskBits[word] & (1 << (bit & 31))) !== 0)
  }

  // For CUT_PLANE splits, coarse 10 cm cells whose center fell inside the kerf slab (`|coarseSigned| <= half`) OR
  // thin sloped exterior fine-skin cells extending 1 coarse cell beyond the coarse proxy (e.g. sloped front hood
  // corners above headlights) were absent from `maskBits` even though their 2.5 cm sub-voxels lie cleanly outside the
  // kerf on this island's side of the plane. Recover those boundary/skin 2.5 cm voxels so cleaves cut smoothly with
  // zero coarse-grid perforation holes (#584).
  const recoverPlaneCell = (mx: number, my: number, mz: number, fineSigned: number): boolean => {
    if (planeHalfSpace) {
      if (fineSigned < 0) return false
    } else {
      if (Math.abs(fineSigned) <= p6) return false
    }
    const sgn = fineSigned >= 0 ? 1 : -1
    const sameSideKept = (nx: number, ny: number, nz: number): boolean => {
      if (!maskHas(nx, ny, nz)) return false
      const nSigned = (nx + ox + 0.5 - p0) * p3 + (ny + oy + 0.5 - p1) * p4 + (nz + oz + 0.5 - p2) * p5
      return planeHalfSpace ? nSigned >= 0 : nSigned * sgn > p6 * 0.5
    }
    if (
      sameSideKept(mx + 1, my, mz) || sameSideKept(mx - 1, my, mz) ||
      sameSideKept(mx, my + 1, mz) || sameSideKept(mx, my - 1, mz) ||
      sameSideKept(mx, my, mz + 1) || sameSideKept(mx, my, mz - 1) ||
      sameSideKept(mx + Math.round(sgn * p3), my + Math.round(sgn * p4), mz + Math.round(sgn * p5))
    ) {
      return true
    }
    // Check diagonal 26-neighbors strictly for thin sloped exterior skins on the kept side of the cut plane.
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0 && dz === 0) continue
          if (sameSideKept(mx + dx, my + dy, mz + dz)) return true
        }
      }
    }
    return false
  }

  let fx0 = w, fy0 = h, fz0 = d
  let fx1 = -1, fy1 = -1, fz1 = -1
  let removedCount = 0

  for (let y = 0; y < h; y++) {
    const cy = (y + 0.5) * invPer
    const my = Math.floor(cy - oy)
    const yOk = my >= 0 && my < mh
    const yOff = y * d * w
    for (let z = 0; z < d; z++) {
      const cz = (z + 0.5) * invPer
      const mz = Math.floor(cz - oz)
      const yzOk = yOk && mz >= 0 && mz < md
      const maskRow = (my * md + mz) * mw
      const row = yOff + z * w
      for (let x = 0; x < w; x++) {
        const idx = row + x
        const k = kinds[idx]
        if (k === 0) continue

        const cx = (x + 0.5) * invPer
        const mx = Math.floor(cx - ox)
        let keep = false
        if (yzOk && mx >= 0 && mx < mw) {
          const bit = maskRow + mx
          const word = bit >>> 5
          keep = word < maskBits.length && ((maskBits[word] & (1 << (bit & 31))) !== 0)
        }

        if (activeCut === CUT_PLANE) {
          const signed = (cx - p0) * p3 + (cy - p1) * p4 + (cz - p2) * p5
          if (keep) {
            if (planeHalfSpace ? signed < 0 : Math.abs(signed) <= p6) keep = false
          } else if (recoverPlaneCell(mx, my, mz, signed)) {
            keep = true
          }
        } else if (keep && activeCut !== CUT_NONE) {
          if (activeCut === CUT_SPHERE) {
            const dx = cx - p0, dy = cy - p1, dz = cz - p2
            if (dx * dx + dy * dy + dz * dz <= p3) keep = false
          } else if (activeCut === CUT_CAPSULE) {
            const apx = cx - p0, apy = cy - p1, apz = cz - p2
            const rawT = (apx * p3 + apy * p4 + apz * p5) * invAb2
            const t = rawT < 0 ? 0 : rawT > 1 ? 1 : rawT
            const dx = apx - p3 * t, dy = apy - p4 * t, dz = apz - p5 * t
            if (dx * dx + dy * dy + dz * dz <= p6) keep = false
          }
        }

        if (!keep) {
          carvedMask[idx] = 1
          removedCount++
          continue
        }

        outKinds[idx] = k
        if (x < fx0) fx0 = x
        if (x > fx1) fx1 = x
        if (y < fy0) fy0 = y
        if (y > fy1) fy1 = y
        if (z < fz0) fz0 = z
        if (z > fz1) fz1 = z
      }
    }
  }

  if (!crop) {
    const outSurface =
      surface === undefined
        ? undefined
        : removedCount > 0
          ? filterCarvedSurface(surface, size, carvedMask)
          : surface.slice()
    return {
      kinds: outKinds,
      size: [w, h, d],
      ...(outSurface !== undefined ? { surface: outSurface } : {}),
      texOffset: [0, 0, 0],
      lowDelta: [0, 0, 0],
      removedCount,
    }
  }

  if (fx1 < fx0) {
    return {
      kinds: new Uint16Array(0),
      size: [0, 0, 0],
      ...(surface !== undefined ? { surface: new Uint32Array(0) } : {}),
      texOffset: [0, 0, 0],
      lowDelta: [0, 0, 0],
      removedCount,
    }
  }

  const nw = fx1 - fx0 + 1
  const nh = fy1 - fy0 + 1
  const nd = fz1 - fz0 + 1
  const unchangedBounds = fx0 === 0 && fy0 === 0 && fz0 === 0 && nw === w && nh === h && nd === d
  let croppedKinds: Uint16Array<ArrayBuffer>
  if (unchangedBounds) {
    croppedKinds = outKinds
  } else {
    croppedKinds = new Uint16Array(nw * nh * nd)
    for (let y = 0; y < nh; y++) {
      const srcY = (y + fy0) * d * w
      const dstY = y * nd * nw
      for (let z = 0; z < nd; z++) {
        const srcRow = srcY + (z + fz0) * w + fx0
        const dstRow = dstY + z * nw
        croppedKinds.set(outKinds.subarray(srcRow, srcRow + nw), dstRow)
      }
    }
  }

  const outSurface =
    surface === undefined
      ? undefined
      : remapCroppedSurface(surface, size, carvedMask, croppedKinds, [fx0, fy0, fz0], [nw, nh, nd], removedCount)

  return {
    kinds: croppedKinds,
    size: [nw, nh, nd],
    ...(outSurface !== undefined ? { surface: outSurface } : {}),
    texOffset: [fx0, fy0, fz0],
    lowDelta: [fx0 * invPer, fy0 * invPer, fz0 * invPer],
    removedCount,
  }
}

function isExteriorPanelMaterial(k: number): boolean {
  const mat = k & 15
  return mat === MAT_STEEL || mat === MAT_LAMP || mat === MAT_PLASTER || mat === MAT_GLASS || mat === MAT_ROOFING
}

function isPaintedOrTrim(k: number): boolean {
  if (!k) return false
  const mat = k & 15
  const col = (k >> 8) & 255
  if ((k & POLISHED_BIT) !== 0) return true
  if (mat === MAT_LAMP || mat === MAT_PLASTER || mat === MAT_GLASS) return true
  if (mat === MAT_STEEL && (col >= 16 || (col >= 1 && col <= 10))) return true
  return false
}

/**
 * Strips an exterior vehicle body panel (hood, door, trunk lid, bumper) inside `coarseBox` (scaled by `per`),
 * preserving deep interior mechanical cells (at least 2 solid cells inward from exterior air) and non-panel
 * structural core. `minPaintGuard` (default `2`) guards against stripping raw exposed chassis once paint is gone.
 * `precomputedOutside`: the outside air of `kinds` exactly, when the caller has it (else it is flooded here). `removed`:
 * the index of each cell taken is pushed onto it.
 */
export function stripPanelFromSkin(
  kinds: Uint16Array,
  size: SkinVec3,
  per: number,
  surface: Uint32Array | undefined,
  coarseBox: CoarseBox,
  minPaintGuard = 2,
  precomputedOutside?: Uint8Array,
  removed?: number[],
): StripSkinResult {
  const [w, h, d] = size
  const total = w * h * d
  const copyOut = (): StripSkinResult => ({
    kinds: kinds.slice(),
    ...(surface !== undefined ? { surface: surface.slice() } : {}),
    removedCount: 0,
  })
  if (w <= 0 || h <= 0 || d <= 0 || !finite(per) || per <= 0 || kinds.length < total) return copyOut()

  let bx0: number, by0: number, bz0: number, bx1: number, by1: number, bz1: number
  if (Array.isArray(coarseBox)) {
    bx0 = coarseBox[0]; by0 = coarseBox[1]; bz0 = coarseBox[2]
    bx1 = coarseBox[3]; by1 = coarseBox[4]; bz1 = coarseBox[5]
  } else {
    const box = coarseBox as { readonly min: SkinVec3; readonly max: SkinVec3 }
    bx0 = box.min[0]; by0 = box.min[1]; bz0 = box.min[2]
    bx1 = box.max[0]; by1 = box.max[1]; bz1 = box.max[2]
  }
  if (!finite(bx0 + by0 + bz0 + bx1 + by1 + bz1)) return copyOut()

  const x0 = Math.max(0, Math.floor(Math.min(bx0, bx1) * per))
  const x1 = Math.min(w, Math.ceil(Math.max(bx0, bx1) * per))
  const y0 = Math.max(0, Math.floor(Math.min(by0, by1) * per))
  const y1 = Math.min(h, Math.ceil(Math.max(by0, by1) * per))
  const z0 = Math.max(0, Math.floor(Math.min(bz0, bz1) * per))
  const z1 = Math.min(d, Math.ceil(Math.max(bz0, bz1) * per))
  if (x0 >= x1 || y0 >= y1 || z0 >= z1) return copyOut()

  // Classify outer 2 skin layers using outsideAir from voxel-shell.ts:
  // layer 1 = directly touching outside air / box edge (0 cells inward)
  // layer 2 = directly behind layer 1 (1 cell inward)
  // layer 0 = deep interior mechanical / chassis core (>= 2 cells inward from exterior -> preserved)
  const outside = precomputedOutside && precomputedOutside.length >= total ? precomputedOutside : (shellWork.air++, outsideAir(kinds, size))
  const shellDepth = new Uint8Array(total)
  const strideY = w * d

  // Mark layer 1 over the box plus a 1-cell halo so layer 2 inside the box sees exterior edges accurately.
  const hx0 = Math.max(0, x0 - 1), hx1 = Math.min(w, x1 + 1)
  const hy0 = Math.max(0, y0 - 1), hy1 = Math.min(h, y1 + 1)
  const hz0 = Math.max(0, z0 - 1), hz1 = Math.min(d, z1 + 1)

  for (let y = hy0; y < hy1; y++) {
    const yOff = y * strideY
    for (let z = hz0; z < hz1; z++) {
      const row = yOff + z * w
      for (let x = hx0; x < hx1; x++) {
        const i = row + x
        if (!kinds[i]) continue
        if (
          x === 0 || x === w - 1 || y === 0 || y === h - 1 || z === 0 || z === d - 1 ||
          outside[i - 1] || outside[i + 1] ||
          outside[i - w] || outside[i + w] ||
          outside[i - strideY] || outside[i + strideY]
        ) {
          shellDepth[i] = 1
        }
      }
    }
  }

  for (let y = y0; y < y1; y++) {
    const yOff = y * strideY
    for (let z = z0; z < z1; z++) {
      const row = yOff + z * w
      for (let x = x0; x < x1; x++) {
        const i = row + x
        if (!kinds[i] || shellDepth[i] !== 0) continue
        if (
          (x > 0 && shellDepth[i - 1] === 1) ||
          (x + 1 < w && shellDepth[i + 1] === 1) ||
          (z > 0 && shellDepth[i - w] === 1) ||
          (z + 1 < d && shellDepth[i + w] === 1) ||
          (y > 0 && shellDepth[i - strideY] === 1) ||
          (y + 1 < h && shellDepth[i + strideY] === 1)
        ) {
          shellDepth[i] = 2
        }
      }
    }
  }

  for (let y = y0; y < y1; y++) {
    const yOff = y * strideY
    for (let z = z0; z < z1; z++) {
      const row = yOff + z * w
      for (let x = x0; x < x1; x++) {
        const i = row + x
        if (!kinds[i] || shellDepth[i] !== 0) continue
        if (
          (x > 0 && shellDepth[i - 1] === 2) ||
          (x + 1 < w && shellDepth[i + 1] === 2) ||
          (z > 0 && shellDepth[i - w] === 2) ||
          (z + 1 < d && shellDepth[i + w] === 2) ||
          (y > 0 && shellDepth[i - strideY] === 2) ||
          (y + 1 < h && shellDepth[i + strideY] === 2)
        ) {
          shellDepth[i] = 3
        }
      }
    }
  }

  // Guard against stripping already-exposed unpainted chassis when `minPaintGuard > 0`.
  const guard = finite(minPaintGuard) && minPaintGuard > 0 ? minPaintGuard : 0
  if (guard > 0) {
    let paintCount = 0
    for (let y = y0; y < y1 && paintCount < guard; y++) {
      const yOff = y * strideY
      for (let z = z0; z < z1 && paintCount < guard; z++) {
        const row = yOff + z * w
        for (let x = x0; x < x1; x++) {
          const i = row + x
          if (shellDepth[i] > 0 && isPaintedOrTrim(kinds[i])) {
            paintCount++
            if (paintCount >= guard) break
          }
        }
      }
    }
    if (paintCount < guard) return copyOut()
  }

  const outKinds = kinds.slice()
  const carvedMask = new Uint8Array(total)
  let removedCount = 0

  // Pass 1: remove exterior layer-1 panel cells inside coarseBox.
  for (let y = y0; y < y1; y++) {
    const yOff = y * strideY
    for (let z = z0; z < z1; z++) {
      const row = yOff + z * w
      for (let x = x0; x < x1; x++) {
        const i = row + x
        const k = kinds[i]
        if (shellDepth[i] !== 1 || !isExteriorPanelMaterial(k)) continue
        outKinds[i] = 0
        carvedMask[i] = 1
        removed?.push(i)
        removedCount++
      }
    }
  }

  // Pass 2: remove layer-2 panel backing cells inside coarseBox that backed a removed layer-1 panel cell
  // (preserves non-panel structural core and any deep interior >= 2 cells inward).
  for (let y = y0; y < y1; y++) {
    const yOff = y * strideY
    for (let z = z0; z < z1; z++) {
      const row = yOff + z * w
      for (let x = x0; x < x1; x++) {
        const i = row + x
        const k = kinds[i]
        if (shellDepth[i] !== 2 || !isExteriorPanelMaterial(k)) continue
        const backedPanel =
          (x > 0 && carvedMask[i - 1] !== 0) ||
          (x + 1 < w && carvedMask[i + 1] !== 0) ||
          (z > 0 && carvedMask[i - w] !== 0) ||
          (z + 1 < d && carvedMask[i + w] !== 0) ||
          (y > 0 && carvedMask[i - strideY] !== 0) ||
          (y + 1 < h && carvedMask[i + strideY] !== 0)
        if (!backedPanel) continue
        outKinds[i] = 0
        carvedMask[i] = 1
        removed?.push(i)
        removedCount++
      }
    }
  }

  // Pass 3: remove layer-3 panel lining or polished skin backing a removed layer-2 cell when it bounds interior
  // air or exposed deeper interior hardware so sloped hoods/doors peel cleanly without touching solid chassis cores.
  const liningKind = MAT_ROOFING | (14 << 8)
  const revealsInterior26 = (x: number, y: number, z: number): boolean => {
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy
      if (yy < 0 || yy >= h) continue
      for (let dz = -1; dz <= 1; dz++) {
        const zz = z + dz
        if (zz < 0 || zz >= d) continue
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= w) continue
          const j = yy * strideY + zz * w + xx
          const nk = kinds[j]
          if (nk === 0) {
            if (!outside[j]) return true
          } else if ((shellDepth[j] === 0 || shellDepth[j] === 3) && (nk & 15) !== MAT_ROOFING && (nk & POLISHED_BIT) === 0) {
            return true
          }
        }
      }
    }
    return false
  }
  for (let y = y0; y < y1; y++) {
    const yOff = y * strideY
    for (let z = z0; z < z1; z++) {
      const row = yOff + z * w
      for (let x = x0; x < x1; x++) {
        const i = row + x
        const k = kinds[i]
        if (shellDepth[i] !== 3) continue
        if ((k & POLISHED_BIT) === 0 && (k !== liningKind || !revealsInterior26(x, y, z))) continue
        const backedPanel =
          (x > 0 && carvedMask[i - 1] !== 0) ||
          (x + 1 < w && carvedMask[i + 1] !== 0) ||
          (z > 0 && carvedMask[i - w] !== 0) ||
          (z + 1 < d && carvedMask[i + w] !== 0) ||
          (y > 0 && carvedMask[i - strideY] !== 0) ||
          (y + 1 < h && carvedMask[i + strideY] !== 0)
        if (!backedPanel) continue
        outKinds[i] = 0
        carvedMask[i] = 1
        removed?.push(i)
        removedCount++
      }
    }
  }

  const outSurface =
    surface === undefined
      ? undefined
      : removedCount > 0
        // Every cell taken lies in the box, so corners far from it are kept without looking (#958).
        ? filterCarvedSurface(surface, size, carvedMask, { low: [x0, y0, z0], size: [x1 - x0, y1 - y0, z1 - z0] })
        : surface.slice()

  return {
    kinds: outKinds,
    ...(outSurface !== undefined ? { surface: outSurface } : {}),
    removedCount,
  }
}

/** The queue `growOutsideAir` floods with, kept between calls: a car's skin is ~700K cells. */
let growQueue = new Uint32Array(0)

/**
 * Grows `outside`, the outside air (voxel-shell.ts `outsideAir`) of a skin before the cells `cleared` were emptied, in
 * place into the outside air of `kinds`, that skin after (#958). Air only grows when cells are only taken, and air that
 * is new reaches the outside through a cleared cell on the grid's edge or beside old outside air, so the flood starts
 * there and walks only air that is new: the same mask as a whole flood, for the cost of what opened. Returns the count
 * of cells that became outside air.
 */
export function growOutsideAir(kinds: ArrayLike<number>, size: SkinVec3, outside: Uint8Array, cleared: ArrayLike<number>): number {
  const [w, h, d] = size, total = w * h * d, strideY = w * d
  if (cleared.length === 0 || total <= 0) return 0
  if (growQueue.length < total) growQueue = new Uint32Array(total)
  const q = growQueue
  let head = 0, tail = 0
  for (let c = 0; c < cleared.length; c++) {
    const i = cleared[c]
    if (i < 0 || i >= total || kinds[i] || outside[i]) continue
    const x = i % w, rem = (i - x) / w, z = rem % d, y = (rem - z) / d
    if (
      x === 0 || x === w - 1 || y === 0 || y === h - 1 || z === 0 || z === d - 1 ||
      outside[i - 1] || outside[i + 1] || outside[i - w] || outside[i + w] || outside[i - strideY] || outside[i + strideY]
    ) {
      outside[i] = 1
      q[tail++] = i
    }
  }
  while (head < tail) {
    const i = q[head++]
    const x = i % w, rem = (i - x) / w, z = rem % d, y = (rem - z) / d
    let j: number
    if (x > 0 && !kinds[j = i - 1] && !outside[j]) { outside[j] = 1; q[tail++] = j }
    if (x + 1 < w && !kinds[j = i + 1] && !outside[j]) { outside[j] = 1; q[tail++] = j }
    if (z > 0 && !kinds[j = i - w] && !outside[j]) { outside[j] = 1; q[tail++] = j }
    if (z + 1 < d && !kinds[j = i + w] && !outside[j]) { outside[j] = 1; q[tail++] = j }
    if (y > 0 && !kinds[j = i - strideY] && !outside[j]) { outside[j] = 1; q[tail++] = j }
    if (y + 1 < h && !kinds[j = i + strideY] && !outside[j]) { outside[j] = 1; q[tail++] = j }
  }
  return tail
}

/**
 * `stripPanelFromSkin` for several boxes in turn, each reading the skin the one before left (a burned hulk's detached
 * panels, living.ts). The outside air is flooded at most once, or not at all when `outside` (that of `kinds`, exactly)
 * is handed in, and then grown after each strip (`growOutsideAir`): a whole flood a panel was 22-28 ms of one crash's
 * task on knz-omarchy (#958). `outside` is never written; the air of the result is returned as `outside`.
 */
export function stripPanelsFromSkin(
  kinds: Uint16Array,
  size: SkinVec3,
  per: number,
  surface: Uint32Array | undefined,
  boxes: readonly CoarseBox[],
  minPaintGuard = 2,
  outside?: Uint8Array,
): StripSkinResult & { outside: Uint8Array } {
  const total = size[0] * size[1] * size[2]
  // A copy of its own (a Node `Buffer`'s `slice` would share the caller's bytes): the handed air is a model's, shared.
  const air = outside && outside.length === total ? new Uint8Array(outside) : (shellWork.air++, outsideAir(kinds, size))
  if (boxes.length === 0) return { kinds: kinds.slice(), ...(surface !== undefined ? { surface: surface.slice() } : {}), removedCount: 0, outside: air }
  let curKinds = kinds, curSurface = surface
  let removedCount = 0
  const removed: number[] = []
  for (const box of boxes) {
    removed.length = 0
    const r = stripPanelFromSkin(curKinds, size, per, curSurface, box, minPaintGuard, air, removed)
    curKinds = r.kinds
    curSurface = r.surface
    removedCount += r.removedCount
    if (r.removedCount > 0) growOutsideAir(curKinds, size, air, removed)
  }
  // Each strip hands back fresh arrays, so these are the last one's and nobody else holds them.
  return { kinds: curKinds as Uint16Array<ArrayBuffer>, ...(curSurface !== undefined ? { surface: curSurface as Uint32Array<ArrayBuffer> } : {}), removedCount, outside: air }
}

/**
 * Computes 26-connected cluster centroids `[fx, fy, fz]` (fine voxel coordinates) for all marked voxels
 * in `removedIndices`. 26-connectivity keeps sloped voxel windshields as a single clean cluster. With `label`, only
 * cells marked with it are joined: one mask can then hold several windows taken together (#958, `takeWindowGlass`).
 */
export function clusterCentroids(removedIndices: readonly number[], carvedMask: Uint8Array, [w, h, d]: SkinVec3, label?: number): [number, number, number][] {
  if (removedIndices.length === 0) return []
  const visited = new Uint8Array(carvedMask.length)
  const queue = new Int32Array(removedIndices.length)
  const centroids: [number, number, number][] = []
  const strideY = w * d

  for (let r = 0; r < removedIndices.length; r++) {
    const start = removedIndices[r]
    if (visited[start]) continue
    visited[start] = 1
    let head = 0, tail = 0
    queue[tail++] = start
    let sx = 0, sy = 0, sz = 0, count = 0
    while (head < tail) {
      const idx = queue[head++]
      const x = idx % w
      const rem = (idx - x) / w
      const z = rem % d
      const y = (rem - z) / d
      sx += x + 0.5
      sy += y + 0.5
      sz += z + 0.5
      count++
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= h) continue
        const yOff = ny * strideY
        for (let dz = -1; dz <= 1; dz++) {
          const nz = z + dz
          if (nz < 0 || nz >= d) continue
          const row = yOff + nz * w
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue
            const nx = x + dx
            if (nx < 0 || nx >= w) continue
            const ni = row + nx
            if ((label === undefined ? carvedMask[ni] !== 0 : carvedMask[ni] === label) && !visited[ni]) {
              visited[ni] = 1
              queue[tail++] = ni
            }
          }
        }
      }
    }
    if (count > 0) centroids.push([sx / count, sy / count, sz / count])
  }
  return centroids
}

/**
 * A look's glass cells and the window each belongs to (`0=front, 1=rear, 2=left, 3=right` relative to `front`), in the
 * order they were found. Which window a cell is never changes for a look, so it is found once, ahead of a crash, and
 * every window the look then loses reads it (#958): found inside the crash it held the page's thread 10 to 12 ms a
 * window, on the frame of the blow.
 */
export interface GlassPanes {
  readonly size: SkinVec3
  readonly front: VehicleFront
  /** Each glass cell's index, `(y * d + z) * w + x`. */
  readonly idx: Int32Array
  /** Each glass cell's window, 0 to 3. */
  readonly zone: Uint8Array
}

/**
 * Finds a look's panes (`GlassPanes`) a slice at a time: it yields after about `chunk` glass cells of work, so a caller
 * can spread it over frames under a budget (living.ts). Null for a look with no glass or a grid that does not hold.
 * Each cell is classified by the way to the outside air round it (so sloped windscreens classify by the pane's own
 * slope, not the glasshouse's box), then two 3x3x3 majority passes snap stair-step edge specks onto their pane.
 */
export function* glassPaneSteps(
  kinds: Uint16Array,
  size: SkinVec3,
  per: number,
  front: VehicleFront,
  opts?: { readonly outside?: Uint8Array; readonly glass?: ArrayLike<number> },
  chunk = 1024,
): Generator<void, GlassPanes | null, void> {
  const [w, h, d] = size
  const total = w * h * d
  if (w <= 0 || h <= 0 || d <= 0 || !finite(per) || per <= 0 || kinds.length < total) return null

  // Pre-scan all glass voxels to find the glasshouse extent along vehicle forward/right axes.
  const axis = front < 2 ? 0 : 2
  const sign = front % 2 === 0 ? 1 : -1
  const alongOf = (x: number, z: number) => ((axis === 0 ? (x + 0.5) / w : (z + 0.5) / d) - 0.5) * 2 * sign
  const acrossOf = (x: number, z: number) =>
    ((axis === 0 ? (z + 0.5) / d : -(x + 0.5) / w) - (axis === 0 ? 0.5 : -0.5)) * 2 * sign

  const glassIdx: number[] = []
  let aMin = Infinity, aMax = -Infinity, cMin = Infinity, cMax = -Infinity
  const strideY = w * d
  const knownGlass = opts?.glass
  if (knownGlass && knownGlass.length > 0) {
    for (let g = 0; g + 2 < knownGlass.length; g += 3) {
      const x = knownGlass[g], y = knownGlass[g + 1], z = knownGlass[g + 2]
      if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) continue
      const i = y * strideY + z * w + x
      if ((kinds[i] & 15) !== MAT_GLASS) continue
      glassIdx.push(i)
      const al = alongOf(x, z)
      const ac = acrossOf(x, z)
      if (al < aMin) aMin = al
      if (al > aMax) aMax = al
      if (ac < cMin) cMin = ac
      if (ac > cMax) cMax = ac
    }
  } else {
    for (let y = 0; y < h; y++) {
      const yOff = y * strideY
      for (let z = 0; z < d; z++) {
        const row = yOff + z * w
        for (let x = 0; x < w; x++) {
          const i = row + x
          if ((kinds[i] & 15) !== MAT_GLASS) continue
          glassIdx.push(i)
          const al = alongOf(x, z)
          const ac = acrossOf(x, z)
          if (al < aMin) aMin = al
          if (al > aMax) aMax = al
          if (ac < cMin) cMin = ac
          if (ac > cMax) cMax = ac
        }
      }
    }
  }
  if (glassIdx.length === 0) return null
  yield

  const aMid = 0.5 * (aMin + aMax)
  const aHalf = Math.max(0.05, 0.5 * (aMax - aMin))
  const cMid = 0.5 * (cMin + cMax)
  const cHalf = Math.max(0.05, 0.5 * (cMax - cMin))

  const outside = opts?.outside && opts.outside.length >= total ? opts.outside : outsideAir(kinds, size)
  yield
  const probeR = Math.max(1, Math.min(3, Math.round(per * 0.5)))
  // Each glass cell's window, 1-based (1..4 = zones 0..3, 0 = not glass), over the whole grid for the majority passes.
  const zoneMap = new Uint8Array(total)
  const steps = Math.max(1, Math.floor(chunk / ((2 * probeR + 1) ** 3 / 27)))
  let work = 0

  for (let g = 0; g < glassIdx.length; g++) {
    if (++work >= steps) { work = 0; yield }
    const i = glassIdx[g]
    const x = i % w
    const rem = (i - x) / w
    const z = rem % d
    const y = (rem - z) / d

    // Compute local outward facing normal toward outside air so sloped windshields and rear windows
    // classify by true pane orientation rather than bounding-box aspect ratio.
    let ox = 0, oz = 0
    for (let dy = -probeR; dy <= probeR; dy++) {
      const ny = y + dy
      const yOut = ny < 0 || ny >= h
      const yOff = ny * strideY
      for (let dz = -probeR; dz <= probeR; dz++) {
        const nz = z + dz
        const yzOut = yOut || nz < 0 || nz >= d
        const row = yOff + nz * w
        for (let dx = -probeR; dx <= probeR; dx++) {
          const nx = x + dx
          if (yzOut || nx < 0 || nx >= w || outside[row + nx]) {
            ox += dx
            oz += dz
          }
        }
      }
    }

    const nAlong = (axis === 0 ? ox : oz) * sign
    const nAcross = (axis === 0 ? oz : -ox) * sign
    const absNA = Math.abs(nAlong)
    const absNC = Math.abs(nAcross)

    const gAlong = (alongOf(x, z) - aMid) / aHalf
    const gAcross = (acrossOf(x, z) - cMid) / cHalf

    let cellZone: WindowZone
    if (absNA + absNC > 1e-3 && Math.abs(absNA - absNC) > 0.15 * (absNA + absNC)) {
      if (absNA > absNC) cellZone = nAlong >= 0 ? 0 : 1
      else cellZone = nAcross < 0 ? 2 : 3
    } else {
      if (Math.abs(gAlong) >= Math.abs(gAcross)) cellZone = gAlong >= 0 ? 0 : 1
      else cellZone = gAcross < 0 ? 2 : 3
    }
    zoneMap[i] = cellZone + 1
  }

  // Two 3x3x3 majority-filter passes snap isolated stair-step edge specks onto their parent pane.
  const nextZone = new Uint8Array(glassIdx.length)
  const filterSteps = Math.max(1, chunk)
  for (let pass = 0; pass < 2; pass++) {
    for (let g = 0; g < glassIdx.length; g++) {
      if (++work >= filterSteps) { work = 0; yield }
      const i = glassIdx[g]
      const x = i % w
      const rem = (i - x) / w
      const z = rem % d
      const y = (rem - z) / d
      let c0 = 0, c1 = 0, c2 = 0, c3 = 0
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= h) continue
        const yOff = ny * strideY
        for (let dz = -1; dz <= 1; dz++) {
          const nz = z + dz
          if (nz < 0 || nz >= d) continue
          const row = yOff + nz * w
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx
            if (nx < 0 || nx >= w) continue
            const zm = zoneMap[row + nx]
            if (zm === 1) c0++
            else if (zm === 2) c1++
            else if (zm === 3) c2++
            else if (zm === 4) c3++
          }
        }
      }
      let best = zoneMap[i]
      let bestC = best === 1 ? c0 : best === 2 ? c1 : best === 3 ? c2 : c3
      if (c0 > bestC) { best = 1; bestC = c0 }
      if (c1 > bestC) { best = 2; bestC = c1 }
      if (c2 > bestC) { best = 3; bestC = c2 }
      if (c3 > bestC) { best = 4; bestC = c3 }
      nextZone[g] = best
    }
    for (let g = 0; g < glassIdx.length; g++) zoneMap[glassIdx[g]] = nextZone[g]
  }

  const zone = new Uint8Array(glassIdx.length)
  for (let g = 0; g < glassIdx.length; g++) zone[g] = zoneMap[glassIdx[g]] - 1
  return { size: [w, h, d], front, idx: Int32Array.from(glassIdx), zone }
}

/** A look's panes (`GlassPanes`) found all at once. */
export function glassPanes(
  kinds: Uint16Array,
  size: SkinVec3,
  per: number,
  front: VehicleFront,
  opts?: { readonly outside?: Uint8Array; readonly glass?: ArrayLike<number> },
): GlassPanes | null {
  const steps = glassPaneSteps(kinds, size, per, front, opts, Infinity)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

/**
 * Takes one window's glass (`zone` of `panes`) out of `kinds` in place, and marks each cell taken in `mask` with
 * `label`: the cells taken, in the panes' order, and the box that holds them. A cell another blow took since the panes
 * were found is not glass now and is left. The one rule for taking a window (`stripWindowGlass`, and a look arriving
 * with its blows, living.ts, #958, which takes several windows into one copy of the kinds and one mask).
 */
export function takeWindowGlass(
  kinds: Uint16Array,
  [w, h, d]: SkinVec3,
  panes: GlassPanes,
  zone: WindowZone,
  mask: Uint8Array,
  label: number,
): { removed: number[]; dirty?: { low: [number, number, number]; size: [number, number, number] } } {
  const removed: number[] = []
  let minX = w, minY = h, minZ = d, maxX = -1, maxY = -1, maxZ = -1
  for (let g = 0; g < panes.idx.length; g++) {
    if (panes.zone[g] !== zone) continue
    const i = panes.idx[g]
    if ((kinds[i] & 15) !== MAT_GLASS) continue
    kinds[i] = 0
    mask[i] = label
    removed.push(i)
    const x = i % w
    const rem = (i - x) / w
    const z = rem % d
    const y = (rem - z) / d
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  if (!removed.length) return { removed }
  return { removed, dirty: { low: [minX, minY, minZ], size: [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1] } }
}

/**
 * Strips `MAT_GLASS` (`(k & 15) === 11`) voxels belonging to one vehicle window zone
 * (`0=front, 1=rear, 2=left, 3=right` relative to `front`), updating `surface` via `filterCarvedSurface`
 * and returning accurate 26-connected shard cluster centroids in fine grid coordinates.
 * `opts.panes`, found ahead (`glassPaneSteps`) for this look and `front`, spares finding them here: then the strip
 * walks only that window's cells. Without it they are found from `kinds` as they are now.
 */
export function stripWindowGlass(
  kinds: Uint16Array,
  size: SkinVec3,
  per: number,
  front: VehicleFront,
  zone: WindowZone,
  surface?: Uint32Array,
  opts?: { readonly outside?: Uint8Array; readonly glass?: ArrayLike<number>; readonly panes?: GlassPanes | null },
): StripGlassResult {
  const [w, h, d] = size
  const total = w * h * d
  const empty = (): StripGlassResult => ({
    kinds: kinds.slice(),
    ...(surface !== undefined ? { surface: surface.slice() } : {}),
    removedCount: 0,
    centroids: [],
  })
  if (w <= 0 || h <= 0 || d <= 0 || !finite(per) || per <= 0 || kinds.length < total) return empty()
  if (zone !== 0 && zone !== 1 && zone !== 2 && zone !== 3) return empty()

  const given = opts?.panes
  const panes = given && given.front === front && given.size[0] === w && given.size[1] === h && given.size[2] === d
    ? given
    : glassPanes(kinds, size, per, front, opts)
  if (!panes) return empty()

  const outKinds = kinds.slice()
  const carvedMask = new Uint8Array(total)
  const { removed: removedIndices, dirty } = takeWindowGlass(outKinds, size, panes, zone, carvedMask, 1)
  const removedCount = removedIndices.length
  const outSurface =
    surface === undefined
      ? undefined
      : dirty
        ? filterCarvedSurface(surface, size, carvedMask, dirty)
        : surface.slice()

  return {
    kinds: outKinds,
    ...(outSurface !== undefined ? { surface: outSurface } : {}),
    removedCount,
    centroids: clusterCentroids(removedIndices, carvedMask, size),
    ...(dirty ? { dirty } : {}),
  }
}

/**
 * Strips all `MAT_GLASS` (`(k & 15) === 11`) voxels from a vehicle skin (e.g., charred wrecks),
 * updating `surface` via `filterCarvedSurface` and returning per-window cluster centroids.
 */
export function stripAllGlass(
  kinds: Uint16Array,
  size: SkinVec3,
  surface?: Uint32Array,
): StripGlassResult {
  const [w, h, d] = size
  const total = w * h * d
  if (w <= 0 || h <= 0 || d <= 0 || kinds.length < total) {
    return {
      kinds: kinds.slice(),
      ...(surface !== undefined ? { surface: surface.slice() } : {}),
      removedCount: 0,
      centroids: [],
    }
  }

  const outKinds = kinds.slice()
  const carvedMask = new Uint8Array(total)
  const removedIndices: number[] = []

  for (let i = 0; i < total; i++) {
    if ((kinds[i] & 15) === MAT_GLASS) {
      outKinds[i] = 0
      carvedMask[i] = 1
      removedIndices.push(i)
    }
  }

  const removedCount = removedIndices.length
  const outSurface =
    surface === undefined
      ? undefined
      : removedCount > 0
        ? filterCarvedSurface(surface, size, carvedMask)
        : surface.slice()

  return {
    kinds: outKinds,
    ...(outSurface !== undefined ? { surface: outSurface } : {}),
    removedCount,
    centroids: clusterCentroids(removedIndices, carvedMask, size),
  }
}

/** Depth fields kept per skin (#704): a car's ejected panels all read its original skin's, which no one writes in place. */
const shellDepths = new WeakMap<Uint16Array, Map<string, { outside: Uint8Array; depth: Uint8Array }>>()

/** Outside-air floods `shellDepth` and the panel strips made themselves because they were not handed the skin's (#958): the checks read it. */
export const shellWork = { air: 0 }

/**
 * How deep each filled cell of `kinds` lies under the outside air, 1 for a cell touching it, counted up to `maxDepth`
 * (0: air, or deeper), with the outside air itself (voxel-shell.ts `outsideAir`). Kept per skin array and size: the whole car's field took 99 ms for the saloon on the page's
 * thread for every ejected panel (#704, G3 lane P4), its flood allocating an array a cell. `outside`: the skin's outside
 * air when the caller already has it (living.ts keeps it per look, from its kit or found ahead): the flood was 30 ms of
 * a 110 ms panel break on knz-omarchy, made again beside the copy the look already had (#958).
 */
export function shellDepth(kinds: Uint16Array, size: SkinVec3, maxDepth: number, outside?: Uint8Array): { outside: Uint8Array; depth: Uint8Array } {
  const key = `${size[0]},${size[1]},${size[2]},${maxDepth}`
  let byKey = shellDepths.get(kinds)
  const kept = byKey?.get(key)
  if (kept) return kept
  const [rw, rh, rd] = size, rTotal = rw * rh * rd, rStrideY = rw * rd
  const extAir = outside && outside.length === rTotal ? outside : (shellWork.air++, outsideAir(kinds, size))
  const depth = new Uint8Array(rTotal)
  const q = new Int32Array(rTotal)
  let head = 0, tail = 0
  for (let y = 0; y < rh; y++) {
    const yOff = y * rStrideY
    for (let z = 0; z < rd; z++) {
      const row = yOff + z * rw
      for (let x = 0; x < rw; x++) {
        const i = row + x
        if (!kinds[i]) continue
        if (
          x === 0 || x === rw - 1 || y === 0 || y === rh - 1 || z === 0 || z === rd - 1 ||
          extAir[i - 1] || extAir[i + 1] ||
          extAir[i - rw] || extAir[i + rw] ||
          extAir[i - rStrideY] || extAir[i + rStrideY]
        ) {
          depth[i] = 1
          q[tail++] = i
        }
      }
    }
  }
  const step = (j: number, d: number) => { if (kinds[j] && depth[j] === 0) { depth[j] = d; q[tail++] = j } }
  while (head < tail) {
    const i = q[head++]
    const dCur = depth[i]
    if (dCur >= maxDepth) continue
    const x = i % rw, rem = (i - x) / rw, z = rem % rd, y = (rem - z) / rd, dn = dCur + 1
    if (x > 0) step(i - 1, dn)
    if (x < rw - 1) step(i + 1, dn)
    if (y > 0) step(i - rStrideY, dn)
    if (y < rh - 1) step(i + rStrideY, dn)
    if (z > 0) step(i - rw, dn)
    if (z < rd - 1) step(i + rw, dn)
  }
  if (!byKey) shellDepths.set(kinds, (byKey = new Map()))
  const made = { outside: extAir, depth }
  byKey.set(key, made)
  return made
}

/**
 * Strips any interior mechanical core voxels (`depth > maxDepth` from exterior `outsideAir`) from an ejected
 * breakaway panel (`cutKind = 5`) so detached hoods/doors stay clean stamped outer sheet metal instead of carrying
 * engine bay / radiator / exhaust blocks, while remapping its baked `surface`.
 */
export function keepExteriorPanelShell(
  kinds: Uint16Array,
  size: SkinVec3,
  surface: Uint32Array | undefined,
  opts?: {
    readonly origKinds?: Uint16Array
    readonly origSize?: SkinVec3
    readonly texOffset?: SkinVec3
    readonly maxDepth?: number
    readonly backingKind?: number
    /** `origKinds`' outside air (voxel-shell.ts `outsideAir`) when the caller has it: not flooded again (#958). */
    readonly origOutside?: Uint8Array
  },
): StripSkinResult {
  const [w, h, d] = size
  const total = w * h * d
  const maxDepth = Math.max(1, opts?.maxDepth ?? 2)
  const copyOut = (): StripSkinResult => ({
    kinds: kinds.slice(),
    ...(surface !== undefined ? { surface: surface.slice() } : {}),
    removedCount: 0,
  })
  if (w <= 0 || h <= 0 || d <= 0 || kinds.length < total) return copyOut()

  const refKinds = opts?.origKinds && opts?.origSize ? opts.origKinds : kinds
  const refSize = opts?.origKinds && opts?.origSize ? opts.origSize : size
  const [rw, rh, rd] = refSize
  const [ox, oy, oz] = opts?.origKinds && opts?.texOffset ? opts.texOffset : [0, 0, 0]
  if (rw <= 0 || rh <= 0 || rd <= 0 || refKinds.length < rw * rh * rd) return copyOut()

  const rStrideY = rw * rd
  const { outside: extAir, depth } = shellDepth(refKinds, refSize, maxDepth, refKinds === opts?.origKinds ? opts.origOutside : undefined)

  const outKinds = kinds.slice()
  const carvedMask = new Uint8Array(total)
  let removedCount = 0
  let keptCount = 0
  const strideY = w * d
  for (let y = 0; y < h; y++) {
    const ry = y + oy
    for (let z = 0; z < d; z++) {
      const rz = z + oz
      for (let x = 0; x < w; x++) {
        const i = y * strideY + z * w + x
        if (!kinds[i]) continue
        const rx = x + ox
        const rdVal =
          rx >= 0 && ry >= 0 && rz >= 0 && rx < rw && ry < rh && rz < rd
            ? depth[ry * rStrideY + rz * rw + rx]
            : 1
        if (rdVal >= 1 && rdVal <= maxDepth) {
          keptCount++
          if (rdVal >= 2 && opts?.backingKind && (outKinds[i] & 15) !== 11) outKinds[i] = opts.backingKind
        } else {
          outKinds[i] = 0
          carvedMask[i] = 1
          removedCount++
        }
      }
    }
  }
  if (keptCount === 0) return copyOut()

  // Seal single-voxel diagonal gaps on curved hoods/fenders/doors by adding a solid 1-voxel inner sheetmetal
  // backing strictly into shut interior air (`!extAir`) directly 6-adjacent to kept outer shell cells (#584).
  let backedAdded = 0
  if (opts?.backingKind) {
    const bk = opts.backingKind
    const baseSnapshot = outKinds.slice()
    for (let y = 0; y < h; y++) {
      const ry = y + oy
      if (ry < 0 || ry >= rh) continue
      const yOff = y * strideY
      const rYOff = ry * rStrideY
      for (let z = 0; z < d; z++) {
        const rz = z + oz
        if (rz < 0 || rz >= rd) continue
        const row = yOff + z * w
        const rRow = rYOff + rz * rw
        for (let x = 0; x < w; x++) {
          const i = row + x
          if (baseSnapshot[i] !== 0) continue
          const rx = x + ox
          if (rx < 0 || rx >= rw || extAir[rRow + rx]) continue
          const adj =
            (x > 0 && baseSnapshot[i - 1] !== 0 && (baseSnapshot[i - 1] & 15) !== MAT_GLASS) ||
            (x + 1 < w && baseSnapshot[i + 1] !== 0 && (baseSnapshot[i + 1] & 15) !== MAT_GLASS) ||
            (z > 0 && baseSnapshot[i - w] !== 0 && (baseSnapshot[i - w] & 15) !== MAT_GLASS) ||
            (z + 1 < d && baseSnapshot[i + w] !== 0 && (baseSnapshot[i + w] & 15) !== MAT_GLASS) ||
            (y > 0 && baseSnapshot[i - strideY] !== 0 && (baseSnapshot[i - strideY] & 15) !== MAT_GLASS) ||
            (y + 1 < h && baseSnapshot[i + strideY] !== 0 && (baseSnapshot[i + strideY] & 15) !== MAT_GLASS)
          if (adj) {
            outKinds[i] = bk
            backedAdded++
          }
        }
      }
    }
  }
  // Close Swiss-cheese pinholes & thin-sheet diagonal gaps via 2-pass thin-axis 2D morphological closing,
  // prune dangling 1-voxel edge whiskers, and keep ONLY the largest 6-connected exterior shell component so
  // ejected breakaway hoods/doors/bumpers read as solid stamped sheet-metal panels (#584).
  {
    const fillKind = opts?.backingKind ?? (MAT_ROOFING | (14 << 8))
    // 1. 4-pass morphological closing + enclosed interior-hole fill (up to 6-cell span across sheet plane):
    //    completely closes coarse-proxy square perforations on detached hoods, doors, and bumpers!
    for (let pass = 0; pass < 4; pass++) {
      const pinSnap = outKinds.slice()
      for (let y = 1; y < h - 1; y++) {
        const yOff = y * strideY
        for (let z = 1; z < d - 1; z++) {
          const row = yOff + z * w
          for (let x = 1; x < w - 1; x++) {
            const i = row + x
            if (pinSnap[i] !== 0) continue
            const xm = pinSnap[i - 1] !== 0 ? 1 : 0, xp = pinSnap[i + 1] !== 0 ? 1 : 0
            const zm = pinSnap[i - w] !== 0 ? 1 : 0, zp = pinSnap[i + w] !== 0 ? 1 : 0
            const ym = pinSnap[i - strideY] !== 0 ? 1 : 0, yp = pinSnap[i + strideY] !== 0 ? 1 : 0
            const c = xm + xp + zm + zp + ym + yp
            const bridgedAxes = (xm && xp ? 1 : 0) + (zm && zp ? 1 : 0) + (ym && yp ? 1 : 0)
            // Also check 2-to-5-cell span enclosure along the two broad panel axes so coarse 4x4 panel holes heal solid.
            let enclosed2d = false
            if (c >= 2 && bridgedAxes < 2) {
              const hasRay = (dx: number, dy: number, dz: number): boolean => {
                for (let s = 1; s <= 6; s++) {
                  const nx = x + dx * s, ny = y + dy * s, nz = z + dz * s
                  if (nx < 0 || ny < 0 || nz < 0 || nx >= w || ny >= h || nz >= d) return false
                  if (pinSnap[ny * strideY + nz * w + nx] !== 0) return true
                }
                return false
              }
              const spanX = hasRay(-1, 0, 0) && hasRay(1, 0, 0)
              const spanY = hasRay(0, -1, 0) && hasRay(0, 1, 0)
              const spanZ = hasRay(0, 0, -1) && hasRay(0, 0, 1)
              enclosed2d = (spanX && spanZ) || (spanX && spanY) || (spanY && spanZ)
            }
            if (c >= 4 || (bridgedAxes >= 1 && c >= 3) || enclosed2d) {
              const sample =
                (xm ? pinSnap[i - 1] : 0) || (xp ? pinSnap[i + 1] : 0) ||
                (ym ? pinSnap[i - strideY] : 0) || (yp ? pinSnap[i + strideY] : 0) ||
                (zm ? pinSnap[i - w] : 0) || (zp ? pinSnap[i + w] : 0)
              outKinds[i] = sample && (sample & 15) !== MAT_GLASS ? sample : fillKind
              backedAdded++
            }
          }
        }
      }
    }
    // 1b. Prune frayed 1-voxel dangling whiskers/spikes (<= 1 solid 6-neighbor) along broken panel edges.
    const whiskSnap = outKinds.slice()
    for (let y = 0; y < h; y++) {
      const yOff = y * strideY
      for (let z = 0; z < d; z++) {
        const row = yOff + z * w
        for (let x = 0; x < w; x++) {
          const i = row + x
          if (whiskSnap[i] === 0) continue
          const c =
            (x > 0 && whiskSnap[i - 1] !== 0 ? 1 : 0) + (x + 1 < w && whiskSnap[i + 1] !== 0 ? 1 : 0) +
            (z > 0 && whiskSnap[i - w] !== 0 ? 1 : 0) + (z + 1 < d && whiskSnap[i + w] !== 0 ? 1 : 0) +
            (y > 0 && whiskSnap[i - strideY] !== 0 ? 1 : 0) + (y + 1 < h && whiskSnap[i + strideY] !== 0 ? 1 : 0)
          if (c <= 1) {
            outKinds[i] = 0
            carvedMask[i] = 1
            removedCount++
          }
        }
      }
    }
    // 2. Keep ONLY the largest 6-connected solid component (drops floating slivers/fragments)
    const compId = new Int32Array(total)
    const bfsQ = new Int32Array(total)
    let bestComp = 0, bestSize = 0, curComp = 0
    for (let i = 0; i < total; i++) {
      if (outKinds[i] === 0 || compId[i] !== 0) continue
      curComp++
      let qh = 0, qt = 0
      compId[i] = curComp
      bfsQ[qt++] = i
      while (qh < qt) {
        const cur = bfsQ[qh++]
        const cx = cur % w, rem = (cur - cx) / w, cz = rem % d, cy = (rem - cz) / d
        if (cx > 0 && outKinds[cur - 1] !== 0 && compId[cur - 1] === 0) { compId[cur - 1] = curComp; bfsQ[qt++] = cur - 1 }
        if (cx + 1 < w && outKinds[cur + 1] !== 0 && compId[cur + 1] === 0) { compId[cur + 1] = curComp; bfsQ[qt++] = cur + 1 }
        if (cz > 0 && outKinds[cur - w] !== 0 && compId[cur - w] === 0) { compId[cur - w] = curComp; bfsQ[qt++] = cur - w }
        if (cz + 1 < d && outKinds[cur + w] !== 0 && compId[cur + w] === 0) { compId[cur + w] = curComp; bfsQ[qt++] = cur + w }
        if (cy > 0 && outKinds[cur - strideY] !== 0 && compId[cur - strideY] === 0) { compId[cur - strideY] = curComp; bfsQ[qt++] = cur - strideY }
        if (cy + 1 < h && outKinds[cur + strideY] !== 0 && compId[cur + strideY] === 0) { compId[cur + strideY] = curComp; bfsQ[qt++] = cur + strideY }
      }
      if (qt > bestSize) { bestSize = qt; bestComp = curComp }
    }
    if (bestComp > 0 && bestSize >= 24) {
      for (let i = 0; i < total; i++) {
        if (outKinds[i] !== 0 && compId[i] !== bestComp) {
          outKinds[i] = 0
          carvedMask[i] = 1
          removedCount++
        }
      }
    }
    // 3. Prune 1-voxel dangling whiskers/spikes (<= 1 6-neighbor, 2 passes)
    for (let pass = 0; pass < 2; pass++) {
      const snapW = outKinds.slice()
      for (let y = 0; y < h; y++) {
        const yOff = y * strideY
        for (let z = 0; z < d; z++) {
          const row = yOff + z * w
          for (let x = 0; x < w; x++) {
            const i = row + x
            if (snapW[i] === 0) continue
            let n6 = 0
            if (x > 0 && snapW[i - 1] !== 0) n6++
            if (x + 1 < w && snapW[i + 1] !== 0) n6++
            if (z > 0 && snapW[i - w] !== 0) n6++
            if (z + 1 < d && snapW[i + w] !== 0) n6++
            if (y > 0 && snapW[i - strideY] !== 0) n6++
            if (y + 1 < h && snapW[i + strideY] !== 0) n6++
            if (n6 <= 1) {
              outKinds[i] = 0
              carvedMask[i] = 1
              removedCount++
            }
          }
        }
      }
    }
  }
  if (removedCount === 0 && backedAdded === 0) return copyOut()

  const outSurface = surface === undefined ? undefined : removedCount > 0 ? filterCarvedSurface(surface, size, carvedMask) : surface.slice()
  return {
    kinds: outKinds,
    ...(outSurface !== undefined ? { surface: outSurface } : {}),
    removedCount,
  }
}

/**
 * Normalized `[s0, s1, y0, y1, w0, w1]` panel fractions matching Rust `PANEL_ZONES` (#584):
 * `0=frontBumper, 1=rearBumper, 2=hood, 3=trunk, 4=doorL, 5=doorR`.
 */
export const PANEL_ZONES: readonly (readonly [number, number, number, number, number, number])[] = [
  [0.88, 1.00, 0.10, 0.48, 0.04, 0.96], // 0: frontBumper
  [0.00, 0.12, 0.10, 0.50, 0.04, 0.96], // 1: rearBumper
  [0.66, 0.92, 0.42, 0.68, 0.10, 0.90], // 2: hood
  [0.06, 0.24, 0.44, 0.74, 0.10, 0.90], // 3: trunk
  [0.29, 0.69, 0.14, 0.66, 0.00, 0.18], // 4: doorL
  [0.29, 0.69, 0.14, 0.66, 0.82, 1.00], // 5: doorR
]

/**
 * Computes the deterministic coarse 10 cm `[x0, y0, z0, x1, y1, z1]` bounding box (inclusive-exclusive)
 * for breakaway panel `panelIdx` (`0..5`) on a chassis of `size` coarse cells facing `front` (`0=+x, 1=-x, 2=+z, 3=-z`).
 * Matches Rust `panel_local_box` in `engine/core/src/bodies/living.rs` verbatim (#584).
 */
export function panelCoarseBox(
  size: SkinVec3,
  front: VehicleFront,
  panelIdx: number,
): readonly [number, number, number, number, number, number] {
  const idx = Math.max(0, Math.min(5, Math.floor(panelIdx)))
  const zone = PANEL_ZONES[idx]
  const span = (n: number, f0: number, f1: number): [number, number] => {
    if (n <= 0) return [0, 0]
    const a = Math.min(n - 1, Math.max(0, Math.floor(Math.fround(n * Math.fround(f0)))))
    const b = Math.min(n, Math.max(a + 1, Math.ceil(Math.fround(n * Math.fround(f1)))))
    return [a, b]
  }
  const [s0, s1, y0, y1, w0, w1] = zone
  const [ya, yb] = span(size[1], y0, y1)
  const f = front & 3
  let xa: number, xb: number, za: number, zb: number
  if (f === 0) {
    ;[xa, xb] = span(size[0], s0, s1)
    ;[za, zb] = span(size[2], w0, w1)
  } else if (f === 1) {
    ;[xa, xb] = span(size[0], Math.fround(1 - s1), Math.fround(1 - s0))
    ;[za, zb] = span(size[2], Math.fround(1 - w1), Math.fround(1 - w0))
  } else if (f === 2) {
    ;[xa, xb] = span(size[0], Math.fround(1 - w1), Math.fround(1 - w0))
    ;[za, zb] = span(size[2], s0, s1)
  } else {
    ;[xa, xb] = span(size[0], w0, w1)
    ;[za, zb] = span(size[2], Math.fround(1 - s1), Math.fround(1 - s0))
  }
  return [xa, ya, za, xb, yb, zb]
}

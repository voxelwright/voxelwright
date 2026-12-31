// Dynamic camera occluders (street traffic, living vehicles, fallen street furniture/poles, broken chunks):
// zero-GC oriented bounding box extraction and analytical ray-vs-OBB sightline tests (#2590).
import type { Deck } from './decks.ts'
import { outlineOf } from './outline.ts'
import type { Piece } from './pieces/types.ts'

/** Oriented bounding box in world cell coordinates for dynamic camera sightline resolution. */
export interface DynamicOccluder {
  /** World center of the box (cells). */
  at: [number, number, number]
  /** Orientation quaternion [x, y, z, w]. */
  rot: [number, number, number, number]
  /** Half-extents [hx, hy, hz] in local axes (cells). */
  half: [number, number, number]
}

export const newDynamicOccluder = (): DynamicOccluder => ({
  at: [0, 0, 0],
  rot: [0, 0, 0, 1],
  half: [0, 0, 0],
})

/**
 * Fills `out` starting at `start` with dynamic occluders within `reach` cells of `(x, y, z)`,
 * skipping `ignoreId` when provided, and returns the new total count in `out`.
 */
export type CameraOccludersFn = (
  x: number,
  y: number,
  z: number,
  reach: number,
  out: DynamicOccluder[],
  start: number,
  ignoreId: number,
) => number

interface LocalBox {
  readonly cx: number
  readonly cy: number
  readonly cz: number
  readonly hx: number
  readonly hy: number
  readonly hz: number
}

const deckBoxCache = new WeakMap<Float32Array, LocalBox | null>()
const pieceBoxesCache = new WeakMap<Uint32Array, readonly LocalBox[]>()

/** Rotates local vector `(vx, vy, vz)` by unit quaternion `q` and adds `origin` into `dst`. */
function placeLocal(
  origin: readonly number[],
  q: readonly number[],
  vx: number,
  vy: number,
  vz: number,
  dst: [number, number, number],
): void {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
  const tx = 2 * (qy * vz - qz * vy)
  const ty = 2 * (qz * vx - qx * vz)
  const tz = 2 * (qx * vy - qy * vx)
  dst[0] = origin[0] + vx + qw * tx + (qy * tz - qz * ty)
  dst[1] = origin[1] + vy + qw * ty + (qz * tx - qx * tz)
  dst[2] = origin[2] + vz + qw * tz + (qx * ty - qy * tx)
}

/** Cached tight local AABB `[cx, cy, cz, hx, hy, hz]` of a street `Deck` from its per-height `rows`. */
function localBoxOfDeck(rows: Float32Array): LocalBox | null {
  let cached = deckBoxCache.get(rows)
  if (cached !== undefined) return cached
  const sy = rows.length >> 2
  let minX = Infinity, maxX = -Infinity
  let minY = sy, maxY = -1
  let minZ = Infinity, maxZ = -Infinity
  for (let y = 0; y < sy; y++) {
    const o = y * 4
    const x0 = rows[o], x1 = rows[o + 1], z0 = rows[o + 2], z1 = rows[o + 3]
    if (x1 <= x0 || z1 <= z0) continue
    if (x0 < minX) minX = x0
    if (x1 > maxX) maxX = x1
    if (y < minY) minY = y
    if (y + 1 > maxY) maxY = y + 1
    if (z0 < minZ) minZ = z0
    if (z1 > maxZ) maxZ = z1
  }
  cached = maxY > minY && maxX > minX && maxZ > minZ
    ? {
        cx: (minX + maxX) * 0.5,
        cy: (minY + maxY) * 0.5,
        cz: (minZ + maxZ) * 0.5,
        hx: (maxX - minX) * 0.5,
        hy: (maxY - minY) * 0.5,
        hz: (maxZ - minZ) * 0.5,
      }
    : null
  deckBoxCache.set(rows, cached)
  return cached
}

/** Appends a tight OBB for a street `Deck` (unwoken traffic car, parked car, bus, tram) into `out[n]`. */
export function appendDeckOccluder(
  deck: Pick<Deck, 'at' | 'rot' | 'rows'>,
  out: DynamicOccluder[],
  n: number,
): number {
  const box = localBoxOfDeck(deck.rows)
  if (!box) return n
  const dst = out[n] ?? (out[n] = newDynamicOccluder())
  placeLocal(deck.at, deck.rot, box.cx, box.cy, box.cz, dst.at)
  dst.rot[0] = deck.rot[0]; dst.rot[1] = deck.rot[1]; dst.rot[2] = deck.rot[2]; dst.rot[3] = deck.rot[3]
  dst.half[0] = box.hx; dst.half[1] = box.hy; dst.half[2] = box.hz
  return n + 1
}

/**
 * Computes tight local OBBs (in unscaled cell coordinates relative to `[0, 0, 0]`) from a piece's `born` outline.
 * Tall L-shaped / T-shaped fixtures (e.g. felled street lamp posts and utility poles) are split into two tight
 * boxes (shaft + upper mast arm/head) so empty space beneath the mast arm never acts as a phantom wall.
 */
function localBoxesOfPiece(born: Piece['born']): readonly LocalBox[] {
  const faces = born.faces
  const [sx, sy, sz] = born.size
  if (!faces || faces.length === 0) {
    if (sx <= 0 || sy <= 0 || sz <= 0) return []
    return [{ cx: sx * 0.5, cy: sy * 0.5, cz: sz * 0.5, hx: sx * 0.5, hy: sy * 0.5, hz: sz * 0.5 }]
  }
  const cached = pieceBoxesCache.get(faces)
  if (cached) return cached
  const outline = outlineOf(born)
  const sliceBox = (yStart: number, yEnd: number): LocalBox | null => {
    let minX = 32767, maxX = -1, minZ = 32767, maxZ = -1
    let minY = yEnd, maxY = -1
    for (let y = yStart; y < yEnd; y++) {
      const o = y * 4
      const x0 = outline[o], x1 = outline[o + 1], z0 = outline[o + 2], z1 = outline[o + 3]
      if (x1 <= x0 || z1 <= z0) continue
      if (x0 < minX) minX = x0
      if (x1 > maxX) maxX = x1
      if (z0 < minZ) minZ = z0
      if (z1 > maxZ) maxZ = z1
      if (y < minY) minY = y
      if (y + 1 > maxY) maxY = y + 1
    }
    if (maxY <= minY || maxX <= minX || maxZ <= minZ) return null
    return {
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5,
      cz: (minZ + maxZ) * 0.5,
      hx: (maxX - minX) * 0.5,
      hy: (maxY - minY) * 0.5,
      hz: (maxZ - minZ) * 0.5,
    }
  }
  let boxes: LocalBox[] = []
  if (sy >= 24) {
    const splitY = Math.floor(sy * 0.72)
    const lower = sliceBox(0, splitY)
    const upper = sliceBox(splitY, sy)
    if (lower && upper) {
      const lowSpan = Math.max(lower.hx, lower.hz) * 2
      const upSpan = Math.max(upper.hx, upper.hz) * 2
      if (lowSpan <= 12 && upSpan >= lowSpan * 1.8) {
        boxes = [lower, upper]
      }
    }
  }
  if (boxes.length === 0) {
    const whole = sliceBox(0, sy)
    if (whole) boxes = [whole]
  }
  pieceBoxesCache.set(faces, boxes)
  return boxes
}

/**
 * Appends tight world-cell OBBs for a dynamic solver `Piece` (fallen lamp post, utility pole, stop sign,
 * felled tree, or large broken chunk) into `out` starting at `n`. Skips ghost previews and tiny rubble.
 */
export function appendPieceOccluders(
  piece: Pick<Piece, 'pos' | 'rot' | 'born' | 'cell' | 'ghost'>,
  out: DynamicOccluder[],
  n: number,
): number {
  if (piece.ghost) return n
  const born = piece.born
  const scale = piece.cell || 1
  const sx = born.size[0] * scale, sy = born.size[1] * scale, sz = born.size[2] * scale
  if (Math.max(sx, sy, sz) < 10 && born.cells < 60) return n
  const boxes = localBoxesOfPiece(born)
  const com = born.com
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]
    const dst = out[n] ?? (out[n] = newDynamicOccluder())
    const lx = (b.cx - com[0]) * scale
    const ly = (b.cy - com[1]) * scale
    const lz = (b.cz - com[2]) * scale
    placeLocal(piece.pos, piece.rot, lx, ly, lz, dst.at)
    dst.rot[0] = piece.rot[0]; dst.rot[1] = piece.rot[1]; dst.rot[2] = piece.rot[2]; dst.rot[3] = piece.rot[3]
    dst.half[0] = b.hx * scale; dst.half[1] = b.hy * scale; dst.half[2] = b.hz * scale
    n++
  }
  return n
}

/**
 * Exact segment-vs-OBB slab intersection for segment `from -> to` (`t in [0, 1]`) against `occ`
 * expanded by `pad` cells on each axis. Returns the entry fraction `t in [0, 1)` on hit, or `-1` on miss.
 */
export function rayObbHit(
  from: readonly number[],
  to: readonly number[],
  occ: DynamicOccluder,
  pad: number,
): number {
  const ox = from[0] - occ.at[0], oy = from[1] - occ.at[1], oz = from[2] - occ.at[2]
  const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
  // Inverse unit quaternion (-qx, -qy, -qz, qw).
  const qx = -occ.rot[0], qy = -occ.rot[1], qz = -occ.rot[2], qw = occ.rot[3]
  const otx = 2 * (qy * oz - qz * oy), oty = 2 * (qz * ox - qx * oz), otz = 2 * (qx * oy - qy * ox)
  const lox = ox + qw * otx + (qy * otz - qz * oty)
  const loy = oy + qw * oty + (qz * otx - qx * otz)
  const loz = oz + qw * otz + (qx * oty - qy * otx)

  const dtx = 2 * (qy * dz - qz * dy), dty = 2 * (qz * dx - qx * dz), dtz = 2 * (qx * dy - qy * dx)
  const ldx = dx + qw * dtx + (qy * dtz - qz * dty)
  const ldy = dy + qw * dty + (qz * dtx - qx * dtz)
  const ldz = dz + qw * dtz + (qx * dty - qy * dtx)

  let tMin = -Infinity, tMax = Infinity
  // Axis X
  const hx = occ.half[0] + pad
  if (Math.abs(ldx) < 1e-12) {
    if (lox < -hx || lox > hx) return -1
  } else {
    const inv = 1 / ldx
    let t1 = (-hx - lox) * inv, t2 = (hx - lox) * inv
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp }
    if (t1 > tMin) tMin = t1
    if (t2 < tMax) tMax = t2
    if (tMin > tMax) return -1
  }
  // Axis Y
  const hy = occ.half[1] + pad
  if (Math.abs(ldy) < 1e-12) {
    if (loy < -hy || loy > hy) return -1
  } else {
    const inv = 1 / ldy
    let t1 = (-hy - loy) * inv, t2 = (hy - loy) * inv
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp }
    if (t1 > tMin) tMin = t1
    if (t2 < tMax) tMax = t2
    if (tMin > tMax) return -1
  }
  // Axis Z
  const hz = occ.half[2] + pad
  if (Math.abs(ldz) < 1e-12) {
    if (loz < -hz || loz > hz) return -1
  } else {
    const inv = 1 / ldz
    let t1 = (-hz - loz) * inv, t2 = (hz - loz) * inv
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp }
    if (t1 > tMin) tMin = t1
    if (t2 < tMax) tMax = t2
    if (tMin > tMax) return -1
  }
  if (tMax <= 0.04 || tMin >= 1) return -1
  return tMin > 0 ? tMin : 0
}

/** Whether world point `p` lies inside `occ` expanded by `pad` cells on each axis. */
export function pointInObb(p: readonly number[], occ: DynamicOccluder, pad: number): boolean {
  const ox = p[0] - occ.at[0], oy = p[1] - occ.at[1], oz = p[2] - occ.at[2]
  const qx = -occ.rot[0], qy = -occ.rot[1], qz = -occ.rot[2], qw = occ.rot[3]
  const tx = 2 * (qy * oz - qz * oy), ty = 2 * (qz * ox - qx * oz), tz = 2 * (qx * oy - qy * ox)
  const lx = ox + qw * tx + (qy * tz - qz * ty)
  const ly = oy + qw * ty + (qz * tx - qx * tz)
  const lz = oz + qw * tz + (qx * ty - qy * tx)
  return (
    Math.abs(lx) <= occ.half[0] + pad &&
    Math.abs(ly) <= occ.half[1] + pad &&
    Math.abs(lz) <= occ.half[2] + pad
  )
}

/** Highest world-Y coordinate (cells) of an oriented bounding box. */
export function occluderWorldTopY(occ: DynamicOccluder): number {
  const qx = occ.rot[0], qy = occ.rot[1], qz = occ.rot[2], qw = occ.rot[3]
  const r10 = 2 * (qx * qy + qz * qw)
  const r11 = 1 - 2 * (qx * qx + qz * qz)
  const r12 = 2 * (qy * qz - qx * qw)
  return occ.at[1] + Math.abs(r10) * occ.half[0] + Math.abs(r11) * occ.half[1] + Math.abs(r12) * occ.half[2]
}

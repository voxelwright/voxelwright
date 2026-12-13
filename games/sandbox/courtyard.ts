// Canary 1 (`games/sandbox`): Destructible 10 cm voxel courtyard (#1509).
// Built strictly on `kits/vehicles/` collider contract; zero `games/voxels-world/` or `kits/open-world/` imports.
import type { SandboxCarCollider } from '../../kits/vehicles/index.ts'

export const CELL_SIZE_M = 0.1
export const COURTYARD_HALF_M = 12

export interface CourtyardSnapshot {
  readonly cellSizeM: number
  readonly halfExtentM: number
  readonly initialSolidCells: number
  readonly intactSolidCells: number
  readonly destroyedCells: number
}

export interface VoxelCourtyard extends SandboxCarCollider {
  readonly cellSizeM: number
  readonly halfExtentM: number
  isSolidCell(cx: number, cy: number, cz: number): boolean
  carveSphere(cxM: number, cyM: number, czM: number, radiusM: number): number
  snapshot(): CourtyardSnapshot
  cells(): IterableIterator<readonly [number, number, number]>
}

const packKey = (cx: number, cy: number, cz: number): number =>
  ((cx + 512) & 0x3ff) | (((cy + 64) & 0xff) << 10) | (((cz + 512) & 0x3ff) << 18)

const unpackKey = (key: number): readonly [number, number, number] => [
  (key & 0x3ff) - 512,
  ((key >>> 10) & 0xff) - 64,
  ((key >>> 18) & 0x3ff) - 512,
]

const MAX_HALF_EXTENT_M = 48

/** Creates a 24 m × 24 m courtyard with 10 cm destructible masonry pillars and a clamped perimeter boundary. */
export function createVoxelCourtyard(halfExtentM = COURTYARD_HALF_M): VoxelCourtyard {
  if (!Number.isFinite(halfExtentM) || halfExtentM <= 0 || halfExtentM > MAX_HALF_EXTENT_M) {
    throw new Error(`createVoxelCourtyard: halfExtentM must be in (0, ${MAX_HALF_EXTENT_M}] (got ${String(halfExtentM)})`)
  }
  const solid = new Set<number>()

  const addBoxM = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void => {
    const cx0 = Math.round(x0 / CELL_SIZE_M)
    const cx1 = Math.round(x1 / CELL_SIZE_M)
    const cy0 = Math.round(y0 / CELL_SIZE_M)
    const cy1 = Math.round(y1 / CELL_SIZE_M)
    const cz0 = Math.round(z0 / CELL_SIZE_M)
    const cz1 = Math.round(z1 / CELL_SIZE_M)
    for (let cx = cx0; cx < cx1; cx++) {
      for (let cy = cy0; cy < cy1; cy++) {
        for (let cz = cz0; cz < cz1; cz++) {
          solid.add(packKey(cx, cy, cz))
        }
      }
    }
  }

  // Four destructible 10 cm voxel pillars inside the courtyard (each 1.0 m × 1.2 m × 1.0 m = 1,200 cells).
  const pillars: readonly (readonly [number, number])[] = [
    [0, 6.0],
    [5.5, 0],
    [-5.5, 0],
    [0, -6.0],
  ]
  for (const [px, pz] of pillars) {
    addBoxM(px - 0.5, 0, pz - 0.5, px + 0.5, 1.2, pz + 0.5)
  }

  const initialSolidCells = solid.size
  let destroyedCells = 0

  const carveSphere = (cxM: number, cyM: number, czM: number, radiusM: number): number => {
    const rCells = Math.ceil(radiusM / CELL_SIZE_M)
    const r2 = radiusM * radiusM
    const c0x = Math.round(cxM / CELL_SIZE_M)
    const c0y = Math.round(cyM / CELL_SIZE_M)
    const c0z = Math.round(czM / CELL_SIZE_M)
    let removed = 0
    for (let dx = -rCells; dx <= rCells; dx++) {
      for (let dy = -rCells; dy <= rCells; dy++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const wx = dx * CELL_SIZE_M
          const wy = dy * CELL_SIZE_M
          const wz = dz * CELL_SIZE_M
          if (wx * wx + wy * wy + wz * wz > r2) continue
          const key = packKey(c0x + dx, c0y + dy, c0z + dz)
          if (solid.delete(key)) removed++
        }
      }
    }
    destroyedCells += removed
    return removed
  }

  const hitsSolidFootprint = (xM: number, zM: number, radiusM: number): boolean => {
    const rCells = Math.ceil(radiusM / CELL_SIZE_M)
    const c0x = Math.round(xM / CELL_SIZE_M)
    const c0z = Math.round(zM / CELL_SIZE_M)
    for (let dx = -rCells; dx <= rCells; dx++) {
      for (let dz = -rCells; dz <= rCells; dz++) {
        if ((dx * CELL_SIZE_M) ** 2 + (dz * CELL_SIZE_M) ** 2 > radiusM * radiusM) continue
        if (solid.has(packKey(c0x + dx, 4, c0z + dz))) return true
      }
    }
    return false
  }

  return {
    cellSizeM: CELL_SIZE_M,
    halfExtentM,
    isSolidCell(cx, cy, cz) {
      return solid.has(packKey(cx, cy, cz))
    },
    carveSphere,
    resolveCarMotion(prevX, prevZ, nextX, nextZ, halfExtentCarM, speedMps) {
      const wallLimit = halfExtentM - halfExtentCarM
      let clampedX = nextX
      let clampedZ = nextZ
      let wallHit = false
      if (clampedX < -wallLimit) { clampedX = -wallLimit; wallHit = true }
      else if (clampedX > wallLimit) { clampedX = wallLimit; wallHit = true }
      if (clampedZ < -wallLimit) { clampedZ = -wallLimit; wallHit = true }
      else if (clampedZ > wallLimit) { clampedZ = wallLimit; wallHit = true }

      if (hitsSolidFootprint(clampedX, clampedZ, halfExtentCarM)) {
        if (speedMps >= 3.0) {
          carveSphere(clampedX, 0.5, clampedZ, Math.min(1.8, 0.7 + speedMps * 0.08))
        }
        return { x: prevX, z: prevZ, hit: true, groundY: 0 }
      }
      return { x: clampedX, z: clampedZ, hit: wallHit, groundY: 0 }
    },
    snapshot() {
      return {
        cellSizeM: CELL_SIZE_M,
        halfExtentM,
        initialSolidCells,
        intactSolidCells: solid.size,
        destroyedCells,
      }
    },
    *cells() {
      for (const key of solid) yield unpackKey(key)
    },
  }
}

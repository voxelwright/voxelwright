import type { RawShop } from './neighborhood.ts'
import { boxes, type Edit } from './edits.ts'

export const SHOP_WINDOWS = new URLSearchParams(globalThis.location?.search ?? '').get('shopWindows') === '1'
export const DOOR_HALF_WIDTH_CELLS = 9

// The ordinary unlit window code (248) is shared across the Bay. Only the
// polished version on a display gets clear transmission and a cut edge.
export const DISPLAY_PANE = (248 << 8) | 128 | 11

/** Loose bottle necks fall outside the blast itself. Keep the solver's small
 * stock cuts as exact boxes alongside the permanent blast, so dropping the
 * distant rubble group cannot put them back. The page still has the pre-cut
 * cells when the mover reports the removal. */
export function displayCut(runs: Int32Array, box: Edit['box'], land: { world_kind(x: number, y: number, z: number): number }): Edit | null {
  // Only local cuts in the display can be stock. Avoid probing structural releases.
  if (box[3] - box[0] > 20 || box[4] - box[1] > 32 || box[5] - box[2] > 20) return null
  let stock = false
  for (let i = 0; i < runs.length; i += 5) {
    if (runs[i + 4] !== 0) return null
    for (let x = runs[i]; !stock && x < runs[i+1]; x++) {
      const k = land.world_kind(x, runs[i+2], runs[i+3])
      stock = (k & 143) === (128 | 11) && (k >> 8) >= 16 && (k >> 8) <= 248
    }
  }
  if (!stock) return null
  const cuts = new Int32Array(runs.length / 5 * 7)
  for (let i = 0, j = 0; i < runs.length; i += 5, j += 7) {
    cuts[j] = runs[i]; cuts[j+1] = runs[i+1]
    cuts[j+2] = runs[i+2]; cuts[j+3] = runs[i+2] + 1
    cuts[j+4] = runs[i+3]; cuts[j+5] = runs[i+3] + 1
  }
  return boxes(cuts, box)
}

export function storefrontId(shop: RawShop): string {
  return `shop:${shop.n}:${shop.x.toFixed(1)},${shop.z.toFixed(1)}`
}

export interface Footprint {
  x: number
  z: number
  cos: number
  sin: number
  halfWidth: number
  halfDepth: number
}

/** True when two oriented rectangles touch or overlap. Coordinates and extents use metres. */
export function footprintsMeet(a: Footprint, b: Footprint): boolean {
  const dx = a.x - b.x, dz = a.z - b.z
  const cos = Math.abs(a.cos * b.cos + a.sin * b.sin)
  const sin = Math.abs(a.cos * b.sin - a.sin * b.cos)
  return Math.abs(dx * a.cos - dz * a.sin) <= a.halfWidth + b.halfWidth * cos + b.halfDepth * sin
    && Math.abs(dx * a.sin + dz * a.cos) <= a.halfDepth + b.halfWidth * sin + b.halfDepth * cos
    && Math.abs(dx * b.cos - dz * b.sin) <= b.halfWidth + a.halfWidth * cos + a.halfDepth * sin
    && Math.abs(dx * b.sin + dz * b.cos) <= b.halfDepth + a.halfWidth * sin + a.halfDepth * cos
}

export function entranceCorridor(x: number, z: number, nx: number, nz: number, reach: number, recess = 0): Footprint {
  const length = Math.hypot(nx, nz)
  const sin = nx / length, cos = nz / length
  // Include the avatar radius alongside the 1.8 m doorway and a step inside the entrance.
  const near = -0.4, far = Math.max(3.3, reach) + recess
  const center = (near + far) / 2
  return { x: x + center * sin, z: z + center * cos, cos, sin, halfWidth: DOOR_HALF_WIDTH_CELLS / 10 + 0.35, halfDepth: (far - near) / 2 }
}

// #1443. Stock has one owner. Neither furnishing nor extending a room
// calls the dresser again. Coordinates are local, half-open 10 cm cells.
import { dressWindow, type Fitting } from './interior-modules.ts'
import type { StorePlaceMeta } from './interiors.ts'

export const BAY_DEPTH = 12

export interface ShopWindowSlot {
  place: StorePlaceMeta
  seed: number
  lo: number
  hi: number
  depth: number
  height: number
  doorLo: number
  doorHi: number
}

export function stockWindow(front: Fitting[], slot: ShopWindowSlot) {
  const boxes: Fitting[] = []
  // Keep the original panel and its seed until the tenant kit (#1441) lands.
  dressWindow(boxes, `proc:${slot.place.id}`, slot.lo, slot.hi)
  for (const box of boxes) {
    const [x0, x1, y0, y1, z0, z1] = box
    if (!box.every(Number.isInteger) || x0 < slot.lo || x1 > slot.hi || x0 >= x1 ||
      y0 < 1 || y1 > slot.height || y0 >= y1 || z0 < 1 || z1 > slot.depth || z0 >= z1)
      throw new RangeError('Window stock outside its clear span')
    front.push(box)
  }
}

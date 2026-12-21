// #1443. Stock has one owner. Neither furnishing nor extending a room
// calls the dresser again. Coordinates are local, half-open 10 cm cells.
import type { Fitting } from './interior-modules.ts'
import { dressShopWindow } from './shop-props.ts'
import type { StorePlaceMeta } from './interior-blueprint.ts'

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
  dressShopWindow(boxes, slot)
  for (const box of boxes) {
    const [x0, x1, y0, y1, z0, z1] = box
    if (!box.every(Number.isInteger) || x0 < slot.lo || x1 > slot.hi || x0 >= x1 ||
      y0 < 1 || y1 > slot.height || y0 >= y1 || z0 < 1 || z1 > slot.depth || z0 >= z1)
      throw new RangeError('Window stock outside its clear span')
    front.push(box)
  }
}

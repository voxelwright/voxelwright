// The goods in the real shopfronts (#1443, shop-front.ts), in local 10 cm cells with the glass at z=0.
import { hue, k, type Fitting } from './interior-modules.ts'
import { hash01 } from './sign-slots.ts'

const WOOD = 10

export type FrontTrade = 'grocer' | 'books'
/** Where goods may stand in a front (shop-front.ts): `lo..hi` behind the panes, and the whole `width` along the back. */
export interface FrontSlot { lo: number; hi: number; width: number; depth: number; seed: number }

// Goods in a front are all wood or glass by material (see shop-front.ts), whatever they are painted.
const ink = (h: number, tone: number) => k(WOOD, hue(h, tone))
const oak = ink(3, 6), paper = ink(3, 0), board = ink(2, 8), upright = ink(2, 9)
/** Fruit in two tones: oranges, apples, greens, lemons, aubergines. */
const FRUIT = [[ink(2, 4), ink(2, 3)], [ink(0, 3), ink(0, 5)], [ink(7, 5), ink(6, 3)], [ink(3, 4), ink(3, 3)], [ink(19, 5), ink(18, 5)]]
const TINS = [ink(0, 3), ink(12, 5), ink(3, 3), ink(0, 5), ink(11, 5), ink(2, 3)]
const CLOTHS = [ink(0, 5), ink(14, 5), ink(9, 5), ink(3, 8), ink(1, 5), ink(13, 5), ink(3, 1), ink(15, 3)]

/** Shelves the whole width of the back, four high, each filled by `fill(x0, x1, y, row)` with `y` the top of its board. */
function backShelves(boxes: Fitting[], { width, depth }: FrontSlot, fill: (x0: number, x1: number, y: number, row: number) => void) {
  const units = Math.max(2, Math.round((width - 2) / 15)), back = depth - 5
  for (let row = 0; row < 4; row++) {
    const y = 4 + row * 6
    boxes.push([1, width - 1, y, y + 1, back, depth, board])
    if (row === 3) break
    for (let i = 0; i < units; i++) {
      const x0 = 1 + Math.round(i * (width - 2) / units), x1 = 1 + Math.round((i + 1) * (width - 2) / units)
      fill(x0 + (i ? 1 : 0), x1 - 1, y + 1, row * 7 + i)
    }
  }
  for (let i = 0; i <= units; i++) {
    const x = Math.min(width - 3, Math.max(1, Math.round(i * (width - 2) / units)))
    boxes.push([x, x + 2, 1, 23, back + 1, depth, upright])
  }
}

/** Tins and cartons with pale labels along the back. In the window crates of fruit in two tiers, a melon, and a stack of tins. */
function grocer(boxes: Fitting[], slot: FrontSlot) {
  const { lo, hi, depth, seed } = slot
  backShelves(boxes, slot, (x0, x1, y, at) => {
    for (let x = x0 + 1, i = 0; x + 2 <= x1; x += 3, i++) {
      const pick = hash01(seed + at, i), kind = TINS[Math.floor(hash01(seed, at) * 3 + pick * 3.99) % TINS.length], tall = y + 3 + Math.floor(pick * 2.9)
      boxes.push([x, x + 2, y, Math.min(y + 5, tall), depth - 4, depth - 1, kind], [x, x + 2, y + 1, y + 2, depth - 4, depth - 3, paper])
    }
  })
  const span = hi - lo - 2, crates = Math.max(2, Math.floor(span / 9))
  for (let i = 0; i < crates; i++) {
    const x0 = lo + 1 + Math.round(i * span / crates), x1 = lo + Math.round((i + 1) * span / crates)
    // The near tier stands just over the sill, the far one a hand higher.
    for (const [tier, z, y] of [[0, 4, 7], [1, 7, 10]]) {
      const [a, b] = FRUIT[(seed + i * 2 + tier * 3) % FRUIT.length]
      boxes.push([x0, x1, 1, y - 2, z, z + 3, upright], [x0, x1, y - 2, y + 1, z, z + 3, board], [x0 + 1, x1 - 1, y - 1, y, z, z + 1, oak])
      // Two whole pieces of fruit are what a tier shows of itself; the heap rises to the middle.
      for (let x = x0 + 1, n = 0; x < x1 - 1; x += 2, n++) {
        const end = Math.min(x + 2, x1 - 1), middle = Math.abs(x + 1 - (x0 + x1) / 2) < 2.1
        boxes.push([x, end, y + 1, y + (middle ? 3 : 2), z, z + 2, n & 1 ? a : b], [x, end, y + 1, y + 2, z + 2, z + 3, n & 1 ? b : a])
      }
    }
  }
}

/** Books spine out along the back. In the window a long table of piles and of books stood face out on small easels. */
function books(boxes: Fitting[], slot: FrontSlot) {
  const { lo, hi, depth, seed } = slot
  backShelves(boxes, slot, (x0, x1, y, at) => {
    for (let x = x0, i = 0; x < x1; i++) {
      const pick = hash01(seed + at, i), thick = pick > 0.7 ? 2 : 1, tall = 3 + Math.floor(hash01(seed + at + 31, i) * 2.6)
      const end = Math.min(x1, x + thick)
      if (pick > 0.06) boxes.push([x, end, y, y + Math.min(5, tall), depth - 4, depth - 1, CLOTHS[Math.floor(pick * 97) % CLOTHS.length]])
      x = end
    }
  })
  boxes.push([lo + 1, hi - 1, 6, 7, 2, 8, board], [lo + 1, hi - 1, 5, 6, 2, 3, upright])
  for (const x of [lo + 1, hi - 3]) boxes.push([x, x + 2, 1, 6, 3, 7, upright])
  const span = hi - lo - 3, places = Math.max(2, Math.floor(span / 5))
  for (let i = 0; i < places; i++) {
    const x = lo + 2 + Math.round((i + 0.5) * span / places) - 2, cloth = CLOTHS[(seed + i * 3) % CLOTHS.length]
    if ((seed + i) % 2) {
      // One book, face out: a cover with a pale title, leaning on its easel.
      boxes.push([x, x + 4, 7, 8, 3, 6, upright], [x, x + 4, 8, 13, 4, 5, cloth], [x + 1, x + 3, 10, 12, 4, 5, paper], [x + 1, x + 3, 8, 11, 5, 6, upright])
    } else {
      const tall = 3 + Math.floor(hash01(seed, i) * 4)
      for (let n = 0; n < tall; n++) boxes.push([x + (n % 3 === 1 ? 1 : 0), x + 4, 7 + n, 8 + n, 3, 6, CLOTHS[(seed + i * 5 + n * 3) % CLOTHS.length]])
    }
  }
}

export function stockFront(boxes: Fitting[], trade: FrontTrade, slot: FrontSlot) {
  if (trade === 'grocer') grocer(boxes, slot)
  else books(boxes, slot)
}

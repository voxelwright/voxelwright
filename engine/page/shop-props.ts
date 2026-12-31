// The goods in the real shopfronts (#1443, shop-front.ts), in local 10 cm cells with the glass at z=0.
import { grey, hue, k, type Fitting } from './interior-modules.ts'
import { hash01 } from './sign-slots.ts'

const WOOD = 10, GLASS = 11, POLISHED = 128

export type FrontTrade = 'bar' | 'salon' | 'grocer' | 'bakery' | 'gifts' | 'books'
/** Where goods may stand in a front (shop-front.ts): `lo..hi` behind the panes, and the whole `width` along the back. */
export interface FrontSlot { lo: number; hi: number; width: number; depth: number; seed: number }

// Goods in a front are all wood or glass by material (see shop-front.ts, core `fitting_chip`), whatever they are painted.
const ink = (h: number, tone: number) => k(WOOD, hue(h, tone))
const gloss = (h: number, tone: number) => k(WOOD, hue(h, tone)) | POLISHED
const tone = (step: number) => k(WOOD, grey(step))
const sheen = (step: number) => k(WOOD, grey(step)) | POLISHED
// Polished coloured glass (`glassStock` in march-trace/core.ts: ci in 16..247, h < 23) stops primary rays cleanly.
const bottle = (h: number, t: number) => k(GLASS, hue(h % 23, t)) | POLISHED

const oak = ink(3, 6), paper = ink(3, 0), board = ink(2, 8), upright = ink(2, 9), brass = gloss(3, 4)
/** Fruit in two tones: oranges, apples, greens, lemons, aubergines. */
const FRUIT = [[ink(2, 4), ink(2, 3)], [ink(0, 3), ink(0, 5)], [ink(7, 5), ink(6, 3)], [ink(3, 4), ink(3, 3)], [ink(19, 5), ink(18, 5)]]
const TINS = [ink(0, 3), ink(12, 5), ink(3, 3), ink(0, 5), ink(11, 5), ink(2, 3)]
const CLOTHS = [ink(0, 5), ink(14, 5), ink(9, 5), ink(3, 8), ink(1, 5), ink(13, 5), ink(3, 1), ink(15, 3)]
const BAR_BOTTLES = [bottle(2, 4), bottle(8, 5), bottle(12, 0), bottle(2, 5), bottle(7, 6), bottle(0, 5)]
const SALON_BOTTLES = [bottle(21, 2), bottle(18, 2), bottle(2, 3), bottle(11, 3), gloss(3, 0)]
const BREAD = [ink(2, 4), ink(2, 5), ink(2, 6), ink(3, 3)]
const ICING = [paper, ink(21, 1), gloss(2, 6), gloss(0, 4), ink(4, 1)]
const WRAPS = [ink(0, 4), ink(11, 4), ink(3, 2), ink(14, 4), ink(21, 3)]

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

/** Back bottle shelves with labelled amber, emerald and clear bottles, a fluted dark-wood bar counter, and stools. */
function bar(boxes: Fitting[], slot: FrontSlot) {
  const { lo, hi, depth, seed } = slot
  backShelves(boxes, slot, (x0, x1, y, at) => {
    for (let x = x0 + 1, i = 0; x + 2 <= x1; x += 3, i++) {
      const pick = hash01(seed + at, i)
      if (pick < 0.08) continue
      const glass = BAR_BOTTLES[Math.floor(hash01(seed, at) * 3 + pick * 5.99) % BAR_BOTTLES.length]
      const tall = pick > 0.45 ? 5 : 4
      boxes.push(
        [x, x + 2, y, y + 3, depth - 4, depth - 2, glass],
        [x, x + 2, y + 1, y + 2, depth - 4, depth - 3, paper],
        [x, x + 1, y + 3, y + tall, depth - 3, depth - 2, glass],
        [x, x + 1, y + tall - 1, y + tall, depth - 3, depth - 2, brass],
      )
    }
  })
  const walnut = ink(2, 6), groove = ink(2, 9), barTop = gloss(2, 5), kick = tone(12)
  const chrome = sheen(3), leather = seed % 2 ? ink(0, 5) : ink(11, 6)
  // Fluted dark-wood bar counter with brass footrail and overhanging polished top.
  boxes.push(
    [lo + 1, hi - 1, 1, 10, 9, 12, walnut],
    [lo + 1, hi - 1, 1, 2, 8, 9, kick],
    [lo + 1, hi - 1, 2, 3, 7, 9, brass],
    [lo + 1, hi - 1, 10, 11, 7, 12, barTop],
  )
  for (let x = lo + 1; x < hi - 1; x++) {
    boxes.push([x, x + 1, 2, 10, 8, 9, (x - lo) & 1 ? walnut : groove])
  }
  const span = hi - lo - 2
  const tap = lo + 1 + Math.floor(span / 2)
  if (span >= 6) {
    boxes.push([tap - 1, tap + 1, 11, 15, 9, 11, brass], [tap - 1, tap + 1, 14, 15, 8, 10, brass])
  }
  const glasses = Math.max(2, Math.floor(span / 8))
  for (let i = 0; i < glasses; i++) {
    const gx = lo + 2 + Math.round((i + 0.5) * (span - 2) / glasses)
    if (Math.abs(gx - tap) <= 2) continue
    boxes.push([gx, gx + 1, 11, 13, 8, 9, BAR_BOTTLES[(seed + i * 2) % BAR_BOTTLES.length]])
  }
  const stools = Math.max(2, Math.floor(span / 7))
  for (let i = 0; i < stools; i++) {
    const cx = Math.max(lo + 2, Math.min(hi - 3, lo + 1 + Math.round((i + 0.5) * span / stools)))
    boxes.push(
      [cx - 1, cx + 2, 1, 2, 3, 6, chrome],
      [cx - 1, cx + 1, 2, 7, 4, 6, chrome],
      [cx - 1, cx + 2, 7, 8, 3, 6, leather],
    )
  }
}

/** Framed mirrors along the back wall, marble vanity counter with small bottles, and styled salon chairs on chrome pedestals. */
function salon(boxes: Fitting[], slot: FrontSlot) {
  const { lo, hi, width, depth, seed } = slot
  const dark = tone(12), marble = sheen(1), frame = gloss(3, 6), mirror = gloss(12, 0), chrome = sheen(3)
  const seat = seed % 2 ? ink(11, 5) : ink(0, 5), back = depth - 5
  boxes.push([1, width - 1, 1, 8, back, depth, dark], [1, width - 1, 8, 9, back - 1, depth, marble])
  const stations = Math.max(2, Math.round((width - 2) / 16))
  for (let i = 0; i < stations; i++) {
    const x0 = 1 + Math.round(i * (width - 2) / stations), x1 = 1 + Math.round((i + 1) * (width - 2) / stations)
    const mx0 = x0 + 1, mx1 = x1 - 1
    if (mx1 - mx0 >= 4) {
      boxes.push(
        [mx0, mx1, 9, 23, depth - 2, depth, frame],
        [mx0 + 1, mx1 - 1, 10, 22, depth - 2, depth - 1, mirror],
        [mx0 + 1, mx1 - 1, 22, 23, depth - 2, depth - 1, paper],
      )
    }
    for (let x = mx0 + 1, j = 0; x + 2 <= mx1 - 1; x += 3, j++) {
      const pick = hash01(seed + i * 17, j)
      if (pick < 0.25) continue
      const tall = 2 + Math.floor(pick * 2.4)
      boxes.push([x, x + 2, 9, 9 + Math.min(3, tall), back, back + 2, SALON_BOTTLES[Math.floor(pick * 53) % SALON_BOTTLES.length]])
      if (tall >= 3) boxes.push([x, x + 1, 12, 13, back, back + 1, chrome])
    }
  }
  const span = hi - lo - 2, chairs = Math.max(1, Math.floor(span / 10))
  for (let i = 0; i < chairs; i++) {
    const c = Math.max(lo + 4, Math.min(hi - 4, lo + 1 + Math.round((i + 0.5) * span / chairs)))
    boxes.push(
      [c - 2, c + 2, 1, 2, 5, 9, chrome],
      [c - 2, c + 2, 1, 3, 9, 10, chrome],
      [c - 1, c + 1, 2, 6, 6, 8, chrome],
      [c - 3, c + 3, 6, 8, 5, 10, seat],
      [c - 3, c - 2, 8, 10, 5, 9, chrome],
      [c + 2, c + 3, 8, 10, 5, 9, chrome],
      [c - 2, c + 2, 8, 14, 5, 7, seat],
      [c - 1, c + 1, 14, 16, 5, 7, seat],
    )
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

/** Back bread racks with scored loaves and buns, plus a warm wood counter and two-tier pastry display case in front. */
function bakery(boxes: Fitting[], slot: FrontSlot) {
  const { lo, hi, depth, seed } = slot
  const tray = ink(3, 8), score = ink(3, 1)
  backShelves(boxes, slot, (x0, x1, y, at) => {
    boxes.push([x0, x1, y, y + 1, depth - 4, depth - 1, tray])
    for (let x = x0 + 1, i = 0; x + 3 <= x1; x += 4, i++) {
      const pick = hash01(seed + at, i), crust = BREAD[Math.floor(pick * 17) % BREAD.length]
      boxes.push(
        [x, x + 3, y + 1, y + 3, depth - 4, depth - 1, crust],
        [x + 1, x + 2, y + 3, y + 4, depth - 4, depth - 1, score],
      )
    }
  })
  const marble = sheen(0), caseGlass = bottle(12, 0), sponge = ink(3, 2), choco = ink(2, 6)
  boxes.push(
    [lo + 1, hi - 1, 1, 7, 3, 10, oak],
    [lo + 2, hi - 2, 2, 6, 3, 4, board],
    [lo + 1, hi - 1, 7, 8, 3, 10, marble],
    [lo + 1, lo + 3, 8, 15, 3, 10, oak],
    [hi - 3, hi - 1, 8, 15, 3, 10, oak],
    [lo + 1, hi - 1, 8, 15, 9, 10, paper],
    [lo + 3, hi - 3, 11, 12, 5, 10, tray],
    [lo + 3, hi - 3, 8, 9, 3, 4, caseGlass],
    [lo + 1, hi - 1, 14, 15, 3, 4, brass],
    [lo + 1, hi - 1, 14, 15, 9, 10, brass],
    [lo + 3, hi - 3, 14, 15, 4, 9, caseGlass],
  )
  const innerLo = lo + 3, innerHi = hi - 3, inner = innerHi - innerLo
  const ribs = Math.floor(inner / 18)
  for (let r = 1; r <= ribs; r++) {
    const rx = innerLo + Math.round(r * inner / (ribs + 1))
    boxes.push([rx, rx + 2, 8, 15, 8, 10, oak], [rx, rx + 2, 14, 15, 4, 9, brass])
  }
  for (let x = innerLo, i = 0; x + 3 <= innerHi; x += 4, i++) {
    const pick = hash01(seed + 19, i)
    boxes.push(
      [x, x + 3, 8, 10, 4, 8, pick > 0.6 ? choco : sponge],
      [x, x + 3, 10, 11, 4, 8, ICING[Math.floor(pick * 23) % ICING.length]],
    )
  }
  for (let x = innerLo + 1, i = 0; x + 2 <= innerHi; x += 3, i++) {
    const pick = hash01(seed + 47, i)
    boxes.push(
      [x, x + 2, 12, 13, 5, 8, BREAD[Math.floor(pick * 19) % BREAD.length]],
      [x, x + 2, 13, 14, 6, 8, ICING[Math.floor(pick * 31) % ICING.length]],
    )
  }
}

/** Back display niches with porcelain, jade and terracotta vases, plus a stepped wooden display stand of gift boxes and ceramics. */
function gifts(boxes: Fitting[], slot: FrontSlot) {
  const { lo, hi, depth, seed } = slot
  const ebony = tone(13), porcelain = gloss(13, 0), cobalt = gloss(14, 5)
  const jade = bottle(9, 4), jadeDark = bottle(8, 6), terracotta = ink(1, 4), cinnabar = gloss(0, 4), teak = ink(2, 6)
  backShelves(boxes, slot, (x0, x1, y, at) => {
    const span = x1 - x0
    if (span < 4) return
    const count = span >= 10 ? 2 : 1
    for (let j = 0; j < count; j++) {
      const c = Math.max(x0 + 2, Math.min(x1 - 2, x0 + Math.round((j + 0.5) * span / count)))
      const style = Math.floor(hash01(seed + at, j) * 3)
      boxes.push([c - 2, c + 2, y, y + 1, depth - 4, depth - 1, ebony])
      if (style === 0) {
        boxes.push(
          [c - 1, c + 1, y + 1, y + 3, depth - 4, depth - 2, porcelain],
          [c - 1, c + 1, y + 2, y + 3, depth - 4, depth - 3, cobalt],
          [c - 1, c + 1, y + 3, y + 5, depth - 3, depth - 2, porcelain],
        )
      } else if (style === 1) {
        boxes.push(
          [c - 2, c + 2, y + 1, y + 4, depth - 4, depth - 1, jade],
          [c - 1, c + 1, y + 4, y + 5, depth - 3, depth - 2, jadeDark],
        )
      } else {
        boxes.push(
          [c - 1, c + 1, y + 1, y + 4, depth - 4, depth - 2, cinnabar],
          [c - 1, c + 1, y + 2, y + 3, depth - 4, depth - 3, brass],
          [c - 1, c + 1, y + 4, y + 5, depth - 4, depth - 2, terracotta],
        )
      }
    }
  })
  const span = hi - lo - 2
  const legs = Math.max(2, Math.floor(span / 20) + 1)
  for (let i = 0; i < legs; i++) {
    const lx = lo + 1 + Math.round(i * (span - 2) / (legs - 1))
    boxes.push([lx, lx + 2, 1, 4, 3, 6, teak], [lx, lx + 2, 1, 7, 6, 9, teak])
  }
  boxes.push(
    [lo + 1, hi - 1, 4, 5, 3, 6, teak],
    [lo + 1, hi - 1, 3, 4, 3, 4, oak],
    [lo + 1, hi - 1, 7, 8, 6, 9, teak],
  )
  const frontCount = Math.max(2, Math.floor(span / 5))
  for (let i = 0; i < frontCount; i++) {
    const x = Math.max(lo + 1, Math.min(hi - 4, lo + 1 + Math.round((i + 0.5) * span / frontCount) - 1))
    const pick = hash01(seed + 71, i)
    if ((seed + i) % 2) {
      const wrap = WRAPS[Math.floor(pick * 29) % WRAPS.length]
      boxes.push([x, x + 3, 5, 7, 3, 6, wrap], [x + 1, x + 2, 5, 8, 3, 6, (seed + i) % 3 === 0 ? brass : paper])
    } else {
      boxes.push([x, x + 2, 5, 7, 4, 6, i % 2 ? jade : porcelain], [x, x + 2, 6, 7, 4, 5, i % 2 ? brass : cobalt])
    }
  }
  const backCount = Math.max(2, Math.floor(span / 6))
  for (let i = 0; i < backCount; i++) {
    const x = Math.max(lo + 1, Math.min(hi - 4, lo + 1 + Math.round((i + 0.5) * span / backCount) - 1))
    const pick = hash01(seed + 113, i)
    if ((seed + i) % 2 === 0) {
      const body = [porcelain, jade, terracotta][Math.floor(pick * 11) % 3]
      boxes.push([x, x + 2, 8, 12, 6, 8, body], [x, x + 2, 10, 11, 6, 7, body === porcelain ? cobalt : brass], [x, x + 2, 12, 13, 6, 8, body])
    } else {
      boxes.push([x, x + 3, 8, 10, 6, 9, cinnabar], [x, x + 2, 10, 11, 7, 9, brass])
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
  switch (trade) {
    case 'bar': bar(boxes, slot); break
    case 'salon': salon(boxes, slot); break
    case 'grocer': grocer(boxes, slot); break
    case 'bakery': bakery(boxes, slot); break
    case 'gifts': gifts(boxes, slot); break
    case 'books': books(boxes, slot); break
    default: trade satisfies never
  }
}

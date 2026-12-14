// Local 10 cm cells. The runtime supplies one clear span per call, with
// the glass at z=0. All the furniture starts on the retained floor.
import { dressWindow, grey, hue, k, type Fitting } from './interior-modules.ts'
import type { ShopWindowSlot } from './shop-display.ts'
import { hash01, hashStr } from './sign-slots.ts'

const PLASTER = 9, WOOD = 10, STEEL = 12, LEAVES = 13, LAMP = 15
const oak = k(WOOD, hue(3, 6)), walnut = k(WOOD, hue(2, 8))
const iron = k(STEEL, grey(11)), tin = k(STEEL, grey(4)), brass = k(STEEL, hue(3, 4))
const china = k(PLASTER, hue(3, 0)), cream = k(PLASTER, hue(3, 1)), amber = k(LAMP, hue(3, 2))
const fern = k(LEAVES, hue(9, 4)), lime = k(LEAVES, hue(7, 2)), clay = k(PLASTER, hue(1, 5))

// Alternate buckets on slatted crates with a fan of broad leaves. Keep the
// heads offset in depth so the arrangement opens up on a corner approach.
function florist(boxes: Fitting[], lo: number, width: number, seed: number) {
  const count = Math.floor(width / 7)
  for (let i = 0; i < count; i++) {
    const x = lo + Math.floor((i + 0.5) * width / count)
    const z = 4 + (i + seed) % 3
    const y = 5 + Math.floor(hash01(seed, i) * 4)
    const plant = count > 1 && (i + seed) % 3 === 0
    for (const edge of [x - 3, x + 2]) boxes.push([edge, edge + 1, 1, y, z - 2, z + 3, walnut])
    for (let row = y - 1; row > 0; row -= 2) boxes.push([x - 2, x + 2, row, row + 1, z - 2, z + 3, oak])
    boxes.push([x - 1, x + 2, y, y + 3, z - 1, z + 2, plant ? clay : tin],
      [x - 2, x + 3, y + 3, y + 4, z - 2, z + 3, plant ? clay : brass],
      [x - 1, x + 1, y + 4, y + 9, z - 1, z + 3, fern])
    // Stagger the blossoms like a hand-tied bunch, with a bright centre
    // facing the street and overlapping petals on both sides of the stem.
    for (const side of [-1, 1]) {
      const a = side < 0 ? x - 3 : x + 1
      const b = side < 0 ? z - 1 : z + 1
      const tip = y + 7 + (side === 1 ? 1 : 0)
      boxes.push([a, a + 2, tip - 2, tip, b, b + 2, lime])
      if (plant) {
        boxes.push([a, a + 2, tip, tip + 2, b, b + 2, fern],
          [a + 1, a + 2, tip + 2, tip + 3, b, b + 2, lime])
      } else {
        const petals = side < 0 ? k(PLASTER, hue(22, 1)) : cream
        boxes.push([a, a + (side < 0 ? 2 : 3), tip, tip + 2, b - 1, b + 2, petals],
          [a, a + 1, tip + 2, tip + 3, b, b + 2, petals])
      }
    }
    if (plant) {
      boxes.push([x - 1, x + 1, y + 9, y + 12, z, z + 2, lime],
        [x, x + 2, y + 11, y + 13, z, z + 2, fern],
        [x - 2, x + 1, y + 6, y + 9, z - 2, z, fern],
        [x - 3, x - 1, y + 8, y + 10, z - 2, z, lime])
    } else {
      const rose = k(PLASTER, hue((seed + i) % 2 ? 0 : 21, 2))
      boxes.push([x - 2, x + 1, y + 9, y + 11, z - 2, z + 1, rose],
        [x - 1, x + 1, y + 8, y + 12, z - 2, z + 2, rose],
        [x - 1, x + 1, y + 9, y + 10, z - 2, z - 1, china],
        [x - 2, x + 2, y + 5, y + 6, z - 2, z, lime])
    }
  }
}

// Bistro tables with clipped corners, pedestal feet, slatted chairs and
// a shaded table lamp. A short span fits a single standing café ledge.
function cafe(boxes: Fitting[], lo: number, width: number, seed: number, dining: boolean) {
  const count = Math.max(1, Math.floor(width / 15))
  for (let i = 0; i < count; i++) {
    const left = lo + Math.floor(i * width / count), right = lo + Math.floor((i + 1) * width / count)
    const reverse = (seed + i) % 2 === 0
    const pair = right - left >= 15
    const single = !pair && right - left >= 11
    const x = Math.floor((left + right) / 2) + (single ? reverse ? 2 : -2 : 0)
    const z = 4 + (seed + i) % 2
    const y = pair || single ? 9 : 11
    boxes.push([x - 2, x + 2, 1, 2, z - 2, z + 2, iron], [x - 1, x + 1, 2, y, z - 1, z + 1, brass],
      [x - 3, x + 3, y, y + 1, z - 2, z + 2, walnut], [x - 2, x + 2, y, y + 1, z - 3, z + 3, oak],
      [x - 3, x + 3, y, y + 1, z - 3, z - 2, cream],
      [x - 2, x, y + 1, y + 3, z - 2, z, china])
    if (dining) {
      // The hanging runner and the paper menu make two light planes
      // above and below a dark holder, with air between the chairs.
      boxes.push([x - 2, x + 2, y - 2, y, z - 3, z - 1, cream],
        [x, x + 3, y + 1, y + 2, z - 1, z + 2, iron],
        [x, x + 3, y + 2, y + 7, z, z + 2, china],
        [x, x + 3, y + 6, y + 7, z - 1, z, clay],
        [x - 2, x, y + 1, y + 3, z + 1, z + 3, tin])
    } else {
      const lamp = y + 4 + Math.floor(hash01(seed, i) * 2)
      boxes.push([x + 1, x + 2, y + 1, lamp, z, z + 2, brass],
        [x, x + 3, lamp, lamp + 2, z - 1, z + 2, amber],
        [x - 1, x + 4, lamp + 2, lamp + 3, z - 2, z + 3, k(PLASTER, hue(1, 4))],
        [x, x + 3, lamp + 3, lamp + 5, z - 1, z + 2, cream])
    }
    for (const side of [-1, 1]) {
      if (!pair && !(single && side === (reverse ? -1 : 1))) continue
      const a = side < 0 ? x - 7 : x + 3
      // Some two-seat bays trade a chair for a small service cabinet.
      // Keep the items above the sill even on steep approaches.
      if (pair && side < 0 && (seed + i) % 3 === 0) {
        boxes.push([a, a + 4, 1, 9, z - 2, z + 2, walnut], [a, a + 4, 9, 10, z - 2, z + 2, cream])
        if (dining) {
          // A broad water jug, narrow neck and lip.
          boxes.push([a, a + 4, 10, 14, z - 2, z + 2, china],
            [a + 1, a + 3, 14, 17, z - 1, z + 1, china], [a, a + 3, 17, 18, z - 1, z + 1, clay])
        } else {
          // Coffee mill with a short drawer and flared bean hopper.
          boxes.push([a, a + 4, 10, 13, z - 2, z + 2, clay], [a + 1, a + 3, 11, 12, z - 3, z - 1, brass],
            [a + 1, a + 3, 13, 15, z - 1, z + 1, iron], [a, a + 4, 15, 18, z - 2, z + 2, cream],
            [a, a + 4, 18, 19, z - 2, z + 2, brass])
        }
        continue
      }
      const back = side < 0 ? a : a + 2
      const seat = reverse ? k(PLASTER, hue(0, 5)) : k(PLASTER, hue(11, 6))
      boxes.push([a, a + 4, 5, 6, z - 2, z + 2, seat],
        [back, back + 2, 11, 13, z - 2, z + 2, seat],
        [a, a + 4, 11, 13, z, z + 2, seat],
        [back, back + 2, 12, 13, z - 2, z + 2, brass])
      // Bentwood rails have two cells of bearing at each joint. A single
      // point of contact can disappear entirely on a diagonal wall.
      for (const d of [z - 2, z + 1]) {
        boxes.push([a, a + 4, 1, 5, d, d + 1, walnut],
          [back, back + 2, 6, 11, d, d + 1, walnut])
      }
    }
  }
}

function deli(boxes: Fitting[], slot: ShopWindowSlot, seed: number) {
  const { lo, hi, place } = slot
  // Keep the independently breakable bottle and preserve tiers. Wide
  // counters get a lower return with waxed cheese wheels under a case light.
  const cut = hi - lo >= 23 ? 7 + seed % 4 : 0
  const left = seed % 2 === 0
  const start = left ? lo + cut : lo, end = left ? hi : hi - cut
  dressWindow(boxes, `proc:${place.id}`, start, end)
  // Pale enamel on the crown and a brass nosing on the shelf. Leave
  // daylight over the necks and keep the breakable labels unobstructed.
  boxes.push([start, end, 1, 10, 7, 9, walnut],
    [start + 1, end - 1, 21, 23, 2, 4, cream], [start + 1, end - 1, 22, 23, 3, 5, amber],
    [start, end, 13, 14, 2, 3, brass])
  if (!cut) {
    // Enamel price tabs hang from the shelf edge, below the bottle bases.
    for (let x = lo + 1 + seed % 4; x + 3 < hi; x += 6) {
      boxes.push([x, x + 3, 12, 14, 2, 3, china], [x, x + 2, 12, 13, 2, 3, iron])
    }
    return
  }
  const a = left ? lo : hi - cut, b = a + cut
  boxes.push([a, b, 1, 8, 3, 8, walnut], [a, b, 8, 9, 2, 9, tin],
    [a, b, 16, 17, 3, 8, iron], [a + 1, b - 1, 15, 16, 4, 5, amber])
  for (const x of [a, b - 1]) boxes.push([x, x + 1, 9, 16, 6, 8, brass])
  for (const y of [9, 11]) {
    const rind = k(PLASTER, hue(y === 9 ? 0 : 2, 4))
    boxes.push([a + 1, b - 1, y, y + 2, 4, 7, rind], [a + 2, b - 2, y, y + 2, 3, 8, china])
  }
}

// A low tray of split loaves and tall iced cakes on footed stands.
// Leave air between the two tiers and above the uneven crown of the bread.
function bakery(boxes: Fitting[], lo: number, hi: number, seed: number) {
  const crust = k(WOOD, hue(2, 4)), crumb = k(PLASTER, hue(4, 1))
  const tray = 12 + seed % 2
  for (const x of [lo, hi - 1]) boxes.push([x, x + 1, 1, tray + 3, 3, 8, walnut])
  for (const y of [6, tray]) {
    boxes.push([lo, hi, y, y + 1, 2, 8, oak], [lo, hi, y + 1, y + 2, 2, 3, brass])
  }
  for (let x = lo + 1; x + 4 < hi; x += 5) {
    boxes.push([x, x + 4, 7, 9, 3, 7, crust], [x + 1, x + 3, 9, 10, 3, 7, crumb])
  }
  const count = Math.floor((hi - lo) / 7)
  for (let i = 0; i < count; i++) {
    const x = lo + Math.floor((i + 0.5) * (hi - lo) / count)
    const top = tray + 6 + ((seed + i) & 1)
    const icing = k(PLASTER, hue((i + seed) % 2 ? 22 : 4, 1))
    boxes.push([x - 1, x + 1, tray + 1, tray + 3, 4, 6, tin],
      [x - 3, x + 3, tray + 3, tray + 4, 3, 8, china],
      [x - 2, x + 2, tray + 4, top, 3, 7, crust],
      [x - 2, x + 2, tray + 5, tray + 6, 3, 7, icing],
      [x - 2, x + 2, top, top + 1, 3, 7, china])
    for (const u of [x - 2, x + 1]) boxes.push([u, u + 1, top + 1, top + 2, 4, 6, k(PLASTER, hue(0, 3))])
  }
}

// Stacked front loaders, recessed portholes and a shared coin strip.
function laundry(boxes: Fitting[], lo: number, width: number, seed: number) {
  const count = Math.max(1, Math.floor(width / 8))
  const enamel = k(PLASTER, grey(2)), drum = k(STEEL, hue(14, 9))
  for (let i = 0; i < count; i++) {
    const x = lo + Math.floor((i + 0.5) * width / count)
    const z = 2 + (seed + i) % 2
    const stacked = i === 0 || (seed + i) % 3 !== 0
    boxes.push([x - 3, x + 4, 1, stacked ? 21 : 12, z + 2, 9, enamel],
      [x - 3, x + 4, 10, 12, z + 1, z + 2, iron],
      [x - 2, x, 11, 12, z, z + 2, tin], [x + 1, x + 3, 11, 12, z, z + 2, amber])
    if (!stacked) {
      // Folded towels on the shorter machines.
      for (let y = 12; y < 16; y++) boxes.push([x - 2, x + 3, y, y + 1, z + 2, 8, y % 2 ? china : k(PLASTER, hue(12, 3))])
    }
    for (const y of stacked ? [6, 16] : [6]) {
      boxes.push([x - 3, x + 4, y - 2, y + 3, z + 1, z + 2, tin],
        [x - 2, x + 3, y - 3, y + 4, z + 1, z + 2, tin],
        [x - 2, x + 3, y - 1, y + 2, z + 1, z + 2, drum],
        [x - 1, x + 2, y - 2, y + 3, z + 1, z + 2, drum],
        [x + 2, x + 4, y - 1, y + 1, z, z + 2, iron])
    }
  }
}

// Brass rail on a pair of splayed wooden feet. The hangers bear on
// the rail for two cells so angled cuts cannot strand a coat in the air.
function boutique(boxes: Fitting[], lo: number, width: number, seed: number) {
  const hi = lo + width
  for (const a of [lo, hi - 2]) boxes.push(
    [a, a + 2, 1, 3, 2, 9, walnut], [a, a + 2, 3, 21, 5, 8, brass])
  boxes.push([lo, hi, 21, 22, 4, 8, brass])
  const count = Math.max(1, Math.floor((width - 2) / 9))
  const cloth = [hue(1, 4), hue(3, 0), hue(12, 5), hue(3, 3), hue(22, 3)]
  for (let i = 0; i < count; i++) {
    const x = lo + Math.floor(1 + (i + 0.5) * (width - 2) / count)
    const coat = k(PLASTER, cloth[(seed + i) % cloth.length])
    const hem = 7 + (seed + i * 3) % 5
    boxes.push([x - 1, x + 1, 19, 21, 5, 8, iron],
      [x - 2, x + 2, 18, 19, 4, 8, oak],
      [x - 2, x + 2, hem, 18, 4, 7, coat],
      [x - 3, x + 3, 14, 17, 4, 7, coat],
      [x - 1, x + 1, 16, 18, 3, 5, china],
      [x - 2, x + 2, hem, hem + 1, 3, 5, (seed + i) % 2 ? iron : cream])
  }
}

// At the back of a shallow bay a freestanding dresser turns the corner
// behind the door jambs. Use solid stock with air above each jar or tin.
// Leave the middle open all the way into the shop.
export function shopDresser(boxes: Fitting[], lo: number, hi: number, z: number, seed: number, grocery: boolean) {
  if (hi - lo < 4) return
  const colours = grocery ? [0, 8, 3, 22, 11] : [3, 2, 1, 11, 0]
  boxes.push([lo, hi, 1, 6, z, z + 3, walnut])
  for (const edge of [lo, hi - 1]) boxes.push([edge, edge + 1, 6, 23, z + 1, z + 3, oak])
  for (let y = 6; y <= 21; y += 5) {
    boxes.push([lo, hi, y, y + 1, z, z + 3, walnut])
    const step = grocery ? 3 : 4
    for (let x = lo + 1; x + 2 < hi; x += step) {
      const n = (seed + x + y * 3) >>> 0
      const h = y + 3 + n % 2
      const paint = k(grocery ? 11 | 128 : PLASTER, hue(colours[n % colours.length], 4))
      boxes.push([x, x + 2, y + 1, h, z, z + 2, paint],
        [x, x + 2, h, h + 1, z, z + 2, n % 3 ? cream : brass])
      if (!grocery) boxes.push([x + 2, x + 3, y + 1, y + 3, z, z + 2, china])
    }
  }
  boxes.push([lo, hi, 22, 23, z, z + 3, brass])
}

function shutter(boxes: Fitting[], lo: number, hi: number, height: number) {
  boxes.push([lo, hi, 1, height, 3, 5, iron])
  for (let y = 1; y < height; y += 2) boxes.push([lo, hi, y, y + 1, 2, 3, k(STEEL, grey(7))])
  const x = Math.floor((hi + lo) / 2)
  boxes.push([x - 2, x + 2, 8, 9, 1, 3, brass])
}

// A freestanding notice board with a brass foot for an unknown trade.
// The same inert fitting works in a sidelight too small for merchandise.
function notice(boxes: Fitting[], lo: number, width: number, seed: number) {
  const w = Math.min(9, width), x = lo + Math.floor((width - w) * (seed % 4) / 3)
  const top = 15 + seed % 3
  boxes.push([x, x + w, 1, 2, 2, 8, brass], [x + 1, x + w - 1, 2, 7, 4, 6, walnut],
    [x, x + w, 7, top, 3, 6, oak], [x + 1, x + w - 1, 8, top - 1, 2, 3, china],
    [x + 1, x + w - 1, top - 3, top - 1, 2, 3, iron])
  for (let y = 9; y < top - 4; y += 2) boxes.push([x + 1, x + w - 1, y, y + 1, 2, 3, brass])
}

export function dressShopWindow(boxes: Fitting[], slot: ShopWindowSlot): void {
  const { place, lo, hi, height, depth, doorLo, doorHi } = slot
  const width = hi - lo
  // A shifted map pin must not rearrange stock under a saved edit.
  if (width < 4 || height < 23 || depth < 9 || (lo < doorHi && hi > doorLo)) return
  const seed = hashStr(`${place.id}/${lo}/${hi}`)
  if (width < 7) return notice(boxes, lo, width, seed)
  switch (place.category) {
    case 'bakery': bakery(boxes, lo, hi, seed); break
    case 'boutique': boutique(boxes, lo, width, seed); break
    case 'service':
      if (/\b(laundry|laundro\w*|launder\w*|coin wash|wash .*coin-op|(?:wash|fluff) (?:&|and) (?:dry|fold))\b/i.test(place.name)) {
        laundry(boxes, lo, width, seed)
      } else notice(boxes, lo, width, seed)
      break
    case 'laundry': laundry(boxes, lo, width, seed); break
    case 'closed': case 'vacant': shutter(boxes, lo, hi, height); break
    case 'florist': florist(boxes, lo, width, seed); break
    case 'cafe': case 'coffee': cafe(boxes, lo, width, seed, false); break
    case 'ice_cream': case 'restaurant': case 'pizza': case 'burger': case 'bar':
      cafe(boxes, lo, width, seed, true); break
    case 'bodega': case 'convenience_store': case 'deli': case 'grocery': case 'corner_store': case 'market': case 'supermarket':
      deli(boxes, slot, seed); break
    default: notice(boxes, lo, width, seed)
  }
}

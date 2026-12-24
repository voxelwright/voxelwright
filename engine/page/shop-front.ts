// #1443. A shopfront with no name in the directory, made of cells: a recessed door, piers, a sill on a stall riser,
// panes between mullions, lamps, and the trade's goods behind them. Everything here is a list of boxes in the front's
// own 10 cm cells: x along the wall from its left end as seen from inside (walkInLocalToWorld), y up from the pavement
// at its middle, z into the building with the glass at 0. walkin-interiors.ts lays it, keeps it and lets it go.
//
// Only wood and glass: a hit on those stays in the shop (core `fitting_chip`), where one on plaster asks the whole
// house whether it still stands. And nothing thinner than two cells one way: on a turned wall a single post can fall
// between two columns of the world and leave what hangs from it in the air.
import { grey, hue, k, type Fitting } from './interior-modules.ts'
import { palette } from './palette.ts'
import { stockFront, type FrontTrade } from './shop-props.ts'
import { hashStr } from './sign-slots.ts'
import { DISPLAY_LAMP, DISPLAY_PANE, type StreetFront } from './storefront-layout.ts'

const WOOD = 10, STEEL = 12
/** How far back the room goes, and the timber behind and over it, so a shot through the goods does not reach the house. */
const ROOM = 20, BACK = 4, OVER = 3
export const FRONT_DEPTH = ROOM + BACK
/** The room of a trade one can drive into (`planFront`'s `deep`), where the lot has space for it: 6 m clear. */
const HALL = 60
export const DEEP_DEPTH = HALL + BACK
export const deepTrade = (f: StreetFront) => frontTrade(f) === 'grocer'
/** The lowest and highest cells a front may write, and how far out its awning reaches. */
export const FRONT_LOW = -9, FRONT_TOP = 38, FRONT_OUT = -10
const SILL = 6, BAR = 24, HEAD = 30, DOOR_AT = 8

/** The painted rooms (shop-joinery.ts `roomOf`) there are real goods for. The others stay painted. */
export const FRONT_TRADES: Readonly<Record<number, FrontTrade>> = { 2: 'grocer', 5: 'books' }
export const frontTrade = (f: StreetFront): FrontTrade | undefined => f.width >= 37 && f.width < 65 ? FRONT_TRADES[f.room] : undefined
/** An even number of cells, clear of both neighbours, so the middle of the front is the middle of its cells. */
export const frontWidth = (f: StreetFront) => 2 * Math.floor((f.width - 1) / 2)

const colours = palette()
const nearest = new Map<string, number>()
/** The world's paint nearest a colour of the joinery's (linear RGB), so a front laid under a painted fascia matches it. */
function paintOf(r: number, g: number, b: number): number {
  const key = `${r},${g},${b}`, known = nearest.get(key)
  if (known) return known
  let best = 1, least = Infinity
  // Compared by eye rather than by light: a step in the dark tones shows more than one in the pale.
  const eye = (v: number) => Math.min(1, v) ** (1 / 2.2)
  for (let i = 1; i < 248; i++) {
    const d = [r, g, b].reduce((n, v, j) => n + (eye(v) - eye(colours[i * 4 + j])) ** 2, 0)
    if (d < least) { least = d; best = i }
  }
  const kind = k(WOOD, best)
  nearest.set(key, kind)
  return kind
}
// shop-shading.ts `paint` and `canvas`, by the same seeds. The paints are chosen by hand, as the paint, its light and
// its dark: the nearest to a navy by measure is a teal.
const PAINT = [[132, 135, 135], [32, 35, 22], [162, 165, 165], [42, 45, 22], [45, 44, 42], [142, 145, 145]]

/** One sheet of glass, in the front's own cells: `x0..x1`, `y0..y1`, `z0..z1`. It breaks as one. */
export type Pane = readonly [number, number, number, number, number, number]
export interface FrontPlan {
  readonly width: number
  readonly depth: number
  readonly boxes: Fitting[]
  readonly panes: readonly Pane[]
  /** The middle of each lamp, and how strong it is beside a pendant. */
  readonly lamps: readonly { at: readonly [number, number, number]; power: number }[]
}

/**
 * The front of one shop. `pave` is the height of the pavement before each cell of its width, from its middle's: San
 * Francisco's streets climb as much as nine cells across one.
 *
 * A `deep` one is a hall a car can go into through its window (core `bodies/breach.rs`): nothing between the piers is
 * more than two cells through, seen from the street, no post runs from the sill up into the board over the shop, the
 * lamps hang over a car's roof, and the floor lies as low as the pavement before the window.
 */
export function planFront(f: StreetFront, pave: readonly number[], deep = false): FrontPlan {
  const W = frontWidth(f), D = deep ? HALL : ROOM, end = D + BACK, trade = frontTrade(f)!
  // The door stands where the painted one does, so what is set out on the pavement (street-goods.ts) keeps off its way.
  const flip = f.seed % 2 !== 0
  const boxes: Fitting[] = [], panes: Pane[] = []
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, kind: number) => {
    if (x0 < x1 && y0 < y1 && z0 < z1) boxes.push(flip ? [W - x1, W - x0, y0, y1, z0, z1, kind] : [x0, x1, y0, y1, z0, z1, kind])
  }
  const high = (x: number) => pave[flip ? W - 1 - x : x]
  /** From the pavement up, so that what stands out from the wall never cuts into it. */
  const stand = (x0: number, x1: number, from: number, top: number, z0: number, kind: number) => {
    for (let x = x0; x < x1; x++) box(x, x + 1, high(x) + 1 + from, top, z0, 0, kind)
  }
  const glass = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
    box(x0, x1, y0, y1, z0, z1, DISPLAY_PANE)
    panes.push(flip ? [W - x1, W - x0, y0, y1, z0, z1] : [x0, x1, y0, y1, z0, z1])
  }
  const [paint, light, dark] = PAINT[f.seed % 6].map(i => k(WOOD, i))
  const cream = paintOf(0.72, 0.58, 0.4), brass = k(STEEL, hue(3, 4)), iron = k(WOOD, grey(12))
  // Not hue(3, 0): the shaders light that colour of lamp as a street lamp, a white square.
  const amber = DISPLAY_LAMP, stone = k(WOOD, hue(2, 8))
  const plank = k(WOOD, hue(2, 9)), wall = k(WOOD, hue(2, 6))

  // The room behind: floor, walls and ceiling round air.
  const alcove = [3, 15], from = 17, to = W - 3
  let floor = 0
  if (deep) for (let x = from; x < to; x++) floor = Math.max(FRONT_LOW + 2, Math.min(floor, high(x)))
  // (A hall leaves the house the two walls it stands on: hollow to one cell of them, a car that hit the pier at the
  // shop's end brought down the bay window over it.)
  const own = deep ? 2 : 0, within = own + 1
  box(own, W - own, FRONT_LOW, floor + 1, 0, end, iron)
  box(own, W - own, floor + 1, HEAD + OVER, 0, end, wall)
  box(within, W - within, floor + 1, HEAD, 1, D - 1, 0)
  box(own, W - own, floor, floor + 1, 1, D, plank)
  box(own, W - own, HEAD, HEAD + 1, 1, D, wall)

  // What the house had standing out from its own wall goes, down to the pavement.
  for (let x = 0; x < W; x++) box(x, x + 1, high(x) + 1, f.canopy ? 26 : HEAD + 1, f.canopy ? -3 : -13, 0, 0)

  // The face: a stall riser to the sill, the sill, two piers, a bar over the panes and a head over all.
  box(0, W, FRONT_LOW, SILL, 0, 1, paint)
  box(0, W, SILL, HEAD + 1, 0, 1, paint)
  const count = Math.max(1, Math.round((to - from) / 15))
  const edges = Array.from({ length: count + 1 }, (_, i) => from + Math.round(i * (to - from + 2) / count))
  for (let i = 0; i < count; i++) {
    const lo = edges[i], hi = edges[i + 1] - 2
    glass(lo, hi, SILL + 1, BAR, 0, 1)
    glass(lo, deep && i < count - 1 ? hi + 2 : hi, BAR + 1, HEAD, 0, 1)
    // A sunk field in the riser under each pane, below a pale bead.
    box(lo + 1, hi - 1, Math.min(...pave) - 2, SILL - 1, 0, 1, dark)
    box(lo + 1, hi - 1, SILL - 2, SILL - 1, 0, 1, light)
    if (i) stand(lo - 2, lo, 0, deep ? BAR + 1 : HEAD + 1, -1, paint)
  }
  box(from, to, SILL, SILL + 1, deep ? -1 : -2, 1, stone)
  box(from, to, BAR, BAR + 1, -1, 1, light)
  for (const [x0, x1] of [[0, 3], [W - 3, W]]) {
    stand(x0, x1, 0, HEAD + 1, -2, paint)
    stand(x0 + 1, x1 - 1, 5, 27, -2, light)
    stand(x0, x1, 0, Math.max(SILL, high(x0) + 6), -3, dark)
    box(x0, x1, 27, 29, -3, 0, light)
  }

  // The recess: a tiled floor level with the pavement before it, panelled on one hand, glazed on the other.
  const [a0, a1] = alcove
  const step = Math.max(-5, Math.min(5, Math.round((high(a0 + 3) + high(a1 - 4)) / 2)))
  box(a0, a1, step + 1, HEAD, 0, DOOR_AT, 0)
  box(a0, a1, FRONT_LOW, step, 0, DOOR_AT, iron)
  for (let x = a0; x < a1; x += 3) for (let z = 0; z < DOOR_AT; z += 2) {
    box(x, Math.min(a1, x + 3), step, step + 1, z, z + 2, (x / 3 + z / 2) & 1 ? cream : dark)
  }
  box(a0, a1, HEAD - 1, HEAD, 1, DOOR_AT, stone)
  box(a0 - 1, a0, step + 1, HEAD, 1, DOOR_AT, light)
  box(a0 - 1, a0, step + 3, 12, 2, DOOR_AT - 1, paint)
  box(a0 - 1, a0, 14, HEAD - 2, 2, DOOR_AT - 1, paint)
  box(a1, a1 + 1, FRONT_LOW, HEAD, 1, DOOR_AT + 1, paint)
  box(a1, a1 + 1, SILL, SILL + 1, 1, DOOR_AT, stone)
  glass(a1, a1 + 1, SILL + 1, BAR, 1, DOOR_AT)
  glass(a1, a1 + 1, BAR + 1, HEAD - 1, 1, DOOR_AT)
  stand(a1, from, 0, HEAD + 1, -1, paint)
  // The door: closed, glazed over a panel, with a bar to pull it by and its own light over it.
  box(a0, a1, step - 1, HEAD, DOOR_AT, DOOR_AT + 1, paint)
  box(a0 + 1, a1 - 1, step + 1, BAR - 1, DOOR_AT, DOOR_AT + 1, light)
  box(a0 + 3, a1 - 3, step + 3, step + 6, DOOR_AT, DOOR_AT + 1, dark)
  glass(a0 + 3, a1 - 3, step + 8, BAR - 3, DOOR_AT, DOOR_AT + 1)
  glass(a0 + 1, a1 - 1, BAR + 1, HEAD - 1, DOOR_AT, DOOR_AT + 1)
  box(a1 - 3, a1 - 1, step + 9, step + 13, DOOR_AT - 1, DOOR_AT, brass)

  // The board the painted fascia hangs on.
  // (One cell out and no more: the painted board hangs three out, and on a turned wall a cell stands further out than its middle.)
  box(0, W, HEAD + 1, FRONT_TOP, -1, 0, paint)

  // The frame its cloth (shop-joinery.ts) is drawn over. Where the house has an awning of its own that is the frame.
  // It stays inside the cloth, between the lining and the slope, and a hit on it takes the cloth away.
  if (!f.canopy) box(0, W, 27, 29, FRONT_OUT, 0, dark)

  const goods: Fitting[] = []
  stockFront(goods, trade, { lo: a1 + 1, hi: W - 1, width: W, depth: D - 1, seed: hashStr(`front/${f.seed}`), floor, deep })
  for (const [x0, x1, y0, y1, z0, z1, kind] of goods) {
    if (x0 < within || x1 > W - within || y0 < floor + 1 || y1 > HEAD || z0 < 1 || z1 > D - 1 || (x0 < a1 + 1 && z0 <= DOOR_AT)) throw new RangeError('Goods outside the shop')
    box(x0, x1, y0, y1, z0, z1, kind)
  }

  // A shaded pendant just behind each pane, so the light falls on the face of the goods, and a bare one in the recess.
  const lamps: { at: [number, number, number]; power: number }[] = []
  const lamp = (x: number, y: number, z: number, power: number) => lamps.push({ at: [flip ? W - x : x, y, z], power })
  for (let i = 0; i < count; i++) {
    const x = Math.round((edges[i] + edges[i + 1] - 2) / 2)
    const y = deep ? 23 : 20
    box(x, x + 1, y + 3, HEAD, 2, 4, iron)
    box(x - 1, x + 1, y + 2, y + 3, 2, 4, iron)
    box(x - 2, x + 2, y + 1, y + 2, 1, 5, iron)
    box(x - 1, x + 1, y, y + 1, 2, 4, amber)
    lamp(x, y + 0.5, 3, 0.8)
    // Its twin over the shelves throws the warm pool on the wall behind.
    if (!deep) {
      box(x, x + 1, 27, HEAD, 13, 15, iron)
      box(x - 1, x + 1, 26, 27, 13, 15, iron)
      box(x - 1, x + 1, 25, 26, 13, 15, amber)
      lamp(x, 25.5, 14, 2)
    }
  }
  // A hall has one long lamp over each way between its shelves: few lights, for a street may have a dozen shops.
  if (deep) for (const z of [15, 34, 50]) {
    const x = Math.round((from + to) / 2)
    for (const x1 of [x - 6, x + 5]) box(x1, x1 + 1, 28, HEAD, z, z + 2, iron)
    box(x - 7, x + 7, 27, 28, z, z + 2, iron)
    box(x - 6, x + 6, 26, 27, z, z + 1, amber)
    lamp(x, 26.5, z + 1, 2.4)
  }
  const mid = (a0 + a1) / 2
  box(mid - 1, mid + 1, HEAD - 2, HEAD - 1, 3, 5, amber)
  lamp(mid, HEAD - 1.5, 4, 0.5)
  return { width: W, depth: end, boxes, panes, lamps }
}

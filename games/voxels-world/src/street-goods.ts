// What a shop sets out on the pavement (#2504): crates of produce, delivered boxes, a board. By one rule for every drawn
// shopfront, named in the directory or not: what stands there follows the room drawn in its window (shop-joinery.ts
// `roomOf`), and where follows the pavement as it lies in the world, measured from the wall to the asphalt.
//
// Lengths are world cells (10 cm). `u` runs along the wall, `out` away from it.
import { finish } from '../../../engine/page/slices.ts'
import { faces as facesOf } from '../../../engine/page/fine.ts'
import { type NeighborhoodLand, pavementAt } from '../../../engine/page/places-data.ts'
import type { PropAsset, PropSolid } from '../../../engine/page/neighborhood-props.ts'
import { RUN, RUN_FLOATS } from '../../../engine/page/shop-joinery.ts'
import { hash01, hashStr } from '../../../engine/page/sign-slots.ts'
import { footprintsMeet, type Footprint } from '../../../engine/page/storefront-layout.ts'
import { wholePart, type PropPart } from './prop-breakage.ts'

/** A shopfront as the core lists it: the middle of its wall at the ground, how wide, and which way it looks. */
export interface ShopFront {
  readonly key: string
  readonly x: number
  readonly ground: number
  readonly z: number
  readonly width: number
  readonly nx: number
  readonly nz: number
  readonly seed: number
}
export type GoodsKind = 'crates' | 'boxes' | 'board'
export interface Goods {
  readonly kind: GoodsKind
  readonly asset: PropAsset
  readonly solid: PropSolid
  readonly pos: readonly [number, number, number]
  readonly yaw: number
  /** Things set out together count as one group. */
  readonly group: number
}

const WOOD = 10, PLASTER = 9, ROOFING = 14, BRICK = 8, STEEL = 12
const k = (material: number, colour: number) => material | colour << 8
const RUST = k(STEEL, 32)
const hue = (h: number, tone: number) => 16 + h * 10 + tone
const SLAT = k(WOOD, hue(3, 4)), POST = k(WOOD, hue(2, 5)), DARK = k(WOOD, hue(2, 7))
const CARD = [k(PLASTER, hue(2, 8)), k(PLASTER, hue(3, 8)), k(PLASTER, hue(2, 7))], TAPE = k(PLASTER, hue(3, 0)), LABEL = k(PLASTER, 1)
/** Produce, each in two tones: oranges, apples, greens, lemons, aubergines. */
const PRODUCE = [[hue(2, 3), hue(2, 4)], [hue(0, 4), hue(0, 5)], [hue(8, 4), hue(9, 5)], [hue(4, 2), hue(4, 3)], [hue(19, 5), hue(19, 6)]].map(p => p.map(c => k(PLASTER, c)))

type Paint = (x: number, y: number, z: number) => number
/** An asset of w × h × d cells, `per` of them to a world cell, standing on the middle of its underside. */
function asset(w: number, h: number, d: number, per: number, paint: Paint): PropAsset {
  const cells = new Uint16Array(w * h * d)
  let filled = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if ((cells[x + w * (z + d * y)] = paint(x, y, z))) filled++
  return { born: { id: 0, cells: filled, size: [w, h, d], com: [w / 2, 0, d / 2], low: [0, 0, 0], faces: facesOf(cells, [w, h, d]) }, cell: 1 / per }
}
/** The size of a crate (50 × 40 × 28 cm) in 2.5 cm cells. */
const CRATE = [20, 11, 16]
/** One slatted crate, `up` from its own floor. The top one of a stack is heaped with produce, the others are empty. */
function crate([light, deep]: number[], top: boolean): Paint {
  const [W, EACH, D] = CRATE
  return (x, up, z) => {
    const edge = x === 0 || x === W - 1 || z === 0 || z === D - 1
    if (up < EACH) {
      if ((x < 2 || x > W - 3) && (z < 2 || z > D - 3)) return POST
      if (edge) return up % 4 === 3 ? top && up > 6 ? light : DARK : SLAT
      if (up === 0) return DARK
    }
    if (!top || edge) return 0
    // Rows of fruit, 5 cm across, heaped to the middle.
    const heap = EACH - 1 + 3.6 * (1 - ((x - 9.5) / 9.5) ** 2) * (1 - ((z - 7.5) / 7.5) ** 2) + ((x >> 1) + (z >> 1) & 1) * 0.8
    return up < heap ? (x >> 1) * 3 + (z >> 1) * 5 + ((up + 2 * EACH) >> 1) & 1 ? light : deep : 0
  }
}
/** Two empty crates and a third on them, heaped. */
function crates(produce: number[]): PropAsset {
  const [W, EACH, D] = CRATE, empty = crate(produce, false), full = crate(produce, true)
  const stack = asset(W, EACH * 3 + 4, D, 4, (x, y, z) => y < EACH * 2 ? empty(x, y % EACH, z) : full(x, y - EACH * 2, z))
  // Struck, the heap over the rim is fruit that rolls off.
  apart.set(stack, () => {
    const low = asset(W, EACH, D, 4, empty), high = asset(W, EACH, D, 4, full)
    const round = produce.map(c => asset(3, 3, 3, 4, (x, y, z) => +(x !== 1) + +(y !== 1) + +(z !== 1) < 3 ? c : 0))
    return [wholePart(low, 'crate'), wholePart(low, 'crate', undefined, [0, EACH / 4, 0]), wholePart(high, 'crate', 9, [0, EACH / 2, 0]),
      ...Array.from({ length: 8 }, (_, i) => wholePart(round[i & 1], 'fruit', undefined, [(i >> 1) * 1.1 - 1.65, EACH * 0.75, (i & 1) * 1.4 - 0.7]))]
  })
  return stack
}
type Box = readonly [width: number, height: number, depth: number, aside: number, back: number]
const carton = ([bw, bh, bd]: Box, colour: number): Paint => (u, v, t) => {
  if (Math.abs(t - (bd - 1) / 2) <= 1 && (v === bh - 1 || ((u === 0 || u === bw - 1) && v > bh - 6))) return TAPE
  if (t === bd - 1 && u > 1 && u < 7 && v > 2 && v < 7) return LABEL
  return colour
}
/** Cardboard boxes on one another, in 2.5 cm, taped along the top and down the ends. */
function boxes(...stack: Box[]): PropAsset {
  const w = Math.max(...stack.map(b => b[3] + b[0])), d = Math.max(...stack.map(b => b[4] + b[2])), h = stack.reduce((n, b) => n + b[1], 0)
  const lows = stack.map((_, i) => stack.slice(0, i).reduce((n, b) => n + b[1], 0)), looks = stack.map((b, i) => carton(b, CARD[i % CARD.length]))
  const whole = asset(w, h, d, 4, (x, y, z) => {
    for (const [i, [bw, bh, bd, bx, bz]] of stack.entries()) {
      const [u, v, t] = [x - bx, y - lows[i], z - bz]
      if (v >= 0 && v < bh && u >= 0 && u < bw && t >= 0 && t < bd) return looks[i](u, v, t)
    }
    return 0
  })
  // (A tenth of a kilogram a litre: parcels, not books.)
  apart.set(whole, () => stack.map((b, i) => wholePart(asset(b[0], b[1], b[2], 4, looks[i]), 'box', b[0] * b[1] * b[2] / 640,
    [(b[3] + b[0] / 2 - w / 2) / 4, lows[i] / 4, (b[4] + b[2] / 2 - d / 2) / 4])))
  return whole
}
/** How each stack comes apart, and its parts once somebody asked. */
const apart = new Map<PropAsset, () => PropPart[]>(), partsOf = new Map<PropAsset, readonly PropPart[]>()
/** What a car makes of goods: a stack its crates or boxes and the fruit, a board itself. */
export function goodsParts({ asset, kind }: Pick<Goods, 'asset' | 'kind'>): readonly PropPart[] {
  let parts = partsOf.get(asset)
  if (!parts) partsOf.set(asset, parts = kind === 'board' ? [wholePart(asset, 'board')] : apart.get(asset)!())
  return parts
}
/** OPEN, a cell to a sign and two to a row, the top row first. Strokes and holes are two cells and the gaps between letters four: with all alike it read as a scribble. */
const OPEN = [
  '######....######....######....##....##',
  '##..##....##..##....##........###...##',
  '##..##....##..##....##........###...##',
  '##..##....##..##....##........####..##',
  '##..##....######....#####.....##.##.##',
  '##..##....##........##........##..####',
  '##..##....##........##........##...###',
  '##..##....##........##........##...###',
  '######....##........######....##....##',
]
const steels = new WeakMap<PropAsset, PropAsset>()
/** The kit's brick planter as a box of weathered steel, for those that stand loose: a car tips one over (prop-breakage.ts). */
export function steelPlanter(brick: PropAsset): PropAsset {
  let steel = steels.get(brick)
  if (!steel) {
    const faces = brick.born.faces.map((f, i) => i & 1 && (f >>> 16 & 255) === BRICK ? ((f & 0xffff) | RUST << 16) >>> 0 : f)
    steels.set(brick, steel = { ...brick, born: { ...brick.born, faces } })
  }
  return steel
}
const boardsOf = new WeakMap<PropAsset, PropAsset>()
/** The kit's café board with OPEN chalked where its cup is (its chalk pixels 26 to 35 up, two cells each), for shops that pour none. */
export function lettered(cafe: PropAsset): PropAsset {
  const kept = boardsOf.get(cafe)
  if (kept) return kept
  const { born, cell } = cafe, [w, , d] = born.size, CHALK = k(PLASTER, 2), SLATE = k(ROOFING, 14), faces: number[] = []
  for (let i = 0; i < born.faces.length; i += 2) {
    const at = born.faces[i], f = born.faces[i + 1], x0 = at & 1023, y = (at >> 10) & 1023, z = at >>> 20, up = y >> 1, along = (f >> 8) & 3
    // (A face is a row of cells along x, or along z for one that looks along x.)
    if (up < 26 || up > 35) { faces.push(at, f); continue }
    const inkAt = (x: number, matter: number) => {
      if (matter !== SLATE && (matter & 255) !== PLASTER) return matter
      const across = z * 2 > d ? x : w - 1 - x
      return OPEN[35 - up]?.[across - 5] === '#' ? CHALK : SLATE
    }
    const n = f & 255, inks = Array.from({ length: n }, (_, j) => inkAt(along === 0 ? x0 : x0 + j, f >>> 16))
    for (let j = 0; j < n;) {
      let run = 1
      while (j + run < n && inks[j + run] === inks[j]) run++
      faces.push(at + j * (along === 0 ? 1 << 20 : 1), ((inks[j] << 16) | (f & 0xff00) | run) >>> 0)
      j += run
    }
  }
  const board = { born: { ...born, faces: new Uint32Array(faces) }, cell }
  boardsOf.set(cafe, board)
  return board
}
let kept: { crates: PropAsset[]; boxes: PropAsset[] } | null = null
export const goodsKit = () => kept ??= {
  crates: PRODUCE.map(crates),
  boxes: [boxes([22, 15, 18, 0, 0], [20, 13, 17, 1, 1], [13, 9, 12, 5, 3]), boxes([24, 18, 18, 0, 0], [15, 11, 14, 2, 2]), boxes([18, 13, 16, 0, 0], [18, 13, 16, 0, 0])],
}

/** The drawn shopfronts out of the core's list of street faces (`form` 0), but not those whose wall was damaged. */
export function shopFronts(runs: Float32Array, originX: number, originZ: number): ShopFront[] {
  const out: ShopFront[] = []
  for (let i = 0; i + RUN_FLOATS <= runs.length; i += RUN_FLOATS) {
    // (Flag 4: its door is somewhere in the voxel wall, and nobody says where.)
    if (runs[i + RUN.form] || (runs[i + RUN.edited] & 5)) continue
    const x = originX + runs[i + RUN.x], z = originZ + runs[i + RUN.z], nx = runs[i + RUN.nx], nz = runs[i + RUN.nz]
    out.push({ key: `${Math.round(x)},${Math.round(z)}`, x, ground: runs[i + RUN.ground], z, width: runs[i + RUN.width], nx, nz, seed: runs[i + RUN.seed] })
  }
  return out
}

/** The key this front goes by already, if it has one: the core gives its place in floats from wherever the player is, so
 *  a front on the line between two whole cells rounds to either. */
export function keyOf(f: ShopFront, known: { has(key: string): boolean }): string {
  if (known.has(f.key)) return f.key
  const [x, z] = [Math.round(f.x), Math.round(f.z)]
  for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) if (known.has(`${x + dx},${z + dz}`)) return `${x + dx},${z + dz}`
  return f.key
}

/** The way to the door drawn at one end of a wide front (shop-shading.ts: the last 14 cells, the side by its seed). */
export function doorway(f: ShopFront): Footprint | null {
  if (f.width <= 30) return null
  const u = (f.seed % 2 === 0 ? 1 : -1) * (f.width / 2 - 7), out = 20
  return { x: f.x + f.nz * u + f.nx * out, z: f.z - f.nx * u + f.nz * out, cos: f.nz, sin: f.nx, halfWidth: 10.5, halfDepth: 24 }
}

/** What a shop sets out, by its room and its luck. `named` ones that sell nothing over a counter say 'none'. */
function wanted(room: number, seed: number): GoodsKind[] {
  const luck = hash01(seed, 71), more = hash01(seed, 72)
  // 0 a bar's bottles, 2 a grocer's, 3 a bakery's, 4 a gift shop's, 5 a bookshop's (1, a salon's, takes no deliveries).
  if (room === 2) return more < 0.45 ? ['crates', 'boxes'] : ['crates']
  if (room === 1) return luck < 0.3 ? ['board'] : []
  const board = room === 3 ? 0.5 : 0.35
  return luck < board ? ['board'] : luck < board + 0.35 ? ['boxes'] : []
}

/** The narrowest way left for people between goods, wall and kerb (12 dm), and how far the widest pavement is looked at. */
const LANE = 12, WIDEST = 75
/** Goods stand level: over their own base the pavement may fall by this much, and their uphill side sinks in that far. */
const MOST_FALL = 1

export interface GoodsPlace {
  readonly land: Pick<NeighborhoodLand, 'ground_at' | 'surface4_at' | 'top_at' | 'world_kind'>
  /** Whether something has this ground already: a door's way, a seat, what another shop set out. */
  readonly taken: (area: Footprint) => boolean
  readonly keepClear?: (xM: number, zM: number) => boolean
  /** The board of a café or a bakery (room 3); the others get it `lettered`. */
  readonly board: PropAsset
}

/** How far out the asphalt starts before the middle of a front at `u`, or null where it is no plain pavement up to it. */
function kerbAt(f: ShopFront, u: number, land: GoodsPlace['land']): number | null {
  for (let out = 6; out <= WIDEST; out++) {
    // (By the ground itself: over it may hang a tree or an awning.)
    const x = Math.floor(f.x + f.nz * u + f.nx * out), z = Math.floor(f.z - f.nx * u + f.nz * out), kind = land.world_kind(x, land.ground_at(x, z), z) & 15
    if (kind === 6) return out
    if (kind !== 7) return null
  }
  return null
}
/** Whether the kerb runs on straight for `STRAIGHT` each way. By a corner it turns, and there are the crossing's ramp and
 *  the red paint beside it, where nothing is left. */
export const STRAIGHT = 90
function* straightKerb(f: ShopFront, u: number, edge: number, land: GoodsPlace['land']): Generator<void, boolean, void> {
  for (let by = 15; by <= STRAIGHT; by += 15) for (const way of [-1, 1]) {
    yield
    const there = kerbAt(f, u + by * way, land)
    if (there === null || Math.abs(there - edge) > 2 + by * 0.12) return false
  }
  return true
}

/** What a front sets out and where, all at once: `setOutSteps` run to its end. */
export function setOut(f: ShopFront, room: number, o: GoodsPlace): Goods[] {
  return finish(setOutSteps(f, room, o))
}

/** The same, stopping at every place looked at: a front whose kerb is far takes up to 6 ms, and a frame has one to spare (#2590). */
export function* setOutSteps(f: ShopFront, room: number, o: GoodsPlace): Generator<void, Goods[], void> {
  const { land } = o, seed = hashStr(f.key), kit = goodsKit(), out: Goods[] = [], mine: Footprint[] = [], half = f.width / 2
  const yaw = Math.atan2(f.nx, f.nz)
  const area = (u: number, away: number, halfWidth: number, halfDepth: number): Footprint =>
    ({ x: f.x + f.nz * u + f.nx * away, z: f.z - f.nx * u + f.nz * away, cos: f.nz, sin: f.nx, halfWidth, halfDepth })
  /** The level a thing stands at here, or null where it cannot: a slope, a road, something in the way. */
  const level = (a: Footprint, tall: number): number | null => {
    let low = Infinity, high = -Infinity
    for (const s of [-1, 0, 1]) for (const t of [-1, 0, 1]) {
      const x = Math.floor(a.x + a.cos * a.halfWidth * s + a.sin * a.halfDepth * t), z = Math.floor(a.z - a.sin * a.halfWidth * s + a.cos * a.halfDepth * t)
      if (o.keepClear?.(x / 10, z / 10)) return null
      const g = land.ground_at(x, z)
      if (!Number.isFinite(g) || g <= -25 || (land.world_kind(x, g - 1, z) & 15) !== 7) return null
      for (let y = 3; y <= tall + 5; y += 3) if (land.world_kind(x, g + y, z) & 15) return null
      if (Math.abs(g - f.ground) > 6) return null
      const y = pavementAt(land, x, z)
      low = Math.min(low, y); high = Math.max(high, y)
    }
    return high - low > MOST_FALL ? null : low
  }
  const put = (kind: GoodsKind, thing: PropAsset, u: number, away: number, turn: number, group: number): boolean => {
    const [w, h, d] = thing.born.size, solid = { halfWidth: w * thing.cell / 2, halfDepth: d * thing.cell / 2, height: h * thing.cell }
    const c = Math.abs(Math.cos(turn)), s = Math.abs(Math.sin(turn))
    const a = area(u, away, solid.halfWidth * c + solid.halfDepth * s, solid.halfWidth * s + solid.halfDepth * c)
    if (Math.abs(u) + a.halfWidth > half || o.taken(a) || mine.some(m => footprintsMeet(m, a))) return false
    const y = level(a, solid.height)
    if (y === null) return false
    mine.push(a)
    out.push({ kind, asset: thing, solid, pos: [a.x, y, a.z], yaw: yaw + turn, group })
    return true
  }
  /** Places along the front from one end to the other, the end by its seed. */
  const along = (step: number) => {
    const places: number[] = [], way = hash01(seed, 73) < 0.5 ? 1 : -1
    for (let u = -half + 3; u <= half - 3; u += step) places.push(u * way)
    return places
  }
  for (const [group, kind] of wanted(room, seed).entries()) {
    const kerb = kerbAt(f, 0, land)
    if (kerb === null) break
    if (kind === 'crates') {
      // Each stack stands on its own ground, so a row goes down the hill in steps.
      const most = 2 + Math.floor(hash01(seed, 74) * 3), first = Math.floor(hash01(seed, 75) * kit.crates.length)
      if (kerb - 7.5 < LANE) continue
      for (const u of along(1)) {
        yield
        const n = out.filter(g => g.group === group).length
        if (n >= most) break
        put('crates', kit.crates[(first + n) % kit.crates.length], u, 5, 0, group)
      }
    } else if (kind === 'board') {
      // Out from the wall, where it is read from either way, as far as the pavement allows.
      const away = Math.min(7.5, kerb - LANE - 3.6)
      if (away < 3.8) continue
      for (const u of along(3)) {
        yield
        if (put('board', room === 3 ? o.board : lettered(o.board), u, away, 0.18, group)) break
      }
    } else {
      // Left at the kerb where people still pass between them and the shop's goods, else against the wall.
      const inner = mine.length ? 7.5 : 1, turn = (hash01(seed, 76) - 0.5) * 0.3
      const first = Math.floor(hash01(seed, 77) * kit.boxes.length), most = hash01(seed, 78) < 0.5 ? 2 : 1
      for (const byKerb of [true, false]) for (const u of along(2)) {
        yield
        const n = out.filter(g => g.group === group).length
        if (n >= most || (n && !byKerb)) break
        const edge = kerbAt(f, u, land)
        if (edge === null || (byKerb ? edge - 8.5 - inner : edge - 8) < LANE) continue
        if (byKerb && !(yield* straightKerb(f, u, edge, land))) continue
        put('boxes', kit.boxes[(first + n) % kit.boxes.length], u, byKerb ? edge - 5.5 : 4.5, turn * (n ? -1 : 1), group)
      }
    }
  }
  return out
}

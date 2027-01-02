// The buildings that are made whole from rules (#2580, core/src/houses): the core has them from the city's rules, and no
// list of the page's names them. What the page puts on the survey's walls has no wall there and is left out.
import type { LampStand } from './landmark-lamps.ts'
import type { RawShop } from './places-data.ts'

export interface HouseCore {
  readonly memory?: WebAssembly.Memory
  whole_house(i: number, which: number): number
  whole_house_count?(): number
  whole_house_lot_sig?(): bigint
  whole_house_front?(i: number, k: number, which: number): number
  houses_near?(x: number, z: number, radius: number): number
  houses_near_ptr?(): number
}

/** Number of whole-building records registered in the core without building any. */
export function houseCount(core: HouseCore): number {
  if (core.whole_house_count) return core.whole_house_count()
  let n = 0
  while (!Number.isNaN(core.whole_house(n, 0))) n++
  return n
}

/** One building's stand read directly from its compact record without building it. */
export function houseStandAt(core: HouseCore, i: number): LampStand | null {
  const sort = core.whole_house(i, 0)
  if (Number.isNaN(sort)) return null
  return {
    sort,
    foot: [core.whole_house(i, 1), core.whole_house(i, 2), core.whole_house(i, 3)],
    turn: core.whole_house(i, 4),
  }
}

/**
 * Indices of whole buildings whose reach overlaps `(x, z)` within `radius` (world cells),
 * answered from the core's spatial index without building any house.
 */
export function houseIdsNear(core: HouseCore, x: number, z: number, radius: number, out: number[] = []): number[] {
  out.length = 0
  if (core.houses_near && core.houses_near_ptr && core.memory) {
    const n = core.houses_near(Math.round(x), Math.round(z), Math.round(radius))
    if (n > 0) {
      const view = new Uint32Array(core.memory.buffer, core.houses_near_ptr(), n)
      for (let k = 0; k < n; k++) out.push(view[k])
    }
    return out
  }
  const reach = radius + 800
  for (let i = 0; !Number.isNaN(core.whole_house(i, 0)); i++) {
    const hx = core.whole_house(i, 1), hz = core.whole_house(i, 3)
    if (Math.abs(hx - x) <= reach && Math.abs(hz - z) <= reach) out.push(i)
  }
  return out
}

/** Stands of whole buildings near `(x, z)` within `radius` (world cells), without building any house. */
export function houseStandsNear(core: HouseCore, x: number, z: number, radius: number): LampStand[] {
  const ids = houseIdsNear(core, x, z, radius)
  const stands: LampStand[] = []
  for (let k = 0; k < ids.length; k++) {
    const stand = houseStandAt(core, ids[k])
    if (stand) stands.push(stand)
  }
  return stands
}

/** Compact signature of all whole-building lots `(x, z, turn, wide, deep, let_out)` without building any house. */
export function houseLotKey(core: Partial<HouseCore>, preferLegacy = false): string {
  if (!core.whole_house) return '[]'
  if (!preferLegacy && core.whole_house_lot_sig) return `sig:${core.whole_house_lot_sig()}`
  return JSON.stringify(houseStands(core as HouseCore).map(({ foot, turn }, i) =>
    [foot[0], foot[2], turn, core.whole_house!(i, 5), core.whole_house!(i, 6), core.whole_house!(i, 7)]))
}

/** Their places, as landmarks'. */
export function houseStands(core: HouseCore): LampStand[] {
  const stands: LampStand[] = []
  for (let i = 0; !Number.isNaN(core.whole_house(i, 0)); i++) {
    const [sort, x, y, z, turn] = [0, 1, 2, 3, 4].map((k) => core.whole_house(i, k))
    stands.push({ sort, foot: [x, y, z], turn })
  }
  return stands
}

/** What of the core says whose lot a place is on. */
export type HouseLots = Partial<Pick<HouseCore, 'whole_house' | 'houses_near' | 'houses_near_ptr'>> & { readonly memory?: { readonly buffer: ArrayBufferLike } }

/** A rectangle turned with a front (cells): a point, the way along the front, then from and to along it and back from it. */
export type Turned = readonly [x: number, z: number, tx: number, tz: number, from: number, to: number, front: number, back: number]
/** Which building's lot a column (cells) is on, or -1. */
export interface LotAt {
  (x: number, z: number): number
  /** Whether any other lot than `own` reaches into a rectangle. */
  others(own: number, ground: Turned): boolean
}
const NO_LOT: LotAt = Object.assign(() => -1, { others: () => false })
/**
 * The lots within `radius` of a place. They are read once, from the compact records and without building any house, so a
 * fit can ask of thousands of columns.
 */
export function houseLotsNear(core: HouseLots, x: number, z: number, radius: number): LotAt {
  if (!core.whole_house || !core.houses_near || !core.houses_near_ptr || !core.memory) return NO_LOT
  const n = core.houses_near(Math.round(x), Math.round(z), Math.round(radius))
  if (n <= 0) return NO_LOT
  // (Copied out: the next question to the core writes over them.)
  const lots = Array.from(new Uint32Array(core.memory.buffer, core.houses_near_ptr(), n), (i) => {
    const turn = core.whole_house!(i, 4)
    return { i, x: core.whole_house!(i, 1), z: core.whole_house!(i, 3), cos: Math.cos(turn), sin: Math.sin(turn), wide: core.whole_house!(i, 5), deep: core.whole_house!(i, 6) }
  })
  const lotAt = (x: number, z: number) => {
    for (const l of lots) {
      const dx = x + 0.5 - l.x, dz = z + 0.5 - l.z, a = dx * l.cos + dz * l.sin, o = dz * l.cos - dx * l.sin
      if (a > 0 && o > 0 && a < l.wide && o < l.deep) return l.i
    }
    return -1
  }
  // Two rectangles are apart where one side of either has all of the other beyond it.
  const others = (own: number, [x, z, tx, tz, from, to, front, back]: Turned) => lots.some((l) => {
    if (l.i === own) return false
    const beyond = (corners: number[][], wide: readonly [number, number], deep: readonly [number, number]) =>
      corners.every(([a]) => a <= wide[0]) || corners.every(([a]) => a >= wide[1]) || corners.every(([, o]) => o <= deep[0]) || corners.every(([, o]) => o >= deep[1])
    const mine = [[from, front], [to, front], [from, back], [to, back]].map(([s, d]) => {
      const dx = x + tx * s - tz * d - l.x, dz = z + tz * s + tx * d - l.z
      return [dx * l.cos + dz * l.sin, dz * l.cos - dx * l.sin]
    })
    const its = [[0, 0], [l.wide, 0], [0, l.deep], [l.wide, l.deep]].map(([a, o]) => {
      const dx = l.x + a * l.cos - o * l.sin - x, dz = l.z + a * l.sin + o * l.cos - z
      return [dx * tx + dz * tz, dz * tx - dx * tz]
    })
    return !beyond(mine, [0, l.wide], [0, l.deep]) && !beyond(its, [from, to], [front, back])
  })
  return Object.assign(lotAt, { others })
}

/** How far past its lot a building's old walls stood, and its signs hung, cells. */
export const HOUSE_LOT_MARGIN = 15

/**
 * Whether a place (cells) is on one's lot, or on a wall of the building the survey had there: of those that bring their own
 * shops, or with `letOut` of those that bring none, whose street floor is let to the shops the city's directory has there.
 * Answered from compact records without building any house.
 */
export function onHouseLot(core: HouseCore, letOut = false): (x: number, z: number) => boolean {
  if (core.houses_near && core.houses_near_ptr && core.memory) {
    const queryRadius = HOUSE_LOT_MARGIN + 2
    return (x, z) => {
      const n = core.houses_near!(Math.round(x), Math.round(z), queryRadius)
      if (n <= 0) return false
      const ids = new Uint32Array(core.memory!.buffer, core.houses_near_ptr!(), n)
      for (let k = 0; k < n; k++) {
        const i = ids[k]
        if ((core.whole_house(i, 7) === 1) !== letOut) continue
        const hx = core.whole_house(i, 1), hz = core.whole_house(i, 3), turn = core.whole_house(i, 4)
        const wide = core.whole_house(i, 5), deep = core.whole_house(i, 6)
        const cos = Math.cos(turn), sin = Math.sin(turn)
        const dx = x - hx, dz = z - hz, a = dx * cos + dz * sin, o = dz * cos - dx * sin
        if (a > -HOUSE_LOT_MARGIN && o > -HOUSE_LOT_MARGIN && a < wide + HOUSE_LOT_MARGIN && o < deep + HOUSE_LOT_MARGIN) return true
      }
      return false
    }
  }
  interface Lot { x: number; z: number; cos: number; sin: number; wide: number; deep: number }
  const lots = near<Lot>(320)
  houseStands(core).forEach(({ foot, turn }, i) => {
    if ((core.whole_house(i, 7) === 1) !== letOut) return
    const l = { x: foot[0], z: foot[2], cos: Math.cos(turn), sin: Math.sin(turn), wide: core.whole_house(i, 5), deep: core.whole_house(i, 6) }
    const ends = [-HOUSE_LOT_MARGIN, l.wide + HOUSE_LOT_MARGIN].flatMap((a) => [-HOUSE_LOT_MARGIN, l.deep + HOUSE_LOT_MARGIN]
      .map((o) => [l.x + a * l.cos - o * l.sin, l.z + a * l.sin + o * l.cos]))
    const xs = ends.map((e) => e[0]), zs = ends.map((e) => e[1])
    lots.put(l, Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs))
  })
  return (x, z) => lots.at(x, z).some((l) => {
    const dx = x - l.x, dz = z - l.z, a = dx * l.cos + dz * l.sin, o = dz * l.cos - dx * l.sin
    return a > -HOUSE_LOT_MARGIN && o > -HOUSE_LOT_MARGIN && a < l.wide + HOUSE_LOT_MARGIN && o < l.deep + HOUSE_LOT_MARGIN
  })
}

/** Things by the squares of the plan they lie over: a city has a hundred thousand buildings and fourteen thousand shops. */
function near<T>(size: number) {
  const held = new Map<string, T[]>(), none: readonly T[] = []
  const square = (v: number) => Math.floor(v / size)
  return {
    put(thing: T, x0: number, z0: number, x1: number, z1: number) {
      for (let i = square(x0); i <= square(x1); i++) for (let j = square(z0); j <= square(z1); j++) {
        const key = `${i},${j}`, some = held.get(key)
        if (some) some.push(thing); else held.set(key, [thing])
      }
    },
    at: (x: number, z: number): readonly T[] => held.get(`${square(x)},${square(z)}`) ?? none,
  }
}

/** A building's footprint box in world metres, for keeping `tenancies` from stealing shops off neighbouring lots (#3231). */
export interface FrontLot {
  readonly x: number
  readonly z: number
  readonly cos: number
  readonly sin: number
  readonly wide: number
  readonly deep: number
}

/** A shop front of a building that is let out: its middle in the line of the glass, which way it looks, and its width, metres. */
export interface LetFront {
  x: number; z: number; nx: number; nz: number; w: number
  /** Where its building hangs the board for a name, in cells, if it does. */
  board?: readonly [number, number, number]
  /** The owning building's footprint in metres, when read from `HouseCore`. */
  lot?: FrontLot
}

function readFrontsOf(core: HouseCore, i: number, fronts: LetFront[]): void {
  if (!core.whole_house_front || core.whole_house(i, 7) !== 1) return
  const fx = core.whole_house(i, 1), fy = core.whole_house(i, 2), fz = core.whole_house(i, 3), turn = core.whole_house(i, 4)
  if (Number.isNaN(fx)) return
  const cos = Math.cos(turn), sin = Math.sin(turn)
  const lw = core.whole_house(i, 5), ld = core.whole_house(i, 6)
  const lot: FrontLot | undefined = Number.isFinite(lw) && Number.isFinite(ld) && lw > 0 && ld > 0
    ? { x: fx / 10, z: fz / 10, cos, sin, wide: lw / 10, deep: ld / 10 }
    : undefined
  for (let k = 0; ; k++) {
    const u = core.whole_house_front(i, k, 0)
    if (Number.isNaN(u)) break
    const w = core.whole_house_front(i, k, 1), nu = core.whole_house_front(i, k, 2)
    const nw = core.whole_house_front(i, k, 3), wide = core.whole_house_front(i, k, 4)
    const [bu, by, bw] = [6, 7, 8].map((which) => core.whole_house_front!(i, k, which))
    fronts.push({
      ...(Number.isFinite(bu) ? { board: [fx + (bu * cos - bw * sin) * 10, fy + by * 10, fz + (bu * sin + bw * cos) * 10] as const } : {}),
      ...(lot ? { lot } : {}),
      x: fx / 10 + u * cos - w * sin,
      z: fz / 10 + u * sin + w * cos,
      nx: nu * cos - nw * sin,
      nz: nu * sin + nw * cos,
      w: wide,
    })
  }
}

/** Shop fronts to let for one building `i` without touching any other building. */
export function letFrontsOf(core: HouseCore, i: number): LetFront[] {
  const fronts: LetFront[] = []
  readFrontsOf(core, i, fronts)
  return fronts
}

/** Shop fronts to let for houses near `(x, z)` within `radius` (world cells). Only those nearby let-out houses are built. */
export function letFrontsNear(core: HouseCore, x: number, z: number, radius: number): LetFront[] {
  const fronts: LetFront[] = []
  if (!core.whole_house_front) return fronts
  const ids = houseIdsNear(core, x, z, radius)
  for (let k = 0; k < ids.length; k++) readFrontsOf(core, ids[k], fronts)
  return fronts
}

/** Every front there is to let. */
export function letFronts(core: HouseCore): LetFront[] {
  const fronts: LetFront[] = []
  if (!core.whole_house_front) return fronts
  const n = houseCount(core)
  for (let i = 0; i < n; i++) readFrontsOf(core, i, fronts)
  return fronts
}

/** How far a shop is moved for a front of its own, metres. */
export const TENANT_REACH = 30

/** Of a front's width, what its shop's name board takes: the rest is its posts'. */
const BOARD = 0.88
/** How far out from a front its board hangs when there is a walk between them, metres. */
const WALKED = 1

/** How far past a building's party wall along a front's tangent a shop can sit and still count as own-lot, metres. */
const LOT_TANGENT = 0.6
/** How far out from a building's facade onto the sidewalk a shop can sit and still count as own-lot, metres. */
const LOT_OUT = 1.8
/** Maximum gap between the nearest endpoints of two orthogonal fronts of the same wrapping corner shop, metres. */
const CORNER_WRAP_GAP = 2.8

/** Whether shop `s` lies on `f`'s owning building lot (or right in front of `f`'s own glass). */
function belongsToFront(s: RawShop, f: LetFront): boolean {
  const dx = s.x - f.x, dz = s.z - f.z
  const along = Math.abs(-dx * f.nz + dz * f.nx)
  const depth = Math.abs(dx * f.nx + dz * f.nz)
  if (along <= f.w * 0.5 + LOT_TANGENT && depth <= LOT_OUT) return true
  if (!f.lot) return true
  const lx = s.x - f.lot.x, lz = s.z - f.lot.z
  const a = lx * f.lot.cos + lz * f.lot.sin
  const o = lz * f.lot.cos - lx * f.lot.sin
  const da = Math.max(0, -a, a - f.lot.wide)
  const do_ = Math.max(0, -o, o - f.lot.deep)
  const frontAlongA = Math.abs(f.nx * f.lot.cos + f.nz * f.lot.sin) < 0.5
  return frontAlongA
    ? da <= LOT_TANGENT && do_ <= LOT_OUT
    : do_ <= LOT_TANGENT && da <= LOT_OUT
}

/** Whether two fronts on the same building lot are orthogonal faces of the same wrapping corner shop (#3231). */
export function isCornerWrap(a: LetFront, b: LetFront): boolean {
  if (!a.lot || a.lot !== b.lot) return false
  if (Math.abs(a.nx * b.nx + a.nz * b.nz) > 0.25) return false
  const ax = -a.nz * (a.w * 0.5), az = a.nx * (a.w * 0.5)
  const bx = -b.nz * (b.w * 0.5), bz = b.nx * (b.w * 0.5)
  let minD = Infinity
  for (const sa of [-1, 1]) for (const sb of [-1, 1]) {
    const d = Math.hypot((a.x + sa * ax) - (b.x + sb * bx), (a.z + sa * az) - (b.z + sb * bz))
    if (d < minD) minD = d
  }
  return minD <= CORNER_WRAP_GAP
}

/** Whether shop `s` sits close enough to an already-occupied front `f` to share it side-by-side. */
function sharesFront(s: RawShop, f: LetFront): boolean {
  const dx = s.x - f.x, dz = s.z - f.z
  const along = Math.abs(-dx * f.nz + dz * f.nx)
  const depth = Math.abs(dx * f.nx + dz * f.nz)
  return along <= f.w * 0.5 + 2.0 && depth <= 4.0
}

function compareFront(a: LetFront, b: LetFront): number {
  return (a.x - b.x) || (a.z - b.z) || (a.nx - b.nx) || (a.nz - b.nz) || (a.w - b.w)
}

/**
 * Each shop behind a front of its building: own-lot fronts are claimed first, then unseated shops may fall back to
 * an unclaimed co-facing front within `TENANT_REACH` (never stealing an orthogonal corner-wrap face of a building whose
 * corner shop is already tenanted, and never cramming a shop from another building into an already-occupied front).
 * The nearest to a front that has a board for a name gets it on that, and no shop there hangs a fascia over the building's own:
 * a blade hangs at the post beside it, or not at all where the board is out over a walk and the front behind its posts.
 * Where a corner shop wraps onto an orthogonal street face with its own board and no separate directory tenant there, that
 * wraparound board carries the corner tenant's name too (`wrapBoards`).
 */
export function tenancies(shops: readonly RawShop[], fronts: readonly LetFront[]): Map<RawShop, RawShop> {
  const by = near<LetFront>(TENANT_REACH), held = new Map<LetFront, RawShop[]>(), seated = new Set<RawShop>()
  for (const f of fronts) by.put(f, f.x - TENANT_REACH, f.z - TENANT_REACH, f.x + TENANT_REACH, f.z + TENANT_REACH)
  const asked = shops.flatMap((s) => by.at(s.x, s.z).map((f) => ({ s, f, d: Math.hypot(f.x - s.x, f.z - s.z), own: belongsToFront(s, f) ? 0 : 1 }))
    .filter(({ f, d }) => d < TENANT_REACH && f.nx * s.nx + f.nz * s.nz > 0.7))
  asked.sort((a, b) =>
    (a.own - b.own) || (a.d - b.d)
    || (a.s.x - b.s.x) || (a.s.z - b.s.z) || (a.s.n < b.s.n ? -1 : a.s.n > b.s.n ? 1 : 0)
    || compareFront(a.f, b.f))
  // Pass 1a: own-lot shops claim their own building's unclaimed fronts first.
  for (const { s, f, own } of asked) {
    if (own !== 0 || seated.has(s) || held.has(f)) continue
    held.set(f, [s])
    seated.add(s)
  }
  // Reserve unclaimed orthogonal wraparound faces of own-lot corner shops so a neighbor from another building
  // cannot steal the corner shop's side-street board away from its own tenant (#3231).
  const reservedWrap = new Set<LetFront>()
  for (const mate of fronts) {
    if (!mate.board || held.has(mate)) continue
    for (const f of held.keys()) if (isCornerWrap(f, mate)) { reservedWrap.add(mate); break }
  }
  // Pass 1b: unseated shops whose own building has no matching front may claim a nearby unclaimed front.
  for (const { s, f, own } of asked) {
    if (own !== 1 || seated.has(s) || held.has(f) || reservedWrap.has(f)) continue
    held.set(f, [s])
    seated.add(s)
  }
  // Pass 2+: side-by-side sharing on an already-occupied front is restricted to shops on the same lot or bay.
  for (let most = 2; ; most++) {
    let placedAny = false
    for (const { s, f, own } of asked) {
      const those = held.get(f) ?? []
      if (seated.has(s) || those.length >= most) continue
      if (own !== 0 && !sharesFront(s, f)) continue
      held.set(f, [...those, s])
      seated.add(s)
      placedAny = true
    }
    if (!placedAny) break
  }
  const wrapByFront = new Map<LetFront, (readonly [number, number, number])[]>()
  for (const mate of fronts) {
    if (!mate.board || held.has(mate)) continue
    let best: LetFront | undefined, bestD = Infinity
    for (const f of held.keys()) {
      if (!isCornerWrap(f, mate)) continue
      const d = Math.hypot(f.x - mate.x, f.z - mate.z)
      if (d < bestD || (d === bestD && best && compareFront(f, best) < 0)) {
        best = f
        bestD = d
      }
    }
    if (best) {
      const arr = wrapByFront.get(best) ?? []
      arr.push(mate.board)
      wrapByFront.set(best, arr)
    }
  }
  for (const arr of wrapByFront.values()) {
    if (arr.length > 1) arr.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]))
  }
  const out = new Map<RawShop, RawShop>()
  for (const [f, those] of held) those.forEach((s, i) => {
    const w = f.w / those.length, along = (i + 0.5) * w - f.w / 2
    const proud = f.board ? (f.board[0] / 10 - f.x) * f.nx + (f.board[2] / 10 - f.z) * f.nz : 0
    const wrapBoards = i === 0 ? wrapByFront.get(f) : undefined
    out.set(s, {
      ...s, x: f.x - f.nz * along, z: f.z + f.nx * along, nx: f.nx, nz: f.nz, w: Math.min(s.w, w),
      fw: f.board ? 0 : Math.min(4.4, w * BOARD), ...(f.board && i === 0 ? { board: f.board } : {}),
      ...(wrapBoards?.length ? { wrapBoards } : {}),
      ...(f.board ? { ba: (i % 2 ? -w : w) / 2 } : {}), ...(proud > WALKED ? { bl: 0 } : {}),
    })
  })
  return out
}

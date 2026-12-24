// What stands on the pavement and a car drives into (#2504): a café table comes apart into its table, chairs, parasol and
// cups, a delivery into its boxes, a stack of crates into crates and fruit, and a board or a stand of produce goes over whole. Each
// part is a small rigid body that the car's box throws, the pavement stops and the walls hold back.
//
// Who owns what. The solver owns the cars: this reads where they are and gives back the speed a blow cost one (`struck`),
// which the solver applies. The furniture has no cells in the world, so what happens to it is this page's own. The whole
// neighbourhood is only drawn where the page runs its world itself (street-kept.ts), so nobody else sees another answer.
//
// Lengths are world cells (10 cm), masses kilograms, time seconds.
import { faces as facesOf } from '../../../engine/page/fine.ts'
import type { PropAsset, PropKit, PropSolid } from '../../../engine/page/neighborhood-props.ts'
import type { Piece, Pieces } from '../../../engine/page/pieces.ts'
import type { Born } from '../../../engine/page/told.ts'

type V3 = [number, number, number]
type Quat = [number, number, number, number]
type Patio = PropKit['cafePatios'][number]

/** A car as it is drawn now: its middle of mass, its turn, and its box of cells with that middle in it. */
export interface PropCar {
  readonly id: number
  readonly pos: readonly number[]
  readonly rot: readonly number[]
  readonly size: readonly number[]
  readonly com: readonly number[]
  readonly mass: number
  /** The way its front points along the ground, and what the solver says of its speed (cells a second): along that, and over the ground with its slide. */
  readonly front: readonly number[]
  readonly along: number
  readonly ground: number
}

export interface PropBreakageOptions {
  readonly pieces: Pick<Pieces, 'add'>
  readonly ground: (x: number, z: number) => number | null
  /** Whether a cell of the world stops furniture (a wall, not leaves). */
  readonly wall: (x: number, y: number, z: number) => boolean
  readonly cars: () => readonly PropCar[]
  /** The speed a car lost to what it struck (cells a second), at most `MOST_LOST` a frame. */
  readonly struck?: (car: number, change: V3) => void
  /** Something that stood was hit: where, how fast the car came (cells a second), and what of it is first. */
  readonly broke?: (at: V3, speed: number, kind: PartKind) => void
  /** Something solid lies here for whoever walks (null: no longer). `key.pos` is the middle of its underside. */
  readonly lies: (key: { readonly pos: V3 }, solid: PropSolid | null) => void
  /** How many pieces may lie about at once. */
  readonly most?: number
}

/** The slowest a car knocks anything over (cells a second): a parked one that settles on its springs does not. */
const SLOWEST = 4
const GRAVITY = 98.1
/** A blow of 5 cells a second or more makes the core treat a car as crashed (living/mod.rs `kick`). Furniture never does. */
const MOST_LOST = 4.5
/** Further than this between two frames (cells a second), a car was put somewhere and did not drive there. */
const PLACED = 1500
/** A car's climb and turning are taken over this long (seconds), from no more than so many frames. */
const AWHILE = 0.1, MOST_KEPT = 24
/** How fast a part is eased out of what it is in when that stands still (cells a second). */
const EASE = 12
/** So deep in something that stands (cells) a part may stay: eased out to its very face, it never comes to rest. */
const SLOP = 0.4
/** Deeper than this (cells) in another part, nothing comes to rest. */
const TANGLED = 1
/** Further than this in one frame (cells), against the way it was going, a car did not drive: a crash set it back. */
const SET_BACK = 3
/** A set is put out again once whoever looks is this far off (cells): further than a shop keeps its props. */
const FORGET = 1600
/** The fastest a part rises (cells a second: 4 m high) and turns (radians a second). */
const MOST_RISE = 90, MOST_SPIN = 22
const STEP = 1 / 120, MOST_STEPS = 10
/** How far apart the points are at which a part touches things (cells). */
const POINT_GAP = 2
/** How much a car's sloping nose, its windscreen and a van's flat front lift what they strike. */
const NOSE_LIFT = 0.36, SCREEN_LIFT = 1, FLAT_LIFT = 0.12
/** Taller than this (cells), a vehicle is a box all the way up: a van, a bus. */
const TALL = 21

interface Box { readonly at: V3; readonly half: V3; /** How much its two ends lean back, as a car's do. */ readonly lift?: number }
/** `stand`: a shop's display, all of one piece. `planter`: a steel box of earth with its shrubs. */
export type PartKind = 'table' | 'chair' | 'parasol' | 'cup' | 'crate' | 'fruit' | 'box' | 'board' | 'stand' | 'planter' | 'brick'
interface Spec {
  readonly mass: number
  /** How much the air holds it back (a second). */
  readonly drag?: number
  /** People walk over or through it. */
  readonly open?: true
  /** Small and round: it may still turn a little when it counts as at rest. */
  readonly small?: true
  /** The fastest it rises and turns, where that is less than `MOST_RISE` and `MOST_SPIN`: what is heavy is shoved and tips. */
  readonly rise?: number
  readonly spin?: number
  /** No car lifts it or gets it on its bonnet: it is pushed off level, all of it to the side its middle is on. */
  readonly heavy?: true
}
const UP: V3 = [0, 1, 0]
const SPEC: Record<PartKind, Spec> = {
  table: { mass: 16 }, chair: { mass: 5 }, parasol: { mass: 8, drag: 0.5, open: true }, cup: { mass: 0.3, open: true, small: true },
  crate: { mass: 2 }, fruit: { mass: 0.25, open: true, small: true }, box: { mass: 6 }, board: { mass: 9 },
  stand: { mass: 60, rise: 25, spin: 6 },
  // (Full of wet earth it would be three times that and stop a car dead.)
  planter: { mass: 240, rise: 14, spin: 3, heavy: true },
  // (Never a part: what a whole one weighs that is built into the pavement, of which a car takes a share.)
  brick: { mass: 420 },
}

export interface PropPart {
  readonly kind: PartKind
  readonly mass: number
  /** Which of the set's seats this chair is. */
  readonly seat?: number
  readonly born: Born
  readonly cell: number
  /** Its middle of mass from the set's own origin (the middle of its footprint, on the ground). */
  readonly at: V3
  /** Where it touches things, from its middle of mass. */
  readonly points: readonly V3[]
  readonly boxes: readonly Box[]
  readonly reach: number
  readonly inverseInertia: V3
}

const rotate = (q: readonly number[], x: number, y: number, z: number, out: V3): V3 => {
  const tx = 2 * (q[1] * z - q[2] * y), ty = 2 * (q[2] * x - q[0] * z), tz = 2 * (q[0] * y - q[1] * x)
  out[0] = x + q[3] * tx + q[1] * tz - q[2] * ty
  out[1] = y + q[3] * ty + q[2] * tx - q[0] * tz
  out[2] = z + q[3] * tz + q[0] * ty - q[1] * tx
  return out
}
const unrotate = (q: readonly number[], x: number, y: number, z: number, out: V3): V3 => {
  const tx = 2 * (q[2] * y - q[1] * z), ty = 2 * (q[0] * z - q[2] * x), tz = 2 * (q[1] * x - q[0] * y)
  out[0] = x + q[3] * tx + q[2] * ty - q[1] * tz
  out[1] = y + q[3] * ty + q[0] * tz - q[2] * tx
  out[2] = z + q[3] * tz + q[1] * tx - q[0] * ty
  return out
}

const partsOf = new WeakMap<PropAsset, readonly PropPart[]>()

/**
 * The parts of a set, taken from its drawn faces by where the asset says its table, pole and chairs are. The asset is one
 * mesh; whatever its look becomes, its parts stay the same shape as what stood there.
 */
export function patioParts(patio: Patio): readonly PropPart[] {
  const kept = partsOf.get(patio)
  if (kept) return kept
  const { born: { com }, cell } = patio
  const parts = groupsOf(patio).map(({ kind, seat, cells }) => partOf(kind, SPEC[kind].mass, seat, cells, com, cell, patio))
  partsOf.set(patio, parts)
  return parts
}

const standsOf = new WeakMap<PropAsset, { readonly middle: PropAsset; readonly chairs: readonly PropAsset[] }>()
/** The same set as it stands: its table with all that is on it, and each chair, which has ground of its own on a hill. All
 *  are drawn from the set's own origin. */
export function patioStands(patio: Patio) {
  const kept = standsOf.get(patio)
  if (kept) return kept
  const { born, cell } = patio, [w, h, d] = born.size
  const asset = (groups: readonly { cells: Map<number, number> }[]): PropAsset => {
    const grid = new Uint16Array(w * h * d)
    let filled = 0
    for (const { cells } of groups) for (const [key, matter] of cells) { grid[(((key >> 10) & 1023) * d + (key >>> 20)) * w + (key & 1023)] = matter; filled++ }
    return { born: { ...born, cells: filled, faces: facesOf(grid, [w, h, d]) }, cell }
  }
  const all = groupsOf(patio)
  const stands = { middle: asset(all.filter(g => g.seat === undefined)), chairs: patio.seats.map((_, i) => asset(all.filter(g => g.seat === i))) }
  standsOf.set(patio, stands)
  return stands
}

/** The same thing with only these cells of it, drawn from the same middle. */
function bornOf(born: Born, cells: ReadonlyMap<number, number>): Born {
  const [w, h, d] = born.size, grid = new Uint16Array(w * h * d)
  for (const [key, matter] of cells) grid[((key >> 10 & 1023) * d + (key >>> 20)) * w + (key & 1023)] = matter
  return { ...born, cells: cells.size, faces: facesOf(grid, [w, h, d]) }
}

const wholes = new WeakMap<PropAsset, PropPart>()
/** A thing that stays in one piece, as one part. `at`: where its origin is from that of what it stands in. */
export function wholePart(asset: PropAsset, kind: PartKind, mass = SPEC[kind].mass, at: V3 = [0, 0, 0]): PropPart {
  let part = wholes.get(asset)
  if (!part) wholes.set(asset, part = partOf(kind, mass, undefined, solidCells(asset.born.faces), asset.born.com, asset.cell))
  return { ...part, at: [part.at[0] + at[0], part.at[1] + at[1], part.at[2] + at[2]] }
}

function groupsOf(patio: Patio): { kind: PartKind; seat?: number; cells: Map<number, number> }[] {
  const { born: { faces, com }, cell } = patio
  const cells = solidCells(faces)
  const groups = new Map<string, { kind: PartKind; seat?: number; cells: Map<number, number> }>()
  const groupOf = (x: number, y: number, z: number): [string, PartKind] => {
    for (const [i, seat] of patio.seats.entries()) {
      if (Math.abs(x - seat) < patio.chair.halfWidth + 0.3 && Math.abs(z) < patio.chair.halfDepth + 0.3 && y < patio.chair.height + 0.3) return [`chair${i}`, 'chair']
    }
    if (y <= patio.table.height) return ['table', 'table']
    if (y > (patio.table.height + patio.pole.height) / 2 || Math.hypot(x, z) < patio.pole.halfWidth + 0.5) return ['parasol', 'parasol']
    return [`cup${x < 0 ? 0 : 1}`, 'cup']
  }
  for (const [key, matter] of cells) {
    const [name, kind] = groupOf(((key & 1023) + 0.5 - com[0]) * cell, (((key >> 10) & 1023) + 0.5 - com[1]) * cell, ((key >>> 20) + 0.5 - com[2]) * cell)
    let group = groups.get(name)
    if (!group) groups.set(name, group = { kind, ...(kind === 'chair' ? { seat: Number(name.slice(5)) } : {}), cells: new Map() })
    group.cells.set(key, matter)
  }
  return [...groups.values()]
}

function partOf(kind: PartKind, mass: number, seat: number | undefined, cells: Map<number, number>, com: readonly number[], cell: number, patio?: Patio): PropPart {
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity]
  const placeOf = (key: number): V3 => [key & 1023, (key >> 10) & 1023, key >>> 20]
  for (const key of cells.keys()) placeOf(key).forEach((v, a) => { lo[a] = Math.min(lo[a], v); hi[a] = Math.max(hi[a], v + 1) })
  const size: V3 = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]], [w, h, d] = size
  const grid = new Uint16Array(w * h * d)
  for (const [key, matter] of cells) { const [x, y, z] = placeOf(key); grid[((y - lo[1]) * d + z - lo[2]) * w + x - lo[0]] = matter }

  const middle: V3 = [0, 0, 0]
  const all: V3[] = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    if (!grid[(y * d + z) * w + x]) continue
    all.push([x + 0.5, y + 0.5, z + 0.5])
    middle[0] += x + 0.5; middle[1] += y + 0.5; middle[2] += z + 0.5
  }
  for (let a = 0; a < 3; a++) middle[a] /= all.length
  const own = all.map(c => [(c[0] - middle[0]) * cell, (c[1] - middle[1]) * cell, (c[2] - middle[2]) * cell] as V3)

  // The outermost cell of each small block stands for it.
  const outer = new Map<string, { p: V3; far: number }>()
  const spread: V3 = [0, 0, 0]
  let reach = 0
  // (What is smaller than two blocks has smaller ones: of a cup every cell counts.)
  const long = Math.max(w, h, d) * cell, gap = long < POINT_GAP * 2 ? Math.max(cell, long / 3) : POINT_GAP
  for (const p of own) {
    const far = Math.hypot(...p), block = p.map(v => Math.round(v / gap)).join()
    if (far > (outer.get(block)?.far ?? -1)) outer.set(block, { p, far })
    reach = Math.max(reach, far)
    for (let a = 0; a < 3; a++) spread[a] += p[a] ** 2
  }
  const inverseInertia = [0, 1, 2].map(a => {
    const sum = spread[(a + 1) % 3] + spread[(a + 2) % 3]
    return 1 / (mass * (sum / own.length + cell * cell))
  }) as V3

  // What other parts meet: a tabletop and not the air under it, a canopy and its pole, a board's two legs and where they join.
  const splitAt = patio && kind === 'table' ? patio.table.height - 1 : patio && kind === 'parasol' ? (patio.table.height + patio.pole.height) / 2
    : kind === 'board' ? h * cell * 0.6 : -Infinity
  const extents = new Map<number, [V3, V3]>()
  for (const p of own) {
    const upper = p[1] + (middle[1] + lo[1] - com[1]) * cell > splitAt, side = upper ? 0 : kind === 'board' && p[2] < 0 ? 1 : 2
    let e = extents.get(side)
    if (!e) extents.set(side, e = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]])
    for (let a = 0; a < 3; a++) { e[0][a] = Math.min(e[0][a], p[a] - cell / 2); e[1][a] = Math.max(e[1][a], p[a] + cell / 2) }
  }
  const boxes = [...extents.keys()].sort().map((side): Box => {
    const [min, max] = extents.get(side)!
    return { at: min.map((v, a) => (v + max[a]) / 2) as V3, half: min.map((v, a) => (max[a] - v) / 2) as V3 }
  })
  return {
    kind, mass, ...(seat === undefined ? {} : { seat }), cell, boxes, reach, inverseInertia,
    born: { id: 0, cells: all.length, size, com: middle, low: [0, 0, 0], faces: facesOf(grid, size) },
    at: [0, 1, 2].map(a => (lo[a] + middle[a] - com[a]) * cell) as V3,
    points: [...outer.values()].map(o => o.p),
  }
}

/** From a cell's key to those of its six neighbours. */
const STEPS = [-1, 1, -(1 << 10), 1 << 10, -(1 << 20), 1 << 20]

/**
 * The cells whose outside these faces are, each `x | y << 10 | z << 20` with its matter. A side that shows no face has a
 * solid cell behind it, so those that show none at all (the tabletop under the pole) are found from their neighbours.
 */
function solidCells(faces: Uint32Array): Map<number, number> {
  const cells = new Map<number, number>(), shown = new Map<number, number>()
  for (let i = 0; i < faces.length; i += 2) {
    const f = faces[i + 1], axis = (f >> 8) & 3, along = axis === 0 ? 1 << 20 : 1
    for (let n = 0; n < (f & 255); n++) {
      const key = faces[i] + n * along
      cells.set(key, f >>> 16)
      shown.set(key, (shown.get(key) ?? 0) | 1 << (axis * 2 + ((f >> 10) & 1)))
    }
  }
  // (A map visits what is added to it while it is gone through.)
  for (const [key, matter] of cells) for (let side = 0; side < 6; side++) {
    if (!((shown.get(key) ?? 0) & 1 << side) && !cells.has(key + STEPS[side])) cells.set(key + STEPS[side], matter)
  }
  return cells
}

interface Loose {
  readonly part: PropPart
  readonly piece: Piece
  readonly set: Broken
  readonly pos: V3
  readonly rot: Quat
  readonly vel: V3
  readonly spin: V3
  /** The ground under its middle. */
  floor: number
  /** The car it lies on, 0 for none, and when (`awake`) it last touched it: it settles with small hops. */
  on: number
  onAt: number
  asleep: boolean
  still: number
  /** Seconds since a car that drives last touched it that it has been on the move. */
  awake: number
  /** What `lies` was told of it. */
  readonly key: { readonly pos: V3 }
  told: boolean
}
interface Standing {
  readonly key: string; readonly parts: readonly PropPart[]; readonly at: V3; readonly yaw: number; readonly broke: () => void
  /** Of a café table: how much higher than it each seat's chair stands. */
  readonly rise?: readonly number[]
  /** Built into the ground: it stands fast and loses only the cells a car goes through, and those they held up. It has no `parts`. */
  readonly rooted?: Rooted
}
interface Rooted { readonly asset: PropAsset; /** What is left of it, to be drawn in its place. */ readonly left: (born: Born) => void }
const riseOf = (s: Standing, part: PropPart) => part.seat === undefined ? 0 : s.rise?.[part.seat] ?? 0
interface Broken { readonly key: string; readonly x: number; readonly z: number }
interface Car {
  readonly id: number; readonly mass: number; readonly boxes: readonly Box[]; readonly reach: number; readonly long: 0 | 2
  readonly from: V3; readonly to: V3; readonly pos: V3
  readonly fromRot: Quat; readonly toRot: Quat; readonly rot: Quat
  readonly vel: V3; readonly spin: V3
  readonly speed: number
  readonly lost: V3
}
interface Touch { depth: number; readonly n: V3 }

/** A car's body and, over its middle, its cabin. Its underside is open: what lies flat on the road goes under it. */
function carBoxes(size: readonly number[], com: readonly number[], long: 0 | 2): Box[] {
  const box = (y0: number, y1: number, length: number, width: number, lift: number): Box => {
    const half: V3 = [0, (y1 - y0) / 2, 0]
    half[long] = size[long] * length / 2
    half[2 - long] = size[2 - long] * width / 2
    return { at: [size[0] / 2 - com[0], (y0 + y1) / 2 - com[1], size[2] / 2 - com[2]], half, lift }
  }
  const h = size[1], floor = Math.min(2, h * 0.15)
  return h > TALL ? [box(floor, h, 1, 0.96, FLAT_LIFT)] : [box(floor, h * 0.6, 1, 0.96, NOSE_LIFT), box(h * 0.6, h, 0.55, 0.84, SCREEN_LIFT)]
}

export function createPropBreakage(o: PropBreakageOptions) {
  const standing = new Map<string, Standing>()
  const broken = new Map<string, Broken>()
  /** What cars have left of each rooted thing (its cells, as in `solidCells`), kept as long as `broken`. */
  const hurt = new Map<string, { readonly x: number; readonly z: number; readonly cells: Map<number, number>; at: number }>()
  const loose: Loose[] = []
  const before = new Map<number, { pos: V3; rot: Quat; seen: number; /** Speed it lost and has not been told of yet. */ lost: V3; /** Where it was in the last moments, newest last. */ way: { pos: V3; rot: Quat; dt: number }[] }>()
  const most = o.most ?? 60
  let frame = 0, clock = 0
  const r: V3 = [0, 0, 0], p: V3 = [0, 0, 0], q: V3 = [0, 0, 0], v: V3 = [0, 0, 0], u: V3 = [0, 0, 0], arm: V3 = [0, 0, 0]
  const touch: Touch = { depth: 0, n: [0, 0, 0] }

  const tellLies = (b: Loose) => {
    if (b.told || SPEC[b.part.kind].open) return
    const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity], pad = b.part.cell / 2
    for (const point of b.part.points) {
      rotate(b.rot, point[0], point[1], point[2], r)
      for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], b.pos[a] + r[a] - pad); max[a] = Math.max(max[a], b.pos[a] + r[a] + pad) }
    }
    b.key.pos[0] = (min[0] + max[0]) / 2; b.key.pos[1] = min[1]; b.key.pos[2] = (min[2] + max[2]) / 2
    b.told = true
    o.lies(b.key, { halfWidth: (max[0] - min[0]) / 2, halfDepth: (max[2] - min[2]) / 2, height: max[1] - min[1] })
  }
  const rouse = (b: Loose) => {
    b.still = 0
    if (!b.asleep) return
    b.asleep = false
    if (b.told) { b.told = false; o.lies(b.key, null) }
    shaken(b)
  }
  /** What stands on a part that moves falls: the parasol in its table, the cups. */
  const shaken = (b: Loose) => {
    for (const other of loose) {
      if (other.asleep && other.pos[1] > b.pos[1] && Math.hypot(other.pos[0] - b.pos[0], other.pos[1] - b.pos[1], other.pos[2] - b.pos[2]) < other.part.reach + b.part.reach) rouse(other)
    }
  }
  const drop = (at: number) => {
    const [b] = loose.splice(at, 1)
    if (b.told) o.lies(b.key, null)
    b.piece.destroy()
  }

  /** Takes out of a rooted thing the cells that a car is in, and what then hangs, and says whether any went. A blow costs the car their share of its mass. */
  const carve = (s: Standing, { asset }: Rooted, cars: readonly Car[], clock: number): boolean => {
    const { born, cell } = asset, whole = born.cells
    let own = hurt.get(s.key)
    const cells = own?.cells ?? solidCells(born.faces), turn: Quat = [0, Math.sin(s.yaw / 2), 0, Math.cos(s.yaw / 2)]
    let cut = false
    for (const car of cars) {
      if (!nears(s, car, 0)) continue
      const before = cells.size
      for (const key of cells.keys()) {
        if ((key >> 10 & 1023) === 0) continue // (Its foot is in the ground.)
        rotate(turn, ((key & 1023) + 0.5 - born.com[0]) * cell, ((key >> 10 & 1023) + 0.5 - born.com[1]) * cell, ((key >>> 20) + 0.5 - born.com[2]) * cell, r)
        unrotate(car.rot, s.at[0] + r[0] - car.pos[0], s.at[1] + r[1] - car.pos[1], s.at[2] + r[2] - car.pos[2], q)
        if (car.boxes.some(({ at, half }) => Math.abs(q[0] - at[0]) < half[0] && Math.abs(q[1] - at[1]) < half[1] && Math.abs(q[2] - at[2]) < half[2])) cells.delete(key)
      }
      if (cells.size === before) continue
      const held = new Map<number, number>()
      for (const [key, matter] of cells) if ((key >> 10 & 1023) === 0) held.set(key, matter)
      // (A map visits what is added to it while it is gone through.)
      for (const key of held.keys()) for (const step of STEPS) { const matter = cells.get(key + step); if (matter !== undefined && !held.has(key + step)) held.set(key + step, matter) }
      cells.clear()
      for (const [key, matter] of held) cells.set(key, matter)
      const share = SPEC.brick.mass * (before - cells.size) / whole / car.mass
      for (const a of [0, 2]) car.lost[a] -= car.vel[a] * share
      // One blow is told of once, not in every frame of it.
      if (!own || clock - own.at > 0.5) o.broke?.([s.at[0], s.at[1] + 4, s.at[2]], car.speed, 'brick')
      if (!own) hurt.set(s.key, own = { x: s.at[0], z: s.at[2], cells, at: clock })
      own.at = clock
      cut = true
    }
    return cut
  }

  const breakSet = (s: Standing, speed: number) => {
    standing.delete(s.key)
    s.broke()
    const set: Broken = { key: s.key, x: s.at[0], z: s.at[2] }
    broken.set(s.key, set)
    const turn: Quat = [0, Math.sin(s.yaw / 2), 0, Math.cos(s.yaw / 2)]
    for (const part of s.parts) {
      rotate(turn, part.at[0], part.at[1], part.at[2], r)
      const piece = o.pieces.add(part.born, true), pos: V3 = [s.at[0] + r[0], s.at[1] + riseOf(s, part) + r[1], s.at[2] + r[2]]
      piece.cell = part.cell
      piece.pos = [...pos]
      piece.rot = [...turn]
      const b: Loose = { part, piece, set, pos, rot: [...turn], vel: [0, 0, 0], spin: [0, 0, 0], floor: s.at[1], on: 0, onAt: 0, asleep: true, still: 0, awake: 0, key: { pos: [0, 0, 0] }, told: false }
      loose.push(b)
      tellLies(b)
    }
    while (loose.length > most) drop(0)
    o.broke?.([s.at[0], s.at[1] + s.parts.reduce((n, p) => n + p.at[1], 0) / s.parts.length, s.at[2]], speed, s.parts[0].kind)
  }

  /**
   * How a car moves, or null for one that was just made or was put somewhere. How fast it goes is the solver's word.
   * How far it was drawn on since the last frame is not that: the solver's steps and the frames do not agree (a car at a
   * steady 58 km/h goes a frame's way at anything from 14 to 151), and a crash can set it back a metre in one, which
   * threw tables behind it. Its places say only what the solver does not tell: the side it slides to, its climb and its
   * turning, over the last tenth of a second.
   */
  const carNow = (at: PropCar, dt: number): Car | null => {
    const was = before.get(at.id), pos: V3 = [at.pos[0], at.pos[1], at.pos[2]], rot: Quat = [at.rot[0], at.rot[1], at.rot[2], at.rot[3]]
    const lost: V3 = was?.lost ?? [0, 0, 0], here = { pos, rot, dt }
    const anew = () => { before.set(at.id, { pos, rot, seen: frame, lost, way: [here] }); return null }
    if (!was || was.seen !== frame - 1) return anew()
    if (dt <= 0) { Object.assign(was, { pos, rot, seen: frame }); Object.assign(was.way[was.way.length - 1], { pos, rot }); return null }
    const step: V3 = [pos[0] - was.pos[0], pos[1] - was.pos[1], pos[2] - was.pos[2]], far = Math.hypot(...step)
    if (!(far / dt < PLACED)) return anew()
    const [fx, , fz] = at.front, { way } = was, vel: V3 = [fx * at.along, 0, fz * at.along], spin: V3 = [0, 0, 0]
    before.set(at.id, { pos, rot, seen: frame, lost, way })
    // Set back: against the way the solver has it going, further than it could have gone.
    if (far > SET_BACK && (step[0] * fx + step[2] * fz) * at.along < 0) way.length = 0
    else {
      let i = way.length - 1, t = dt
      while (i > 0 && t < AWHILE) t += way[i--].dt
      const from = way[i], side = (pos[2] - from.pos[2]) * fx - (pos[0] - from.pos[0]) * fz
      const slides = Math.sign(side) * Math.sqrt(Math.max(0, at.ground ** 2 - at.along ** 2))
      vel[0] -= fz * slides; vel[2] += fx * slides
      vel[1] = (pos[1] - from.pos[1]) / t
      const a = rot, b = from.rot, k = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -2 / t : 2 / t
      spin[0] = k * (-a[3] * b[0] + a[0] * b[3] - a[1] * b[2] + a[2] * b[1])
      spin[1] = k * (-a[3] * b[1] + a[1] * b[3] - a[2] * b[0] + a[0] * b[2])
      spin[2] = k * (-a[3] * b[2] + a[2] * b[3] - a[0] * b[1] + a[1] * b[0])
    }
    way.push(here)
    if (way.length > MOST_KEPT) way.shift()
    const speed = Math.hypot(...vel)
    const long = at.size[0] >= at.size[2] ? 0 : 2
    return {
      id: at.id, mass: at.mass, boxes: carBoxes(at.size, at.com, long), reach: Math.hypot(at.size[0], at.size[1], at.size[2]) * 0.6, long,
      from: was.pos, to: pos, pos: [...was.pos], fromRot: was.rot, toRot: rot, rot: [...was.rot], vel, spin, speed, lost,
    }
  }
  const carTo = (car: Car, t: number) => {
    const same = car.fromRot[0] * car.toRot[0] + car.fromRot[1] * car.toRot[1] + car.fromRot[2] * car.toRot[2] + car.fromRot[3] * car.toRot[3] < 0 ? -1 : 1
    let len = 0
    for (let a = 0; a < 4; a++) { car.rot[a] = car.fromRot[a] * (1 - t) + car.toRot[a] * same * t; len += car.rot[a] ** 2 }
    len = Math.sqrt(len) || 1
    for (let a = 0; a < 4; a++) car.rot[a] /= len
    for (let a = 0; a < 3; a++) car.pos[a] = car.from[a] + (car.to[a] - car.from[a]) * t
  }

  /**
   * Whether a point (`at`, from the other's middle) is in one of its boxes, and the way out into `touch`. The way out is
   * the face it came in by, which at speed is not always the nearest: `vx, vy, vz` is how the point moves past the other.
   */
  const inBox = (boxes: readonly Box[], rot: Quat, x: number, y: number, z: number, pad: number, vx: number, vy: number, vz: number, car: Car | null): boolean => {
    unrotate(rot, x, y, z, q)
    unrotate(rot, vx, vy, vz, u)
    for (const { at, half, lift = 0 } of boxes) {
      const dx = q[0] - at[0], dy = q[1] - at[1], dz = q[2] - at[2]
      if (Math.abs(dx) >= half[0] + pad || Math.abs(dy) >= half[1] + pad || Math.abs(dz) >= half[2] + pad) continue
      let soonest = Infinity, axis = -1, sign = 1, depth = 0, near = Infinity
      for (let a = 0; a < 3; a++) for (const s of [-1, 1]) {
        if (car && a === 1 && s < 0) continue // Never pressed into the road under a car.
        const deep = half[a] + pad - s * (a === 0 ? dx : a === 1 ? dy : dz), going = -u[a] * s
        const since = going > 1 ? deep / going : Infinity
        if (since < soonest || (soonest === Infinity && deep < near)) { soonest = since; near = deep; axis = a; sign = s; depth = deep }
      }
      const n: V3 = [0, 0, 0]
      n[axis] = sign
      if (car && axis === car.long) { const l = Math.hypot(1, lift); n[axis] = sign / l; n[1] = lift / l }
      rotate(rot, n[0], n[1], n[2], touch.n)
      touch.depth = depth
      return true
    }
    return false
  }

  /** For a point (from the car's middle) of something heavy that is in a car: the way out into `touch`, level, by the side its middle is on. */
  const shoved = (car: Car, b: Loose, x: number, y: number, z: number) => {
    const { at, half } = car.boxes[0]
    unrotate(car.rot, b.pos[0] - car.pos[0], b.pos[1] - car.pos[1], b.pos[2] - car.pos[2], u)
    unrotate(car.rot, x, y, z, q)
    const dx = u[0] - at[0], dz = u[2] - at[2], a = Math.abs(dx) - half[0] > Math.abs(dz) - half[2] ? 0 : 2, sign = (a ? dz : dx) < 0 ? -1 : 1
    rotate(car.rot, a ? 0 : sign, 0, a ? sign : 0, touch.n)
    const level = Math.hypot(touch.n[0], touch.n[2]) || 1
    touch.n[0] /= level; touch.n[1] = 0; touch.n[2] /= level
    touch.depth = Math.max(0, half[a] + b.part.cell / 2 - sign * (q[a] - at[a]))
  }

  const speedAt = (vel: V3, spin: V3, rx: number, ry: number, rz: number, out: V3) => {
    out[0] = vel[0] + spin[1] * rz - spin[2] * ry
    out[1] = vel[1] + spin[2] * rx - spin[0] * rz
    out[2] = vel[2] + spin[0] * ry - spin[1] * rx
  }
  /** 1 over the mass a push along `n` at `r` meets. */
  const yielding = (b: Loose, rx: number, ry: number, rz: number, n: V3): number => {
    unrotate(b.rot, ry * n[2] - rz * n[1], rz * n[0] - rx * n[2], rx * n[1] - ry * n[0], arm)
    const i = b.part.inverseInertia
    return 1 / b.part.mass + arm[0] ** 2 * i[0] + arm[1] ** 2 * i[1] + arm[2] ** 2 * i[2]
  }
  const push = (b: Loose, rx: number, ry: number, rz: number, n: V3, j: number) => {
    const i = b.part.inverseInertia, k = j / b.part.mass
    unrotate(b.rot, ry * n[2] - rz * n[1], rz * n[0] - rx * n[2], rx * n[1] - ry * n[0], arm)
    rotate(b.rot, arm[0] * i[0] * j, arm[1] * i[1] * j, arm[2] * i[2] * j, arm)
    for (let a = 0; a < 3; a++) { b.vel[a] += n[a] * k; b.spin[a] += arm[a] }
  }
  const floors: (number | null)[] = []
  const slideWay: V3 = [0, 0, 0], other: V3 = [0, 0, 0]
  /** One touch of `b` at `r` with something that goes `other` there: stops it going in, and rubs. Returns the push. */
  const meet = (b: Loose, rx: number, ry: number, rz: number, n: V3, rub: number, bounce: number, into: Loose | null, sx: number, sy: number, sz: number): number => {
    speedAt(b.vel, b.spin, rx, ry, rz, v)
    for (let a = 0; a < 3; a++) v[a] -= other[a]
    const closing = -(v[0] * n[0] + v[1] * n[1] + v[2] * n[2])
    if (closing <= 0) return 0
    const j = closing * (closing > 12 ? 1 + bounce : 1) / (yielding(b, rx, ry, rz, n) + (into ? yielding(into, sx, sy, sz, n) : 0))
    push(b, rx, ry, rz, n, j)
    if (into) push(into, sx, sy, sz, n, -j)
    for (let a = 0; a < 3; a++) slideWay[a] = -(v[a] + n[a] * closing)
    const slides = Math.hypot(...slideWay)
    if (slides > 1e-3) {
      for (let a = 0; a < 3; a++) slideWay[a] /= slides
      const f = Math.min(rub * j, slides / (yielding(b, rx, ry, rz, slideWay) + (into ? yielding(into, sx, sy, sz, slideWay) : 0)))
      push(b, rx, ry, rz, slideWay, f)
      if (into) push(into, sx, sy, sz, slideWay, -f)
    }
    return j
  }

  const stepLoose = (b: Loose, cars: readonly Car[], h: number) => {
    const pad = b.part.cell / 2
    if (b.asleep) {
      // Only a car that comes at it, or another part (below), moves what has come to rest.
      for (const car of cars) {
        if (car.speed < SLOWEST) continue
        if (Math.hypot(car.pos[0] - b.pos[0], car.pos[1] - b.pos[1], car.pos[2] - b.pos[2]) > car.reach + b.part.reach) continue
        for (const point of b.part.points) {
          rotate(b.rot, point[0], point[1], point[2], r)
          if (inBox(car.boxes, car.rot, b.pos[0] + r[0] - car.pos[0], b.pos[1] + r[1] - car.pos[1], b.pos[2] + r[2] - car.pos[2], pad, -car.vel[0], -car.vel[1], -car.vel[2], car)) { rouse(b); b.awake = b.onAt = 0; break }
        }
      }
      if (b.asleep) return
    }
    b.awake += h
    b.vel[1] -= GRAVITY * h
    const spec = SPEC[b.part.kind], air = Math.exp(-(spec.drag ?? 0.1) * h), turns = Math.exp(-0.9 * h)
    for (let a = 0; a < 3; a++) { b.vel[a] *= air; b.spin[a] *= turns }

    b.floor = o.ground(b.pos[0], b.pos[2]) ?? b.floor
    if (b.awake - b.onAt > 0.3) b.on = 0
    let sunk = 0, deepest = 0, leaning = 0, held = false, room = 0, against: Loose | null = null as Loose | null
    const out: V3 = [0, 0, 0], apart: V3 = [0, 0, 0], { points, reach } = b.part
    // (It is moved only after the last round: what lies round it, and the ground under each point, hold for all three.)
    const close = cars.filter(car => Math.hypot(car.pos[0] - b.pos[0], car.pos[1] - b.pos[1], car.pos[2] - b.pos[2]) < car.reach * 1.8 + reach)
    const around = loose.filter(near => near !== b && Math.hypot(near.pos[0] - b.pos[0], near.pos[1] - b.pos[1], near.pos[2] - b.pos[2]) < near.part.reach + reach + 1
      // (The canopy is a cone, and its box is not: a cup would lie on air.)
      && !((b.part.kind === 'cup' && near.part.kind === 'parasol') || (near.part.kind === 'cup' && b.part.kind === 'parasol')))
    for (let round = 0; round < 3; round++) for (let i = 0; i < points.length; i++) {
      rotate(b.rot, points[i][0], points[i][1], points[i][2], r)
      const rx = r[0], ry = r[1], rz = r[2]
      p[0] = b.pos[0] + rx; p[1] = b.pos[1] + ry; p[2] = b.pos[2] + rz
      // The ground is asked for only where a point may be near it.
      if (!round) floors[i] = p[1] < b.floor + 5 ? o.ground(p[0], p[2]) : null
      const floor = floors[i]
      if (floor !== null && p[1] - pad < floor) {
        // (A wall's foot, not a kerb: what stands that much higher is no floor to be lifted onto.)
        if (floor - p[1] < 6) {
          other[0] = other[1] = other[2] = 0
          meet(b, rx, ry, rz, UP, spec.heavy ? 1.2 : 0.65, spec.heavy ? 0 : 0.25, null, 0, 0, 0)
          sunk = Math.max(sunk, floor - p[1] + pad)
          held = true
        }
      }
      for (const car of close) {
        const cx = p[0] - car.pos[0], cy = p[1] - car.pos[1], cz = p[2] - car.pos[2]
        if (Math.abs(cx) + Math.abs(cy) + Math.abs(cz) > car.reach * 1.8) continue
        speedAt(car.vel, car.spin, cx, cy, cz, other)
        speedAt(b.vel, b.spin, rx, ry, rz, v)
        // (Out of one that stands it goes the nearest way: what lies on it is not to be passed through it.)
        const goes = car.speed < SLOWEST ? 0 : 1
        if (!inBox(car.boxes, car.rot, cx, cy, cz, pad, (v[0] - other[0]) * goes, (v[1] - other[1]) * goes, (v[2] - other[2]) * goes, car)) continue
        if (spec.heavy) shoved(car, b, cx, cy, cz)
        const n: V3 = [...touch.n]
        const j = meet(b, rx, ry, rz, n, 0.3, spec.heavy ? 0 : 0.2, null, 0, 0, 0)
        for (let a = 0; a < 3; a++) car.lost[a] -= n[a] * j / car.mass
        if (touch.depth > deepest) { deepest = touch.depth; room = car.speed < SLOWEST ? 0 : Math.hypot(...other) * h * 1.5; for (let a = 0; a < 3; a++) out[a] = n[a] }
        if (car.speed >= SLOWEST) b.still = b.awake = b.onAt = 0
        else { held = true; b.on = car.id; b.onAt = b.awake }
      }
      if (round) continue
      for (const near of around) {
        const cx = p[0] - near.pos[0], cy = p[1] - near.pos[1], cz = p[2] - near.pos[2]
        if (cx * cx + cy * cy + cz * cz > (near.part.reach + 1) ** 2) continue
        speedAt(near.vel, near.spin, cx, cy, cz, other)
        speedAt(b.vel, b.spin, rx, ry, rz, v)
        // (The nearest way out, whichever way it moves: a car that pushes both along packs them into one another otherwise.)
        if (!inBox(near.part.boxes, near.rot, cx, cy, cz, pad, 0, 0, 0, null)) continue
        const n: V3 = [...touch.n]
        const closing = -((v[0] - other[0]) * n[0] + (v[1] - other[1]) * n[1] + (v[2] - other[2]) * n[2])
        if (near.asleep && closing * b.part.mass > 6 * near.part.mass) rouse(near)
        meet(b, rx, ry, rz, n, 0.35, 0.1, near.asleep ? null : near, cx, cy, cz)
        if (touch.depth > leaning) { leaning = touch.depth; against = near; for (let a = 0; a < 3; a++) apart[a] = n[a] }
        held = true
      }
    }

    // A cup caught between a bumper and the kerb would else leave like a bullet.
    b.vel[1] = Math.min(b.vel[1], spec.rise ?? MOST_RISE)
    const whirl = Math.hypot(...b.spin), most = spec.spin ?? MOST_SPIN
    if (whirl > most) for (let a = 0; a < 3; a++) b.spin[a] *= most / whirl
    // A wall holds it back: the way it goes, as far on as it reaches at its middle.
    const flat = Math.hypot(b.vel[0], b.vel[2])
    if (flat > 1) {
      const ahead = Math.min(b.part.reach, 3) + flat * h, wx = b.pos[0] + b.vel[0] / flat * ahead, wz = b.pos[2] + b.vel[2] / flat * ahead
      if (o.wall(Math.floor(wx), Math.floor(b.pos[1] + 0.5), Math.floor(wz))) { b.vel[0] *= -0.2; b.vel[2] *= -0.2; out[0] = out[2] = 0 }
    }
    // Out of what it is in, once for its deepest touch and no faster than what pushes it goes: lifted by every touch, or
    // all at once, it gains height from nothing, and what lay on a stopped car was juggled there for seconds.
    const clears = room ? Math.min(deepest * 0.6, room + EASE * h) : Math.min(Math.max(0, deepest - SLOP) * 0.2, EASE * h), leans = Math.min(Math.max(0, leaning - SLOP) * 0.2, EASE * h)
    // Two that are through one another are pointed to and fro by their touches. They go straight apart over the ground.
    if (against && leaning > TANGLED) {
      const dx = b.pos[0] - against.pos[0], dz = b.pos[2] - against.pos[2], far = Math.hypot(dx, dz), first = loose.indexOf(b) < loose.indexOf(against) ? 1 : -1
      apart[0] = far > 0.1 ? dx / far : first; apart[1] = 0; apart[2] = far > 0.1 ? dz / far : 0
    }
    let slips = 0
    for (let a = 0; a < 3; a++) {
      const by = b.vel[a] * h + out[a] * clears + apart[a] * leans
      // Squeezed between a car and a shop front, it is not let into the front: it slips out along it.
      if (a !== 1 && Math.abs(by) > 1e-4) {
        for (let i = 0; i < 3; i++) p[i] = b.pos[i] + (i === a ? by + Math.sign(by) : 0)
        if (o.wall(Math.floor(p[0]), Math.floor(b.pos[1] + 0.5), Math.floor(p[2]))) { if (against && leaning > TANGLED) slips = a === 0 ? 2 : 1; continue }
      }
      b.pos[a] += by
    }
    if (slips) {
      const a = slips === 1 ? 0 : 2, by = (Math.sign(apart[a]) || (loose.indexOf(b) % 2 ? 1 : -1)) * leans
      for (let i = 0; i < 3; i++) p[i] = b.pos[i] + (i === a ? by + Math.sign(by) : 0)
      if (!o.wall(Math.floor(p[0]), Math.floor(b.pos[1] + 0.5), Math.floor(p[2]))) b.pos[a] += by
    }
    b.pos[1] += Math.min(sunk * 0.6, EASE * 4 * h)
    const [x, y, z, w] = b.rot, [sx, sy, sz] = b.spin, k = h / 2
    b.rot[0] = x + k * (sx * w + sy * z - sz * y)
    b.rot[1] = y + k * (sy * w + sz * x - sx * z)
    b.rot[2] = z + k * (sz * w + sx * y - sy * x)
    b.rot[3] = w - k * (sx * x + sy * y + sz * z)
    const len = Math.hypot(...b.rot)
    for (let a = 0; a < 4; a++) b.rot[a] /= len

    if (held && Math.hypot(...b.vel) < 20 && Math.hypot(...b.spin) < 4) { const settles = Math.exp(-5 * h); for (let a = 0; a < 3; a++) { b.vel[a] *= settles; b.spin[a] *= settles } }
    const calm = held && leaning < TANGLED && Math.hypot(...b.vel) < 3 && Math.hypot(...b.spin) < (spec.small ? 4 : 0.8)
    b.still = calm ? b.still + h : 0
    if (Math.hypot(...b.vel) > 6 || Math.hypot(...b.spin) > 2) shaken(b)
    if (b.still > 0.35 || (held && b.awake > 5 && Math.hypot(...b.vel) < 12)) {
      b.asleep = true
      b.vel.fill(0)
      b.spin.fill(0)
      tellLies(b)
    }
  }

  /** How fast a car goes that touches a standing set now, 0 if none does. */
  const strikes = (s: Standing, cars: readonly Car[]): number => {
    const turn: Quat = [0, Math.sin(s.yaw / 2), 0, Math.cos(s.yaw / 2)]
    for (const car of cars) {
      if (!nears(s, car, 0)) continue
      for (const part of s.parts) for (const point of part.points) {
        rotate(turn, part.at[0] + point[0], part.at[1] + point[1], part.at[2] + point[2], r)
        if (inBox(car.boxes, car.rot, s.at[0] + r[0] - car.pos[0], s.at[1] + riseOf(s, part) + r[1] - car.pos[1], s.at[2] + r[2] - car.pos[2], part.cell / 2, -car.vel[0], -car.vel[1], -car.vel[2], car)) return car.speed
      }
    }
    return 0
  }
  const nears = (s: Standing, car: Car, way: number) => car.speed >= SLOWEST && Math.hypot(car.pos[0] - s.at[0], car.pos[2] - s.at[2]) < car.reach + 12 + way

  return {
    /** Whether the set at this place was broken and is still remembered so: it is not put out again. */
    isBroken: (key: string) => broken.has(key),
    /** A whole set stands here, until `clear` or a car. `broke` takes away what is drawn and solid of it. */
    stand(set: Standing) {
      standing.set(set.key, set)
      const own = set.rooted && hurt.get(set.key)
      if (own) set.rooted!.left(bornOf(set.rooted!.asset.born, own.cells))
    },
    clear(key: string) { standing.delete(key) },
    /** Moves everything on by `dt`, for someone who looks from (x, z). */
    step(dt: number, x: number, z: number) {
      frame++
      for (const [key, set] of broken) {
        if (Math.hypot(set.x - x, set.z - z) <= FORGET) continue
        broken.delete(key)
        for (let i = loose.length - 1; i >= 0; i--) if (loose[i].set === set) drop(i)
      }
      for (const [key, own] of hurt) if (Math.hypot(own.x - x, own.z - z) > FORGET) hurt.delete(key)
      clock += dt
      const cars: Car[] = []
      if (standing.size || loose.length) for (const at of o.cars()) {
        const car = carNow(at, dt)
        if (car && (car.speed >= SLOWEST || loose.length)) cars.push(car)
      }
      for (const [id, was] of before) if (was.seen !== frame) before.delete(id)
      // What lies on a car lies there until it drives off.
      for (const b of loose) if (b.asleep && b.on && !cars.some(car => car.id === b.on && car.speed < 1)) rouse(b)
      if (dt <= 0 || (!cars.length && loose.every(b => b.asleep))) return
      const inReach = cars.length ? [...standing.values()].filter(s => cars.some(car => nears(s, car, car.speed * dt))) : []
      if (!inReach.length && !loose.length) return
      const steps = Math.min(MOST_STEPS, Math.max(1, Math.ceil(dt / STEP))), h = dt / steps, cut = new Set<Standing>()
      for (let i = 1; i <= steps; i++) {
        for (const car of cars) carTo(car, i / steps)
        for (const set of inReach) {
          if (set.rooted) { if ((i % 2 === 0 || i === steps) && carve(set, set.rooted, cars, clock)) cut.add(set); continue }
          const speed = standing.has(set.key) ? strikes(set, cars) : 0
          if (speed) breakSet(set, speed)
        }
        for (const b of loose) stepLoose(b, cars, h)
      }
      // What is left of it is built once, after all the blows of the frame: only the last of them is seen.
      for (const { key, rooted } of cut) rooted!.left(bornOf(rooted!.asset.born, hurt.get(key)!.cells))
      for (let i = loose.length - 1; i >= 0; i--) {
        const b = loose[i]
        for (let a = 0; a < 3; a++) b.piece.pos[a] = b.pos[a]
        for (let a = 0; a < 4; a++) b.piece.rot[a] = b.rot[a]
        const floor = o.ground(b.pos[0], b.pos[2])
        if (!b.pos.every(Number.isFinite) || (floor !== null && b.pos[1] < floor - 40)) drop(i)
      }
      for (const car of cars) {
        const lost = Math.hypot(car.lost[0], car.lost[2])
        if (car.speed < SLOWEST) { car.lost.fill(0); continue } // (A chair does not shift a parked car.)
        if (lost < 0.3) continue
        // What is heavy costs more than may be told at once: the rest follows, but never so much that the car goes back.
        const against = -(car.lost[0] * car.vel[0] + car.lost[2] * car.vel[2]) / car.speed, owed = against > car.speed ? car.speed / against : 1
        const k = Math.min(owed, MOST_LOST / lost)
        o.struck?.(car.id, [car.lost[0] * k, 0, car.lost[2] * k])
        for (let a = 0; a < 3; a++) car.lost[a] *= owed - k
      }
    },
    /** Every loose part, for checks. */
    loose: () => loose.map(b => ({ kind: b.part.kind, part: b.part, at: [...b.pos] as V3, rot: [...b.rot] as Quat, speed: Math.hypot(...b.vel), asleep: b.asleep })),
    reset() {
      while (loose.length) drop(loose.length - 1)
      standing.clear()
      broken.clear()
      hurt.clear()
      before.clear()
    },
  }
}
export type PropBreakage = ReturnType<typeof createPropBreakage>

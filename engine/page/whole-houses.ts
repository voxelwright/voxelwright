// The buildings that are made whole from rules (#2580, core/src/houses): the core has them from the city's rules, and no
// list of the page's names them. What the page puts on the survey's walls has no wall there and is left out.
import type { LampStand } from './landmark-lamps.ts'
import type { RawShop } from './places-data.ts'

export interface HouseCore {
  whole_house(i: number, which: number): number
  whole_house_front?(i: number, k: number, which: number): number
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

/** How far past its lot a building's old walls stood, and its signs hung, cells. */
export const HOUSE_LOT_MARGIN = 15

/**
 * Whether a place (cells) is on one's lot, or on a wall of the building the survey had there: of those that bring their own
 * shops, or with `letOut` of those that bring none, whose street floor is let to the shops the city's directory has there.
 */
export function onHouseLot(core: HouseCore, letOut = false): (x: number, z: number) => boolean {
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

/** A shop front of a building that is let out: its middle in the line of the glass, which way it looks, and its width, metres. */
export interface LetFront { x: number; z: number; nx: number; nz: number; w: number }

/** Every front there is to let. */
export function letFronts(core: HouseCore): LetFront[] {
  const fronts: LetFront[] = []
  if (!core.whole_house_front) return fronts
  houseStands(core).forEach(({ foot, turn }, i) => {
    if (core.whole_house(i, 7) !== 1) return
    const cos = Math.cos(turn), sin = Math.sin(turn)
    const world = (u: number, w: number): [number, number] => [u * cos - w * sin, u * sin + w * cos]
    for (let k = 0; !Number.isNaN(core.whole_house_front!(i, k, 0)); k++) {
      const [u, w, nu, nw, wide] = [0, 1, 2, 3, 4].map((v) => core.whole_house_front!(i, k, v))
      const [x, z] = world(u, w), [nx, nz] = world(nu, nw)
      fronts.push({ x: foot[0] / 10 + x, z: foot[2] / 10 + z, nx, nz, w: wide })
    }
  })
  return fronts
}

/** How far a shop is moved for a front of its own, metres. */
const TENANT_REACH = 30

/** Of a front's width, what its shop's name board takes: the rest is its posts'. */
const BOARD = 0.88

/**
 * Each shop behind a front of its building: the nearest that looks its way and has no other shop, or where there are more
 * shops than fronts, side by side in the nearest with the fewest. One with no such front keeps the place the directory gives.
 */
export function tenancies(shops: readonly RawShop[], fronts: readonly LetFront[]): Map<RawShop, RawShop> {
  const by = near<LetFront>(TENANT_REACH), held = new Map<LetFront, RawShop[]>(), seated = new Set<RawShop>()
  for (const f of fronts) by.put(f, f.x - TENANT_REACH, f.z - TENANT_REACH, f.x + TENANT_REACH, f.z + TENANT_REACH)
  const asked = shops.flatMap((s) => by.at(s.x, s.z).map((f) => ({ s, f, d: Math.hypot(f.x - s.x, f.z - s.z) }))
    .filter(({ f, d }) => d < TENANT_REACH && f.nx * s.nx + f.nz * s.nz > 0.7))
  asked.sort((a, b) => a.d - b.d)
  for (let most = 1; asked.some(({ s }) => !seated.has(s)); most++) for (const { s, f } of asked) {
    const those = held.get(f) ?? []
    if (seated.has(s) || those.length >= most) continue
    held.set(f, [...those, s])
    seated.add(s)
  }
  const out = new Map<RawShop, RawShop>()
  for (const [f, those] of held) those.forEach((s, i) => {
    const w = f.w / those.length, along = (i + 0.5) * w - f.w / 2
    out.set(s, { ...s, x: f.x - f.nz * along, z: f.z + f.nx * along, nx: f.nx, nz: f.nz, w: Math.min(s.w, w), fw: Math.min(4.4, w * BOARD) })
  })
  return out
}

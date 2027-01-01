// Any floor there may be behind a low sill under a lintel, out of a seed, and a body that goes at it (#2969). Every single shape tried by hand
// left another one to fall off: flats, steps, ramps, gaps, ledges, narrow lanes and cliffs here come in any order, over all of the way a body
// runs on. Heights are cells over the near floor, `f` cells ahead of the start.
import { START, course } from './course.mjs'

export interface FarFloor {
  seed: number; blocks: number[][]; near: number; yaw: number; fps: number; head: boolean; run: boolean; stick: number
  /** When the keys are let go: as the move begins (0), as it ends (1), or between. */
  lets: number
}
/** Numbers from 0 to 1, the same for the same seed. */
const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }

/** Slots in a floor of so many rows: how deep the one is that a cell is in, or 0. One or two each way, or a grating of them. */
function slotsOf(r: () => number, rows: number): (row: number, off: number, aside: number) => number {
  const of = <T>(...all: T[]): T => all[Math.floor(r() * all.length)], whole = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
  const ways = of('along', 'along', 'across', 'both'), deep = of(3, 6, 99, 99), wide = of(1, 1, 2), square = r() < 0.5, from = r() < 0.6 ? 0 : whole(0, rows - 1), to = r() < 0.6 ? rows : whole(from + 1, rows)
  const cuts = (lo: number, hi: number) => { const first = whole(lo, hi), again = wide + whole(1, 6), n = of(1, 1, 2, 20); return (at: number) => { const i = Math.floor(at) - first; return i >= 0 && i < n * again && i % again < wide } }
  const along = cuts(-3, 2), across = cuts(0, Math.min(36, rows - 1))
  return (row, off, aside) => (ways !== 'across' && row >= from && row < to && along(square ? aside : off)) || (ways !== 'along' && across(row)) ? deep : 0
}

/** `long`: how much floor there is at the least before the first end of it. Under 9 cells with the sill in it is one wall to go over, as it was before.
 * `also`: half of them flat but for what is asked for. Slots: 1 and 2 cells wide, along the way they go or square to the sill, and across. Dips: one
 * of 1 to 4 cells with a lip behind it, and mostly nothing behind that. Roofs: a slab or the edge of one over a floor that is level or a street down, mostly where that ends. (Out of numbers of their own: without them a seed stays the floor it was.) */
export function farFloor(seed: number, long = 0, also: '' | 'slots' | 'dips' | 'roofs' = ''): FarFloor {
  const r = random(seed), of = <T>(...all: T[]): T => all[Math.floor(r() * all.length)], whole = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
  const near = whole(58, 78), yaw = r() < 0.3 ? 0 : (r() * 2 - 1) * Math.PI / 3, rise = of(5, 5, 5, 6, 7), pit = of(-16, -25, -35), lintel = rise + of(14, 16, 16, 20)
  // The floor behind it a cell at a time, square to where it goes: how high, and how far to each side.
  const rows: [number, number, number][] = [], all = whole(24, 46)
  let level = of(0, 1, 2, 2, 3, 3, 4)
  while (rows.length < all) {
    const n = rows.length < long ? whole(4, 14) : whole(1, 14), kind = rows.length < long ? of('flat', 'ramp', 'lane') : of('flat', 'flat', 'step', 'step', 'step', 'ramp', 'ramp', 'steep', 'gap', 'ledge', 'lane', 'wall'), from = level
    const slope = kind === 'ramp' ? of(-1 / 3, -1 / 4, -1 / 6, 1 / 6, 1 / 4, 1 / 3) : kind === 'steep' ? of(-4, -3, -2, -1, -1 / 2, 1 / 2, 1, 2) : 0
    const half = kind === 'lane' ? whole(1, 12) / 2 : 99, aside = kind === 'lane' ? whole(-3, 3) : 0
    if (kind === 'step') level += of(-4, -3, -2, -1, 1, 2, 3, 4)
    if (kind === 'ledge') level += of(3, 4)
    for (let i = 0; i < (kind === 'ledge' ? Math.min(n, 3) : n); i++) {
      if (slope) level = Math.max(pit, Math.min(14, from + Math.trunc((i + 1) * slope)))
      rows.push([kind === 'gap' ? pit : kind === 'wall' ? level + whole(5, 12) : level, aside - half, aside + half])
    }
    if (kind === 'ledge' && r() < 0.5) level = pit
    if (level <= pit) break
  }
  // (On a rough one hardly anybody is taken over, whatever else it has.)
  const own = random(seed ^ 0x5bd1e995)
  if (also && own() < 0.5) { const flat = rows[0][0] > pit ? Math.min(rows[0][0], 4) : 2; rows.length = 0; for (let i = 0; i < 46; i++) rows.push([flat, -99, 99]) }
  const slotted = also === 'slots' ? slotsOf(own, rows.length) : null
  if (also === 'dips') {
    const of = <T>(...all: T[]): T => all[Math.floor(own() * all.length)], from = 6 + Math.floor(own() * 27), lip = from + of(1, 1, 2, 3, 4), ends = lip + of(1, 2, 2, 3, 6), deep = of(1, 2, 2, 3, 4), slant = of(0, 0, 1, 2), up = of(0, 1, 1, 2, 3), none = own() < 0.7
    rows.forEach((row, i) => { if (i >= from) row[0] = Math.max(pit, i < lip ? row[0] - deep - slant * (i - from) : i < ends ? row[0] + up : none ? pit : row[0]) })
  }
  let roof: number[] | null = null
  if (also === 'roofs') {
    const of = <T>(...all: T[]): T => all[Math.floor(own() * all.length)], whole = (a: number, b: number) => a + Math.floor(own() * (b - a + 1))
    const flat = whole(0, 12), by = of(0, 3, 3, 4, 6), ends = whole(20, 46), none = own() < 0.7, at = own() < 0.7 ? ends - of(0, 0, 0, 2, 4) : whole(12, 40)
    if (own() < 0.7) rows.forEach((row, i) => { row[0] = Math.max(pit, rows[0][0] - (by && i >= flat ? Math.floor((i - flat) / by) + 1 : 0)) })
    if (none) rows.length = Math.min(rows.length, ends)
    // (As high over where they come down as the legs reach or near it, or anywhere over the floor there.)
    const under = own() < 0.7 ? rows[0][0] + whole(1, 6) : (rows[at]?.[0] ?? 0) + whole(5, 24)
    roof = [at, under, at + of(1, 3, 6, 30), under + of(1, 1, 2, 6, 14)]
  }
  // (Turned by up to 60 degrees, half of them: then no edge of it is square to the sill.)
  const hit = near * Math.tan(yaw), turned = r() < 0.5 ? 0 : Math.tan((r() * 2 - 1) * Math.PI / 3), blocks: number[][] = [], middle = Math.round(hit)
  const last = new Map<number, number[]>()
  for (let x = middle - 32; x < middle + 32; x++) {
    let now: number[] | null = null
    const column: number[][] = []
    for (let z = 0; z < 50; z++) {
      const aside = x + 0.5 - hit, q = Math.floor(z - aside * turned), row = rows[Math.max(0, q)], off = aside - z * Math.tan(yaw)
      const top = !row || off < row[1] || off > row[2] ? pit : Math.max(pit, row[0] - (slotted?.(q, off, aside) ?? 0))
      if (now && now[4] === top) now[5] = near + 3 + z
      else { now = [x, pit - 1, near + 2 + z, x + 1, top, near + 3 + z]; column.push(now) }
    }
    for (const b of column) {
      const was = last.get(b[2])
      if (was && was[3] === x && was[4] === b[4] && was[5] === b[5]) was[3]++
      else { blocks.push(b); last.set(b[2], b) }
    }
  }
  if (roof) blocks.push([middle - 32, roof[1], near + 2 + roof[0], middle + 32, roof[3], near + 2 + roof[2]])
  blocks.unshift([-190, -1, -60, 190, 0, near], [-190, 0, near, 190, rise, near + 2], [-190, lintel, near, 190, 60, near + 3], [-190, pit - 1, near + 2, 190, pit, near + 150])
  return { seed, blocks, near, yaw, fps: of(20, 30, 60, 60, 144), head: r() < 0.5, run: r() < 0.6, stick: of(0, 0, 0, 0.6, 0.8), lets: of(0, 1, 1, r()) }
}

/** Goes at it. `low`: the lowest it is from where the move leaves it. (In one, still before the sill, a recording's own feet go 4 under the floor.) `fell`: it ends lower than a floor let down by a step and 1 in 3 for all it ran would have it. `over`: it is past the sill. */
export function goOver(c: FarFloor): { take: string | null; down: number[] | null; low: number; fell: boolean; over: boolean } {
  const g = course({ blocks: c.blocks, floor: c.near, fps: c.fps } as Parameters<typeof course>[0]), keys = c.stick ? (c.run ? ['ShiftLeft'] : []) : c.run ? ['KeyW', 'ShiftLeft'] : ['KeyW']
  g.step([])
  if (c.head) g.me.view = 'head'
  g.pose.yaw = c.yaw
  let take: string | null = null, seconds = 0, went = 0, landed = -1, down: number[] | null = null, low = 0, still = 0, x = 0, f = 0
  for (let i = 0; i < 7 * c.fps; i++) {
    const go = !take || (landed < 0 && went < c.lets * seconds), s = g.step(go ? keys : [], go && c.stick ? [0, -c.stick] : [0, 0]), at = g.me.feet!.at, u = at[1] - 513
    if (s.take && !take) { take = s.take; seconds = c.lets < 1 ? g.me.takes!()[s.take as 'vaultStep']!.land : Infinity }
    if (take && landed < 0) { went += 1 / c.fps; if (!s.take) { landed = i; down = [at[0] - START[0], u, START[1] - at[2]]; low = u } }
    low = Math.min(low, u)
    const gone = Math.hypot(at[0] - START[0] - x, START[1] - at[2] - f) * c.fps
    x = at[0] - START[0]; f = START[1] - at[2]; still = gone < 2 ? still + 1 / c.fps : 0
    if (low < -14 || (still > 0.25 && i > c.fps && (landed >= 0 || !take)) || (!take && (Math.abs(x) > 165 || (i > 2.6 * c.fps && f > c.near - 3)))) break
  }
  return { take, down, low, fell: low < (down && down[1] > -5 ? down[1] : 0) - 9.5, over: f > c.near + 3 }
}

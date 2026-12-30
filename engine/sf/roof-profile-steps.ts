// What a roof of any kind looks like as drawn (#1825), for `roof-profile-check.ts`, whose first measures read only the
// roofs fitted as flat. Everything here reads `feet_at`, every half metre, over the building's outline:
//
//   fins    a thin wall of roof that climbs across a building with nothing under it: a crane's boom, caught by the lidar
//   broken  the part of a roof's decks that is terraces and crumbs: a deck is one height
//   lost    the largest thing on the roof that is drawn a metre or more from its own scan: what levelling must not take
import type { CoreExports } from '../page/core-abi.d.ts'
import type { Point } from './place-rules.ts'
import type { SurveyBuilding, SurveyTile } from './roof-profile-check.ts'

/** A roof's drawn heights, `w` by `h` samples of `STEP` cells from the corner `x0`, `z0`. */
export interface RoofGrid { g: Int32Array<ArrayBuffer>; w: number; h: number; x0: number; z0: number }
/** A thin wall of roof (`finsOf`). `at` is its first sample, in cells. */
export interface Fin { at: Point; longM: number; climbM: number; overM: number }
/** A height that much of a roof lies at, and the share of the roof that does. */
export interface Deck { at: number; share: number }
/** A roof that is looked at by place (`ROOFS`). */
export interface PlacedRoof { name: string; at: Point; level?: boolean; fin?: boolean; checkEdge?: boolean }

export const STEP = 5 // cells between samples
const OFF = -1e6 // not roof

/**
 * The drawn heights over one building: { g, w, h, x0, z0 }, `OFF` where the roof is not. Clipped to the tile it was
 * parsed from, or `whole`: then `api` must hold every tile its outline reaches.
 */
export function roofGrid(api: Pick<CoreExports, 'feet_at'>, parsed: Pick<SurveyTile, 'gx0' | 'gz0' | 'wide' | 'verts'>, b: SurveyBuilding, whole = false): RoofGrid | null {
  const { gx0, gz0, wide, verts } = parsed
  const [x0, z0] = whole ? b.low : [Math.max(b.low[0], gx0), Math.max(b.low[1], gz0)]
  const [x1, z1] = whole ? b.high : [Math.min(b.high[0], gx0 + wide - 1), Math.min(b.high[1], gz0 + wide - 1)]
  const w = Math.ceil((x1 - x0) / STEP), h = Math.ceil((z1 - z0) / STEP)
  if (w <= 0 || h <= 0) return null
  const g = new Int32Array(w * h).fill(OFF)
  for (let j = 0; j < h; j++) {
    const z = z0 + j * STEP + 2, cuts: number[] = []
    let start = 0
    for (let i = 0; i < b.count; i++) {
      const a = (b.first + i) * 3, last = (verts[a + 2] & 4) !== 0 || i === b.count - 1
      const c = (b.first + (last ? start : i + 1)) * 3
      if (last) start = i + 1
      const az = verts[a + 1], cz = verts[c + 1]
      if (az > z + 0.5 !== cz > z + 0.5) cuts.push(verts[a] + ((z + 0.5 - az) / (cz - az)) * (verts[c] - verts[a]))
    }
    cuts.sort((p, q) => p - q)
    for (let n = 0; n + 1 < cuts.length; n += 2) {
      for (let i = Math.max(0, Math.ceil((cuts[n] - x0 - 2.5) / STEP)); i < w && x0 + i * STEP + 2.5 < cuts[n + 1]; i++) {
        const feet = api.feet_at(x0 + i * STEP + 2, z) - 1
        if (feet >= b.base + 22) g[j * w + i] = feet
      }
    }
  }
  return { g, w, h, x0, z0 }
}

/**
 * The fins on a roof. A sample is thin where the roof 3 or 5 m to both sides of it is 6 m lower; a fin is a run of them
 * 10 m long that climbs 6 m and somewhere stands 20 m over the roof beside it, or one of any length and 2 m² that
 * stands so over a level roof: a boom's tip left behind. A parapet, a stair house and a sign are lower; beside a spire's
 * ridges the roof climbs with them.
 */
export function finsOf({ g, w, h, x0, z0 }: RoofGrid): Fin[] {
  const over = new Int32Array(w * h), beside = new Int32Array(w * h), fins: Fin[] = []
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const at = g[j * w + i]
    if (at === OFF) continue
    for (const [dx, dz] of [[6, 0], [0, 6], [4, 4], [4, -4], [10, 0], [0, 10], [7, 7], [7, -7]]) {
      if (i - dx < 0 || i + dx >= w || j - Math.abs(dz) < 0 || j + Math.abs(dz) >= h) continue
      const a = g[(j + dz) * w + i + dx], c = g[(j - dz) * w + i - dx]
      const side = Math.max(a, c)
      if (a !== OFF && c !== OFF && at - side > over[j * w + i]) { over[j * w + i] = at - side; beside[j * w + i] = side }
    }
  }
  const seen = new Uint8Array(w * h)
  for (let k = 0; k < w * h; k++) {
    if (seen[k] || over[k] < 60) continue
    const run = [k]
    seen[k] = 1
    let [i0, i1, j0, j1, lo, hi, most] = [w, 0, h, 0, 1e9, -1e9, 0]
    const sides: number[] = []
    for (const q of run) {
      const i = q % w, j = (q - i) / w
      i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j)
      sides.push(beside[q])
      lo = Math.min(lo, g[q]); hi = Math.max(hi, g[q]); most = Math.max(most, over[q])
      for (let b = Math.max(0, j - 1); b <= Math.min(h - 1, j + 1); b++) for (let a = Math.max(0, i - 1); a <= Math.min(w - 1, i + 1); a++) {
        const n = b * w + a
        if (!seen[n] && over[n] >= 60) { seen[n] = 1; run.push(n) }
      }
    }
    const long = Math.hypot(i1 - i0 + 1, j1 - j0 + 1) * STEP
    const middle = (heights: number[]) => { heights.sort((a, b) => a - b); return heights[Math.floor(heights.length * 0.75)] - heights[Math.floor(heights.length * 0.25)] }
    const alone = middle(sides) * 2 <= middle(run.map((q) => g[q])) // the roof beside it does not climb with it
    const pillar = run.length * (STEP / 10) ** 2 >= 2 && middle(sides) <= 10 // too short to climb, on a level roof
    if (most >= 200 && ((long >= 100 && hi - lo >= 60 && alone) || pillar)) {
      fins.push({ at: [x0 + (k % w) * STEP, z0 + Math.floor(k / w) * STEP], longM: Math.round(long) / 10, climbM: (hi - lo) / 10, overM: most / 10 })
    }
  }
  return fins
}

/** The heights a tenth of the roof or more lies at, within 30 cm either way, most crowded first. */
export function decksOf({ g }: Pick<RoofGrid, 'g'>): Deck[] {
  const counts = new Map<number, number>()
  let total = 0
  for (const v of g) if (v !== OFF) { counts.set(v, (counts.get(v) ?? 0) + 1); total++ }
  const decks: Deck[] = [], held = (at: number) => { let n = 0; for (let d = -3; d <= 3; d++) n += counts.get(at + d) ?? 0; return n }
  for (;;) {
    let best: number | null = null, most = 0
    for (const v of counts.keys()) if (held(v) > most) { best = v; most = held(v) }
    if (best === null || most * 10 < total) return decks
    const sorted = [...counts.entries()].filter(([v]) => Math.abs(v - best) <= 3).sort((a, b) => b[1] - a[1])
    decks.push({ at: sorted[0][0], share: +(most / total).toFixed(2) })
    for (const [v] of sorted) counts.delete(v)
  }
}

/** The part of the roof's decks that has another height less than 60 cm away right beside it. */
export function brokenOf({ g, w, h }: Pick<RoofGrid, 'g' | 'w' | 'h'>, decks: Deck[]) {
  let deck = 0, broken = 0
  for (let j = 1; j + 1 < h; j++) for (let i = 1; i + 1 < w; i++) {
    const at = g[j * w + i]
    if (at === OFF || !decks.some((d) => Math.abs(d.at - at) <= 3)) continue
    deck++
    if ([1, -1, w, -w].some((n) => { const off = Math.abs(g[j * w + i + n] - at); return off > 0 && off < 6 })) broken++
  }
  return deck ? broken / deck : 0
}

/**
 * The largest thing the drawn roof has lost, in square metres: samples that the scan holds at one height over a square
 * metre or more, all now a metre or more from it. A strip half a metre wide is where a box's edge runs, not a thing.
 */
export function lostOf(drawn: Pick<RoofGrid, 'g'>, raw: Pick<RoofGrid, 'g' | 'w' | 'h'>) {
  const { w, h, g } = raw, gone = new Uint8Array(w * h)
  const moved = (k: number) => g[k] !== OFF && Math.abs(g[k] - drawn.g[k]) >= 10
  for (let j = 0; j + 1 < h; j++) for (let i = 0; i + 1 < w; i++) {
    const at = [j * w + i, j * w + i + 1, (j + 1) * w + i, (j + 1) * w + i + 1], heights = at.map((k) => g[k])
    if (at.every(moved) && Math.max(...heights) - Math.min(...heights) <= 6) for (const k of at) gone[k] = 1
  }
  let largest = 0
  for (let k = 0; k < w * h; k++) {
    if (gone[k] !== 1) continue
    const run = [k]
    gone[k] = 2
    for (const q of run) for (const n of [q % w ? q - 1 : -1, (q + 1) % w ? q + 1 : -1, q - w, q + w]) {
      if (gone[n] === 1) { gone[n] = 2; run.push(n) }
    }
    largest = Math.max(largest, run.length)
  }
  return largest * (STEP / 10) ** 2
}

/** The scan's decks of a fifth of the roof or more that are not drawn within 20 cm of where they were, or have shrunk. */
export const movedOf = (drawn: Deck[], raw: Deck[]) => raw.filter((r) => r.share >= 0.2 && !drawn.some((d) => Math.abs(d.at - r.at) <= 2 && d.share >= r.share - 0.05))

/**
 * Roofs that `--check` looks at by place (cells), whatever kind the fitter gave them. `level` roofs must have level decks;
 * the other reported ones are under construction or cut by a tile's edge, and only their fins and losses are judged.
 * `fin`: existing spires or towers trigger the fin detector. `checkEdge` compares a 2 m patch at full resolution.
 */
export const ROOFS: PlacedRoof[] = [
  { name: 'pin 13, west part of the roof under the crane', at: [524914, 699993] },
  { name: 'pin 14, skylights', at: [525541, 700846], level: true },
  { name: 'pin 15, two decks', at: [525576, 701385], level: true },
  { name: 'pin 16, crowded small roof', at: [525183, 701685] },
  { name: 'pin 17, north part of the roof under the crane', at: [525005, 700135] },
  { name: 'pin 18, one deck with plant', at: [524681, 698707], level: true },
  { name: 'a second crane', at: [511515, 688605] },
  { name: 'raised patches on a low roof', at: [480087, 720312] },
  { name: 'raised patches on a stepped roof', at: [463907, 682232] },
  { name: 'raised patches on a wide roof', at: [518972, 660587], fin: true },
  { name: 'control: a real stepped roof', at: [503900, 701860] },
  { name: 'control: low roof beside a tower', at: [534472, 676387], checkEdge: true, fin: true },
  { name: 'control: low roof on rising ground', at: [535082, 675547], checkEdge: true, fin: true },
  { name: 'control: a real spire', at: [525800, 667420] },
]
/**
 * Low things under 60 cm (ducts, kerbs) rightly have such edges: a 2 m one every 6 m takes an eighth of its deck. The
 * limit is a judgement just over that. In pictures from above, the roofs under it read as level and those at a fifth
 * or more as broken.
 */
export const MOST_BROKEN = 0.15
/** Square metres. A box 1.5 m square is a thing. */
export const MOST_LOST = 2

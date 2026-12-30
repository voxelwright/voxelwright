// What the hands' weapons do in a shared world (#2447), as it goes over the wire: `{"by", "shots": [...]}`, a few of
// these a second from whoever holds a trigger down, each with all they fired since the last. One place for its shape,
// read by the page that sends it (page/fired.ts), the server that checks it (serve/protocol.mjs), the world's process
// that does it (rules/shooting.ts), the door that counts it (door.mjs) and the pages that draw it for everyone else.
//
// Every shot is a list, its kind first. Places are the world's finest cells.
//   [0, calibre, from x3, way x3, flown, after]   a round: how far its own page saw it go (0: it met nothing), and how long after the ask's first
//   [1, at x3, radius, pressure, shrapnel]        a blast's wave (its crater is an ask of its own, `blast`)
//   [2, from x3, way x3, seconds]                 the laser, held that long along one line
//   [3, at x3]                                    a small fire lit
//   [4, thing, wheel]                             a tyre shot through
//   [5, thing, at x3, face x3, speed, push]       a dent in a car
//   [6, thing, pane | [u, v]]                     a car's window hit
//   [7, x, y, z, ...]                             cells a blade took out
//   [8, body, from x3, to x3, radius]             a blade through a loose piece

import type { Vec3 } from './records.ts'

export const ROUND = 0, WAVE = 1, LASER = 2, FIRE = 3, TYRE = 4, DENT = 5, PANE = 6, CUT = 7, BLADE = 8
export type RoundShot = [kind: typeof ROUND, calibre: number, x: number, y: number, z: number, wayX: number, wayY: number, wayZ: number, flown: number, after: number]
export type WaveShot = [kind: typeof WAVE, x: number, y: number, z: number, radius: number, pressure: number, shrapnel: number]
export type LaserShot = [kind: typeof LASER, x: number, y: number, z: number, wayX: number, wayY: number, wayZ: number, seconds: number]
export type FireShot = [kind: typeof FIRE, x: number, y: number, z: number]
export type TyreShot = [kind: typeof TYRE, thing: string, wheel: number]
export type DentShot = [kind: typeof DENT, thing: string, x: number, y: number, z: number, faceX: number, faceY: number, faceZ: number, speed: number, push: number]
/** A car's window: the number of its pane, or where on it. */
export type Pane = number | [u: number, v: number]
export type PaneShot = [kind: typeof PANE, thing: string, pane: Pane]
/** The cells taken out, x, y, z after one another. */
export type CutShot = [kind: typeof CUT, ...cells: number[]]
export type BladeShot = [kind: typeof BLADE, body: number, x: number, y: number, z: number, toX: number, toY: number, toZ: number, radius: number]
export type Shot = RoundShot | WaveShot | LaserShot | FireShot | TyreShot | DentShot | PaneShot | CutShot | BladeShot
/** The line a shot goes along. */
export interface Line { from: Vec3; way: Vec3; far: number }
/** The most shots in one ask, the cells a blade takes out in one, and the seconds of laser. */
export const SHOTS_MOST = 24, CUT_MOST = 128, LASER_MOST = 0.6
/** How far a round, a laser and a rocket go; how far from whoever fires a barrel or a blade may be (they may be in a fast car). */
export const ROUND_FAR = 8000, LASER_FAR = 512, ROCKET_FAR = 3900, AT_HAND = 300
/** The laser's strength, and how wide a fire it or a hit lights. */
export const LASER_POWER = 150, FIRE_WIDE = 2
/** How far each kind that acts at a place may be from whoever fired it. */
const FAR: Partial<Record<number, number>> = { [WAVE]: ROCKET_FAR + AT_HAND, [FIRE]: LASER_FAR + AT_HAND, [DENT]: ROUND_FAR + AT_HAND, [CUT]: AT_HAND, [BLADE]: AT_HAND }
/** Rounds a gun of the game fires: 9 mm, rifle, heavy pistol, small fast, long rifle. */
const CALIBRES = new Set([0, 1, 2, 5, 6])

const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && v >= lo && v <= hi
const place = (s: readonly unknown[], i: number) => num(s[i], -(2 ** 30), 2 ** 30) && num(s[i + 1], -65536, 65536) && num(s[i + 2], -(2 ** 30), 2 ** 30)
// (Taken for numbers in the sum: each is asked whether it is one just after.)
const way = (s: readonly number[], i: number) => { const l = Math.hypot(s[i], s[i + 1], s[i + 2]); return [0, 1, 2].every((a) => num(s[i + a], -1.01, 1.01)) && l > 0.98 && l < 1.02 }
const thing = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 64
const share = (v: unknown) => num(v, -4096, 4096)
/** Whether a shot is one of the shapes above, whole and within its bounds. */
function sound(s: unknown): s is Shot {
  if (!Array.isArray(s)) return false
  const long = (n: number) => s.length === n
  switch (s[0]) {
    case ROUND: return long(10) && CALIBRES.has(s[1]) && place(s, 2) && way(s, 5) && num(s[8], 0, ROUND_FAR) && num(s[9], 0, 1000)
    case WAVE: return long(7) && place(s, 1) && num(s[4], 1, 40) && num(s[5], 0, 8) && Number.isInteger(s[6]) && num(s[6], 0, 24)
    case LASER: return long(8) && place(s, 1) && way(s, 4) && num(s[7], 0.001, LASER_MOST)
    case FIRE: return long(4) && place(s, 1)
    case TYRE: return long(3) && thing(s[1]) && Number.isInteger(s[2]) && num(s[2], 0, 15)
    case DENT: return long(10) && thing(s[1]) && place(s, 2) && [5, 6, 7].every((i) => num(s[i], -1.01, 1.01)) && num(s[8], 0, 120) && num(s[9], 0, 12_000)
    case PANE: return long(3) && thing(s[1]) && (Array.isArray(s[2]) ? s[2].length === 2 && s[2].every(share) : Number.isInteger(s[2]) && num(s[2], 0, 31))
    case CUT: return s.length >= 4 && s.length <= 1 + CUT_MOST * 3 && (s.length - 1) % 3 === 0 && s.every(Number.isInteger) && triples(s).every((c) => place(c, 0) && Math.hypot(c[0] - s[1], c[1] - s[2], c[2] - s[3]) <= 96)
    case BLADE: return long(9) && Number.isInteger(s[1]) && num(s[1], 1, 2 ** 31) && place(s, 2) && place(s, 5) && Math.hypot(s[2] - s[5], s[3] - s[6], s[4] - s[7]) <= 40 && num(s[8], 0.05, 3)
    default: return false
  }
}
/** The cells of a cut, three by three. */
export const triples = (s: readonly number[]): Vec3[] => Array.from({ length: (s.length - 1) / 3 }, (_, i) => [s[1 + i * 3], s[2 + i * 3], s[3 + i * 3]])
/** An ask's shots if every one of them is sound, or why not. */
export function shotsTold(list: unknown): Shot[] | string {
  if (!Array.isArray(list) || !list.length || list.length > SHOTS_MOST) return `an ask has 1 to ${SHOTS_MOST} shots`
  if (!list.every(sound)) return 'a shot is a list of one of the kinds the world knows (rules/shots.ts), within its bounds'
  if (list.reduce((s, x) => s + (x[0] === LASER ? x[7] : 0), 0) > LASER_MOST) return `an ask has at most ${LASER_MOST} seconds of laser`
  return list
}
/** What an ask's shots cost of what one visitor may break in a second (door.mjs `shotCost`), before anything of them is checked: eight rounds are one shot. */
const COST: Partial<Record<number, number>> = { [ROUND]: 1 / 8, [WAVE]: 1 / 2, [LASER]: 1 / 4, [FIRE]: 1 / 4, [CUT]: 1 / 4, [BLADE]: 1 / 8, [DENT]: 1 / 16, [PANE]: 1 / 16, [TYRE]: 1 / 16 }
/** Of a hit the world looks along the way it came, as of a round: it costs as much. */
const HIT_COST = 1 / 8
export const shotsCost = (list: unknown, hits: unknown): number => (Array.isArray(list) ? Math.min(12, Math.max(1 / 4, list.slice(0, SHOTS_MOST).reduce((n, s) => n + ((Array.isArray(s) && COST[s[0]]) || 1), 0) + (Array.isArray(hits) ? Math.min(hits.length, HITS_MOST) * HIT_COST : 0))) : 1)
/** Where a shot is from, or acts: [x, y, z], or null when it says only which thing. */
export const placeOf = (s: Shot): Vec3 | null => (s[0] === ROUND || s[0] === DENT || s[0] === BLADE ? [s[2], s[3], s[4]] : s[0] === TYRE || s[0] === PANE ? null : [s[1], s[2], s[3]])
/** The line a shot goes along: {from, way, far}, or null. */
export const lineOf = (s: Shot): Line | null => (s[0] === ROUND ? { from: [s[2], s[3], s[4]], way: [s[5], s[6], s[7]], far: ROUND_FAR } : s[0] === LASER ? { from: [s[1], s[2], s[3]], way: [s[4], s[5], s[6]], far: LASER_FAR } : null)
/** Whether every shot is within what a hand reaches from where someone is. */
export const inHand = (shots: readonly Shot[], at: readonly number[]) => shots.every((s) => { const p = placeOf(s); return !p || Math.hypot(p[0] - at[0], p[1] - at[1], p[2] - at[2]) <= (FAR[s[0]] ?? AT_HAND) })

/** How far along a line a box [x0, y0, z0, x1, y1, z1] grown by `by` is met, or Infinity. */
export function metAt({ from, way: d, far }: Line, box: readonly number[], by = 2) {
  let near = 0, last = far
  for (let a = 0; a < 3; a++) {
    const lo = box[a] - by, hi = box[a + 3] + by
    if (Math.abs(d[a]) < 1e-9) { if (from[a] < lo || from[a] > hi) return Infinity; continue }
    const p = (lo - from[a]) / d[a], q = (hi - from[a]) / d[a]
    near = Math.max(near, Math.min(p, q)); last = Math.min(last, Math.max(p, q))
  }
  return near <= last ? near : Infinity
}
/** The shots everyone else sees and hears land. (That one was fired, they have from the person: page/presence.ts.) */
export const seenShots = (shots: readonly Shot[]) => shots.filter((s) => s[0] === ROUND || s[0] === LASER)

// ── Whom it hit ──
// Beside its shots, or by themselves, an ask may say whom they hit (`"hits": [...]`): a server from before this does the
// shots and passes over the hits. Its page saw the hit; the world judges it (rules/hits.ts), and it alone hurts anybody.
//   [whom, weapon, part, fired, seen, from x3, way x3, much]
//     weapon  a round's calibre, or LASER_HIT, or BLADE_HIT        part  0 the head, 1 the body, 2 an arm or a leg
//     fired   when, ms on the world's clock as the page has it     seen  as of when it was drawing them, ms: right however far off that clock is, for they are drawn by the times the world told
//     much    seconds of laser on them; 0 for all else
export const LASER_HIT = 10, BLADE_HIT = 11, HITS_MOST = 24
/** What a hit is with: a round's calibre, LASER_HIT or BLADE_HIT. */
export type Weapon = keyof typeof HURTS
/** The head, the body, an arm or a leg. */
export type Part = 0 | 1 | 2
export type Hit = [whom: string, weapon: Weapon, part: Part, fired: number, seen: number, x: number, y: number, z: number, wayX: number, wayY: number, wayZ: number, much: number]
/** Nothing a page saw longer ago than this is gone by (ms). */
export const HIT_OLDEST = 600
/** How far a blade reaches from the hand (cells). */
export const BLADE_FAR = 26
/** What a hit costs of the hundred a person has, [head, body, arm or leg], and the least time from one to the next (ms), as the gun fires (kits/combat/combat-tools.ts). The laser's is for a second held on them. */
export const HURTS = {
  0: { costs: [22, 9, 6], every: 75 },
  1: { costs: [48, 15, 10], every: 100 },
  2: { costs: [72, 34, 22], every: 225 },
  5: { costs: [52, 21, 14], every: 150 },
  6: { costs: [140, 86, 52], every: 1450 },
  [LASER_HIT]: { costs: [60, 60, 60], every: 0 },
  [BLADE_HIT]: { costs: [55, 55, 55], every: 450 },
}
/** What one hit costs. */
export const hitCost = (weapon: Weapon, part: Part, much = 0) => HURTS[weapon].costs[part] * (weapon === LASER_HIT ? much : 1)
/** The same as a page's health takes it (kits/combat/player-health.ts `weapon`), one from before this too: that much is what a round of this speed does. */
export const speedFor = (cost: number) => Math.round((45 + cost * 2.55) * 10) / 10
/** How far a weapon hits from its muzzle (cells). */
export const hitFar = (weapon: number) => (weapon === LASER_HIT ? LASER_FAR : weapon === BLADE_HIT ? BLADE_FAR : ROUND_FAR)

const person = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 24
const hitSound = (h: unknown): h is Hit => Array.isArray(h) && h.length === 12 && person(h[0]) && Object.hasOwn(HURTS, h[1]) && typeof h[1] === 'number' && (h[2] === 0 || h[2] === 1 || h[2] === 2)
  && num(h[3], 0, 2 ** 53) && num(h[4], 0, 2 ** 53) && place(h, 5) && way(h, 8) && (h[1] === LASER_HIT ? num(h[11], 0.001, LASER_MOST) : h[11] === 0)
/** An ask's hits if every one of them is sound, or why not. */
export function hitsTold(list: unknown): Hit[] | string {
  if (!Array.isArray(list) || !list.length || list.length > HITS_MOST) return `an ask has 1 to ${HITS_MOST} hits`
  return list.every(hitSound) ? list : 'a hit is a list: whom, with what, where, when, from where and which way (rules/shots.ts), within its bounds'
}

// What a visitor's blast, fire or ball could reach of what others have built (#2447). Living things (a car, whoever's)
// never stop one: they are bodies in the street, and a blast breaks them. What someone has built stays theirs.

import type { Vec3 } from '../rules/records.ts'
import { CUT, FIRE, FIRE_WIDE, lineOf, metAt, placeOf, type Shot, triples, WAVE } from '../rules/shots.ts'
import type { Ask, Box } from './asks.ts'

/** What of an ask says where it changes cells: a blast or a fire (each with its `radius`), a ball, or an edit's box. */
export interface Reaching extends Pick<Ask, 'radius' | 'spark' | 'ball' | 'box'> { blast?: Vec3 | null; ignite?: Vec3 | null }
/** Something made that stands in the world, or is about to: whose it is, the box round it, and whether it is a living body. */
export interface Built { by?: string; box?: Box | null; lives?: boolean }

/** How far a fire is taken to run on from where it was lit, cells: what someone built this near one keeps it from being lit. */
export const FIRE_RUNS = 30
/** Round a thrown ball's middle, over its own radius: what it breaks as it lands, cells. */
const BALL_BREAKS = 8
/** How a ball falls, cells a second a second (the core's), and how long its way is followed: from any height in the city it is down by then. */
const FALLS = 98, FLIES = 18

/** A thing that lives, or will once the world has done what was asked: its cells are a body, and its box only says where it was made. */
export const lives = (thing: { controls?: { motor?: unknown } } | null | undefined) => !!thing?.controls?.motor

const round = (at: readonly number[], r: number): Box => [at[0] - r, at[1] - r, at[2] - r, at[0] + r + 1, at[1] + r + 1, at[2] + r + 1]
const meets = (a: readonly number[], b: readonly number[]) => a[0] < b[3] && b[0] < a[3] && a[1] < b[4] && b[1] < a[4] && a[2] < b[5] && b[2] < a[5]

/** How far from its middle a blast changes cells, with the fire its sparks light, cells. */
export const blastReaches = (radius: number, spark: boolean | undefined) => Math.max(Math.ceil((radius * 44) / 16) + 1, spark ? Math.ceil(radius * 1.5) + FIRE_RUNS : 0)

/**
 * The boxes (low, then high and one past it) an ask could change cells in: an edit's own, a blast's or a fire's with its
 * margin, and a ball's way through the air, a tenth of a second to a box. (What stands in a ball's way is not looked at:
 * something built behind a wall keeps a ball from being thrown at that wall.)
 */
export function reachesOf(ask: Reaching): Box[] {
  // (A blast and a fire always come with a radius: `allowed`, and `unharming` below.)
  if (ask.blast) return [round(ask.blast, blastReaches(ask.radius!, ask.spark))]
  if (ask.ignite) return [round(ask.ignite, ask.radius! + FIRE_RUNS)]
  if (ask.ball) {
    const { from, speed, radius } = ask.ball, boxes: Box[] = []
    const at = (t: number) => [from[0] + speed[0] * t, from[1] + speed[1] * t - (FALLS * t * t) / 2, from[2] + speed[2] * t]
    for (let k = 0; k < FLIES * 10; k++) {
      const a = round(at(k / 10), radius + BALL_BREAKS), b = round(at((k + 1) / 10), radius + BALL_BREAKS)
      boxes.push(a.map((v, i) => (i < 3 ? Math.min(v, b[i]) : Math.max(v, b[i]))))
    }
    return boxes
  }
  return ask.box ? [ask.box] : []
}

/**
 * Whether an ask of `by` could change what someone else has built: `built` is each made thing as
 * { by, box, lives }. One whose box is not known is taken to be in reach.
 */
export function reachesBuilt(ask: Reaching, by: string, built: Iterable<Built>) {
  const boxes = reachesOf(ask)
  for (const t of built) if (t.by !== by && !t.lives && (!t.box || boxes.some((b) => meets(b, t.box!)))) return true
  return false
}

/**
 * Of an ask's shots (rules/shots.ts), those that leave what others built whole: a wave, a fire or a blade that would
 * reach it is left out, and the rest still go. A round or a laser whose line meets it may meet something else first:
 * `guard` says by its place in the list how far off the built thing is, and the world, which has the cells, looks.
 */
export function unharming(shots: Shot[], by: string, built: readonly Built[]): { shots: Shot[]; guard?: Record<number, number> } {
  const theirs = built.filter((t) => t.by !== by && !t.lives), kept: Shot[] = [], guard: Record<number, number> = {}
  if (!theirs.length) return { shots }
  for (const s of shots) {
    const line = lineOf(s)
    if (line) {
      const off = Math.min(...theirs.map((t) => (t.box ? metAt(line, t.box) : 0)))
      if (Number.isFinite(off)) guard[kept.length] = off
    } else if (s[0] === WAVE ? reachesBuilt({ blast: placeOf(s), radius: 12, spark: true }, by, theirs)
      : s[0] === FIRE ? reachesBuilt({ ignite: placeOf(s), radius: FIRE_WIDE }, by, theirs)
      : s[0] === CUT ? theirs.some((t) => !t.box || triples(s).some((c) => meets(round(c, 1), t.box!))) : false) continue
    kept.push(s)
  }
  return { shots: kept, guard }
}

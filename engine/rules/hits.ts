// Whether a shot at another player hit them (#2447). The page of whoever fires sees it and says so at once (page/fired.ts,
// rules/shots.ts `hitsTold`); here in the world's process it is judged, by the one rule for a visitor and for whoever's
// world it is, and nothing else hurts anybody.
//
// A page draws everyone else a little in the past (page/person-track.ts), so it says as of when it was drawing them, and
// they are looked for where they were then, NEAR_THEN either way: a fair shot at a runner lands on a slow line too. That
// moment is right even where the page's clock is not, for the figures are drawn by the times the world told; when it
// fired is by its own clock, and only says how far apart its shots were. Older than HIT_OLDEST nothing counts, so nobody
// is hit long after they were behind a wall. The rest is asked of the shot: that it left the hand of whoever fired it,
// that nothing solid stood in its way, that no gun fires as fast.
//
// What costs least is asked first, and the way through the world's cells last, of no more shots than a hand can fire: a
// page that sends hits as fast as it may is as cheap as one that aims.
//
// Down is what a person's own page says of them (page/act.ts `OUT`): nobody down is hurt. One who is down hurt
// nobody after, but what they fired before still flies: two people can down each other.
//
// Pure: the world is passed in, and times are ms.
import { HIT_OLDEST, hitCost, hitFar, HURTS, LASER_HIT } from './shots.ts'
import type { Hit, Weapon } from './shots.ts'
import type { Folk, Person, Solid, Vec3 } from './records.ts'

/** What the world's process gives `hits`. */
export interface HitsOptions {
  folk: Folk
  solid: Solid
  honest: (by: string) => boolean
  may: (a: string, b: string, now: number) => boolean
  strikes: (a: string, b: string, now: number) => boolean
  hurt: (whom: string, cost: number, by: string, way: Vec3) => void
  woke?: (by: string, now: number, downed: boolean) => void
  lies?: (p: Person) => boolean
}
/** A place someone was: when, its number, where, and whether something carried them. */
interface Place { t: number; n: number; x: number; y: number; z: number; rides: boolean }
/** What a hit comes to: why it is none, or whom it hurts, which way and by how much. */
export type Why = 'oneself' | 'nobody' | 'late' | 'down' | 'fired down' | 'place' | 'spared' | 'beside' | 'fast' | 'hand' | 'wall'
type Verdict = { why: Why; whom?: undefined; way?: undefined; cost?: undefined } | { why?: undefined; whom: string; way: Vec3; cost: number }

/** Ms either way of when a page says it drew someone, and how far on from the last word of whoever fires their hand may be. */
export const NEAR_THEN = 50, AHEAD = 100
/** How near a line passes the middle of a body to hit it, with its arms and its stride, and how tall a body is (cells). 1.5 m beside somebody is 15. */
export const WIDE = 9, TALL = 18
/** The same for one who lies, or sits in a car: a ball round their middle. */
const LYING = 13, SITTING = 13
/** From here up it is the head (cells over the feet). */
const HEAD = 13
/** How far from whoever fires a barrel may be (cells), and how far short of the middle of the one hit the way is looked along: half as wide as a body is, for they may lean on what is beside them. */
const HAND = 30, SHORT = 2
/** How far ahead of its pace a gun may be told: what one slow frame or a held-up line brings at once (ms). */
const SLACK = 200
/** One hand hits no faster than this, whoever and with whatever (ms): fifteen a second. */
const ANY = 70
/** Places of a person kept, for how long (ms), and how long they may have gone on as they went since the last (ms). */
const KEPT = 24, KEEPS = 1500, ON = 200
/** Whoever has a seat and is on their way to its door is no further from it than this (cells: the walk there is 9.5 m), and there for as long as this after they last said so (ms). */
const TO_DOOR = 130, AT_DOOR = 500
/** A blow from a player this long before they went down is what downed them; and nobody who was is up sooner than this (ms: a second and a bit on their own page). */
const DOWNED_BY = 10_000, LAY = 1000

/**
 * `folk`: everyone with a body, by name. `solid(x, y, z)`: whether a cell of the world is. `honest(by)`: whether where
 * they are may be gone by (rules/honest-place.ts). `may(a, b, now)`: whether `a` can hurt `b`; `strikes`: the same, asked
 * last, for it is then done (rules/harm.ts). `lies(p)`: whether they are on the ground. `hurt(whom, cost, by, way)`: it hit.
 * `woke(by, now, downed)`: one who was down is on their feet, wherever that is, and whether a player had knocked them out (rules/harm.ts).
 */
export function hits({ folk, solid, honest, may, strikes, hurt, woke = () => {}, lies = () => false }: HitsOptions) {
  /** Each player's last places: {t, x, y, z, rides}, oldest first. */
  const trails = new Map<string, Place[]>()
  /** The same of those who have a seat already and are walking to its door, by their own word. */
  const walking = new Map<string, Place[]>()
  /** By person and weapon: from when on the next hit is due. */
  const due = new Map<string, Map<number, number>>()
  /** Who is down, since when; which of them a player knocked out; and when a player last hurt someone. */
  const outs = new Map<string, number>(), downed = new Set<string>(), hurtAt = new Map<string, number>()
  const player = (by: string) => { const p = folk.get(by); return p && !p.rule && !p.seat && p.at ? p : null }

  /** Where they were at `t`, into `to`: between two places, or on as they went for a little. */
  const there = (trail: readonly Place[], t: number, to: number[]) => {
    let i = trail.length - 1
    while (i > 0 && trail[i].t > t) i--
    const a = trail[i], b = trail[i + 1]
    if (b && t >= a.t) { const u = (t - a.t) / Math.max(1, b.t - a.t); to[0] = a.x + (b.x - a.x) * u; to[1] = a.y + (b.y - a.y) * u; to[2] = a.z + (b.z - a.z) * u; to[3] = a.rides ? 1 : 0; return to }
    const o = trail[i - 1], on = b || !o ? 0 : Math.max(0, Math.min(ON, t - a.t)) / Math.max(40, a.t - o.t), leap = o ? Math.hypot(a.x - o.x, a.z - o.z) > 150 : true
    to[0] = a.x + (on && !leap ? (a.x - o.x) * on : 0); to[1] = a.y; to[2] = a.z + (on && !leap ? (a.z - o.z) * on : 0); to[3] = a.rides ? 1 : 0
    return to
  }
  /** How near the line passes a body whose feet are at `at`, and how far along: [near, along, over the feet]. */
  const passes = (from: Vec3, way: Vec3, far: number, at: number[], how: number) => {
    if (how) {
      const to = [at[0] - from[0], at[1] + (how === LYING ? 3 : 6) - from[1], at[2] - from[2]], s = Math.max(0, Math.min(far, to[0] * way[0] + to[1] * way[1] + to[2] * way[2]))
      return [Math.hypot(to[0] - way[0] * s, to[1] - way[1] * s, to[2] - way[2] * s), s, 0]
    }
    // The nearest of two lines, one of them upright: (from + way * s) and (feet + up * h).
    const x = from[0] - at[0], y = from[1] - at[1], z = from[2] - at[2], flat = way[0] * way[0] + way[2] * way[2]
    let s = flat > 1e-9 ? -(x * way[0] + z * way[2]) / flat : 0
    s = Math.max(0, Math.min(far, s))
    let h = Math.max(0, Math.min(TALL, y + way[1] * s))
    s = Math.max(0, Math.min(far, -(x * way[0] + (y - h) * way[1] + z * way[2])))
    h = Math.max(0, Math.min(TALL, y + way[1] * s))
    return [Math.hypot(x + way[0] * s, y + way[1] * s - h, z + way[2] * s), s, h]
  }
  /** Whether a cell of the world stands in a line, from its start (always looked at) to a length of it. */
  const walled = (from: readonly number[], way: readonly number[], b: number) => {
    const [x, y, z] = from
    let s = 0
    let cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
    const sx = Math.sign(way[0]), sy = Math.sign(way[1]), sz = Math.sign(way[2])
    const dx = sx ? 1 / Math.abs(way[0]) : Infinity, dy = sy ? 1 / Math.abs(way[1]) : Infinity, dz = sz ? 1 / Math.abs(way[2]) : Infinity
    let tx = sx ? (sx > 0 ? cx + 1 - x : x - cx) * dx : Infinity, ty = sy ? (sy > 0 ? cy + 1 - y : y - cy) * dy : Infinity, tz = sz ? (sz > 0 ? cz + 1 - z : z - cz) * dz : Infinity
    do {
      if (solid(cx, cy, cz)) return true
      if (tx <= ty && tx <= tz) { s = tx; tx += dx; cx += sx } else if (ty <= tz) { s = ty; ty += dy; cy += sy } else { s = tz; tz += dz; cz += sz }
    } while (s < b)
    return false
  }
  /** Whether a shot's start is in the hand of whoever fires: near where they lately were, and no wall between. */
  const inHand = (by: string, from: Vec3, now: number) => {
    const trail = trails.get(by)!, at = [0, 0, 0, 0]
    // (`best` is set whenever `least` is less than it began, and it is not read otherwise.)
    let least = Infinity, best: number[] = null!
    for (let t = now - HIT_OLDEST - 100; t <= now + AHEAD; t += 20) {
      there(trail, t, at)
      const d = Math.hypot(from[0] - at[0], from[1] - at[1] - 13, from[2] - at[2])
      if (d < least) { least = d; best = [...at] }
    }
    if (least > HAND) return false
    if (best[3] || least < 1) return true
    // (Over a low wall the eye sees what the chest does not.)
    return [13, 16].some((up) => {
      const to = [from[0] - best[0], from[1] - best[1] - up, from[2] - best[2]], long = Math.hypot(...to)
      return long < 1 || !walled([best[0], best[1] + up, best[2]], to.map((v) => v / long), long - 0.5)
    })
  }
  /** Whether a gun can have fired again: each weapon at its own pace, and one hand's all together. If it can, it has. */
  const paced = (by: string, weapon: Weapon, fired: number, much: number) => {
    const mine = due.get(by) ?? due.set(by, new Map()).get(by)!, every = weapon === LASER_HIT ? much * 1000 : HURTS[weapon].every
    const last = (key: number) => { const at = mine.get(key) ?? -Infinity; return at - fired < 10_000 ? at : -Infinity }
    if (last(weapon) - fired > SLACK || last(-1) - fired > SLACK) return false
    // (The laser's seconds were held before it is told of them, a round's wait comes after.)
    mine.set(weapon, Math.max(last(weapon), fired) + every); mine.set(-1, Math.max(last(-1), fired) + ANY)
    return true
  }
  /** One hit: null if it is one, with what it does, or why not. */
  const judged = (by: string, hit: Hit, now: number): Verdict => {
    const [whom, weapon, part] = hit, from: Vec3 = [hit[5], hit[6], hit[7]], way: Vec3 = [hit[8], hit[9], hit[10]]
    // (A shot is not from the time to come, and one of long ago is not a hand that has waited since.)
    const seen = Math.min(hit[4], now), fired = Math.max(now - HIT_OLDEST, Math.min(hit[3], now))
    if (whom === by) return { why: 'oneself' }
    const p = player(whom), trail = trails.get(whom)
    if (!player(by) || !p || !trails.has(by) || !trail) return { why: 'nobody' }
    // (Of a car that stands nothing is told, so a page draws whoever sits in it as of its last word: they are there still.)
    const old = now - HIT_OLDEST, rides = trail[trail.length - 1].rides
    if (seen < old && !rides) return { why: 'late' }
    if (outs.has(whom)) return { why: 'down' }
    if (outs.has(by) && fired > outs.get(by)!) return { why: 'fired down' }
    if (!honest(by) || !honest(whom)) return { why: 'place' }
    if (!may(by, whom, now)) return { why: 'spared' }
    const at = [0, 0, 0, 0], far = hitFar(weapon), then = Math.max(seen, old)
    let near = Infinity, along = 0, over = 0, wide = WIDE, feet = 0
    // (A passenger has their seat before they are at the door: they are hit in it, or on foot on the way there.)
    const steps = walking.get(whom), ways = steps && then - steps[steps.length - 1].t < AT_DOOR ? [trail, steps] : [trail]
    for (const places of ways) for (let t = then - NEAR_THEN; t <= then + NEAR_THEN; t += 10) {
      there(places, t, at)
      const how = at[3] ? SITTING : lies(p) ? LYING : 0, [d, s, h] = passes(from, way, far, at, how)
      if (d - (how || WIDE) < near - wide) { near = d; along = s; over = h; wide = how || WIDE; feet = at[1] }
    }
    if (near > wide) return { why: 'beside' }
    if (!paced(by, weapon, fired, hit[11])) return { why: 'fast' }
    if (!inHand(by, from, now)) return { why: 'hand' }
    // (Fired down at them, it is through them before it is in the ground they stand on.)
    const ground = way[1] < 0 && from[1] > feet + 1 ? (feet + 1 - from[1]) / way[1] : Infinity
    if (walled(from, way, Math.min(along - SHORT, ground))) return { why: 'wall' }
    if (!strikes(by, whom, now)) return { why: 'spared' }
    return { whom, way, cost: hitCost(weapon, part === 0 && over < HEAD && wide === WIDE ? 1 : part, hit[11]) }
  }

  return {
    /** Where someone is as the world says it (rules/sampled.ts): kept, for a moment. */
    seen(p: Person) {
      const s = p.sampled
      if (!s || p.rule || p.seat || !Number.isFinite(s.t)) return
      const trail = trails.get(p.by) ?? trails.set(p.by, []).get(p.by)!, last = trail[trail.length - 1]
      if (last && last.n === s.n) return
      // (The world's clock was set back.)
      if (last && s.t < last.t) trail.length = 0
      trail.push({ t: s.t, n: s.n, x: s.x, y: s.y, z: s.z, rides: !!s.riding })
      while (trail.length > 2 && (trail.length > KEPT || s.t - trail[1].t > KEEPS)) trail.shift()
    },
    /** Someone who has a seat says that they are at `at` (their feet) on their way to it. */
    walks(p: Person, at: readonly number[], t: number) {
      if (!p.at || Math.hypot(at[0] - p.at[0], at[1] - p.at[1], at[2] - p.at[2]) > TO_DOOR) return
      const trail = walking.get(p.by) ?? walking.set(p.by, []).get(p.by)!, last = trail[trail.length - 1]
      if (last && (t <= last.t || t - last.t > KEEPS)) trail.length = 0
      trail.push({ t, n: 0, x: at[0], y: at[1], z: at[2], rides: false })
      if (trail.length > KEPT) trail.shift()
    },
    /** What someone's page says of them: whether they are down for good, not just floored. */
    says(by: string, out: boolean, now: number) {
      const since = outs.get(by)
      if (!out) { if (since !== undefined) { outs.delete(by); woke(by, now, downed.delete(by) && now - since >= LAY) } return }
      if (since !== undefined) return
      outs.set(by, now)
      if (now - (hurtAt.get(by) ?? -Infinity) < DOWNED_BY) downed.add(by)
    },
    out: (by: string) => outs.has(by),
    left(by: string) { for (const m of [trails, walking, due, outs, downed, hurtAt]) m.delete(by) },
    /** A blow of a player's that is not told here (a blast's, a car's). */
    struck(by: string, now: number) { hurtAt.set(by, now) },
    /** Someone's hits (`hitsTold`), judged and done. Answers what became of each: '' for one that hit. */
    judge(by: string, list: readonly Hit[], now: number) {
      const whys: (Why | '')[] = [], done = new Map<string, { cost: number; way: Vec3 }>()
      for (const hit of list) {
        const { why, whom, way, cost } = judged(by, hit, now)
        whys.push(why ?? '')
        if (why) continue
        const d = done.get(whom)
        if (d) d.cost += cost; else done.set(whom, { cost, way })
      }
      for (const [whom, { cost, way }] of done) { hurtAt.set(whom, now); hurt(whom, cost, by, way) }
      return whys
    },
  }
}

// What happens between players in the world's process, brought before the judge (rules/passive.ts, #2447): whose a blast,
// a car, a fire or a falling piece is, whom it reaches, and what the core is told to let pass. Whatever is to hurt a
// player through another one asks `strikes`, and nothing else decides.
//
// Whose it is: a blast and a shot come with a name. A car is its driver's, for a while after they jump out too, and what
// it shunts on is theirs with it. A piece that falls and a second bang are whoever's broke something near there last
// (`did`); with nobody to name, somebody's all the same (null), which harms no passive player.
//
// A car that a passive player drives is let through by everything that moves (core `living_spare`): cars, pieces, shots,
// blasts and fire. So is one they have jumped out of, while it rolls on and neither somebody else nor a rule has it, for COASTS at most. The world's own
// ground, walls and trees it meets as any car. Whoever is safe on foot is let through by cars. Where a core has no
// `living_spare` yet, the rest of this holds.
//
// A fight is what was really done: the shots that hit a car somebody drives are counted when they have hurt it
// (`hit`, rules/shooting.ts), not when they are asked for. A round, a blast's wave and a fire do that later, in the core's
// own steps: what these cut or break is theirs whose shot was on its way there (`harmed`).
import { DENT, FIRE, LASER, lineOf, PANE, ROUND, BLADE, TYRE, WAVE } from './shots.ts'
import { COASTS, passives } from './passive.ts'
import type { PassiveAnswer } from '../page/link.ts'
import type { Alive, CoreNow, Folk, Living, TellPerson, Vec3 } from './records.ts'
import type { Line, Shot } from './shots.ts'

/** Whose doing something is: a name, null for a player nobody can name, false for no player's (a rule's, the world's). */
export type Doer = string | null | false
/** The part of the judge (rules/passive.ts `passives`) used here. */
export interface Judge {
  isPassive(by: Doer, now: number): boolean
  safe(by: string, now: number): boolean
  mayHurt(a: string | null, b: string, now: number): boolean
  hurt(a: string | null, b: string, now: number): void
  stands(by: string, now: number): PassiveAnswer
  ask(by: string, want: unknown, now: number): PassiveAnswer
  anew(by: string, now: number): boolean
  arrived(by: string, now: number, back?: boolean, downed?: boolean): boolean
  left(by: string, now: number): void
  sweep(now: number): string[]
}
/** A shot that may yet hurt a car: whose, until when, and which cars burn, along which line, or near which place. */
type Flight = { by: string | null; until: number } & ({ on: Set<string>; line?: undefined } | { on?: undefined; line: Line } | { on?: undefined; line?: undefined; at: number[]; reach: number })
/** What the world's process gives `harm`. */
export interface HarmOptions {
  core: CoreNow
  folk: Folk
  alive: Alive
  driver: (thing: string) => string | null
  ghostOf: (by: string) => number
  tell: TellPerson
  ruled?: (thing: string) => boolean
  home?: (by: string) => void
}
export type Harm = ReturnType<typeof harm>

/** How long what somebody broke may still come down, and what they lit burn (ms). */
const FALLS = 60_000
/** How long a round or a wave may do harm after it was fired (ms: a little over rules/shooting.ts `IN_FLIGHT`), and how many shots are remembered. */
const FLIES = 2000, FLYING = 512
/** A car rolls on until it has moved less than this (cells) for this long (ms). And how long after a fall somebody may be back from the hospital by it, and how long that may take to fade in on their page (ms). */
const STILL = 1, ROLLS = 500, FELL = 60_000, FADES = 10_000
/** How many such places are remembered. */
const PLACES = 96
/** The flag of a figure that lies down (page/figure-told.ts `IS.down`). */
const LIES = 16
/** How far from a blast of a radius what it brought down may land, and from a shot or a fire (cells). */
const reachOf = (radius: number) => 250 + radius * 25, SHOT_REACH = 150

/**
 * @param core    () => the world's core
 * @param folk    everyone with a body, by name (`rule` and `seat` on those nobody plays)
 * @param alive   the living things by their record's id: {body, controls, pose, size}
 * @param driver  who is at the wheel of a living thing, by its id, or null (rules/things.ts)
 * @param ghostOf the core's ghost of someone, by name (rules/blows.ts), or 0
 * @param tell    says a body again to every page
 * @param ruled   whether a rule drives a living thing, by its id
 * @param home    someone is taken to the hospital after a fall the world knows of: (by)
 */
export function harm({ core, folk, alive, driver, ghostOf, tell, ruled = () => false, home = () => {} }: HarmOptions) {
  // (rules/passive.ts is typed apart from this file and its types are still a program's guess, which names and nulls do
  // not fit: `Judge` is what is asked of it here, as that file's code takes it.)
  const judge = passives() as unknown as Judge
  /** Who drove each thing last, and when; `at` and `moved`, where it was and when it last got anywhere, for as long as it has not stopped since. */
  const drove = new Map<string, { by: string; t: number; at?: Vec3 | undefined; moved?: number }>()
  /** When each player last fell, by a blow or by themselves, if they have not been to the hospital for it. */
  const fell = new Map<string, number>()
  /** Since when those are up who were given safety for it, till their page says that they are back. */
  const up = new Map<string, number>()
  /** Where something was broken or lit, whose doing, how far that reaches, and when: the newest last. */
  const places: { by: string; at: Vec3; reach: number; t: number }[] = []
  /** The shots that may yet hurt a car, the newest last: whose, until when, and along which line, or how near which place, or which cars burn (`on`). */
  const flying: Flight[] = []
  /** What the core was last told of each body, by its number. */
  const spared = new Map<number, boolean>()
  // (null is no name, and finds nobody.)
  const player = (by: string | null) => { const p = folk.get(by as string); return !!p && !p.rule && !p.seat }
  /** Someone whose doing something is, if they are still here to answer for it. One who left passive hurts nobody by it after. */
  const named = (by: string, now: number) => (folk.has(by) || judge.isPassive(by, now) ? by : null)
  /** Whose the doing of a living thing is: whoever drives it, or did a moment ago. */
  const ownerOf = (thing: string, now: number) => { const last = drove.get(thing); return driver(thing) ?? (last && now - last.t < COASTS ? named(last.by, now) : null) }
  /** Whom to ask before a living thing is hurt: whoever drives it, or the passive player it rolls on without. */
  const coverOf = (thing: string, now: number) => { const last = drove.get(thing); return driver(thing) ?? (last?.at && now - last.t < COASTS && !ruled(thing) && judge.isPassive(last.by, now) ? last.by : null) }
  const middleOf = (a: Living) => (a.pose ?? a.born)?.at, wideOf = (a: Living) => Math.hypot(...(a.size ?? [40, 16, 20])) / 2
  /** Remembers a shot that has been let go. */
  const flies = (by: string | null, shot: Shot, now: number) => {
    while (flying.length && (flying.length >= FLYING || now > flying[0].until)) flying.shift()
    if (shot[0] === ROUND) flying.push({ by, until: now + FLIES, line: lineOf(shot)! })
    else if (shot[0] === WAVE) flying.push({ by, until: now + FLIES, at: shot.slice(1, 4), reach: shot[4] * 3 + 60 })
    else if (shot[0] === FIRE) lights(by, shot.slice(1, 4), 20, now)
  }
  /** Remembers a fire, by the cars somebody drives that it is lit on. */
  const lights = (by: string | null, at: readonly number[], reach: number, now: number) => {
    const on = new Set<string>()
    for (const [id, a] of alive) { const m = driver(id) && middleOf(a); if (m && Math.hypot(at[0] - m[0], at[1] - m[1], at[2] - m[2]) < wideOf(a) + reach) on.add(id) }
    if (on.size) flying.push({ by, until: now + FALLS, on })
  }
  const sparing = (body: number, how: number) => { if (body) core().living_spare?.(body, how) }
  const self = {
    judge,
    /** Whether what `a` did reaches `b`, a player: `a` is a name, null for a player nobody can name, or false for no player's doing (a rule's, the world's), which reaches everyone. Asking says nothing of it having happened. */
    may: (a: Doer, b: string, now = Date.now()): boolean => a === false || !player(b) || ((a === null || folk.has(a)) && judge.mayHurt(a, b, now)),
    /** Whether someone is not to be hurt at all just now, whoever did it. */
    safe: (by: string, now = Date.now()) => player(by) && judge.safe(by, now),
    /** As `may`; and if it does, it is a blow between two players. */
    strikes(a: Doer, b: string, now = Date.now()) {
      if (!self.may(a, b, now)) return false
      if (player(b)) fell.set(b, now)
      if (typeof a === 'string' && player(a) && player(b)) judge.hurt(a, b, now)
      return true
    },
    /** A shot of someone's has hurt a living thing: a blow between them and whoever drives it. */
    hit(by: string | null, thing: string, now = Date.now()) { const d = driver(thing); if (d && d !== by && player(by) && player(d)) judge.hurt(by, d, now) },
    /** The core has cut or broken a living thing. If somebody drives it, it is a blow of whoever's round, wave or fire was there. */
    harmed(thing: string, now = Date.now()) {
      const d = driver(thing), a = alive.get(thing), middle = d && a && middleOf(a)
      if (!middle) return
      const from = flying.findLast((s) => s.by !== d && now <= s.until && (s.on ? s.on.has(thing)
        : s.line ? near(s.line, middle) < wideOf(a!) : Math.hypot(...s.at.map((v, k) => v - middle[k])) < wideOf(a!) + s.reach))
      if (from) self.hit(from.by, thing, now)
    },
    /** Somebody lit something at a place, as an ask does (`did` says so of its own). */
    lit: (by: unknown, at: readonly number[], radius: number, now = Date.now()) => { if (typeof by === 'string') lights(by, at, radius + 20, now) },
    /** Someone asks: to go passive, to leave it, or says they are back from the hospital. */
    ask({ by, on, back }: { by: string; on?: unknown; back?: unknown }, now = Date.now()) {
      const p = folk.get(by)
      if (!p || !player(by)) return { error: 'nobody of that name is in the world', status: 409 }
      // (Once for each fall, and only one the world knows of.)
      if (back && now - (fell.get(by) ?? -Infinity) < FELL) {
        // (Safe since they were up. But the hospital had to fade in before they could walk: it begins only now.)
        const fades = now - (up.get(by) ?? -Infinity) < FADES
        fell.delete(by); up.delete(by)
        if (!fades || !judge.anew(by, now)) judge.arrived(by, now, true)
        home(by)
      }
      const answer = on === undefined ? judge.stands(by, now) : judge.ask(by, on, now)
      if (on !== undefined) { self.step(now); tell(p) }
      return answer
    },
    /**
     * Someone who was knocked out is up again, as the world hears it (rules/hits.ts). They are safe from then, and not
     * only from when their page has faded in and asks (`ask`), and the way to the hospital is not counted as theirs.
     * `downed`: a player did it.
     */
    woke(by: string, now = Date.now(), downed = false) {
      if (!player(by) || (!downed && now - (fell.get(by) ?? -Infinity) >= FELL)) return
      if (judge.arrived(by, now, true, downed)) up.set(by, now)
      home(by)
    },
    /** How someone is told to every page: 1 passive, 2 while it ends, and nothing for everyone else. */
    told(by: string) { const s = judge.stands(by, Date.now()); return s.passive ? { passive: s.ends ? 2 : 1 } : {} },
    came: (by: string, now = Date.now()) => judge.arrived(by, now),
    left: (by: string, now = Date.now()) => judge.left(by, now),
    /** The core has a new body for someone: it is spared from its first moment, if they are. */
    born(by: string, ghost: number, now = Date.now()) { if (self.safe(by, now)) { sparing(ghost, 1); spared.set(ghost, true) } },
    /** Somebody broke or lit something at a place, with a radius; none for a shot. */
    did(by: unknown, at: readonly number[], radius: number | undefined, now = Date.now()) {
      if (typeof by !== 'string') return
      const reach = radius === undefined ? SHOT_REACH : reachOf(radius), last = places[places.length - 1]
      // (A gun held on one spot is one doing.)
      if (last?.by === by && last.reach === reach && Math.hypot(last.at[0] - at[0], last.at[2] - at[2]) < 20) { last.t = now; return }
      places.push({ by, at: [at[0], at[1], at[2]], reach, t: now })
      if (places.length > PLACES) places.shift()
    },
    /** Whose doing it is that something came loose or went off at a place: the nearest in time and way, or null. */
    whose(at: readonly number[], now = Date.now()) {
      let best: string | null = null, least = 1
      for (const d of places) {
        const far = Math.hypot(d.at[0] - at[0], d.at[2] - at[2]) / d.reach, long = (now - d.t) / FALLS, much = (far + long) / 2
        if (far <= 1 && long <= 1 && much < least) { least = much; best = named(d.by, now) }
      }
      return best
    },
    /** Whether a loose piece that hit a living thing at a place leaves a mark on it: not when whoever brought it down cannot hurt the one at its wheel. (To run into rubble is no blow of anyone's, so nobody is in a fight by it.) */
    marks(thing: string, at: readonly number[], now = Date.now()): boolean { const d = coverOf(thing, now); return !d || self.may(self.whose(at, now), d, now) },
    ownerOf,
    /** Two living things met. What nobody drives is the doing of whoever ran into it. */
    met(one: string, two: string, now = Date.now()) {
      const a = driver(one), b = driver(two)
      if (a && b) { if (a !== b && self.may(a, b, now) && self.may(b, a, now)) judge.hurt(a, b, now) } else if (a || b) drove.set(a ? two : one, { by: (a ?? b)!, t: now })
    },
    /** Whether a shot of someone's is to be done at all: one at, or through, a car another drives, whom they cannot hurt, is not. */
    reaches(by: string | null, shot: Shot, now = Date.now()) {
      const at = shot[0] === WAVE || shot[0] === FIRE ? shot.slice(1, 4) : null, line = lineOf(shot)
      // (What flies and burns goes through a car the core lets pass: only a passive player's own is to be looked at here.)
      const looks = judge.isPassive(by, now) || !core().living_spare
      for (const [id, a] of alive) {
        const d = coverOf(id, now)
        if (!d || d === by) continue
        const middle = middleOf(a), wide = wideOf(a)
        const struck = shot[0] === DENT || shot[0] === PANE || shot[0] === TYRE ? shot[1] === id
          : shot[0] === BLADE ? shot[1] === a.body
          : !middle || !looks ? false
          : at ? Math.hypot(at[0] - middle[0], at[1] - middle[1], at[2] - middle[2]) < wide + (shot[0] === WAVE ? shot[4] : 20)
          : line && (shot[0] === ROUND || shot[0] === LASER) ? near(line, middle) < wide : false
        if (struck && !self.may(by, d, now)) return false
      }
      if (at) self.did(by, at, shot[0] === WAVE ? shot[4] : undefined, now)
      else if (line && shot[0] === ROUND) self.did(by, line.from.map((v, k) => v + line.way[k] * shot[8]), undefined, now)
      flies(by, shot, now)
      return true
    },
    /** Does something of someone's at a place (a blast in the core) with the cars near it let be whose drivers they cannot hurt. */
    sparingFrom<T>(by: Doer, at: readonly number[], radius: number, act: () => T, now = Date.now()): T {
      const kept: number[] = []
      for (const [id, a] of alive) {
        const d = coverOf(id, now), middle = a.pose?.at
        if (!d || !a.body || spared.get(a.body) || !middle || Math.hypot(at[0] - middle[0], at[1] - middle[1], at[2] - middle[2]) > radius * 3 + 60 || self.may(by, d, now)) continue
        sparing(a.body, 1); kept.push(a.body)
      }
      try { return act() } finally { for (const b of kept) sparing(b, 0) }
    },
    /** Ten times a second: whose passive mode is over, who drives what, and what the core is to let pass. */
    step(now = Date.now()) {
      for (const by of judge.sweep(now)) { const p = folk.get(by); if (p) tell(p) }
      // (Lying down, as their own page says it of their figure: a fall nobody gave them.)
      for (const p of folk.values()) if (((p.act?.f ?? 0) & LIES) !== 0 && player(p.by)) fell.set(p.by, now)
      for (const [by, t] of fell) if (now - t >= FELL) fell.delete(by)
      for (const [by, t] of up) if (now - t >= FADES) up.delete(by)
      self.cover(now)
    },
    /** What the core is to let pass as of now: ten times a second, and at once when anybody has changed seats. */
    cover(now = Date.now()) {
      const seen = new Set<number>()
      const want = (body: number, on: boolean) => {
        if (!body) return
        seen.add(body)
        if (on === !!spared.get(body)) return
        sparing(body, on ? 1 : 2)
        if (on) spared.set(body, true); else spared.delete(body)
      }
      for (const [id, a] of alive) {
        const d = driver(id), at = a.pose?.at, last = drove.get(id)
        if (d) drove.set(id, { by: d, t: now, at, moved: now })
        else if (last?.at && (now - last.t >= COASTS || ruled(id))) last.at = undefined
        else if (last?.at && at && Math.hypot(at[0] - last.at[0], at[1] - last.at[1], at[2] - last.at[2]) > STILL) { last.at = at; last.moved = now }
        else if (last?.at && now - last.moved! > ROLLS) last.at = undefined
        const by = coverOf(id, now)
        want(a.body, by !== null && judge.isPassive(by, now))
      }
      for (const id of drove.keys()) if (!alive.has(id)) drove.delete(id)
      for (const p of folk.values()) if (player(p.by)) want(ghostOf(p.by), judge.safe(p.by, now))
      for (const body of spared.keys()) if (!seen.has(body)) spared.delete(body)
    },
    /** The core was swapped: its bodies have other numbers, and it has been told nothing. */
    recored() { spared.clear() },
  }
  return self
}
/** How near a line passes a place (cells). Its way may be a little longer or shorter than one, and at 250 cells that is 5 cells. */
function near({ from, way: told }: Line, at: readonly number[]) {
  const long = Math.hypot(...told) || 1, way = told.map((v: number) => v / long), to = at.map((v, k) => v - from[k]), along = Math.max(0, to[0] * way[0] + to[1] * way[1] + to[2] * way[2])
  return Math.hypot(...to.map((v, k) => v - way[k] * along))
}

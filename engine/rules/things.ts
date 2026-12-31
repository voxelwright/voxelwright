// Living things, as a rule has them (#264, the BODIES lane): for the world's process.
//
// A rule is told the living things near people (`world.things`: each by the id of its record, which stays, what
// it is, where, which way it faces, how fast it goes) and drives one as a rider does (`world.drive`): how hard
// forward or back, which way it turns, up or down, a jump. What a rule asks is held until it asks otherwise or is
// taken out, for a rule is told the time only twice a second and a rider's word lasts one. Someone riding it from
// a page has it while they ride: their hands are on it, the rule's word waits.
//
// And who rides: a rule puts someone in a living thing's seat (`world.seat`): one of its actors, who then goes
// where the thing goes, sitting; or someone at a page, whose page gets them on as if they had asked. A page that
// gets on or off by itself says so. Rules hear `ride` either way, and `world.things` says who is on what.
//
// And a rule brings a living thing into the world itself (`world.thing`): one of a small kept set (rules/kept.ts:
// a kart, a car, a broom, a craft), set down where it says, facing as it says, in a colour; there at once, with
// no model. It is the rule's to take away again, and goes when the rule does.
//
// And what a fair start and a finish need. A rule holds a thing still whoever drives it (`world.drive(id, {hold:
// true})`: it stands where it is and nobody's hands move it, a rider's from a page neither), and it draws lines
// and places (`world.line`) and hears `crossed` when a living thing or a person goes over one or in or out of
// one: which, which way, where, how fast, and when to the hundredth of a second (worked back along the step it
// was crossed in). Laps, a finish and a checkpoint are then the rule's own numbers.
//
// And how much a thing takes, and how it goes, are numbers a rule sets on what it brought (`world.thing(id,
// {tough, top, power, grip, steer, jump})`): the motor's own. A thing that loses more speed in one step than its
// `tough` breaks (and its rule hears `broke`); one tough enough stops or glances off. With `for: seconds` the
// numbers go back by themselves: something picked up that makes a kart faster, or slippery, for a while.
//
// And a thing is given somewhere to go (`world.drive(id, {to})`): a place, or a course of places, once or round
// and round. The world's process steers it there ten times a second, as it walks an actor to its `to`: it turns
// towards the next place, eases off for a sharp turn, goes round a living thing that is in its way ahead and
// slows behind one it is closing on, and stops for a person on foot. The rule sets the course and the pace; it
// does not steer. What a person rides is the person's: a course waits while they drive.
//
// And nothing on wheels stays wedged. A thing that is asked to go, by a rider or a rule, and makes no way for a
// second and a half (on a kerb, against a wall, pinned by another, on its roof) is set back on its wheels where
// it last went freely, facing as it did then: what a racing game does, and fair to the one driving.
//
// Other racers, a landing craft, a getaway car are a rule driving living things: nothing here knows those words.

import { KEPT } from './kept.ts'
import { canBoard, seatOf as seatNamed, SEATS, seatsOf } from './car-seats.ts'
import type { CarRadio } from '../page/link.ts'
import type { Motor } from '../page/living/types.ts'
import type { Alive, Folk, Ground, Happen, Hear, Living, Person, Quat, RuleRef, Stand, TellPerson, Vec3, Want, Wrong } from './records.ts'

/** A living thing as a rule is told of it (`world.things`). */
export type Nearby = {
  id: string; name: string; scheme: string; at: number[]; yaw: number; speed: number; awake: boolean; upright: boolean
  mine?: boolean; driven?: boolean; held?: boolean; to?: Ground | undefined; own?: string; seats: number; riders?: (string | undefined)[]; near: number | null
} & Partial<Record<keyof typeof TUNE, number>>
/** One of the kept living things (kept.ts), as it is made in a colour. */
export type Kept = ReturnType<typeof KEPT[keyof typeof KEPT]>
/** A kept thing to be brought to life, its low corner at `low`. `done` is told how it came out, when that is not known at once. */
export interface Bring { id: string; rule: string; thing: Kept; low: Vec3; yaw: number | undefined; done: (ok: boolean, why?: string) => void }
/** What the world's process gives `things`. */
export interface ThingsOptions {
  alive: Alive
  folk: Folk
  drive: (thing: Living, go: number, turn: number, rise: number, jump: boolean) => unknown
  tell: TellPerson
  happen: Happen
  stand: Stand
  changed: () => void
  bring: (ask: Bring) => boolean | 'pending'
  take: (id: string) => void
  place: (thing: Living, at: Vec3, rot: Quat) => void
  hear: Hear
  retune: (thing: Living, motor: Motor) => void
  clock?: () => number
  rate?: () => number
  sampled?: (p: Person, thing: string) => void
  reseated?: () => void
}
/** The places a rule sends a thing to, which it makes for, and how it is getting on. */
interface Course { points: Ground[]; n: number; loop: boolean; pace: number; still?: number | undefined; back?: number | undefined }
/** What a rule asked a thing to do. */
interface Driven { rule: string; go: number; turn: number; rise: number; jump: boolean; said: number; course: Course | undefined; lastGo?: number }
/** A rule's line, or its place. */
type Line = { rule: string; id: string } & ({ from: Ground; to: Ground; at?: undefined; within?: undefined } | { at: Ground; within: number; from?: undefined; to?: undefined })
/** Who is on a thing: in which of its places, by what name, and the rule that put them there, if one did. */
interface Sitting { thing: string; rule: string | undefined; name: string; n: number; as: string | undefined; radio?: CarRadio | undefined }
/** How bringing a thing came out, or 'async': not yet known. */
type Brought = 'async' | { ok: boolean; why: string | undefined } | null

/** How many living things a rule may have brought into the world at once. */
const MADE_MOST = 16
/** How many lines and places a rule may have, and the longest a line and the widest a place (cells). */
const LINES_MOST = 32, LINE_LONG = 4000
/** The most places a course has, how near a place counts as reached (cells), how far ahead a thing looks for what is in its way and how wide (cells). */
/** How long a thing asked to go may make no way before it is set back where it last went freely (ms), how little counts as no way (cells), and how fast counts as going freely (cells a second). */
const WEDGED = 1500, NO_WAY = 5, FREELY = 25
const COURSE_MOST = 64, REACHED = 22, AHEAD = 90, ABREAST = 17
/** The motor's numbers a rule may set on a thing it brought, each a least and a most (cells and seconds; `tough` is the speed lost in one step that breaks it), and the longest a change may be for (seconds). */
const TUNE = { tough: [10, 2000], top: [0, 400], power: [0, 400], grip: [0.05, 3], steer: [0, 1.5], jump: [0, 300] }, FOR_MOST = 600
/** How near someone a living thing must be for a rule to be told of it (cells), how many it is told of, and how many one rule drives. */
const NEAR = 1500, TOLD_MOST = 32, DRIVEN_MOST = 32
/** Which way a thing's front points in its own cells, by its motor's `front`. */
const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const turned = (q: Quat, v: readonly number[]): Vec3 => {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx]
}
const axis = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0)

/** The world-wide id of a living thing a rule brought: `${rule}-${id}`, cut to 40 characters. */
export const thingId = (rule: string, id: string) => `${rule}-${id}`.slice(0, 40)

/**
 * @param alive  the living things by their record's id: {body, controls, name, pose: {at, rot}, speed, awake, ridden}
 * @param folk   everyone with a body: {by, rule?, at}
 * @param drive  tells the core what a thing is to do: (thing, go, turn, rise, jump)
 * @param tell   says a body again to every page, as it now is
 * @param happen something happened that rules may hear
 * @param stand  the height of somewhere to stand at (x, z), or null
 * @param changed  who a rule has seated at a page has changed: their pages are to be told
 * @param bring  brings a kept thing to life: ({id, rule, thing, low, yaw}) => whether it lives
 * @param take   takes a living thing out of the world, by its id
 * @param place  puts a living thing at a place, turned so, and still: (thing, at, rot)
 * @param hear   one rule hears something: (rule id, event, e)
 * @param retune gives a living thing a motor of these numbers: (thing, motor)
 * @param reseated  somebody has got on a thing, off it or into another of its seats
 */
export function things({ alive, folk, drive, tell, happen, stand, changed, bring, take, place, hear, retune, clock, rate, sampled = () => {}, reseated = () => {} }: ThingsOptions) {
  const simTime = (now: number) => (typeof clock === 'function' ? clock() : now)
  /** By thing: the numbers its rule set on it for good, and those set for a while with when they end. */
  const tuned = new Map<string, { set: Record<string, number>; timed: { keys: Record<string, number>; until: number }[] }>()
  /** A thing's motor as it now is: as it was made, then what was set for good, then each change for a while. */
  const motorOf = (id: string): Motor | undefined => { const a = alive.get(id), t = tuned.get(id); return a && { ...a.controls.motor, ...(t?.set ?? {}), ...Object.assign({}, ...(t?.timed ?? []).map((c) => c.keys)) } }
  const tune = (id: string) => { const a = alive.get(id); if (a && a.body) retune(a, motorOf(id)!) }
  /** By thing on wheels: where it last went freely (a short trail), and where and since when it has made no way though asked to go. */
  const going = new Map<string, { trail: { at: Vec3; rot: Quat; t: number }[]; at: Vec3 | null; since: number }>()
  /** By thing: the rule that holds it still, and where. */
  const stilled = new Map<string, { rule: string; at: Vec3 | null; rot: Quat | null }>()
  /** A rule's lines and places, by `rule/id`: {rule, id, from, to} or {rule, id, at, within}. And where everything was when last looked at, by thing or person. */
  const lines = new Map<string, Line>(), was = new Map<string, { at: number[]; t: number }>()
  const pair = (a: unknown): a is Ground | Vec3 => Array.isArray(a) && (a.length === 2 || a.length === 3) && a.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30)
  const flat = (a: Ground | Vec3): Ground => [a[0], a[a.length - 1]]
  /** How far along a step from p to q something went over a line or a place's edge (0 to 1) and which way, or null. */
  const over = (l: Line, p: number[], q: number[]) => {
    if (l.at) {
      const dp = Math.hypot(p[0] - l.at[0], p[1] - l.at[1]), dq = Math.hypot(q[0] - l.at[0], q[1] - l.at[1])
      if ((dp <= l.within) === (dq <= l.within)) return null
      return { t: dp === dq ? 0 : Math.max(0, Math.min(1, (l.within - dp) / (dq - dp))), way: dq <= l.within ? 'in' : 'out' }
    }
    // Which side of the line each end of the step is on, and where along the line the step meets it.
    const d = [l.to[0] - l.from[0], l.to[1] - l.from[1]], sp = d[0] * (p[1] - l.from[1]) - d[1] * (p[0] - l.from[0]), sq = d[0] * (q[1] - l.from[1]) - d[1] * (q[0] - l.from[0])
    if ((sp > 0) === (sq > 0) || sp === sq) return null
    const t = sp / (sp - sq), x = p[0] + (q[0] - p[0]) * t, z = p[1] + (q[1] - p[1]) * t, along = ((x - l.from[0]) * d[0] + (z - l.from[1]) * d[1]) / (d[0] * d[0] + d[1] * d[1])
    return along < 0 || along > 1 ? null : { t, way: sq > 0 ? 1 : -1 }
  }
  /** By thing: the rule that brought it into the world. */
  const made = new Map<string, string>()
  /** Things currently waiting for async bring (released worlds) before entering `alive`. */
  const pending = new Map<string, object>()
  /** A living thing by the id a rule gives: the rule's own word for one it made (sliced to 40 chars), or the world's own. */
  const find = (rule: string, id: unknown) => {
    if (typeof id !== 'string') return null
    const own = thingId(rule, id)
    return alive.has(own) ? own : alive.has(id) ? id : null
  }
  /** By person (the name the world knows them by): the thing they ride, and the rule that put them there, if one did. */
  const seats = new Map<string, Sitting>()
  const idOf = (p: Person, rule: string) => (p.rule === rule ? p.short : p.by)
  /** Someone is on a thing, or off it: rules hear, and one who gets off is set down beside it. */
  const ride = (by: string, thing: string | null, rule: string | undefined, now: number, as?: string) => {
    const p = folk.get(by), was = seats.get(by)
    if (was && (!thing || was.thing !== thing)) {
      seats.delete(by)
      const a = alive.get(was.thing)
      if (p) {
        p.riding = undefined
        if (p.move?.seat) p.move = undefined
        if (a?.pose && (p.rule || p.seat)) { const x = a.pose.at[0] + 14, z = a.pose.at[2]; p.at = [x, stand(Math.round(x), Math.round(z)) ?? a.pose.at[1], z] }
        tell(p)
      }
      happen('ride', { by, name: p?.name ?? was.name ?? by, thing: was.thing, on: false })
    }
    if (thing && p && alive.has(thing) && seats.get(by)?.thing !== thing) {
      seats.set(by, { thing, rule, name: p.name, ...sit(thing, as) })
      p.riding = thing; p.lostRide = undefined
      p.follow = undefined; p.goal = null; p.path = undefined
      happen('ride', { by: p.by, name: p.name, thing, on: true })
    }
    reseated()
  }
  /** Which place someone takes, and what it is called: the one asked for (`as`), else the first that is free. */
  const sit = (thing: string, as: string | undefined) => {
    const c = alive.get(thing)!.controls, first = free(thing), named = as && seatNamed(c, as)
    // (Whoever has the wheel is the driver wherever a rule's own people left them a place.)
    const n = named && !taken(thing, named.n) ? named.n : first
    return { n, as: as ?? seatsOf(c).find((s) => s.n === n)?.seat }
  }
  const taken = (thing: string | null, n: number, by?: string) => [...seats].some(([who, s]) => who !== by && s.thing === thing && s.n === n)
  /** The first seat of a thing that nobody is in, and whether there is one. */
  const free = (thing: string) => { let n = 0; while (taken(thing, n)) n++; return n }
  const room = (thing: string) => free(thing) < (alive.get(thing)?.controls.seats?.length ?? 1)
  /** Whether another non-rule person (a page or agent seat) is already driving `thing`: one in a passenger seat (#2447) is not. */
  const drivenByOther = (thing: string | null, by: string) => {
    for (const [who, s] of seats) {
      if (who === by || s.thing !== thing || (!s.rule && s.as !== 'driver')) continue
      const p = folk.get(who)
      if (p && !p.rule) return true
    }
    return false
  }
  /** Someone who sits in a thing takes another of its seats. Whoever is told of them hears the new place at once. */
  const move = (by: string, as: string) => { const s = seats.get(by)!, p = folk.get(by); s.n = -1; s.radio = undefined; Object.assign(s, sit(s.thing, as)); if (p) { p.carried = true; tell(p) } reseated() }
  /** Who is on a thing, as a rule is told them. */
  const riders = (thing: string, rule: string) => [...seats].filter(([, s]) => s.thing === thing).map(([by]) => folk.get(by)).filter(Boolean).map((p) => idOf(p!, rule))
  /** By thing: the rule that drives it and what it asked. */
  const held = new Map<string, Driven>()
  return {
    /** The living things near people, and every one this rule drives however far off: nearest first. */
    near(rule: string) {
      const out: Nearby[] = []
      for (const [id, a] of alive) {
        if (!a.pose) continue
        let far = Infinity
        for (const p of folk.values()) if (p.rule !== '~') far = Math.min(far, Math.hypot(p.at[0] - a.pose.at[0], p.at[2] - a.pose.at[2]))
        const mine = held.get(id)?.rule === rule
        if (far > NEAR && !mine) continue
        const f = turned(a.pose.rot, FRONTS[a.controls.motor.front] ?? FRONTS[0]), up = turned(a.pose.rot, [0, 1, 0])
        out.push({ id, name: a.name || '', scheme: a.controls.scheme, at: a.pose.at.map(Math.round), yaw: Number(Math.atan2(f[0], -f[2]).toFixed(2)), speed: Math.round(a.speed ?? 0), awake: !!a.awake, upright: up[1] > 0.5, ...(mine ? { mine: true } : held.has(id) ? { driven: true } : {}), ...(stilled.has(id) ? { held: true } : {}), ...(mine && held.get(id)!.course ? { to: held.get(id)!.course!.points[held.get(id)!.course!.n] } : {}), ...(made.get(id) === rule ? { own: id.slice(rule.length + 1), ...Object.fromEntries(Object.keys(TUNE).map((k) => [k, motorOf(id)![k as keyof typeof TUNE]])) } : {}), seats: a.controls.seats?.length ?? 1, ...(riders(id, rule).length ? { riders: riders(id, rule) } : {}), near: Number.isFinite(far) ? Math.round(far) : null })
      }
      return out.sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0) || (a.near ?? Infinity) - (b.near ?? Infinity)).slice(0, TOLD_MOST)
    },
    /** `world.drive(id, {go, turn, rise, jump})`: what a living thing is to do, until told otherwise; {free: true} lets it go. */
    drive(rule: RuleRef, w: Want, now: number, wrong: Wrong) {
      const id = find(rule.id, w.id), a = id && alive.get(id)
      if (!a) return wrong('world.drive is for a living thing: an id of world.things')
      const was = held.get(id)
      if (was && was.rule !== rule.id) return wrong('that living thing is another rule\'s to drive')
      if (w.free === true) { if (was) { held.delete(id); drive(a, 0, 0, 0, false) } if (stilled.get(id)?.rule === rule.id) stilled.delete(id); return }
      // Held still, whoever drives it; let go again with hold: false. Only the rule that holds it lets it go.
      if (w.hold !== undefined) {
        const s = stilled.get(id)
        if (s && s.rule !== rule.id) return wrong('that living thing is held still by another rule')
        if (w.hold === true) { if (!s && a.pose) stilled.set(id, { rule: rule.id, at: [...a.pose.at], rot: [...a.pose.rot] }); else if (!s) stilled.set(id, { rule: rule.id, at: null, rot: null }) }
        else if (w.hold === false) stilled.delete(id)
        else return wrong('whether a thing is held still is hold: true or false')
        if (w.go === undefined && w.turn === undefined && w.rise === undefined && w.jump === undefined && w.to === undefined) return
      }
      if (!was && [...held.values()].filter((h) => h.rule === rule.id).length >= DRIVEN_MOST) return wrong(`a rule drives at most ${DRIVEN_MOST} living things at once`)
      const h: Driven = { rule: rule.id, go: axis(w.go ?? was?.go), turn: axis(w.turn ?? was?.turn), rise: axis(w.rise ?? was?.rise), jump: w.jump === true, said: 0, course: was?.course }
      // Somewhere to go: a place or a course of them; to: null ends it. Told go or turn outright, the rule steers again.
      if (w.to === null || ((w.go !== undefined || w.turn !== undefined) && w.to === undefined)) h.course = undefined
      else if (w.to !== undefined) {
        const points = pair(w.to) ? [flat(w.to)] : Array.isArray(w.to) && w.to.length >= 1 && w.to.length <= COURSE_MOST && w.to.every(pair) ? w.to.map(flat) : null
        if (!points) return wrong(`where a thing is to go is to: [x, z], or a course of up to ${COURSE_MOST} of them: [[x, z], ...]`)
        h.course = { points, n: 0, loop: w.loop === true, pace: Number.isFinite(w.pace) ? Math.max(0.1, Math.min(1, w.pace as number)) : 1 }
        h.go = 0; h.turn = 0
      }
      if (h.course && Number.isFinite(w.pace)) h.course.pace = Math.max(0.1, Math.min(1, w.pace as number))
      held.set(id, h)
    },
    /** Four times a second: what each rule asked of its things is said to the core again, as a rider's hands would. */
    step(now: number) {
      const sim = simTime(now)
      let any = false
      for (const [id, h] of held) {
        const a = alive.get(id)
        if (!a) { held.delete(id); continue }
        if (now - (a.ridden ?? -Infinity) < 1000 || stilled.has(id)) continue
        // On a course the world steers, every time it looks: where the next place is from where the thing faces.
        if (h.course && a.pose) {
          const c = h.course, f = turned(a.pose.rot, FRONTS[a.controls.motor.front] ?? FRONTS[0]), long = Math.hypot(f[0], f[2]) || 1, ahead = [f[0] / long, f[2] / long], right = [-ahead[1], ahead[0]]
          let to = c.points[c.n], dx = to[0] - a.pose.at[0], dz = to[1] - a.pose.at[2]
          // Reached, or passed: a place close by that is now behind it is not turned back for (it circled one for ever).
          if (Math.hypot(dx, dz) < REACHED || (Math.hypot(dx, dz) < REACHED * 3 && dx * ahead[0] + dz * ahead[1] < 0)) {
            c.n++
            if (c.n >= c.points.length) {
              if (c.loop) c.n = 0
              else { h.course = undefined; h.go = 0; h.turn = 0; h.lastGo = 0; drive(a, 0, 0, 0, false); hear(h.rule, 'arrived', { thing: id, ...(made.get(id) === h.rule ? { own: id.slice(h.rule.length + 1) } : {}), at: a.pose.at.map(Math.round) }); any = true; continue }
            }
            to = c.points[c.n]; dx = to[0] - a.pose.at[0]; dz = to[1] - a.pose.at[2]
          }
          const far = Math.hypot(dx, dz) || 1, along = (dx * ahead[0] + dz * ahead[1]) / far, across = (dx * right[0] + dz * right[1]) / far
          let turn = Math.max(-1, Math.min(1, Math.atan2(across, along) * 1.6)), go = c.pace * (1 - 0.6 * Math.abs(turn))
          const speed = Math.abs(a.speed ?? 0), top = motorOf(id)?.top || 100
          // No faster than the turn can be made: into a sharp turn, or coming up to a place where the course turns sharply, it brakes first (it ran wide off the street at a hairpin).
          let fast = top * c.pace * (1 - 0.75 * Math.abs(turn))
          const next = c.points[c.n + 1] ?? (c.loop ? c.points[0] : null)
          if (next && far < 30 + speed * 0.5) { const nx = next[0] - to[0], nz = next[1] - to[1], nl = Math.hypot(nx, nz) || 1, bend = (nx * ahead[0] + nz * ahead[1]) / nl; if (bend < 0.6) fast = Math.min(fast, 22 + 30 * Math.max(0, bend)) }
          if (speed > fast + 8) go = speed > fast + 25 ? -1 : 0
          // What is in its way ahead: a living thing is gone round on the side with more room, and not run into from behind; a person on foot is stopped for.
          let nearest = Infinity
          for (const [other, b] of alive) {
            if (b === a || !b.pose || Math.abs(b.pose.at[1] - a.pose.at[1]) > 30) continue
            const rx = b.pose.at[0] - a.pose.at[0], rz = b.pose.at[2] - a.pose.at[2], on = rx * ahead[0] + rz * ahead[1], off = rx * right[0] + rz * right[1]
            // It looks further the faster it goes: a kart at its top speed is on what is 9 m ahead in two thirds of a second.
            const reach = AHEAD + speed * 1.2, closing = speed - Math.max(0, b.speed ?? 0)
            // How wide the other is, whichever way it stands: half its longer side, and half of this one's width beside it.
            const wide = (b.controls.size ? Math.max(b.controls.size[0], b.controls.size[2]) / 2 : 14) + 10
            if (on < 4 || on > reach || Math.abs(off) > Math.max(ABREAST, wide)) continue
            // It makes for a place beside what is in its way, a body's width clear, on the side it is already nearer; pulled only a little off its line it came back and clipped it.
            if (on < nearest) { nearest = on; turn = Math.max(-1, Math.min(1, Math.atan2(off + (off >= 0 ? -1 : 1) * (wide + 6), on) * 2.4)) }
            // Too near to get round at this speed: it brakes, and goes round slowly.
            // Coming up on what is dead ahead it slows to a speed it can still steer round at, braking only while it is faster than that (told to back off outright, it went to and fro a long way short).
            if (Math.abs(off) < 12 && on < 30 + closing * 0.9) { const safe = Math.max(18, (on - 20) * 0.9); go = closing > safe + 8 ? -1 : Math.min(go, 0.3) }
            // Right behind what it cannot get round, it waits: it does not push.
            if (Math.abs(off) < 12 && on < 26) go = Math.min(go, 0)
          }
          for (const p of folk.values()) {
            if (p.riding || p.rule === '~' || Math.abs(p.at[1] - a.pose.at[1]) > 25) continue
            const rx = p.at[0] - a.pose.at[0], rz = p.at[2] - a.pose.at[2], on = rx * ahead[0] + rz * ahead[1], off = rx * right[0] + rz * right[1]
            if (on > 4 && on < 20 + speed * 0.6 && Math.abs(off) < 10) go = speed > 15 ? -1 : 0
          }
          // Asked to go and making no way (against a kerb, a parked car, another kart): it backs out for a second, turned the other way, and tries again.
          if (go > 0.1 && speed < 4) { c.still = (c.still ?? sim); if (sim - c.still > 900) { c.back = sim + 1100; c.still = undefined } } else c.still = undefined
          // (None is not more than any time.)
          if ((c.back as number) > sim) { go = -0.8; turn = -turn } else c.back = undefined
          h.lastGo = go
          drive(a, go, turn, 0, false)
          any = true
          continue
        }
        if (now - h.said < 250) continue
        h.said = now
        // One that sleeps and is asked nothing is left asleep.
        if (!h.go && !h.turn && !h.rise && !h.jump && !a.awake) continue
        drive(a, h.go, h.turn, h.rise, h.jump)
        h.jump = false
        any = true
      }
      return any
    },
    /** `world.line(id, {from, to})` or `world.line(id, {at, within})`: a line or a place the rule hears things and people cross; from: null takes it away. */
    line(rule: RuleRef, w: Want, now: number, wrong: Wrong) {
      if (typeof w.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(w.id)) return wrong('a line has an id of the rule\'s own: lower-case letters, digits and dashes, up to 24')
      const key = `${rule.id}/${w.id}`
      if (w.from === null || w.at === null) { lines.delete(key); return }
      if (!lines.has(key) && [...lines.values()].filter((l) => l.rule === rule.id).length >= LINES_MOST) return wrong(`a rule has at most ${LINES_MOST} lines and places`)
      if (pair(w.from) && pair(w.to)) {
        const from = flat(w.from), to = flat(w.to), long = Math.hypot(to[0] - from[0], to[1] - from[1])
        if (!(long >= 1 && long <= LINE_LONG)) return wrong(`a line is from one place to another, 1 to ${LINE_LONG} cells long`)
        lines.set(key, { rule: rule.id, id: w.id, from, to })
      // (`Number.isFinite` says that `within` is a number.)
      } else if (pair(w.at) && Number.isFinite(w.within) && (w.within as number) >= 1 && (w.within as number) <= LINE_LONG) lines.set(key, { rule: rule.id, id: w.id, at: flat(w.at), within: w.within as number })
      else wrong(`a line is {from: [x, z], to: [x, z]}, or a place {at: [x, z], within: 1 to ${LINE_LONG}}`)
    },
    /** Ten times a second: what is held still stands where it was held, and whatever went over a line since the last look is told to the line's rule. */
    watch(now: number) {
      const sim = simTime(now), paused = rate?.() === 0
      for (const [id, s] of stilled) {
        const a = alive.get(id)
        if (!a) { stilled.delete(id); continue }
        if (!a.pose) continue
        if (!s.at) { s.at = [...a.pose.at]; s.rot = [...a.pose.rot]; continue }
        // Let fall to where it rests, then kept there: only a thing that has gone along the ground is put back.
        if (Math.hypot(a.pose.at[0] - s.at[0], a.pose.at[2] - s.at[2]) > 0.3) place(a, [s.at[0], a.pose.at[1], s.at[2]], s.rot!)
      }
      // Nothing on wheels stays wedged: asked to go and making no way, it is set back where it last went freely.
      if (!paused) for (const [id, a] of alive) {
        if (!a.pose || !a.controls.motor.feet.length || stilled.has(id)) { going.delete(id); continue }
        const g = going.get(id) ?? going.set(id, { trail: [], at: null, since: sim }).get(id)!, h = held.get(id)
        const up = turned(a.pose.rot, [0, 1, 0])[1]
        const asked = now - (a.ridden ?? -Infinity) < 700 ? a.asked ?? 0 : h ? (h.course ? (up <= 0.5 ? 1 : h.lastGo ?? 0) : h.go) : 0
        if (Math.abs(a.speed ?? 0) > FREELY && up > 0.8) { g.trail.push({ at: [...a.pose.at], rot: [...a.pose.rot], t: sim }); while (g.trail.length > 1 && sim - g.trail[1].t > 900) g.trail.shift() }
        if (Math.abs(asked) < 0.3 || !g.at || Math.hypot(a.pose.at[0] - g.at[0], a.pose.at[2] - g.at[2]) > NO_WAY) { g.at = [...a.pose.at]; g.since = sim; continue }
        if (sim - g.since < WEDGED) continue
        // Back where it was going freely the best part of a second before, lifted a little, level, facing as it faced; with nowhere remembered, lifted where it is and levelled.
        const base = FRONTS[a.controls.motor.front] ?? FRONTS[0]
        const back = g.trail[0], f = turned((back ?? a.pose).rot, base)
        const half = (Math.atan2(-f[2], f[0]) - Math.atan2(-base[2], base[0])) / 2
        place(a, back ? [back.at[0], back.at[1] + 3, back.at[2]] : [a.pose.at[0], a.pose.at[1] + 6, a.pose.at[2]], [0, Math.sin(half), 0, Math.cos(half)])
        g.at = null; g.since = sim; g.trail = back ? [back] : []
      }
      // A change for a while that has run out: the thing's numbers go back.
      for (const [id, t] of tuned) {
        if (!alive.has(id) && !pending.has(id)) { tuned.delete(id); continue }
        const still = t.timed.filter((c) => c.until > sim)
        if (still.length !== t.timed.length) { t.timed = still; tune(id) }
      }
      if (!lines.size) { if (was.size) was.clear(); return }
      const seen = new Set<string>()
      const look = (key: string, at: number[], e: (rule: string) => Record<string, unknown>) => {
        seen.add(key)
        const p = was.get(key), q = [at[0], at[2]]
        was.set(key, { at: q, t: now })
        if (!p || now - p.t > 1000) return
        for (const l of lines.values()) {
          const o = over(l, p.at, q)
          if (!o) continue
          const dt = (now - p.t) / 1000, x = p.at[0] + (q[0] - p.at[0]) * o.t, z = p.at[1] + (q[1] - p.at[1]) * o.t
          hear(l.rule, 'crossed', { line: l.id, ...e(l.rule), way: o.way, at: [Math.round(x), Math.round(at[1]), Math.round(z)], speed: Math.round(Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) / Math.max(dt, 0.001)), when: Number(((p.t + (now - p.t) * o.t) / 1000).toFixed(2)) })
        }
      }
      for (const [id, a] of alive) if (a.pose) look(`t:${id}`, a.pose.at, (rule) => ({ thing: id, ...(made.get(id) === rule ? { own: id.slice(rule.length + 1) } : {}), ...(riders(id, rule).length ? { riders: riders(id, rule) } : {}) }))
      // People too, on foot: one who rides is told with what they ride.
      for (const p of folk.values()) if (p.rule !== '~' && !p.riding) look(`p:${p.by}`, p.at, (rule) => ({ who: idOf(p, rule), name: p.name }))
      for (const key of was.keys()) if (!seen.has(key)) was.delete(key)
    },
    /** A living thing broke: the rule that brought it hears, and it is the rule's no longer. */
    broke(id: string) { const rule = made.get(id); held.delete(id); stilled.delete(id); tuned.delete(id); if (rule) { made.delete(id); hear(rule, 'broke', { thing: id, own: id.slice(rule.length + 1) }) } },
    /** Whether a thing is held still: then nobody's hands move it. */
    held: (id: string) => stilled.has(id),
    /** Whether a rule drives a thing, or holds it still. */
    ruled: (id: string) => held.has(id) || stilled.has(id),
    /** `world.thing(id, {like, at, yaw, colour})`: brings one of the kept living things into the world; like: null takes it away. */
    // (`error`: what the rule last got wrong, shown with it.)
    thing(rule: RuleRef & { error?: string }, w: Want, now: number, wrong: Wrong) {
      if (typeof w.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,15}$/.test(w.id)) return wrong('a thing a rule brings has an id of its own: lower-case letters, digits and dashes, up to 16')
      const id = thingId(rule.id, w.id)
      if (w.like === null) { if (made.get(id) === rule.id) { made.delete(id); pending.delete(id); held.delete(id); tuned.delete(id); stilled.delete(id); take(id) } return }
      // One it brought, given numbers: how much it takes and how it goes; null puts a number back as it was made.
      if (made.get(id) === rule.id && (alive.has(id) || pending.has(id)) && w.like === undefined) {
        const keys: Record<string, number> = {}, back: string[] = []
        for (const [key, [least, most]] of Object.entries(TUNE)) {
          if (w[key] === undefined) continue
          if (w[key] === null) { back.push(key); continue }
          if (typeof w[key] !== 'number' || !Number.isFinite(w[key]) || w[key] < least || w[key] > most) return wrong(`a thing's ${key} is a number from ${least} to ${most}`)
          keys[key] = w[key]
        }
        if (!Object.keys(keys).length && !back.length) return wrong(`what a rule sets on a thing it brought is one of ${Object.keys(TUNE).join(', ')} (and for: seconds, to have it go back by itself)`)
        if (w.for !== undefined && !(typeof w.for === 'number' && w.for > 0 && w.for <= FOR_MOST)) return wrong(`how long a change is for is seconds, up to ${FOR_MOST}`)
        const t = tuned.get(id) ?? tuned.set(id, { set: {}, timed: [] }).get(id)!
        for (const key of back) { delete t.set[key]; for (const c of t.timed) delete c.keys[key] }
        if (w.for !== undefined) { if (t.timed.length >= 8) t.timed.shift(); t.timed.push({ keys, until: simTime(now) + w.for * 1000 }) } else Object.assign(t.set, keys)
        return tune(id)
      }
      if (made.has(id) && !alive.has(id) && !pending.has(id)) made.delete(id)
      if (made.has(id) || alive.has(id)) return wrong(`"${w.id}" is in the world already: take it away first (like: null), or drive it where it is to be`)
      if (typeof w.like !== 'string' || !Object.hasOwn(KEPT, w.like)) return wrong(`what a rule can bring is like one of: ${Object.keys(KEPT).join(', ')}`)
      if (!Array.isArray(w.at) || w.at.length < 2 || w.at.length > 3 || !w.at.every((v) => Number.isFinite(v) && Math.abs(v) < 2 ** 30)) return wrong('where it is set down is at: [x, z]')
      if (w.yaw !== undefined && !Number.isFinite(w.yaw)) return wrong('which way it faces is yaw, in radians (as world.things says it)')
      if ([...made.values()].filter((r) => r === rule.id).length >= MADE_MOST) return wrong(`a rule has at most ${MADE_MOST} living things of its own in the world at once`)
      let colour = 0
      for (const ch of w.id) colour = (colour * 31 + ch.charCodeAt(0)) % 24
      // (`like` is one of KEPT's and `colour` a whole number: both checked.)
      const kept = KEPT[w.like as keyof typeof KEPT](Number.isInteger(w.colour) ? w.colour as number : colour)
      const x = Math.round(w.at[0]), z = Math.round(w.at[w.at.length - 1]), y = stand(x, z)
      if (y === null) return wrong('there is nowhere to stand it at that place')
      made.set(id, rule.id)
      const token = {}
      pending.set(id, token)
      let syncResult = null as Brought, settled = false
      const finish = (ok: boolean, why?: string) => {
        if (settled) return
        settled = true
        const isAsync = syncResult === 'async'
        if (syncResult === null) syncResult = { ok, why }
        if (pending.get(id) !== token) {
          if (ok && !pending.has(id) && made.get(id) !== rule.id) take(id)
          return
        }
        pending.delete(id)
        if (!ok) {
          if (made.get(id) === rule.id) { made.delete(id); held.delete(id); tuned.delete(id); stilled.delete(id) }
          if (isAsync) {
            const msg = why || 'it could not be brought to life there'
            rule.error = msg
            hear(rule.id, 'refused', { what: [{ do: 'thing', id: w.id, why: msg }] })
          }
          return
        }
        if (made.get(id) !== rule.id) { take(id); return }
        if (tuned.has(id)) tune(id)
      }
      const res = bring({ id, rule: rule.id, thing: kept, low: [x - (kept.size[0] >> 1), y + 1, z - (kept.size[2] >> 1)], yaw: w.yaw as number | undefined, done: finish })
      if (res === true) finish(true)
      else if (res === false) finish(false)
      else if (syncResult === null) syncResult = 'async'
      if (syncResult && syncResult !== 'async' && !syncResult.ok) return wrong(syncResult.why || 'it could not be brought to life there')
    },
    /** Re-applies any rule tuning onto a living thing after wake or core swap. */
    tune(id: string) { if (tuned.has(id)) tune(id) },
    /** `world.seat(who, {on: thing})`: puts someone on a living thing (an actor of this rule, or someone at a page); on: null gets them off. */
    seat(rule: RuleRef, w: Want, now: number, wrong: Wrong) {
      const p = typeof w.id === 'string' ? folk.get(`${rule.id}/${w.id}`) ?? folk.get(w.id) : null
      if (!p || (p.rule && p.rule !== rule.id) || p.rule === '~') return wrong('world.seat is for one of this rule\'s actors or someone at a page: an id of world.people')
      if (w.on === null) { ride(p.by, null, rule.id, now); if (!p.rule) changed(); return }
      const on = find(rule.id, w.on)
      if (!on) return wrong('what someone is seated on is on: a living thing (an id of world.things), or null to get them off')
      if (seats.get(p.by)?.thing !== on && !room(on)) return wrong('there is no seat left on that')
      ride(p.by, on, rule.id, now)
      if (!p.rule) changed()
    },
    /** Restores a kept actor's seat on restart, if the living thing still exists and has room. */
    restoreSeat(by: string, thing: string | null, rule: string | undefined, now: number) {
      if (!thing || !alive.has(thing) || !folk.has(by)) return false
      if (seats.get(by)?.thing !== thing && !room(thing)) return false
      ride(by, thing, rule, now)
      return true
    },
    /**
     * A page says it has got on a thing, or off. Returns why not, or ''. `as` is the seat it asks for (car-seats.ts); without
     * one it is the driver's. A passenger's seat (#2447) is had by whoever asks first and is near enough to a car that is
     * slow enough; someone who sits in the car already may move over at any speed, as when its driver has gone.
     */
    rides(by: string, thing: string, on: boolean, now: number, as: string | undefined) {
      if (!on) { if (seats.get(by)?.thing === thing) { ride(by, null, undefined, now); changed() } return '' }
      if (!alive.has(thing)) return 'no living thing of that id is in the world'
      if (as !== undefined && !SEATS.includes(as)) return 'there is no seat of that name'
      const has = seats.get(by), aboard = has?.thing === thing
      if (as === undefined || as === 'driver') {
        // (Someone a rule sat here says so with the page's own word, and keeps the place the rule gave.)
        if ((!aboard && !room(thing)) || ((!aboard || has.as !== 'driver') && !has?.rule && drivenByOther(thing, by))) return 'there is no seat left on that'
        if (!aboard) {
          // (As from any other seat, but at any speed: a car that rolls on may be jumped into. One of no known place, or whose asker has none, is had as before.)
          const a = alive.get(thing)!, p = folk.get(by), why = a.pose && p && !p.rule ? canBoard(a.controls, a.pose, 0, p.at) : ''
          if (why) return why
          ride(by, thing, undefined, now, 'driver')
        }
        else if (!has.rule && has.as !== 'driver') move(by, 'driver')
        return ''
      }
      const a = alive.get(thing)!, p = folk.get(by), seat = seatNamed(a.controls, as)
      if (!p) return 'nobody of that name is in the world, to take a seat'
      if (!seat) return 'there is no seat of that name on that'
      if (taken(thing, seat.n, by)) return 'someone has that seat'
      if (aboard) { if (!has.rule && has.as !== as) move(by, as); return '' }
      const why = a.pose ? canBoard(a.controls, a.pose, a.speed ?? 0, p.at) : 'there is no seat to take there yet'
      if (why) return why
      ride(by, thing, undefined, now, as)
      return ''
    },
    /** Whether anyone sits in a thing. */
    ridden: (id: string) => [...seats.values()].some((s) => s.thing === id),
    /** Sets a thing upright where it is, a little above the ground, facing as it faced. */
    level(id: string) {
      const a = alive.get(id)
      if (!a?.pose) return
      const base = FRONTS[a.controls.motor.front] ?? FRONTS[0], f = turned(a.pose.rot, base), half = (Math.atan2(-f[2], f[0]) - Math.atan2(-base[2], base[0])) / 2
      place(a, [a.pose.at[0], a.pose.at[1] + 6, a.pose.at[2]], [0, Math.sin(half), 0, Math.cos(half)])
    },
    /** What someone rides, if they ride. */
    seatOf: (by: string) => seats.get(by)?.thing ?? null,
    /** Who is at the wheel of a thing, or null. */
    driver(thing: string) { for (const [by, s] of seats) if (s.thing === thing && s.as === 'driver') return by; return null },
    /** The name of the seat they are in, if it is not the driver's: told with where they are. */
    passenger: (by: string) => { const as = seats.get(by)?.as; return as === 'driver' ? undefined : as },
    /** What the radio of the car someone drives plays (car-seats.ts `radioOf`): the driver's page says it, and it goes with where they are. */
    radio: (by: string) => seats.get(by)?.radio,
    tunes(by: string, thing: string, radio: CarRadio | undefined) { const s = seats.get(by), p = folk.get(by); if (!p || s?.thing !== thing || s.as !== 'driver') return; s.radio = radio; tell(p) },
    /** A silent page still rides on its own screen. It may return to that exact place, even at speed. */
    resume(by: string, thing: string | null, as: string, now: number) {
      // (No thing finds nothing.)
      const a = alive.get(thing as string), seat = a && seatNamed(a.controls, as)
      if (!seat || !folk.has(by) || seats.has(by) || taken(thing, seat.n) || (as === 'driver' && drivenByOther(thing, by))) return false
      ride(by, thing, undefined, now, as)
      return true
    },
    /** A page can steer only from the wheel. Local scripts may drive an unclaimed thing without a person. */
    steers: (by: string, thing: string | null) => {
      const s = seats.get(by)
      if (s) return s.thing === thing && (s.as === 'driver' || !!s.rule)
      return !folk.has(by) && !drivenByOther(thing, by)
    },
    /** Who a rule has seated on what, by person: for the pages of those at a page, which get them on. */
    seated: () => Object.fromEntries([...seats].filter(([by, s]) => s.rule && folk.get(by) && !folk.get(by)!.rule).map(([by, s]) => [by, s.thing])),
    /** Ten times a second: whoever rides is where their thing is, sitting, facing as it faces. */
    carry(now: number) {
      for (const [by, s] of seats) {
        const p = folk.get(by), a = alive.get(s.thing)
        if (!p || !a) {
          seats.delete(by)
          if (p) { p.riding = undefined; if (p.move?.seat) p.move = undefined; tell(p) }
          happen('ride', { by, name: p?.name ?? s.name ?? by, thing: s.thing, on: false })
          if (s.rule && (!p || !p.rule)) changed()
          continue
        }
        if (!a.pose) continue
        const f = turned(a.pose.rot, FRONTS[a.controls.motor.front] ?? FRONTS[0])
        // Their own seat, if the thing says where its seats are (from its low corner, in its own cells: its middle is taken for where its weight is); else its middle.
        const c = a.controls, seat = c.seats?.[s.n] ?? (s.as && s.as !== 'driver' ? seatNamed(c, s.as)?.at : undefined), off = seat && c.size ? turned(a.pose.rot, [seat[0] - c.size[0] / 2, seat[1] - c.size[1] / 2, seat[2] - c.size[2] / 2]) : [0, -3, 0]
        const at: Vec3 = [a.pose.at[0] + off[0], a.pose.at[1] + off[1], a.pose.at[2] + off[2]], yaw = Math.atan2(f[0], -f[2])
        const moved = Math.hypot(at[0] - p.at[0], at[1] - p.at[1], at[2] - p.at[2]) > 0.05 || Math.abs(yaw - p.yaw) > 0.01
        const enclosedCar = c.scheme === 'drive' && (c.size?.[1] ?? 0) >= 11
        if (!p.move?.seat) p.move = { n: (p.move?.n ?? 0) + 1, since: now, name: enclosedCar ? 'drive' : 'sit', long: 0.5, stays: true, seat: true }
        else if (!moved) {
          // Still there: their page goes on saying they are here, and what is told then is as of now (rules/sampled.ts).
          const n = p.sampled?.n
          if (!p.seat || p.carried) sampled(p, s.thing)
          // Said once, or a page would carry them on past a thing that has stopped.
          if (p.carried && p.sampled?.n !== n) { p.carried = false; tell(p) }
          continue
        }
        p.carried = true
        p.at = at; p.yaw = yaw; p.goal = null
        sampled(p, s.thing)
        tell(p)
      }
    },
    /** A rule is taken out: what it drove is let go, and whoever it seated at a page gets off. */
    dropped(rule: string) {
      for (const [id, h] of held) if (h.rule === rule) { held.delete(id); const a = alive.get(id); if (a) drive(a, 0, 0, 0, false) }
      for (const [id, r] of [...made]) if (r === rule) { made.delete(id); pending.delete(id); tuned.delete(id); take(id) }
      for (const [id, s] of [...stilled]) if (s.rule === rule) stilled.delete(id)
      for (const [key, l] of [...lines]) if (l.rule === rule) lines.delete(key)
      let any = false
      for (const [by, s] of [...seats]) if (s.rule === rule) { ride(by, null, rule, Date.now()); any = true }
      if (any) changed()
    },
  }
}

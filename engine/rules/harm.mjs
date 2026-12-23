// What happens between players in the world's process, brought before the judge (rules/passive.mjs, #2447): whose a blast,
// a car, a fire or a falling piece is, whom it reaches, and what the core is told to let pass. Whatever is to hurt a
// player through another one asks `strikes`, and nothing else decides.
//
// Whose it is: a blast and a shot come with a name. A car is its driver's, for a while after they jump out too, and what
// it shunts on is theirs with it. A piece that falls and a second bang are whoever's broke something near there last
// (`did`); with nobody to name, somebody's all the same (null), which harms no passive player.
//
// A car that a passive player drives is let through by everything that moves (core `living_spare`): cars, pieces, shots,
// blasts and fire. The world's own ground, walls and trees it meets as any car. Whoever is safe on foot is let through
// by cars. Where a core has no `living_spare` yet, the rest of this holds.
import { DENT, FIRE, LASER, lineOf, PANE, ROUND, BLADE, TYRE, WAVE } from './shots.mjs'
import { passives } from './passive.mjs'

/** How long a car nobody drives any more is its last driver's, and how long what somebody broke may still come down (ms). */
const COASTS = 15_000, FALLS = 60_000
/** How many such places are remembered. */
const PLACES = 96
/** How far from a blast of a radius what it brought down may land, and from a shot or a fire (cells). */
const reachOf = (radius) => 250 + radius * 25, SHOT_REACH = 150

/**
 * @param core    () => the world's core
 * @param folk    everyone with a body, by name (`rule` and `seat` on those nobody plays)
 * @param alive   the living things by their record's id: {body, controls, pose, size}
 * @param driver  who is at the wheel of a living thing, by its id, or null (rules/things.mjs)
 * @param ghostOf the core's ghost of someone, by name (rules/blows.mjs), or 0
 * @param tell    says a body again to every page
 */
export function harm({ core, folk, alive, driver, ghostOf, tell }) {
  const judge = passives()
  /** Who drove each thing last, and when. */
  const drove = new Map()
  /** Where something was broken or lit, whose doing, how far that reaches, and when: the newest last. */
  const places = []
  /** What the core was last told of each body, by its number. */
  const spared = new Map()
  const player = (by) => { const p = folk.get(by); return !!p && !p.rule && !p.seat }
  /** Whose the doing of a living thing is: whoever drives it, or did a moment ago. */
  const ownerOf = (thing, now) => { const d = driver(thing) ?? (now - (drove.get(thing)?.t ?? -Infinity) < COASTS ? drove.get(thing).by : null); return d }
  const sparing = (body, how) => { if (body) core().living_spare?.(body, how) }
  const self = {
    judge,
    /** Whether what `a` did reaches `b`, a player: `a` is a name, null for a player nobody can name, or false for no player's doing (a rule's, the world's), which reaches everyone. Asking says nothing of it having happened. */
    may: (a, b, now = Date.now()) => a === false || !player(b) || judge.mayHurt(a, b, now),
    /** As `may`; and if it does, it is a blow between two players. */
    strikes(a, b, now = Date.now()) {
      if (!self.may(a, b, now)) return false
      if (typeof a === 'string' && player(a) && player(b)) judge.hurt(a, b, now)
      return true
    },
    /** Someone asks: to go passive, to leave it, or says they are back from the hospital. */
    ask({ by, on, back }, now = Date.now()) {
      const p = folk.get(by)
      if (!p || !player(by)) return { error: 'nobody of that name is in the world', status: 409 }
      if (back) judge.arrived(by, now, true)
      const answer = on === undefined ? judge.stands(by, now) : judge.ask(by, on, now)
      if (on !== undefined) { self.step(now); tell(p) }
      return answer
    },
    /** How someone is told to every page: 1 passive, 2 while it ends, and nothing for everyone else. */
    told(by) { const s = judge.stands(by, Date.now()); return s.passive ? { passive: s.ends ? 2 : 1 } : {} },
    came: (by, now = Date.now()) => judge.arrived(by, now),
    left: (by) => judge.left(by),
    /** Somebody broke or lit something at a place, with a radius; none for a shot. */
    did(by, at, radius, now = Date.now()) {
      if (typeof by !== 'string') return
      const reach = radius === undefined ? SHOT_REACH : reachOf(radius), last = places[places.length - 1]
      // (A gun held on one spot is one doing.)
      if (last?.by === by && last.reach === reach && Math.hypot(last.at[0] - at[0], last.at[2] - at[2]) < 20) { last.t = now; return }
      places.push({ by, at: [at[0], at[1], at[2]], reach, t: now })
      if (places.length > PLACES) places.shift()
    },
    /** Whose doing it is that something came loose or went off at a place: the nearest in time and way, or null. */
    whose(at, now = Date.now()) {
      let best = null, least = 1
      for (const d of places) {
        const far = Math.hypot(d.at[0] - at[0], d.at[2] - at[2]) / d.reach, long = (now - d.t) / FALLS, much = (far + long) / 2
        if (far <= 1 && long <= 1 && much < least) { least = much; best = d.by }
      }
      return best
    },
    /** Whether a loose piece that hit a living thing at a place leaves a mark on it: not when whoever brought it down cannot hurt the one at its wheel. (To run into rubble is no blow of anyone's, so nobody is in a fight by it.) */
    marks(thing, at, now = Date.now()) { const d = driver(thing); return !d || self.may(self.whose(at, now), d, now) },
    ownerOf,
    /** Two living things met. What nobody drives is the doing of whoever ran into it. */
    met(one, two, now = Date.now()) {
      const a = driver(one), b = driver(two)
      if (a && b) { if (a !== b && self.may(a, b, now) && self.may(b, a, now)) judge.hurt(a, b, now) } else if (a || b) drove.set(a ? two : one, { by: a ?? b, t: now })
    },
    /** Whether a shot of someone's is to be done at all: one at, or through, a car another drives, whom they cannot hurt, is not. */
    reaches(by, shot, now = Date.now()) {
      const at = shot[0] === WAVE || shot[0] === FIRE ? shot.slice(1, 4) : null, line = lineOf(shot)
      // (What flies and burns goes through a car the core lets pass: only a passive player's own is to be looked at here.)
      const looks = judge.isPassive(by, now) || !core().living_spare
      for (const [id, a] of alive) {
        const d = driver(id)
        if (!d || d === by) continue
        const middle = (a.pose ?? a.born)?.at, wide = Math.hypot(...(a.size ?? [40, 16, 20])) / 2
        const struck = shot[0] === DENT || shot[0] === PANE || shot[0] === TYRE ? shot[1] === id
          : shot[0] === BLADE ? shot[1] === a.body
          : !middle || !looks ? false
          : at ? Math.hypot(at[0] - middle[0], at[1] - middle[1], at[2] - middle[2]) < wide + (shot[0] === WAVE ? shot[4] : 20)
          : line && (shot[0] === ROUND || shot[0] === LASER) ? near(line, middle) < wide : false
        // (Only what is told of the car itself says that it was hit.)
        if (struck && !((shot[0] === DENT || shot[0] === PANE || shot[0] === TYRE) ? self.strikes(by, d, now) : self.may(by, d, now))) return false
      }
      if (at) self.did(by, at, shot[0] === WAVE ? shot[4] : undefined, now)
      else if (line && shot[0] === ROUND) self.did(by, line.from.map((v, k) => v + line.way[k] * shot[8]), undefined, now)
      return true
    },
    /** Does something of someone's at a place (a blast in the core) with the cars near it let be whose drivers they cannot hurt. */
    sparingFrom(by, at, radius, act, now = Date.now()) {
      const kept = []
      for (const [id, a] of alive) {
        const d = driver(id), middle = a.pose?.at
        if (!d || !a.body || spared.get(a.body) || !middle || Math.hypot(at[0] - middle[0], at[1] - middle[1], at[2] - middle[2]) > radius * 3 + 60 || self.may(by, d, now)) continue
        sparing(a.body, 1); kept.push(a.body)
      }
      try { return act() } finally { for (const b of kept) sparing(b, 0) }
    },
    /** Ten times a second: whose passive mode is over, who drives what, and what the core is to let pass. */
    step(now = Date.now()) {
      for (const by of judge.sweep(now)) { const p = folk.get(by); if (p) tell(p) }
      const seen = new Set()
      const want = (body, on) => {
        if (!body) return
        seen.add(body)
        if (on === !!spared.get(body)) return
        sparing(body, on ? 1 : 2)
        if (on) spared.set(body, true); else spared.delete(body)
      }
      for (const [id, a] of alive) {
        const d = driver(id)
        if (d) drove.set(id, { by: d, t: now })
        want(a.body, !!d && player(d) && judge.isPassive(d, now))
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
/** How near a line passes a place (cells). */
function near({ from, way }, at) {
  const to = at.map((v, k) => v - from[k]), along = Math.max(0, to[0] * way[0] + to[1] * way[1] + to[2] * way[2])
  return Math.hypot(...to.map((v, k) => v - way[k] * along))
}

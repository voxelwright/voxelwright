// A hand up in a shared city (#2447): whoever a player, a fall or a car has knocked out lies there for a while
// (page/act.ts `OUT`), and anybody beside them can help them up. This says who helps whom, and when it is done.
//
// The helper's page says whom it helps with every telling of where it is (`h`, ten a second), for as long as the key is
// held: one lost on the way ends nothing and claims nothing, the next says it again. How long it has been going on is
// by the world's own clock, from the first telling in which all of it was so: the helper on their feet, on foot, where
// they say they are, and beside whoever lies there with no wall between. A telling in which it is not so ends it, and so
// does silence, and a blow. It begins from nothing then, and not before the key was let go of, so that a page which did
// not hear yet does not begin again by itself. A page that only claims to have helped has said nothing that counts.
//
// Whoever lies there says that they can be helped (`WAITS`): not once they have given up, and never from a page built
// before this, which could not get them up. Done, their page is told, and told again until it says they are up. Then
// they are safe for a little (rules/harm.mjs `helped`), and have not been to the hospital.
//
// Pure: the world is passed in, and times are ms.
import { walled } from './line.mjs'

/** How long it takes (ms), with how much health they get up (of 100), and how long they are safe then (ms). */
export const HELPS = 3000, WELL = 30, SAFE = 3000
/** How near the body of whoever lies there a helper stands, and how far above or below it, at the most (cells). */
export const NEAR = 14, HIGH = 16
/** Half of how long somebody lies (cells): along the way they face, for they fall on their front with their middle where the world has them. */
export const LONG = 7
/** How much further the world lets it be than a page offers it: each has the other a little in the past, and the helper steps up to them (cells). */
const MORE = 8
/** The helper unheard of for this long has let go (ms): a line may stand still for a moment. */
const QUIET = 1000
/** How often whoever was helped is told that they are up, till their page says so, and for how long (ms). */
const AGAIN = 500, KEEPS = 5000
/** From how high a helper looks at them (cells over the feet: bent down, and standing), and how high over the ground they are looked for. */
const EYES = [10, 16], OVER = 4
/** The flag of somebody who can be helped up (page/act.ts `WAITS`). */
const WAITS = 1024

/**
 * How far somebody whose feet are at `from` is from the body of one who lies at `at`, along the way they face (cells);
 * null where they cannot be reached: too far, on another floor, or behind a wall. Whatever part of them is seen will do:
 * they may lie half in a doorway.
 * @param {readonly number[]} from @param {readonly number[]} at @param {number} yaw round from north, radians
 * @param {(x: number, y: number, z: number) => boolean} solid whether a cell of the world is
 * @param {number} [more] how much further is let be
 */
export function reaches(from, at, yaw, solid, more = 0) {
  const wx = Math.sin(yaw), wz = -Math.cos(yaw), dx = from[0] - at[0], dz = from[2] - at[2]
  const along = Math.max(-LONG, Math.min(LONG, dx * wx + dz * wz)), far = Math.hypot(dx - wx * along, dz - wz * along)
  if (!(far <= NEAR + more) || Math.abs(from[1] - at[1]) > HIGH + more) return null
  const seen = [0, along, LONG - 2, 2 - LONG].some((s) => EYES.some((up) => {
    const to = [at[0] + wx * s - from[0], at[1] + OVER - from[1] - up, at[2] + wz * s - from[2]], long = Math.hypot(to[0], to[1], to[2])
    return long < 1 || !walled(solid, [from[0], from[1] + up, from[2]], to.map((v) => v / long), long)
  }))
  return seen ? far : null
}

/**
 * `folk`: everyone with a body, by name. `solid(x, y, z)`: whether a cell of the world is. `honest(by)`: whether where
 * they are may be gone by (rules/honest-place.mjs). `out(by)`: whether they are knocked out (rules/hits.mjs). `floored(p)`:
 * whether they are on the ground for whatever reason. `seated(by)`: whether they have a seat in something. `up(whom, by)`:
 * tells whom's page that they are helped up. `tell(p)`: says someone again to every page.
 */
export function helping({ folk, solid, honest, out, floored, seated, up, tell = () => {} }) {
  /** Who is being helped, by whom, since when, and when that was last heard. */
  const hands = new Map()
  /** Who has been helped and is not up yet: by whom, since when, when it was done, and when they were last told. */
  const helped = new Map()
  /** Whose key has to come up before they help anybody again. */
  const spent = new Set()
  const player = (by) => { const p = folk.get(by); return p && !p.rule && !p.seat && p.at ? p : null }
  const lies = (q) => !!q && out(q.by) && ((q.act?.f ?? 0) & WAITS) !== 0 && !seated(q.by)
  const able = (p) => !out(p.by) && !floored(p) && !seated(p.by) && !p.act?.c && honest(p.by)
  const helps = (p, q) => able(p) && lies(q) && reaches(p.at, q.at, q.yaw, solid, MORE) !== null
  const ends = (whom, letGo = false) => {
    const h = hands.get(whom)
    if (!h) return
    hands.delete(whom)
    if (!letGo) spent.add(h.by)
    const q = folk.get(whom)
    if (q) tell(q)
  }
  const endsOf = (by, but, letGo = false) => { for (const [whom, h] of hands) if (h.by === by && whom !== but) ends(whom, letGo) }
  const self = {
    /** Someone's page has said where they are and what they do (`p.at`, `p.act`), and is believed as far as it is. */
    says(p, now) {
      // (Given up, or on their feet, or put in a car: nobody helps them now, and what was done for them is not done.)
      if (!lies(p)) { ends(p.by); helped.delete(p.by) }
      const whom = p.act?.h
      endsOf(p.by, whom, whom === undefined)
      if (whom === undefined) { spent.delete(p.by); return }
      const h = hands.get(whom), q = player(whom)
      if (h && h.by !== p.by) return
      if (!q || helped.has(whom) || spent.has(p.by) || !helps(p, q)) return ends(whom)
      if (!h) { hands.set(whom, { by: p.by, since: now, heard: now }); tell(q); return }
      h.heard = now
      if (now - h.since < HELPS) return
      hands.delete(whom); spent.add(p.by)
      helped.set(whom, { by: p.by, since: h.since, at: now, told: now })
      up(whom, p.by)
      tell(q)
    },
    /** Ten times a second: a helper who fell silent has let go, and whoever was helped is told until they are up. */
    step(now) {
      for (const [whom, h] of hands) if (now - h.heard > QUIET || !player(whom)) ends(whom)
      for (const [whom, d] of helped) {
        // (The last of them may be a while on its way, and so may the answer.)
        if (now - d.at > KEEPS + 2 * QUIET) helped.delete(whom)
        else if (now - d.at <= KEEPS && now - d.told >= AGAIN) { d.told = now; up(whom, d.by) }
      }
    },
    /** Someone has been hurt or floored: whomever they were helping, they have let go of. */
    hurt(by) { endsOf(by) },
    /** One who was out is on their feet: whether somebody helped them up, asked once. */
    woke: (by) => helped.delete(by),
    left(by) { hands.delete(by); helped.delete(by); endsOf(by); spent.delete(by) },
    /** How someone is told of: that they can be helped up, and if somebody is at it, who, and since when. Nothing for everybody else. */
    of(by) {
      const h = hands.get(by) ?? helped.get(by)
      return h ? { help: { by: h.by, since: h.since } } : lies(folk.get(by)) ? { help: {} } : {}
    },
  }
  return self
}

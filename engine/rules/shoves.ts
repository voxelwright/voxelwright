// @ts-nocheck
// How much speed a blow gives somebody in all (#2447).
//
// In a shared world the body of somebody at a page is moved by that page. The world only has a ghost of them, which
// stands where it was put until the page's next word. So something that drives into it is still driving into it a step
// later, and the core (120 steps a second) says each time how fast that would send them off. Each of those is the same
// blow. Told one by one and added up on the page, a car at 184 cells a second gave its own driver 1,839, and they flew
// 529 m down the street. Whoever is struck goes off as fast as the hardest step of it, once.
//
// Pure: no clock of its own, no page and no world.

/** What goes on touching somebody within this long of when they were last pushed (ms) is one blow: by then they have been seen to go. As `struck` is told again. */
export const ONE_BLOW = 400
/** The fastest anything can send a person along the ground (cells a second): the fastest car, boosting (rules/honest-place.ts `out of a car`). */
export const THROWN_MOST = 840
/** Under this (cells a second) nothing more is worth telling. */
const LEAST = 0.5

export type Speed = readonly [number, number, number]
/** @param {readonly number[]} a @param {readonly number[]} b */
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** What each person has been given by the blow they are in the middle of. Times are ms of the clock the world goes by. */
export function shoves() {
  /** @type {Map<unknown, { v: [number, number, number], t: number }>} */
  const given: Map<unknown, { v: [number, number, number]; t: number }> = new Map()
  return {
    /**
     * How much is still to be given to somebody a step of the core sends off at `v`: what they do not have of it yet, or null.
     * @param {unknown} who @param {Speed} v @param {number} now @returns {[number, number, number] | null}
     */
    more(who, v: Speed, now: number): [number, number, number] | null {
      const fast = Math.hypot(...v)
      if (!(fast > 0)) return null
      const last = given.get(who), had = last && now - last.t < ONE_BLOW && now >= last.t ? last.v : [0, 0, 0]
      const left = fast - Math.max(0, dot(had, v) / fast)
      if (left < LEAST && last && had === last.v) return null
      const to = had.map((c, a) => c + (v[a] / fast) * left), all = Math.hypot(...to), most = Math.max(fast, Math.hypot(...had))
      // (Struck from a side and then from another in one blow, they are no faster than the harder of the two.)
      const next = /** @type {[number, number, number]} */ (to.map((c) => c * Math.min(1, most / all)))
      const push = /** @type {[number, number, number]} */ (next.map((c, a) => c - had[a]))
      given.set(who, { v: next, t: now })
      return push
    },
    /** @param {number} now */
    sweep(now: number) { for (const [who, g] of given) if (now - g.t >= ONE_BLOW) given.delete(who) },
    /** Nobody is in the middle of anything: the core that struck them is gone. */
    clear() { given.clear() },
  }
}

/**
 * The page's own bound on what the world pushes its person by: all the pushes of a second send them along the ground no
 * faster than THROWN_MOST. What a jetpack, a fall or their legs do is none of it.
 */
export function heldPushes() {
  /** @type {{ x: number, z: number, t: number }[]} */
  const last: { x: number; z: number; t: number }[] = []
  /** @param {Speed} v @param {number} now ms @returns {[number, number, number]} */
  return (v: Speed, now: number): [number, number, number] => {
    while (last.length && (now - last[0].t >= 1000 || now < last[0].t)) last.shift()
    const x = last.reduce((n, p) => n + p.x, 0), z = last.reduce((n, p) => n + p.z, 0)
    const long = Math.hypot(x + v[0], z + v[2]), k = long > THROWN_MOST ? THROWN_MOST / long : 1
    const to = { x: (x + v[0]) * k - x, z: (z + v[2]) * k - z, t: now }
    last.push(to)
    return [to.x, v[1], to.z]
  }
}

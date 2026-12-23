// Who may hurt whom in a shared city (#2447). Players can hurt each other everywhere and always, unless one of them is
// passive: then neither can the other. Pure: who and when are passed in, nothing is asked of a clock or of the world.
// The world's process holds one of these and is the only judge (rules/harm.mjs brings it what happened); a page is told
// who is passive and draws them like a ghost.
//
//   - Nobody goes passive within FIGHT of hurting a player or being hurt by one, whether or not they left meanwhile.
//   - Left, it ends ENDS later. Until then all of it holds, both ways. To fall silent is to leave it, no sooner.
//   - Whoever arrives, or is back from the hospital, cannot be hurt for FRESH, or until they hurt someone themselves.
//     Whoever was helped up (rules/help.mjs) the same, for as long as is said there.
// Nobody's kills are counted, here or anywhere.

/** Ms: how long after a blow between two players neither may go passive, how long leaving it takes, how long someone new is safe, and how soon again. */
export const FIGHT = 30_000, ENDS = 10_000, FRESH = 5_000, FRESH_AGAIN = 20_000
/** Ms: how long a car nobody drives any more is its last driver's, at the most. */
export const COASTS = 15_000

const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000))

export function passives() {
  /** By person: until when they are passive (Infinity until they leave it). */
  const on = new Map()
  /** By person: when they last hurt a player or were hurt by one. Kept when they go. */
  const fought = new Map()
  /** By person: when their safety as someone new began, for how long it is, and whether it holds yet. */
  const fresh = new Map()
  const isPassive = (by, now) => now < (on.get(by) ?? -Infinity)
  const isFresh = (by, now) => { const f = fresh.get(by); return !!f?.holds && now - f.at < f.long }
  const safe = (by, now) => isPassive(by, now) || isFresh(by, now)
  const waits = (by, now) => FIGHT - (now - (fought.get(by) ?? -Infinity))
  /** How someone stands: passive or not, and the seconds until it ends, if they have left it. */
  const stands = (by, now) => { const until = on.get(by); return !isPassive(by, now) ? { passive: false } : until === Infinity ? { passive: true } : { passive: true, ends: seconds(until - now) } }
  return {
    isPassive, safe, stands,
    /** Someone asks to go passive, or to leave it. Answers how they stand, with `wait`, seconds, when it is too soon after a fight. */
    ask(by, want, now) {
      if (want) {
        // (Someone on their way out of it never fought: they simply stay.)
        if (!isPassive(by, now) && waits(by, now) > 0) return { passive: false, wait: seconds(waits(by, now)) }
        on.set(by, Infinity)
      } else if (on.get(by) === Infinity) on.set(by, now + ENDS)
      return stands(by, now)
    },
    /** Whether `a` can hurt `b`. Oneself, always. `a` null: some player set it going, and nobody knows which. */
    mayHurt(a, b, now) { return a === b || (!safe(b, now) && !(a !== null && isPassive(a, now))) },
    /** `a` hurt `b`: neither goes passive for a while, and `a` is nobody new any more. */
    hurt(a, b, now) {
      if (a === null || a === b) return
      fought.set(a, now); fought.set(b, now)
      const f = fresh.get(a)
      if (f) f.holds = false
    },
    /**
     * Someone arrives (`back` false), or is back from the hospital: safe for a little, though not more than once in
     * FRESH_AGAIN, and not by leaving a fight and coming in again. `downed`: a player knocked them out, as the world saw
     * it: then every time. `long`: for how long, ms. Whether they are.
     */
    arrived(by, now, back = false, downed = false, long = FRESH) {
      if (!downed && (now - (fresh.get(by)?.at ?? -Infinity) < FRESH_AGAIN || (!back && waits(by, now) > 0))) return false
      fresh.set(by, { at: now, long, holds: true })
      return true
    },
    /** What they were given begins again, unless they have hurt someone by then. Whether it does. */
    anew(by, now) {
      const f = fresh.get(by)
      if (f?.holds) f.at = now
      return !!f?.holds
    },
    /** They have gone, or fallen silent: it ends as if they had left it, and is so still if they are back before that. When they last fought is kept. */
    left(by, now) { if (on.get(by) === Infinity) on.set(by, now + ENDS) },
    /** Forgets what no longer matters. Answers who is passive no more. */
    sweep(now) {
      const over = []
      for (const [by, until] of on) if (now >= until) { on.delete(by); over.push(by) }
      for (const by of fought.keys()) if (waits(by, now) <= 0) fought.delete(by)
      for (const [by, f] of fresh) if (now - f.at >= FRESH_AGAIN) fresh.delete(by)
      return over
    },
  }
}

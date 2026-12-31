// Who may hurt whom in a shared city (#2447). Players can hurt each other everywhere and always, unless one of them is
// passive: then neither can the other. Pure: who and when are passed in, nothing is asked of a clock or of the world.
// The world's process holds one of these and is the only judge (rules/harm.ts brings it what happened); a page is told
// who is passive and draws them like a ghost.
//
//   - Nobody goes passive within FIGHT of hurting a player or being hurt by one, whether or not they left meanwhile.
//   - Left, it ends ENDS later. Until then all of it holds, both ways. To fall silent is to leave it, no sooner.
//   - Whoever arrives, or is back from the hospital, cannot be hurt for FRESH, or until they hurt someone themselves.
// Nobody's kills are counted, here or anywhere.
import type { PassiveAnswer } from '../page/link.ts'

/** Ms: how long after a blow between two players neither may go passive, how long leaving it takes, how long someone new is safe, and how soon again. */
export const FIGHT = 30_000, ENDS = 10_000, FRESH = 5_000, FRESH_AGAIN = 20_000
/** Ms: how long a car nobody drives any more is its last driver's, at the most. */
export const COASTS = 15_000

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000))

export function passives() {
  /** By person: until when they are passive (Infinity until they leave it). */
  const on = new Map<string, number>()
  /** By person: when they last hurt a player or were hurt by one. Kept when they go. */
  const fought = new Map<string, number>()
  /** By person: when their safety as someone new began, and whether it holds yet. */
  const fresh = new Map<string, { at: number; holds: boolean }>()
  const isPassive = (by: string | null, now: number) => now < (on.get(by!) ?? -Infinity) // (null, somebody nobody can name, is never in it)
  const isFresh = (by: string, now: number) => { const f = fresh.get(by); return !!f?.holds && now - f.at < FRESH }
  const safe = (by: string, now: number) => isPassive(by, now) || isFresh(by, now)
  const waits = (by: string, now: number) => FIGHT - (now - (fought.get(by) ?? -Infinity))
  /** How someone stands: passive or not, and the seconds until it ends, if they have left it. */
  const stands = (by: string, now: number): PassiveAnswer => { const until = on.get(by); return !isPassive(by, now) ? { passive: false } : until === Infinity ? { passive: true } : { passive: true, ends: seconds(until! - now) } }
  return {
    isPassive, safe, stands,
    /** Someone asks to go passive, or to leave it. Answers how they stand, with `wait`, seconds, when it is too soon after a fight. */
    ask(by: string, want: unknown, now: number): PassiveAnswer {
      if (want) {
        // (Someone on their way out of it never fought: they simply stay.)
        if (!isPassive(by, now) && waits(by, now) > 0) return { passive: false, wait: seconds(waits(by, now)) }
        on.set(by, Infinity)
      } else if (on.get(by) === Infinity) on.set(by, now + ENDS)
      return stands(by, now)
    },
    /** Whether `a` can hurt `b`. Oneself, always. `a` null: some player set it going, and nobody knows which. */
    mayHurt(a: string | null, b: string, now: number) { return a === b || (!safe(b, now) && !(a !== null && isPassive(a, now))) },
    /** `a` hurt `b`: neither goes passive for a while, and `a` is nobody new any more. */
    hurt(a: string | null, b: string, now: number) {
      if (a === null || a === b) return
      fought.set(a, now); fought.set(b, now)
      const f = fresh.get(a)
      if (f) f.holds = false
    },
    /**
     * Someone arrives (`back` false), or is back from the hospital: safe for a little, though not more than once in
     * FRESH_AGAIN, and not by leaving a fight and coming in again. `downed`: a player knocked them out, as the world saw
     * it: then every time. Whether they are.
     */
    arrived(by: string, now: number, back = false, downed = false) {
      if (!downed && (now - (fresh.get(by)?.at ?? -Infinity) < FRESH_AGAIN || (!back && waits(by, now) > 0))) return false
      fresh.set(by, { at: now, holds: true })
      return true
    },
    /** What they were given begins again, unless they have hurt someone by then. Whether it does. */
    anew(by: string, now: number) {
      const f = fresh.get(by)
      if (f?.holds) f.at = now
      return !!f?.holds
    },
    /** They have gone, or fallen silent: it ends as if they had left it, and is so still if they are back before that. When they last fought is kept. */
    left(by: string, now: number) { if (on.get(by) === Infinity) on.set(by, now + ENDS) },
    /** Forgets what no longer matters. Answers who is passive no more. */
    sweep(now: number) {
      const over: string[] = []
      for (const [by, until] of on) if (now >= until) { on.delete(by); over.push(by) }
      for (const by of fought.keys()) if (waits(by, now) <= 0) fought.delete(by)
      for (const [by, f] of fresh) if (now - f.at >= FRESH_AGAIN) fresh.delete(by)
      return over
    },
  }
}

// How late a line to a shared world is, by what has lately come over it (#2387): the quickest of the last few seconds,
// and how late nearly all of it comes, so that one held-up packet now and then is not waited for. And how a delay is
// changed without its being seen. For whoever draws what the world tells between two tellings: people (person-track.ts)
// and cars (body-track.ts).

/** Told within this of each other, they waited in one queue and count once, ms. */
const TOGETHER = 20
/** The quickest is looked for over this long, twice, ms. */
const LATELY = 2000
/** Changes of a delay, parts of the time that passes: this much, and by the last where it is far out. */
const BACK = 0.06, CLOSER = 0.02, FASTEST = 0.1, SOON = 4000
/** Further out than this it is no matter of the line but of a clock that was set, ms: it is right at once. */
export const FAR_OUT = 400

export interface Lateness {
  /** The quickest that came, ms after it was so. */
  readonly quick: number
  /** How late nearly all of them come, ms. */
  readonly late: number
  /** One came `took` ms after it was so, at `clock`. `late`: what of it to wait for, if that is something else. */
  note(took: number, clock: number, late?: number): void
  /** What is known of the line is of no use any more: a clock was set. */
  forget(): void
}

/** Kept of the last `heard`, and one in `spared` may come later than `late`. */
export function lateness(heard: number, spared: number): Lateness {
  let quick = Infinity, before = Infinity, since = 0, count = 0, next = 0, at = -Infinity, late = 0
  const lates = new Float64Array(heard), sorted = new Float64Array(heard)
  return {
    get quick() { return Math.min(quick, before) },
    get late() { return late },
    note(took, clock, wait = took) {
      if (clock - since > LATELY || clock < since) { before = quick; quick = Infinity; since = clock }
      quick = Math.min(quick, took)
      // Those that waited in one queue are one hold-up, as long as the longest wait in it.
      if (count && clock - at < TOGETHER) { const i = (next + heard - 1) % heard; lates[i] = Math.max(lates[i], wait) }
      else { lates[next] = wait; next = (next + 1) % heard; count = Math.min(heard, count + 1); at = clock }
      sorted.fill(Infinity); sorted.set(lates)
      if (count < heard) sorted.fill(Infinity, count)
      sorted.sort()
      late = sorted[count - 1 - Math.floor(count / spared)]
    },
    forget() { quick = before = Infinity; since = -Infinity; count = next = 0; at = -Infinity },
  }
}

/** A delay, `passed` ms after it was `behind`, on its way to `wanted`: a few parts in a hundred of the time that passes, so that no change of pace is seen. */
export function eased(behind: number, wanted: number, passed: number): number {
  const out = wanted - behind, most = passed * Math.min(FASTEST, Math.max(out > 0 ? BACK : CLOSER, Math.abs(out) / SOON))
  return behind + Math.max(-most, Math.min(most, out))
}

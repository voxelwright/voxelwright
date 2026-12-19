// How long the played check waits for a stretch of the opening, and when it gives up. Checked without a page in intro-pacing.mjs.

/**
 * Watches one stretch: `most` is the time it should take (s), `past` how much longer it may go on once that is over (s), as long as it
 * still gets somewhere, and `stuck` how long the car may stay within 30 m (s). Give it the time (ms) and the car's place (cells) at
 * each look. It answers 'on', 'late' once when `most` is over and it goes on, 'over' at the end of its time, or 'stuck'.
 * A late stretch has failed its time whatever comes of it: going on shows what lies beyond.
 */
export function timeBox({ most, past = 0, stuck = 60 }, began) {
  let end = began + most * 1000, late = false, spot = null, since = began
  return {
    get late() { return late },
    get spot() { return spot },
    look(now, at) {
      if (at && (!spot || Math.hypot(at[0] - spot[0], at[1] - spot[1]) > 300)) { spot = at; since = now }
      if (now - since > stuck * 1000) return 'stuck'
      if (now <= end) return 'on'
      if (late || !past) return 'over'
      late = true; end = began + (most + past) * 1000
      return 'late'
    },
  }
}

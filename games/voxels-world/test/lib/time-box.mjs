// How long the played check waits for a stretch of the opening, and when it gives up. Checked without a page in intro-pacing.mjs.
import { CYCLE, GREEN } from '../../../../engine/sf-walks.mjs'

/** The longest (s) a light is not green, its amber included. */
export const RED_S = CYCLE - GREEN

/**
 * Watches one stretch: `most` is the time it should take (s), `past` how much longer it may go on once that is over (s), as long as it
 * still gets somewhere, and `stuck` how long the car may stay within 30 m (s). Give it the time (ms) and the car's place (cells) at
 * each look. It answers 'on', 'late' once when `most` is over and it goes on, 'over' at the end of its time, or 'stuck'.
 * A late stretch has failed its time whatever comes of it: going on shows what lies beyond.
 * `atRed` is whether the car stands at a red light it obeys. That is not being stuck, for as long as one red lasts (`RED_S`): run 38
 * was ended after 14 s behind a bus, with 35 s at a light before it. A queue that outlasts its red is held up by something else.
 */
export function timeBox({ most, past = 0, stuck = 60 }, began) {
  let end = began + most * 1000, late = false, spot = null, since = began, last = began, red = 0
  return {
    get late() { return late },
    get spot() { return spot },
    look(now, at, atRed = false) {
      if (at && (!spot || Math.hypot(at[0] - spot[0], at[1] - spot[1]) > 300)) { spot = at; since = now; red = 0 }
      else if (atRed) red = Math.min(red + now - last, RED_S * 1000)
      last = now
      if (now - since - red > stuck * 1000) return 'stuck'
      if (now <= end) return 'on'
      if (late || !past) return 'over'
      late = true; end = began + (most + past) * 1000
      return 'late'
    },
  }
}

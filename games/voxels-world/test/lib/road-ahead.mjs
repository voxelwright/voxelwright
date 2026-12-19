// Whether the road was there to be seen while the car drove at it (#1972). On the Bay Bridge the cells ahead came so late
// that the car crossed grey blocks and then open water for 24 s, and every check of the chase passed.

/** Fast enough that the road has to be made ahead of the car (m/s). */
const DRIVING = 15
/** The coarsest cells that still hold a lane line: `stream[0]` to `stream[LINES]` are how far ahead 0.1, 0.2 and 0.4 m cells are whole (metres). */
const LINES = 2

/**
 * The longest stretch in which the road a second ahead was not made in cells that show its lines: seconds, and where it
 * ended (metres along the run). `looks` are the played driver's (lib/key-driver.mjs).
 */
export function longestUnmade(looks) {
  let worst = { wait: 0, m: null }, from = null
  for (const l of looks) {
    if (!l.stream || l.m == null) continue
    // The finest there are is what is drawn: after a retry the 0.1 m cells are there a second before the 0.4 m ones.
    if (l.v > DRIVING && Math.max(...l.stream.slice(0, LINES + 1)) < l.v) {
      from ??= l.t
      if (l.t - from > worst.wait * 1000) worst = { wait: (l.t - from) / 1000, m: l.m }
    } else from = null
  }
  return worst
}

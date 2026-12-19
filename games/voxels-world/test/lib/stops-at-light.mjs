// Whether the played check's driver (test/lib/key-driver.mjs) stops for a light, as a player who does not want to be hit
// does. Without it the driver crossed 3rd and Mission on red at 38 mph, into the cross traffic, and the pile-up that
// followed read as a broken street. Checked without a page in intro-pacing.mjs, and self-contained: its source goes to the page.

/**
 * The road left to the stop line (cells) if the light is to be stopped for, or Infinity. `left` is bumper to line, `v` our
 * speed (cells a second) and `shown` what the head shows.
 */
export function stopsAtLight({ shown, left, v }) {
  // Over the line already: get out of the junction.
  if (left < -12) return Infinity
  // An amber is stopped for if there is the road to do it in, at the braking the driver plans with.
  if (shown === 'red' || (shown === 'amber' && left > (v * v) / (2 * 60))) return Math.max(0, left)
  return Infinity
}

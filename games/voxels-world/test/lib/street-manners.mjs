// How the played check's driver (test/lib/key-driver.mjs) drives among traffic once the police are gone, as a player who
// does not want to be hit does. Without these it crossed 3rd and Mission on red at 38 mph into the cross traffic, and
// another time passed the queue for a light in the oncoming lane and stood in the junction, nose to nose with a bus. Both
// read as a broken street. Checked without a page in intro-pacing.mjs, and self-contained: their source goes to the page.

/**
 * The road left to the stop line (cells) if it is to be stopped at, or Infinity. `left` is bumper to line, `v` our speed
 * (cells a second), `shown` what the head shows, and `standing` the road free to something standing ahead, if anything is.
 */
export function stopsAtLight({ shown, left, v, standing = Infinity }) {
  // Over the line already: get out of the junction.
  if (left < -12) return Infinity
  // An amber is stopped for if there is the road to do it in, at the braking the driver plans with.
  if (shown === 'red' || (shown === 'amber' && left > (v * v) / (2 * 60))) return Math.max(0, left)
  // Green, but the way out is full: the junction (seven metres line to line) and our own length have to fit before it.
  return standing > left && standing < left + 70 + 48 ? Math.max(0, left) : Infinity
}

/** Whether the street we run along (its `roads` near us, each { flags, line }) has traffic coming the other way. False where there is none. */
export function runsBothWays(roads, x, z, dx, dz) {
  let best = null, near = 60
  for (const r of roads) for (let i = 2; i < r.line.length; i += 2) {
    const ax = r.line[i - 2], az = r.line[i - 1], seg = Math.hypot(r.line[i] - ax, r.line[i + 1] - az) || 1, tx = (r.line[i] - ax) / seg, tz = (r.line[i + 1] - az) / seg
    // Not the street that crosses ours.
    if (Math.abs(tx * dx + tz * dz) < 0.8) continue
    const t = Math.max(0, Math.min(seg, (x - ax) * tx + (z - az) * tz)), d = Math.hypot(x - ax - tx * t, z - az - tz * t)
    if (d < near) { near = d; best = r }
  }
  // A road's flag 1 is one way.
  return best !== null && !(best.flags & 1)
}

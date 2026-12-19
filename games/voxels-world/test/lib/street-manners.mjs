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

/**
 * The road (cells) to where a car crossing ours will be as we get there, or Infinity. `at(d)` is our place `d` cells on,
 * `v` our speed and `ahead` how long we look (s). A car going our way, or standing, is not crossing: the lanes' own rules
 * see to it. Coming out of an alley without this, the driver ran into the side of a pickup it had not looked for.
 */
export function crossing({ cars, at, hx, hz, v, ahead = 2 }) {
  let road = Infinity
  for (const c of cars) {
    const cx = Math.cos(c.heading), cz = Math.sin(c.heading)
    if (Math.abs(c.v) < 12 || cx * hx + cz * hz > 0.8) continue
    for (let t = 0.2; t <= ahead; t += 0.2) {
      const d = Math.max(v, 40) * t, p = at(d), dx = p.x - c.x - cx * c.v * t, dz = p.z - c.z - cz * c.v * t
      // From the middle of our car to the nearest of its length: half its width, our half length, and daylight.
      const along = Math.max(-c.long / 2, Math.min(c.long / 2, dx * cx + dz * cz))
      if (Math.hypot(dx - cx * along, dz - cz * along) < c.wide / 2 + 26) { road = Math.min(road, d); break }
    }
  }
  return road
}

/**
 * A bus or a trolley that stands in the road. It is passed in a lane of our own side or not at all, slowly and with a metre
 * between: people step out round it. It is never backed away from, however long it stays.
 */
export function standingTransit(c) {
  return !c.wall && !c.parked && Math.abs(c.v) < 15 && /^(bus|trolley)/.test(c.model ?? '')
}

/** Which way to hold the wheel backing up (-1 left, 1 right, 0 straight), for the nose to come round to `side` (cells right of it) at `ahead`. */
export function backingTurn(side, ahead) {
  const off = Math.atan2(side, ahead)
  return Math.abs(off) < 0.15 ? 0 : off > 0 ? -1 : 1
}

/** The speed to follow at (cells a second) with `free` cells to a car that drives at `lead`. Closer than 25 it is let go until there is road between again. */
export function followsAt(free, lead) {
  return free < 25 ? lead * Math.max(0, free) / 25 : lead + Math.sqrt(2 * 60 * (free - 25))
}

/** Whether a car close ahead of us in our lane is one to stay behind: it drives, or waits its turn. One that is left there is not. `gap` is bumper to bumper, `room` the width the two need. */
export function staysBehind(c, { gap, right, room }) {
  return gap >= 0 && gap < 40 && Math.abs(c.right - right) < room && !c.parked && c.wait !== 'struck' && c.wait !== 'vehicle' && !/^(bus|trolley)/.test(c.model ?? '')
}

/** The pedal for the speed `want` at `v`, or undefined to coast. The brake is also the reverse: a car that still rolls back is stopped with the gas. */
export function pedal({ v, want, rollsBack }) {
  if (rollsBack && v > 8) return 'w'
  // Coasting down to a speed is for the open road: for a stop it carried the car over the line.
  if (v > want + (want > 120 ? 45 : 12)) return 's'
  return v < want ? 'w' : undefined
}

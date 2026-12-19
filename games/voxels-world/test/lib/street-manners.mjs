// How the played check's driver (test/lib/key-driver.mjs) drives among traffic once the police are gone, as a player who
// does not want to be hit does. Without these it crossed 3rd and Mission on red at 38 mph into the cross traffic, and
// another time passed the queue for a light in the oncoming lane and stood in the junction, nose to nose with a bus. Both
// read as a broken street. Checked without a page in intro-pacing.mjs, and self-contained: their source goes to the page.

/**
 * The road left to the stop line (cells) if it is to be stopped at, or Infinity. `left` is bumper to line, `v` our speed
 * (cells a second), `shown` what the head shows, `across` the junction from line to line, and `standing` the road free to
 * something standing ahead, if anything is. The line is the street's own (`signalsShown`): three and a half metres before the
 * middle of the crossing, as it was here, is inside a wide one, where run 27 stood past the crosswalk among the cars that cross.
 */
export function stopsAtLight({ shown, left, v, across, standing = Infinity }) {
  // Over the line already: get out of the junction.
  if (left < -12) return Infinity
  // An amber is stopped for if there is the road to do it in, at the braking the driver plans with.
  if (shown === 'red' || (shown === 'amber' && left > (v * v) / (2 * 60))) return Math.max(0, left)
  // Green, but the way out is full: the junction and our own length have to fit before it.
  return standing > left && standing < left + across + 48 ? Math.max(0, left) : Infinity
}

/**
 * Where to be on the street we run along at (x, z), a place on the route, in cells right of it: { wish, left }, the line to keep
 * to and the furthest one left that is still ours. `roads` are those near us, each { flags, lanes, line }. With traffic coming the
 * other way we keep right of the middle. A divided street is two one-way roads side by side: ours ends at its own lanes, and it
 * was taken for a one-way street with the whole width to use (run 38 stood for a red light six metres left of its line, in the
 * middle of the street). On a one-way street by itself every lane is ours.
 */
export function ourSide(roads, x, z, dx, dz) {
  const LANE = 33, WIDE = 11
  let ours = null, near = 60
  const beside = []
  for (const r of roads) {
    // A road's flag 1 is one way. Against us it is the other half of a divided street.
    const one = !!(r.flags & 1)
    let d = Infinity
    for (let i = 2; i < r.line.length; i += 2) {
      const ax = r.line[i - 2], az = r.line[i - 1], seg = Math.hypot(r.line[i] - ax, r.line[i + 1] - az) || 1, tx = (r.line[i] - ax) / seg, tz = (r.line[i + 1] - az) / seg, way = tx * dx + tz * dz
      // Not the street that crosses ours.
      if (Math.abs(way) < 0.8) continue
      const t = Math.max(0, Math.min(seg, (x - ax) * tx + (z - az) * tz)), away = Math.hypot(x - ax - tx * t, z - az - tz * t)
      if (one && way < 0) beside.push({ away, lanes: r.lanes }); else d = Math.min(d, away)
    }
    if (d < near) { near = d; ours = r }
  }
  if (!ours) return { wish: 0, left: -Infinity }
  if (!(ours.flags & 1)) return { wish: 18, left: 8 }
  const half = (ours.lanes * LANE) / 2
  return { wish: 0, left: beside.some((b) => b.away < half + (b.lanes * LANE) / 2 + 60) ? WIDE - half : -Infinity }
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
      // From the middle of our car to the nearest of its length: half its width, what we are across its way, and daylight.
      // (One that comes the other way has our half width to clear and not our half length: run 26 stood still for every bus in the other lane.)
      const along = Math.max(-c.long / 2, Math.min(c.long / 2, dx * cx + dz * cz)), ours = 24 * Math.abs(cx * hz - cz * hx) + 11 * Math.abs(cx * hx + cz * hz)
      if (Math.hypot(dx - cx * along, dz - cz * along) < c.wide / 2 + ours + 2) { road = Math.min(road, d); break }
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

/**
 * How long (s) whoever holds us up (`by`, if anyone) is waited for in the streets before going round. A bus at its stop, for as
 * long as it stays; one that itself waits for a car left in its way may be waiting for us, and one that faces us is at no stop of
 * our side (`along`: 1 our way, -1 against it). `stood` is how long we have not
 * moved (s): a red lasts 34 s and a bus stays 22 at its stop, so after 45 whoever is ahead is stuck and not in a queue.
 * (Run 34 stood behind a bus wedged beside a car until the minute was up, a light ahead of them.)
 */
export function patience(by, standingTransit, stood = 0) {
  if (by && (by.wait === 'struck' || by.parked || stood > 45)) return 1.4
  // One that itself waits its turn, going our way, is the tail of a queue. Run 41 went round one after 15 s of green.
  if (by?.along > 0.5 && /^(queue|lights|car|its turn)$/.test(by.wait)) return Infinity
  return by && standingTransit(by) && by.wait !== 'vehicle' && !(by.along < 0) ? Infinity : 15
}

/**
 * Whether, hemmed in with no room to back up, we lean on what is ahead (`by`): a wall, or a car that is waited for no longer (`patient`,
 * the seconds `patience` gives it). One in a queue is not pushed. Run 39 stood for good before a car that the street itself had given
 * up on, with a wreck on each side.
 */
export function leansOn(by, patient) {
  return patient < 2 || !!by?.wall
}

/**
 * Whom we have to go round to get past `c`, which stands ahead in our lane: the last car of the queue it stands in, if beyond that one there is a
 * place to come back into, no further than we see (`view` cells on) and short of a line to stop at (`line`). Null if there is none: then it is
 * waited for. Run 41 went round the last car of a queue of three, could not get back in beside the bus before it, and stood in the oncoming
 * lane until that had filled up too. `cars` as in `roadOn`.
 */
export function queueEnd(c, { cars, view, line }) {
  // Our own length, and the road to change lanes in.
  const SLOT = 110
  let last = c
  for (const k of cars.filter((k) => k.s > c.s && Math.abs(k.v) < 15 && Math.abs(k.right - c.right) < k.wide + c.wide).sort((a, b) => a.s - b.s)) {
    if (k.s - k.long - last.s - last.long >= SLOT) break
    last = k
  }
  return last.s + last.long + SLOT <= Math.min(view, line) ? last : null
}

/**
 * Whether the car `id` that we go round is still ahead, beside or close behind us, among `cars` (each { id, s, long, v }). Once it is not, we go back to our
 * own side. One that drives needs more than its front at our tail: on drawn streets the driver cut in there on one that had begun to move.
 */
export function stillRound(id, cars) {
  return cars.some((c) => c.id === id && c.s + c.long > (c.v > 15 ? -64 : -24))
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

/**
 * The road (cells) the line `o` leaves us among `cars`, and the car it ends at: { free, by }, or `reach` with nobody. Each car has
 * `s` (its middle from ours along the road), `right`, `long` and `wide` (half of each as it stands to the road) and `v`. `keeps` is
 * whether the car close ahead is kept behind. `rules` are the ones it asks, as their source goes to the page one by one.
 */
export function roadOn(o, { cars, right, v, reach, keeps, rules: { roadTo, staysBehind, standingTransit } }) {
  const HALF = 24, WIDE = 11
  let free = reach, by = null
  for (const c of cars) {
    const off = Math.abs(c.right - right), gap = c.s - c.long - HALF
    if (c.s + c.long < -HALF) continue
    if (gap < 0) {
      // Beside us, or against us. One beside has only to clear, whatever it is, and shuts the way to what lies beyond it and not
      // our own line: run 26 stood for a minute next to a bus in the other lane, with the street empty ahead. One against our nose
      // shuts every line, and one against our tail none.
      const beside = off >= c.wide + WIDE - 4, shut = beside ? Math.sign(c.right - right) === Math.sign(o - right) && Math.abs(o - right) > Math.max(4, off - c.wide - WIDE) : c.s > 0
      if (shut && free > 0) { free = 0; by = c }
      continue
    }
    // Daylight is for the ones ahead.
    const room = c.wide + WIDE + (standingTransit(c) ? 10 : 5)
    // Nobody swerves round the car in front as it pulls away.
    const left = keeps && staysBehind(c, { gap, right, room }) ? gap : roadTo(c, { gap, v, right, o, room })
    if (left < free) { free = left; by = c }
  }
  return { free, by }
}

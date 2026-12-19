// When the played check's driver (test/lib/key-driver.mjs) gives up going forward and backs off. One standing behind a
// queue waits for it; one on the gas who gets nowhere is against something. Checked without a page in intro-pacing.mjs.
// All are self-contained: the city's driver sends their source to the page.

/**
 * How much road a car ahead leaves one taking the line `o` (cells right of the route's), or Infinity if it is past it by
 * then. `v` is ours and `c.v` its speed (cells a second), `gap` bumper to bumper, `room` the width the two need.
 */
export function roadTo(c, { gap, v, right, o, room }) {
  const closing = v - c.v, near = Math.max(0, gap), when = closing > 5 ? near / closing : 99
  // It moves over 45 cells a second at most, and never more than it goes forward: one standing close behind is behind.
  const over = Math.min(Math.abs(o - right), 45 * when, closing > 5 ? Infinity : near), at = right + Math.sign(o - right) * over
  return (when < 6 || near < 40) && Math.abs(at - c.right) < room ? near : Infinity
}

/**
 * Steps `me` ({ slow, waited, backTill, backs, backAt }) and says how long to reverse from now (ms), or 0, or -1 when it would
 * but has no room to: hemmed in, all that is left is to lean on what is in front. `v` and `want` are
 * the car's speed and the one it is after (cells a second), `patience` how long it waits for what it keeps behind (s;
 * Infinity when it stands on purpose), `behind` the clear road behind it (cells).
 */
export function backsOff(me, { t, dt, v, want, patience, behind, x, z }) {
  if (v > 15) { me.slow = me.waited = 0; return 0 }
  if (t < me.backTill + 1500) return 0
  if (want < 20) { me.slow = 0; me.waited += dt } else me.slow += dt
  if (me.slow <= 1.4 && me.waited <= patience) return 0
  me.slow = me.waited = 0
  if (behind < 12) return -1
  // Still in the same place: further back each time, as far as there is road for.
  me.backs = me.backAt && Math.hypot(x - me.backAt[0], z - me.backAt[1]) < 120 ? me.backs + 1 : 0
  me.backAt = [x, z]
  return Math.min(1300 + 900 * Math.min(4, me.backs), 300 + behind / 45 * 1000)
}

/**
 * The line to take round a car that will not move (cells right of the route's), or null if there is none: the nearest of
 * `lines` to `right`, where we are, that has `room` beside `c`, no other of `cars` in it, and is `open(o)` (no wall) past it.
 */
export function wayRound(c, { cars, lines, right, room, open }) {
  const free = lines.filter((o) => Math.abs(o - c.right) >= c.wide + room && cars.every((k) => k === c || Math.abs(o - k.right) >= k.wide + room || k.s + k.long < -40 || k.s - k.long > c.s + c.long + 60))
  return free.sort((a, b) => Math.abs(a - right) - Math.abs(b - right)).find(open) ?? null
}

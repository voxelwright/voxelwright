// How the played check's driver (key-driver.mjs) gets out of a tight place: it finds a way, forward and back, and then drives it. Before
// this it backed up by a rule of thumb, and by another if that failed. Run 43 shuffled for a minute between two cars it had struck, with the
// road open beside it. Checked without a page in intro-pacing.mjs, and self-contained: the sources go to the page.

/** How far two cars on the ground are into one another (cells), or 0: each { x, z, yaw, long, wide }, `long` and `wide` in halves. */
export function into(a, b) {
  let least = Infinity
  for (const w of [a.yaw, a.yaw + Math.PI / 2, b.yaw, b.yaw + Math.PI / 2]) {
    const c = Math.cos(w), s = Math.sin(w), reach = (k) => k.long * Math.abs(Math.cos(k.yaw - w)) + k.wide * Math.abs(Math.sin(k.yaw - w))
    least = Math.min(least, reach(a) + reach(b) - Math.abs((b.x - a.x) * c + (b.z - a.z) * s))
    if (least <= 0) return 0
  }
  return least
}

/**
 * A way for a car (HALF by WIDE, cells) from { x, z, yaw } to where `there(x, z, yaw)` says, in arcs as tight as it can steer: a list of
 * poses { x, z, yaw, gear }, `gear` 1 forward and -1 back, or null if there is none. `boxes` are what stands there, each { x, z, yaw, long,
 * wide } in halves, `wall(x, z)` whether that place is solid, `left(x, z, yaw)` the road still to go, and `dear(x, z, yaw)` how many times
 * its length a place costs (1 for our own side). What it leans on at the start it may slide along and not push further into.  `into` is the one above,
 * and `not` the first moves that have been tried and did not go, each { gear, bend }.
 */
export function wayOut({ x, z, yaw, boxes, wall, there, left, dear = () => 1, most = 6000, into, not = [] }) {
  const HALF = 24, WIDE = 11, ROOM = 3, STEP = 16, BEND = 0.0145, TAU = Math.PI * 2
  const car = (p) => ({ x: p.x, z: p.z, yaw: p.yaw, long: HALF + ROOM, wide: WIDE + ROOM })
  const seen = new Map(), solid = (px, pz) => {
    const X = Math.round(px / 4), Z = Math.round(pz / 4), key = X * 65536 + Z
    if (!seen.has(key)) seen.set(key, !!wall(X * 4, Z * 4))
    return seen.get(key)
  }
  const walls = (p) => {
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
    let n = 0
    for (const a of [-HALF - 2, -12, 0, 12, HALF + 2]) for (const o of [-WIDE - 1, WIDE + 1]) if (solid(p.x + c * a - s * o, p.z + s * a + c * o)) n++
    return n
  }
  const start = { x, z, yaw, gear: 0, cost: 0, from: null }, touched = boxes.map((b) => into(car(start), b)), against = walls(start)
  const shut = (p) => boxes.some((b, i) => Math.hypot(b.x - p.x, b.z - p.z) < b.long + b.wide + HALF + WIDE && into(car(p), b) > touched[i] + 0.5) || walls(p) > against
  const name = (p) => `${Math.round(p.x / 10)},${Math.round(p.z / 10)},${Math.round((((p.yaw % TAU) + TAU) % TAU) / (TAU / 24)) % 24},${p.gear}`
  // A heap of what to look at next, the nearest to done first.
  const heap = [], up = (n) => { let i = heap.push(n) - 1; while (i) { const j = (i - 1) >> 1; if (heap[j].f <= heap[i].f) break; [heap[i], heap[j]] = [heap[j], heap[i]]; i = j } }
  const pop = () => {
    const top = heap[0], end = heap.pop()
    if (heap.length) { heap[0] = end; for (let i = 0; ;) { let j = 2 * i + 1; if (j >= heap.length) break; if (j + 1 < heap.length && heap[j + 1].f < heap[j].f) j++; if (heap[i].f <= heap[j].f) break; [heap[i], heap[j]] = [heap[j], heap[i]]; i = j } }
    return top
  }
  const best = new Map([[name(start), 0]])
  up({ ...start, f: left(x, z, yaw) })
  for (let n = 0; heap.length && n < most; n++) {
    const p = pop()
    if (p.done) continue
    p.done = true
    if (p.from && there(p.x, p.z, p.yaw)) {
      const way = []
      for (let q = p; q; q = q.from) way.unshift({ x: q.x, z: q.z, yaw: q.yaw, gear: q.gear, bend: q.bend })
      Object.assign(way[0], { gear: way[1].gear, bend: way[1].bend })
      return way
    }
    for (const gear of [1, -1]) for (const bend of [0, BEND, -BEND]) {
      const d = STEP * gear, half = p.yaw + (bend * d) / 2, q = { x: p.x + Math.cos(half) * d, z: p.z + Math.sin(half) * d, yaw: p.yaw + bend * d, gear, bend, from: p }
      if (!p.from && not.some((n) => n.gear === gear && n.bend === bend)) continue
      if (shut(q) || shut({ x: (p.x + q.x) / 2, z: (p.z + q.z) / 2, yaw: half })) continue
      q.cost = p.cost + STEP * dear(q.x, q.z, q.yaw) * (gear < 0 ? 1.6 : 1) + (p.gear && p.gear !== gear ? 40 : 0) + (bend ? 1 : 0)
      const key = name(q)
      if (best.has(key) && best.get(key) <= q.cost) continue
      best.set(key, q.cost)
      q.f = q.cost + left(q.x, q.z, q.yaw)
      up(q)
    }
  }
  return null
}

/**
 * What to press to go on along `way` (from wayOut) from the pose `me` ({ x, z, yaw, v }, v under 0 rolling back): { keys, at, done }, `at` the
 * pose of it that comes next (give it back on the next look). `clear(pose)` is whether a place on it is free now: it stops short of one that is not.
 */
export function alongWay(way, at, me, clear) {
  const along = (p) => ((p.x - me.x) * Math.cos(p.yaw) + (p.z - me.z) * Math.sin(p.yaw)) * p.gear
  while (at < way.length - 1 && along(way[at]) < 4 && (way[at + 1].gear === way[at].gear || Math.abs(me.v) < 8)) at++
  const gear = way[at].gear, go = gear > 0 ? 'w' : 's', hold = gear > 0 ? 's' : 'w', on = me.v * gear
  if (at === way.length - 1 && along(way[at]) < 8) return { keys: [], at, done: true }
  let end = at
  while (end < way.length - 1 && way[end + 1].gear === gear) end++
  const aim = way[Math.min(end, at + 1)], dx = aim.x - me.x, dz = aim.z - me.z, c = Math.cos(me.yaw), s = Math.sin(me.yaw)
  const side = -dx * s + dz * c, bend = (2 * side) / Math.max(100, dx * dx + dz * dz), keys = []
  if (Math.abs(bend) > 0.004) keys.push(bend > 0 ? 'd' : 'a')
  // Slowly, and slower still to where it turns round.
  const road = (end - at) * 16 + Math.max(0, along(way[at])), stop = end < way.length - 1 ? road : Infinity
  let want = Math.min(45, 10 + Math.sqrt(2 * 50 * Math.max(0, stop - 4)))
  if (![at, at + 1, at + 2].every((i) => i > end || clear(way[i]))) want = 0
  if (on > want + 8) keys.push(hold); else if (on < want) keys.push(go)
  return { keys, at, done: false, held: want === 0 }
}

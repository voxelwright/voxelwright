// The street's own cars at a crossing with lights (#1972): the junction of Third and Mission as the release draws it, fed by
// plain roads. Traffic locked there for good, and a player who followed the route to the garage met a wall of standing cars.
//
// It holds the street to what a person standing on that corner would expect:
//   1. A car that waits for the light stands clear of every lane that crosses in front of it.
//   2. A car already in the crossing leaves it, whatever the light turns to, and gives way to oncoming cars when it turns across.
//   3. A bus does not enter a crossing that it cannot leave, and it serves its stops and drives on.
//   4. Cars that block each other in view get apart by themselves, also in the middle of the crossing, and no body goes
//      through another.
//   5. A car that has stood longer than a light cycle where nobody looks goes back to the street's pool.
//   6. Nobody drives through a red light, also where crosswalks cut the street before it into pieces shorter than the crossing.
//   7. A bus looks at the way it will take, at its own height, and leaves its line when a race holds the road. Where it may
//      choose, it settles on one way out that has room, and never on a road that a race holds.
//   8. Who backs up to end a standoff gets clear of the way the other will take, with the cars close behind it, and nobody
//      gives way to it while it stands aside: the two pass and drive on. It stops for a person behind it, and a bus that
//      backed onto the road before still knows its stops.
//   9. A race's marshal has the last word over the light, and the tram lines move the stop lines whenever they load.
//
//   node kits/test/traffic-junctions.mjs
import { boxGap, laneOffset, street } from '../open-world/street/index.ts'
import { stepDeepensOverlap } from '../open-world/street/geometry.ts'
import { CYCLE, buildSignalAxes, chance, idSeed, lightFor } from '../../engine/sf-walks.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const CX = 527855, CZ = 675976
// Third and Mission from life/ (pinned release): a four-lane one-way street from the north-west that leaves as two lanes, and a
// two-way street across it. Only the middle node has a light. The nodes 70 to 110 cells out are its crosswalks.
const J = 65329980, NE = 7209255203, SE = 7209255204, NW = 7209255202, SW = 7209255201
const FAR_NW = 902, FAR_SE = 903, FAR_NE = 904, FAR_SW = 905
const MARKET = 736374827, MAIN = 88572948, EAST = 88559669, WEST = 1120283629
const ROADS = [
  [MARKET, FAR_NW, 65329978, 4, 49, [MARKET, NW], 0, 526578, 674701, 527578, 675701],
  [MARKET, 65329978, NW, 4, 49, [MARKET, J], 0, 527578, 675701, 527766, 675888],
  [MARKET, NW, J, 4, 49, [MAIN, SE, EAST, NE, WEST, SW], 2, 527766, 675888, CX, CZ],
  [MAIN, J, SE, 2, 49, [MAIN, FAR_SE], 0, CX, CZ, 527925, 676048],
  [MAIN, SE, FAR_SE, 2, 49, [9003, FAR_NE, 9004, FAR_SW], 0, 527925, 676048, 528925, 677048],
  [EAST, FAR_NE, 6587947115, 1, 42, [EAST, NE], 0, 529138, 674672, 528138, 675689],
  [EAST, 6587947115, NE, 1, 42, [EAST, J], 0, 528138, 675689, 527905, 675926],
  [EAST, NE, J, 1, 42, [WEST, SW, MAIN, SE], 2, 527905, 675926, CX, CZ],
  [EAST, J, NE, 1, 42, [EAST, 6587947115], 0, CX, CZ, 527905, 675926],
  [EAST, NE, 6587947115, 1, 42, [EAST, FAR_NE], 0, 527905, 675926, 528138, 675689],
  [EAST, 6587947115, FAR_NE, 1, 42, [9001, FAR_NW], 0, 528138, 675689, 529138, 674672],
  [WEST, FAR_SW, 65342807, 2, 40, [WEST, SW], 0, 526187, 677641, 527187, 676641],
  [WEST, 65342807, SW, 2, 40, [WEST, J], 0, 527187, 676641, 527788, 676042],
  [WEST, SW, J, 2, 40, [EAST, NE, MAIN, SE], 2, 527788, 676042, CX, CZ],
  [WEST, J, SW, 2, 40, [WEST, 65342807], 0, CX, CZ, 527788, 676042],
  [WEST, SW, 65342807, 2, 40, [WEST, FAR_SW], 0, 527788, 676042, 527187, 676641],
  [WEST, 65342807, FAR_SW, 2, 40, [9002, FAR_NW], 0, 527187, 676641, 526187, 677641],
  // Round the outside, one way each, so that what leaves the crossing comes back to it.
  [9001, FAR_NE, FAR_NW, 2, 49, [MARKET, 65329978], 0, 529138, 674672, 526578, 674701],
  [9002, FAR_SW, FAR_NW, 2, 49, [MARKET, 65329978], 0, 526187, 677641, 526578, 674701],
  [9003, FAR_SE, FAR_NE, 2, 49, [EAST, 6587947115], 0, 528925, 677048, 529138, 674672],
  [9004, FAR_SE, FAR_SW, 2, 49, [WEST, 65342807], 0, 528925, 677048, 526187, 677641],
]
const BUS_STOPS = [[0, 700], [4, 600]]
const BUS_ROADS = [[MARKET, FAR_NW, 65329978], [MARKET, 65329978, NW], [MARKET, NW, J], [MAIN, J, SE], [MAIN, SE, FAR_SE]].map((k) => k.join('/'))

const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (id, kind, long, wide = 19) => {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  return {
    name: id, kind, size, body: { palette: [0, 12], runs: cells },
    motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
    looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }],
    variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }],
    // The street drives only cars with a detailed exterior.
    ...(kind === 'bus' ? {} : { husk: { desktop: 'x', phone: 'x' } }),
  }
}
const MODELS = { saloon: model('saloon', 'car', 47), suv: model('suv', 'car', 49), van: model('van', 'van', 57), bus: model('bus', 'bus', 122) }

const BUS = { roads: BUS_ROADS, stops: BUS_STOPS }

async function corner(seed, fn, { things = [], from = 1000 + seed * 17, roads = ROADS, bus = BUS, bodies = [], trams = [], late = null, cuts = [], wall = () => false, eye: at = [CX + 120, 90, CZ - 120] } = {}) {
  const kept = { fetch: globalThis.fetch, Worker: globalThis.Worker, matchMedia: globalThis.matchMedia, document: globalThis.document, random: Math.random }
  let state = seed
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  const files = {
    'life/index.json': { life: { '552.7_4181.5': { path: 'sq.json' } }, transit: { path: 'transit.json' } },
    'life/sq.json': { walk: [], roads, park: [], rail: [], heads: [], roadTags: {} },
    'life/transit.json': { routes: trams.map((line) => ({ kind: 'tram', lines: [line] })), buses: bus ? [{ ref: '14', kind: 'bus', operator: 'city', hours: [0, 24], pieces: [bus] }] : [] },
    'cars/index.json': { cars: Object.keys(MODELS).map((id) => ({ id, kind: MODELS[id].kind })) },
    ...Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [`cars/${id}.json`, m])),
  }
  globalThis.fetch = async (url) => {
    const name = Object.keys(files).find((f) => String(url).endsWith(f))
    if (late && name === 'life/transit.json') await late
    return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 })
  }
  let clock = from
  const view = { eye: at, forward: [-0.7, 0, 0.7], right: [0.7, 0, 0.7], up: [0, 1, 0], tanHalf: 0.9 }
  try {
    const st = street({
      life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
      land: { ground_at: () => 40, feet_at: () => 41, world_kind: (x, y, z) => (y < 41 ? 6 : y < 120 && wall(x, z) ? 8 : 0), top_at: () => 6 },
      hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts, bodies: () => bodies, feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: { things, riding: null, where: (t) => t.where, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
      hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    const step = (dt = 0.05) => { clock += dt; st.frame(dt, view) }
    // Every file is in before the first car is: which cars come, and where, is then the seed's alone.
    const eye = view.eye; view.eye = [eye[0], 90, eye[2] + 4000]
    for (let i = 0; i < 40; i++) { step(1e-4); await new Promise((r) => setTimeout(r, 2)) }
    view.eye = eye
    for (let i = 0; i < 10; i++) { step(1e-4); await new Promise((r) => setTimeout(r, 2)) }
    for (const c of st.snapshot(CX, CZ, 9000)) st.remove(c.id)
    st.rng = seed
    state = seed
    return await fn({ st, view, step, now: () => clock, cars: () => st.snapshot(CX, CZ, 4000).filter((c) => c.kind === 'traffic') })
  } finally {
    globalThis.fetch = kept.fetch; globalThis.Worker = kept.Worker; globalThis.matchMedia = kept.matchMedia; globalThis.document = kept.document; Math.random = kept.random
  }
}

const gapOf = (a, b) => boxGap(a.x, a.z, Math.cos(a.heading), Math.sin(a.heading), a.long / 2, a.wide / 2, b.x, b.z, Math.cos(b.heading), Math.sin(b.heading), b.long / 2, b.wide / 2)
/** The lanes of each road at the light, as boxes a car wide and 200 cells long that start at its middle. */
const LANES = ROADS.filter((r) => r[1] === J || r[2] === J).flatMap((r) => {
  const [x0, z0, x1, z1] = r.slice(7), len = Math.hypot(x1 - x0, z1 - z0), tx = (x1 - x0) / len, tz = (z1 - z0) / len, way = r[1] === J ? 1 : -1
  return Array.from({ length: r[3] }, (_, lane) => {
    const off = laneOffset(r[3], r[4], lane, 0, 'right')
    return { key: r.slice(0, 3).join('/'), x: CX - tz * off + tx * way * 100, z: CZ + tx * off + tz * way * 100, heading: Math.atan2(tz, tx), long: 200, wide: 18 }
  })
})
const crosses = (a, b) => Math.abs(Math.sin(a.heading - b.heading)) > 0.6

const apart = (c) => Math.hypot(c.x - CX, c.z - CZ)
// The light as the street works it out: a 60 s clock that starts at a moment of the crossing's own.
const [MAIN_WAY, EAST_WAY] = [[CX - 527766, CZ - 675888, 6], [CX - 527905, CZ - 675926, 5]].map(([x, z, cls]) => ({ cls, len: Math.hypot(x, z), way: 0, a: 0, tx: x / Math.hypot(x, z), tz: z / Math.hypot(x, z) }))
const SIGNAL = { axes: buildSignalAxes([MAIN_WAY, EAST_WAY]), phases: 2, offset: chance(idSeed(J), 11) * CYCLE }
/** Who drives into the crossing on red: the light was red when it came by 110 cells, before any stop line, and all the way in. (A siren may.) */
const redWatch = () => {
  const red = new Map(), ran = new Set(), stopped = new Set()
  return {
    ran, stopped,
    look(all, t) {
      for (const c of all) {
        const d = apart(c), hx = Math.cos(c.heading), hz = Math.sin(c.heading)
        if (c.emergency || d > 320 || ((CX - c.x) * hx + (CZ - c.z) * hz) / d < 0.8) { red.delete(c.id); continue }
        const isRed = lightFor(SIGNAL, hx, hz, t) === 'red'
        if (d >= 110) red.set(c.id, isRed)
        else if (!isRed) red.set(c.id, false)
        if (c.wait === 'lights' && isRed && c.v < 0.5) stopped.add(c.id)
        if (d < 50 && red.get(c.id)) ran.add(c.id)
      }
    },
  }
}
const inCrossing = (c) => apart(c) < 170 && LANES.some((l) => crosses(c, l) && gapOf(c, l) < -2)

console.log('1. Six minutes at Third and Mission, seen from the corner')
for (const seed of (process.env.SEEDS ?? '1,2,3').split(',').map(Number)) {
  await corner(seed, async ({ st, step, cars, now }) => {
    const lights = redWatch()
    const still = new Map(), inWay = new Map(), caught = new Set(), ended = new Set(), deep = new Map()
    let longest = 0, peak = 0
    for (let tick = 0; tick < 7200; tick++) {
      step()
      if (tick % 5) continue
      const all = cars()
      peak = Math.max(peak, all.length)
      lights.look(all, now())
      for (const c of all) {
        if (c.wait === 'end') ended.add(c.id)
        if (c.v >= 1) { still.delete(c.id); continue }
        const s = (still.get(c.id) ?? 0) + 0.25
        still.set(c.id, s); longest = Math.max(longest, s)
        if (s <= 1 || c.wait !== 'lights') continue
        if (inCrossing(c)) inWay.set(c.id, s)
        if (apart(c) < 45) caught.add(c.id)
      }
      for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++) {
        if (Math.abs(all[a].x - all[b].x) > 130 || Math.abs(all[a].z - all[b].z) > 130) continue
        const g = gapOf(all[a], all[b])
        if (g < -3) { const k = `${all[a].id}/${all[b].id}`; deep.set(k, Math.min(deep.get(k) ?? 0, Math.round(g))) }
      }
    }
    const { left, buses } = st.audit(1), say = `seed ${seed}:`
    check(peak >= 30 && longest < 120, `${say} nothing locks: of up to ${peak} cars none stands two minutes (longest ${longest} s)`)
    check(inWay.size === 0, `${say} who waits for the light stands clear of the lanes that cross (${inWay.size} in the way${inWay.size ? `, for up to ${Math.max(...inWay.values())} s` : ''})`)
    check(caught.size === 0, `${say} the light never holds a car that is already in the crossing (${caught.size})`)
    check(lights.stopped.size > 5 && lights.ran.size === 0, `${say} nobody drives through a red light (${lights.ran.size} did, ${lights.stopped.size} stopped for it)`)
    check(left.turns > 0 && left.conflicts === 0, `${say} who turns across gives way (${left.turns} turns, ${left.conflicts} in front of an oncoming car)`)
    check(buses.stops > 0, `${say} the bus serves its stops and drives on (${buses.stops})`)
    check(ended.size === 0, `${say} no car takes a congested road for the end of the road (${ended.size})`)
    check(deep.size === 0, `${say} no body goes into another (${[...deep].map(([k, g]) => `${k} by ${-g} cells`).join(', ') || 'none'})`)
  })
}

console.log('1b. A knot in the crossing comes undone')
// Cars from three sides meet in the middle, as they did on the way to the garage. It stood for five minutes before whoever
// backs up got clear of the other's way.
await corner(33, async ({ step, cars }) => {
  const still = new Map()
  let longest = 0, touch = Infinity
  for (let tick = 0; tick < 7200; tick++) {
    step()
    if (tick % 5) continue
    const near = cars().filter((c) => apart(c) < 330)
    for (const c of near) { still.set(c.id, c.v < 1 ? (still.get(c.id) ?? 0) + 0.25 : 0); longest = Math.max(longest, still.get(c.id)) }
    for (let a = 0; a < near.length; a++) for (let b = a + 1; b < near.length; b++) touch = Math.min(touch, gapOf(near[a], near[b]))
  }
  check(longest < 120 && touch > -3, `nobody stands there for two minutes (longest ${longest} s), and no body goes into another (never nearer than ${touch.toFixed(1)})`)
})

// Two wrecks side by side, close behind the crossing, on the only way out of the bus's road.
const wrecks = (up = 0) => {
  const [x0, z0, x1, z1] = ROADS.find((r) => r[0] === MAIN && r[1] === SE).slice(7), len = Math.hypot(x1 - x0, z1 - z0), tx = (x1 - x0) / len, tz = (z1 - z0) / len
  return [0, 1].map((lane) => {
    const off = laneOffset(2, 49, lane, 0, 'right')
    return { size: [47, 15, 19], state: { speed: 0 }, where: { at: [x0 + tx * 90 - tz * off, 48 + up, z0 + tz * 90 + tx * off], front: [tx, 0, tz] } }
  })
}

console.log('2. The way out is blocked')
{
  const things = wrecks()
  await corner(1, async ({ st, step, cars }) => {
    let boxed = 0, worst = 0, waited = false
    const ride = (seconds, look) => { for (let t = 0; t < seconds; t += 0.25) { for (let k = 0; k < 5; k++) step(); look() } }
    ride(150, () => {
      const bus = cars().find((c) => c.long > 100)
      if (!bus) return
      waited ||= bus.wait === 'no room'
      boxed = bus.v < 1 && inCrossing(bus) ? boxed + 0.25 : 0
      worst = Math.max(worst, boxed)
    })
    check(waited && worst < 2, `the bus waits at its line for room on the other side (${waited ? 'it did' : 'it never did'}; stood in the crossing for ${worst} s)`)
    things.length = 0
    const before = st.audit(1).buses.stops
    ride(90, () => {})
    check(st.audit(1).buses.stops > before, 'and drives on to its next stop once the way is clear')
    // The timetable sends a bus down this road at 1194 s.
  }, { things, from: 1185 })
}

console.log('3. Nobody looks')
await corner(1, async ({ view, step, cars }) => {
  for (let t = 0; t < 60; t += 0.05) step()
  view.forward = view.forward.map((v) => -v); view.right = view.right.map((v) => -v)
  const still = new Map()
  let longest = 0
  for (let t = 0; t < 150; t += 0.25) {
    for (let k = 0; k < 5; k++) step()
    for (const c of cars()) { if (c.v >= 1 || Math.hypot(c.x - view.eye[0], c.z - view.eye[2]) < 600) { still.delete(c.id); continue } const s = (still.get(c.id) ?? 0) + 0.25; still.set(c.id, s); longest = Math.max(longest, s) }
  }
  check(longest > 20 && longest < 80, `a car behind your back stands for a light cycle at most (longest ${longest} s)`)
}, { things: wrecks() })

console.log('4. The guard between two bodies')
{
  const box = (x) => ({ x, z: 0, heading: 0, halfL: 23, halfW: 9 }), other = box(45)
  let x = 0, refused = 0
  for (let i = 0; i < 500; i++) { if (stepDeepensOverlap(box(x), box(x + 0.04), other)) refused++; else x += 0.04 }
  check(x < 0.5, `a car that tries again every frame does not creep through the next (${x.toFixed(1)} cells in, ${refused} steps refused)`)
  check(!stepDeepensOverlap(box(3), box(2.9), other), 'and may always back out')
}

/** The bus of the 1194 s timetable on its way: what it waited for, and how many stops it served. */
const busRide = async (seconds, { raced = false, seed = 1, ...options }, act) => {
  const waits = new Set(), on = new Set()
  let stops = 0, red = null, boxed = 0, worst = 0
  await corner(seed, async ({ st, step, cars, now }) => {
    // No other traffic: what the bus waits for is then what the case sets up.
    if (raced) st.raceTraffic({ density: 0, line: null })
    act?.(st)
    red = redWatch()
    for (let t = 0; t < seconds; t += 0.25) {
      for (let k = 0; k < 5; k++) step()
      red.look(cars(), now())
      for (const c of cars()) if (c.long > 100) { waits.add(c.wait); on.add(c.road); worst = Math.max(worst, boxed = c.v < 1 && inCrossing(c) ? boxed + 0.25 : 0) }
    }
    stops = st.audit(1).buses.stops
  }, { from: 1185, ...options })
  return { waits, on, stops, red, worst }
}
const key = (...k) => k.join('/')

console.log('5. The street before the light is cut into pieces')
{
  // The 70 cells from the crosswalk to the light in two: a car must look two roads ahead for its stop line.
  const MID = 7209255299, [mx, mz] = [(527905 + CX) / 2, (675926 + CZ) / 2]
  const roads = ROADS.flatMap((r) => {
    if (key(r[0], r[1], r[2]) === key(EAST, 6587947115, NE)) return [[...r.slice(0, 5), [EAST, MID], ...r.slice(6)]]
    if (key(r[0], r[1], r[2]) === key(EAST, J, NE)) return [[EAST, J, MID, 1, 42, [EAST, NE], 0, CX, CZ, mx, mz], [EAST, MID, NE, 1, 42, r[5], 0, mx, mz, 527905, 675926]]
    if (r[2] === J && r[5].includes(NE)) return [[...r.slice(0, 5), r[5].map((n) => (n === NE ? MID : n)), ...r.slice(6)]]
    if (key(r[0], r[1], r[2]) !== key(EAST, NE, J)) return [r]
    return [[EAST, NE, MID, 1, 42, [EAST, J], 0, 527905, 675926, mx, mz], [EAST, MID, J, 1, 42, r[5], 2, mx, mz, CX, CZ]]
  })
  for (const [what, cut] of [['whole', ROADS], ['cut', roads]]) await corner(1, async ({ step, cars, now }) => {
    const watch = redWatch(), east = new Set()
    for (let t = 0; t < 240; t += 0.25) {
      for (let k = 0; k < 5; k++) step()
      const all = cars().filter((c) => c.x > CX - 20 && c.z < CZ + 20)
      watch.look(all, now())
      for (const c of all) if (c.wait === 'lights') east.add(Math.round(apart(c)))
    }
    check(watch.stopped.size > 2 && !watch.ran.size, `${what}: cars from the north-east stop for the red light (${watch.stopped.size} did, ${watch.ran.size} drove through it; they stand from ${Math.min(...east)} cells off)`)
  }, { roads: cut })
}

console.log('6. The way the bus will take')
{
  const turns = { roads: [key(MARKET, FAR_NW, 65329978), key(MARKET, 65329978, NW), key(MARKET, NW, J), key(EAST, J, NE), key(EAST, NE, 6587947115), key(EAST, 6587947115, FAR_NE)], stops: [[0, 700], [4, 250]] }
  const turning = await busRide(170, { bus: turns, things: wrecks() })
  check(!turning.waits.has('no room') && turning.on.has(turns.roads[4]) && turning.stops >= 2, `a bus that turns does not wait for a wreck on the road straight on (${turning.stops} stops)`)
  const under = await busRide(170, { things: wrecks(100) })
  check(!under.waits.has('no room') && under.stops >= 2, `nor one that goes straight on for a wreck on a deck ten metres over it (${under.stops} stops)`)
  const held = await busRide(150, {}, (st) => st.holdGrid({ slots: [{ road: key(MAIN, J, SE), s: 10 }], ahead: 0, against: false }))
  check(held.on.has(key(MARKET, NW, J)) && ![...held.on].some((k) => k.startsWith(`${MAIN}/`)) && !held.waits.has('end') && held.on.size > 3, `where a race holds its road it drives another way (${[...held.on].map((k) => k.split('/').slice(1).join('-')).join(', ')})`)
}

console.log('6b. A bus that may choose its way')
{
  // The last piece before the light is shorter than the stop line is far: the way out is picked from the piece before it.
  const near = ROADS.map((r) => r[2] === NW && r[0] === MARKET ? [...r.slice(0, 9), CX - 40, CZ - 40] : r[1] === NW ? [...r.slice(0, 7), CX - 40, CZ - 40, CX, CZ] : r)
  const out = (ride) => [...ride.on].filter((k) => +k.split('/')[1] === J), say = (ride) => out(ride).map((k) => k.split('/')[2]).join(', ') || 'none'
  const ended = { roads: BUS_ROADS.slice(0, 3), stops: [[0, 700]] }
  for (const seed of [1, 2, 3, 4]) {
    const ride = await busRide(170, { roads: near, bus: ended, things: wrecks(), raced: true, seed })
    check(ride.worst < 2 && out(ride).length === 1, `seed ${seed}: at the end of its line it takes a way that has room (${say(ride)}) and never stands in the crossing (${ride.worst} s)`)
  }
  // Its turn is held by a race and has a wreck on it: the way straight on is free.
  const turns = { roads: [...BUS_ROADS.slice(0, 3), key(EAST, J, NE), key(EAST, NE, 6587947115)], stops: [[0, 700]] }
  const [tx, tz] = [Math.SQRT1_2, -Math.SQRT1_2], off = laneOffset(1, 42, 0, 0, 'right')
  const wreck = { size: [47, 15, 19], state: { speed: 0 }, where: { at: [CX + 120 * tx - tz * off, 48, CZ + 120 * tz + tx * off], front: [tx, 0, tz] } }
  const hold = (road) => (st) => st.holdGrid({ slots: [{ road, s: 10 }], ahead: 0, against: false })
  const past = await busRide(170, { roads: near, bus: turns, things: [wreck], raced: true }, hold(turns.roads[3]))
  check(out(past).length === 1 && out(past)[0] !== turns.roads[3] && past.worst < 2, `a wreck on a road that a race holds does not keep it from another way (${say(past)})`)
  // Every way out but the held one is broken up: there is no detour through a race.
  const spots = [[EAST, J, NE, 1, 42], [WEST, J, SW, 2, 40]].map(([way, a, b, lanes, flags]) => {
    const [x0, z0, x1, z1] = ROADS.find((r) => r[0] === way && r[1] === a && r[2] === b).slice(7), len = Math.hypot(x1 - x0, z1 - z0), ux = (x1 - x0) / len, uz = (z1 - z0) / len, o = laneOffset(lanes, flags, 0, 0, 'right')
    return [x0 + ux * 64 - uz * o, z0 + uz * 64 + ux * o]
  })
  const wall = (x, z) => spots.some(([X, Z]) => Math.hypot(x - X, z - Z) < 7), cuts = []
  const broken = await busRide(150, { wall, cuts, raced: true }, (st) => { hold(BUS_ROADS[3])(st); for (const [x, z] of spots) cuts.push({ at: [x, 41, z], radius: 10 }) })
  check(!out(broken).length && broken.on.has(BUS_ROADS[2]), `with every other way broken up it waits, and does not drive into the race (${say(broken)})`)
}

console.log('7. Backing up')
{
  // An alley, one lane for both ways between its walls: who meets there can only back up.
  const [ux, uz] = [Math.SQRT1_2, Math.SQRT1_2], at = (s) => [CX + ux * s, CZ + uz * s], A = 1, B = 2, C = 3
  const lane = (a, b, from, to, next) => [MARKET, a, b, 1, 49, next, 0, ...at(from), ...at(to)]
  const roads = [lane(A, B, -1500, 0, [MARKET, C]), lane(B, C, 0, 900, []), lane(C, B, 900, 0, [MARKET, A]), lane(B, A, 0, -1500, [])]
  const along = (c) => (c.x - CX) * ux + (c.z - CZ) * uz, wall = (x, z) => Math.abs((z - CZ) * ux - (x - CX) * uz) > 16
  const meet = async (bodies, act, behind = 0) => {
    let back = 0, near = Infinity, touch = Infinity, left = 0
    const followed = new Map()
    await corner(1, async ({ st, step, cars }) => {
      st.raceTraffic({ density: 0, line: null })
      const one = st.spawnEmergency({ kind: 'police', roadKey: key(MARKET, A, B), lane: 0, s: 1350, siren: false })
      const two = st.spawnEmergency({ kind: 'police', roadKey: key(MARKET, C, B), lane: 0, s: 700, siren: false })
      // Those who queue behind each of the two.
      for (let k = 1; k <= behind; k++) for (const [road, s] of [[key(MARKET, A, B), 1350], [key(MARKET, C, B), 700]]) st.spawnEmergency({ kind: 'police', roadKey: road, lane: 0, s: s - 70 * k, siren: false })
      const was = new Map(), ran = new Map()
      for (let t = 0; t < 40; t += 0.1) {
        step(); step()
        const all = cars()
        left = all.length
        for (let i = 0; i < all.length; i++) for (let k = i + 1; k < all.length; k++) touch = Math.min(touch, gapOf(all[i], all[k]))
        for (const c of all) {
          const before = was.get(c.id) ?? c, hx = Math.cos(c.heading), hz = Math.sin(c.heading), moved = (c.x - before.x) * hx + (c.z - before.z) * hz
          was.set(c.id, c)
          ran.set(c.id, moved < 0 && moved > -5 ? (ran.get(c.id) ?? 0) - moved : moved > 0 ? 0 : ran.get(c.id) ?? 0)
          if (c.id !== one?.id && c.id !== two?.id) { followed.set(c.id, Math.max(followed.get(c.id) ?? 0, ran.get(c.id))); continue }
          back = Math.max(back, ran.get(c.id))
          act?.(c, Math.sign(hx * ux + hz * uz), ran.get(c.id))
          for (const [x, , z] of bodies) near = Math.min(near, boxGap(c.x, c.z, Math.cos(c.heading), Math.sin(c.heading), c.long / 2, c.wide / 2, x, z, 1, 0, 3, 3))
        }
      }
    }, { roads, bus: null, bodies, wall, eye: [CX + 300, 90, CZ - 300] })
    return { back, near, touch, left, followed: [...followed.values()].filter((d) => d > 10).length }
  }
  const free = await meet([])
  check(free.back > 20, `two cars nose to nose: one backs up (${free.back.toFixed(0)} cells)`)
  const files = await meet([], undefined, 2)
  check(files.left === 6 && files.back > 10 && files.followed >= 2 && files.touch > -2, `with two more cars close behind each, a whole file backs up (${files.back.toFixed(0)} cells, ${files.followed} of those behind with it, never nearer than ${files.touch.toFixed(1)})`)
  const bodies = []
  const stepped = await meet(bodies, (c, dir, back) => { if (back > 5 && !bodies.length) bodies.push([c.x - ux * dir * (c.long / 2 + 25), 41, c.z - uz * dir * (c.long / 2 + 25)]) })
  check(bodies.length === 1 && stepped.near > 2, `and stops for a person who steps behind it (${stepped.near.toFixed(1)} cells between them)`)

  // At the mouth of the alley one of the two turns off: they can pass, once the other has backed clear of that turn. Two cars
  // stand close behind it, so it has to take them along; a few cells back would only bring them nose to nose again.
  {
    const D = 4, side = (s) => [CX - uz * s, CZ + ux * s]
    const mouth = [lane(A, B, -1500, 0, [MARKET, D]), [MARKET, B, D, 1, 49, [], 0, ...at(0), ...side(900)], lane(C, B, 900, 0, [MARKET, A]), lane(B, A, 0, -1500, [])]
    const walls = (x, z) => wall(x, z) && !((x - CX) * -uz + (z - CZ) * ux > 0 && Math.abs(along({ x, z })) < 40)
    let turned = 0, through = 0, touch = Infinity, met = 0, time = 0
    const back = new Map()
    await corner(1, async ({ st, step, cars }) => {
      st.raceTraffic({ density: 0, line: null })
      const put = (road, s) => st.spawnEmergency({ kind: 'police', roadKey: road, lane: 0, s, siren: false })?.id
      const turns = put(key(MARKET, A, B), 1400), file = [760, 690, 620].map((s) => put(key(MARKET, C, B), s)), was = new Map()
      for (let t = 0; t < 60; t += 0.1) {
        step(); step()
        const all = cars(), by = (id) => all.find((c) => c.id === id)
        for (let i = 0; i < all.length; i++) for (let k = i + 1; k < all.length; k++) touch = Math.min(touch, gapOf(all[i], all[k]))
        for (const id of file) {
          const c = by(id), p = was.get(id); if (!c) continue
          const moved = p ? (c.x - p.x) * Math.cos(c.heading) + (c.z - p.z) * Math.sin(c.heading) : 0
          if (moved < 0 && moved > -5) back.set(id, (back.get(id) ?? 0) - moved)
          was.set(id, c)
        }
        const lead = by(file[0]), other = by(turns)
        if (other && lead && other.v < 1 && lead.v < 1 && gapOf(other, lead) < 12) met += 0.1
        if (!turned && other?.road === key(MARKET, B, D) && other.s > 60) turned = t
        if (!through && file.every((id) => by(id)?.road === key(MARKET, B, A) && by(id).s > 60)) through = t
        time = t
        if (turned && through) break
      }
    }, { roads: mouth, bus: null, wall: walls, eye: [CX + 300, 90, CZ - 300] })
    const went = [...back.values()]
    check(met > 1 && turned > 0 && through > 0 && touch > -2, `where one turns off they meet, pass and drive on (nose to nose for ${met.toFixed(0)} s; turned off after ${turned ? turned.toFixed(0) : 'never'}, the others through after ${through ? through.toFixed(0) : 'never'} of ${time.toFixed(0)} s; never nearer than ${touch.toFixed(1)})`)
    check(went.length === 3 && Math.min(...went) > 20, `and those close behind make the room (back by ${went.map((d) => d.toFixed(0)).join(', ') || 'nothing'} cells)`)
  }

  // The bus meets a car that cannot back up, just past the start of the road that its stop is on.
  let crossed = 0, stops = 0, was = 0, end = false
  const things = []
  await corner(1, async ({ st, step, cars }) => {
    st.raceTraffic({ density: 0, line: null })
    let car = null, on = ''
    for (let t = 0; t < 140; t += 0.1) {
      step(); step()
      const bus = cars().find((c) => c.long > 100)
      if (!bus) continue
      if (!car && along(bus) > -180) car = st.spawnEmergency({ kind: 'police', roadKey: key(MARKET, C, B), lane: 0, s: 600, siren: false })
      const met = car && cars().find((c) => c.id === car.id)
      if (met && met.v === 0 && bus.v === 0 && !things.length && !crossed) {
        const [x, z] = at(along(met) + 24.5 + 23.5 + 2)
        things.push({ size: [47, 15, 19], state: { speed: 0 }, where: { at: [x, 48, z], front: [ux, 0, uz] } })
      }
      if (on === key(MARKET, B, C) && bus.road === key(MARKET, A, B)) crossed++
      on = bus.road
      if (crossed && car && car.id >= 0 && bus.wait !== 'car') { st.remove(car.id); things.length = 0; car = { id: -1 }; was = st.audit(1).buses.stops }
      if (crossed && bus.wait === 'end' && along(bus) < 800) end = true
    }
    stops = st.audit(1).buses.stops
  }, { roads, bus: { roads: [key(MARKET, A, B), key(MARKET, B, C)], stops: [[0, 700], [1, 500]] }, things, wall, from: 1185, eye: [CX + 300, 90, CZ - 300] })
  check(crossed > 0 && stops > was && !end, `a bus that backed onto the road before goes on to its next stop (${crossed ? 'it did back over' : 'it never did'}; ${stops - was} stops after)`)
}

console.log('8. A race, and the tram lines')
{
  const line = [529138, 674672, 528138, 675689, CX, CZ, 527187, 676641, 526187, 677641]
  await corner(1, async ({ st, step, cars }) => {
    st.raceTraffic({ density: 1, line })
    let seen = 0, held = 0
    for (let t = 0; t < 120; t += 0.25) {
      for (let k = 0; k < 5; k++) step()
      for (const c of cars()) if (c.x > CX + 60 && apart(c) < 260 && Math.cos(c.heading) < 0) { seen++; if (c.wait === 'lights') held++ }
    }
    check(seen > 20 && held === 0, `no light stops the street's cars on the line of a race (${held} of ${seen} looks)`)
  })
  // The same car down each lane of the four, with tram lines in the cross street from the start and with them late.
  const tram = [526187, 677641, 527187, 676641, CX, CZ, 528138, 675689, 529138, 674672]
  const back = tram.reduce((a, _, i) => (i % 2 ? a : [tram[i], tram[i + 1], ...a]), [])
  const stands = async (trams, wait) => {
    let open = () => {}
    const late = wait ? new Promise((r) => { open = r }) : null, at = []
    await corner(2, async ({ st, step, cars }) => {
      st.raceTraffic({ density: 0, line: null })
      const send = (lane) => {
        for (let go = 0; go < 4; go++) {
          const car = st.spawnEmergency({ kind: 'police', roadKey: key(MARKET, 65329978, NW), lane, s: 10, siren: false })
          let there = null
          for (let t = 0; t < 45 && !there; t += 0.25) {
            for (let k = 0; k < 5; k++) step()
            const c = cars().find((o) => o.id === car?.id)
            if (c?.wait === 'lights' && c.v === 0) there = Math.round(apart(c))
          }
          if (car) st.remove(car.id)
          if (there) return there
        }
        return NaN
      }
      for (const lane of [0, 1, 2, 3]) send(lane)
      open()
      for (let i = 0; i < 20; i++) { step(1e-4); await new Promise((r) => setTimeout(r, 1)) }
      for (const lane of [0, 1, 2, 3]) at.push(send(lane))
    }, { trams, late, bus: null })
    return at
  }
  const none = await stands([], false), early = await stands([tram, back], false), after = await stands([tram, back], true)
  check(none.join() !== early.join() && early.every((d, i) => Math.abs(d - after[i]) <= 2), `tram lines move the stop lines, whenever they load (${none.join(', ')} cells from the middle without; ${early.join(', ')} with; ${after.join(', ')} when late)`)
}

console.log(failures.length ? `\nFAILED (${failures.length})` : '\nok')
process.exit(failures.length ? 1 : 0)

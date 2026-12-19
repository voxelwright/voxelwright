// The street's own cars at a crossing with lights (#1972): the junction of Third and Mission as the release draws it, fed by
// plain roads. Traffic locked there for good, and a player who followed the route to the garage met a wall of standing cars.
//
// It holds the street to what a person standing on that corner would expect:
//   1. A car that waits for the light stands clear of every lane that crosses in front of it.
//   2. A car already in the crossing leaves it, whatever the light turns to, and gives way to oncoming cars when it turns across.
//   3. A bus does not enter a crossing that it cannot leave, and it serves its stops and drives on.
//   4. Cars that block each other in view get apart by themselves, and no body goes through another.
//   5. A car that has stood longer than a light cycle where nobody looks goes back to the street's pool.
//
//   node kits/test/traffic-junctions.mjs
import { boxGap, laneOffset, street } from '../open-world/street/index.ts'
import { stepDeepensOverlap } from '../open-world/street/geometry.ts'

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

async function corner(seed, fn, { things = [], from = 1000 + seed * 17 } = {}) {
  const kept = { fetch: globalThis.fetch, Worker: globalThis.Worker, matchMedia: globalThis.matchMedia, document: globalThis.document, random: Math.random }
  let state = seed
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  const files = {
    'life/index.json': { life: { '552.7_4181.5': { path: 'sq.json' } }, transit: { path: 'transit.json' } },
    'life/sq.json': { walk: [], roads: ROADS, park: [], rail: [], heads: [], roadTags: {} },
    'life/transit.json': { routes: [], buses: [{ ref: '14', kind: 'bus', operator: 'city', hours: [0, 24], pieces: [{ roads: BUS_ROADS, stops: BUS_STOPS }] }] },
    'cars/index.json': { cars: Object.keys(MODELS).map((id) => ({ id, kind: MODELS[id].kind })) },
    ...Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [`cars/${id}.json`, m])),
  }
  globalThis.fetch = async (url) => {
    const name = Object.keys(files).find((f) => String(url).endsWith(f))
    return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 })
  }
  let clock = from
  const view = { eye: [CX + 120, 90, CZ - 120], forward: [-0.7, 0, 0.7], right: [0.7, 0, 0.7], up: [0, 1, 0], tanHalf: 0.9 }
  try {
    const st = street({
      life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
      land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
      hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], bodies: () => [], feet: () => null,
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
    return await fn({ st, view, step, cars: () => st.snapshot(CX, CZ, 4000).filter((c) => c.kind === 'traffic') })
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
const inCrossing = (c) => apart(c) < 170 && LANES.some((l) => crosses(c, l) && gapOf(c, l) < -2)

console.log('1. Six minutes at Third and Mission, seen from the corner')
for (const seed of (process.env.SEEDS ?? '1,2,3').split(',').map(Number)) {
  await corner(seed, async ({ st, step, cars }) => {
    const still = new Map(), inWay = new Map(), caught = new Set(), ended = new Set(), deep = new Map()
    let longest = 0, peak = 0
    for (let tick = 0; tick < 7200; tick++) {
      step()
      if (tick % 5) continue
      const all = cars()
      peak = Math.max(peak, all.length)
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
    check(left.turns > 0 && left.conflicts === 0, `${say} who turns across gives way (${left.turns} turns, ${left.conflicts} in front of an oncoming car)`)
    check(buses.stops > 0, `${say} the bus serves its stops and drives on (${buses.stops})`)
    check(ended.size === 0, `${say} no car takes a congested road for the end of the road (${ended.size})`)
    check(deep.size === 0, `${say} no body goes into another (${[...deep].map(([k, g]) => `${k} by ${-g} cells`).join(', ') || 'none'})`)
  })
}

// Two wrecks side by side, close behind the crossing, on the only way out of the bus's road.
const wrecks = () => {
  const [x0, z0, x1, z1] = ROADS.find((r) => r[0] === MAIN && r[1] === SE).slice(7), len = Math.hypot(x1 - x0, z1 - z0), tx = (x1 - x0) / len, tz = (z1 - z0) / len
  return [0, 1].map((lane) => {
    const off = laneOffset(2, 49, lane, 0, 'right')
    return { size: [47, 15, 19], state: { speed: 0 }, where: { at: [x0 + tx * 90 - tz * off, 48, z0 + tz * 90 + tx * off], front: [tx, 0, tz] } }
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

console.log(failures.length ? `\nFAILED (${failures.length})` : '\nok')
process.exit(failures.length ? 1 : 0)

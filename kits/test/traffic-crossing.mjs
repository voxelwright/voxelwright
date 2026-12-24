// Cars that cross the player's street, and a player who comes fast (#2504): a crossing car saw only what was already in its path,
// so it drove out before somebody who came at 70 mph and was hit in the side. It now reckons where they will be when it gets there,
// and waits if both would be there at once and it can still stop. Whoever stands, creeps or is far off holds nobody up.
//   1. who waits for whom, one car and one player at a time;
//   2. a player comes down the street at 30, 50 and 70 mph, timed to meet a car that drives up to it: hardly ever is one in their way
//      0.2 s before they are there;
//   3. a player parked before a crossing leaves it as busy as it is without them.
//
//   node kits/test/traffic-crossing.mjs
import { comesAgainst, crossingGap } from '../open-world/street/geometry.ts'
import { boxGap, street } from '../open-world/street/index.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// Two squares of the map: `life/` names them by their south-west corner in km, 10 000 cells a side.
const FIRST = '551.7_4182.5', LAST = '551.7_4183.5'
const X0 = 517000, Z0 = 665000, BLOCK = 1000, COLS = 10
// The player's street runs east at z = 664000, in the square north of the line z = 665000. The streets south of it are the first in.
const node = (col, row) => 1000 + row * 100 + col
const at = (col, row) => [X0 + col * BLOCK, Z0 - 1000 + row * BLOCK]
function squares(oneWay, lanes = 2, light = -1) {
  const roads = [[], []], ROWS = 5
  const flags = (oneway, cls) => cls * 16 + (oneway ? 1 : 0)
  const wayOf = (horizontal, k) => (horizontal ? 500 + k : 700 + k)
  const open = (horizontal, k, back) => !(horizontal && k === 0 && oneWay && back)
  const nexts = (col, row, way, fromCol, fromRow) => {
    const out = []
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const c = col + dc, r = row + dr
      if (c < 0 || r < 0 || c > COLS || r >= ROWS || (c === fromCol && r === fromRow)) continue
      if (!open(dc !== 0, row, dc < 0)) continue
      // (Nobody turns off at the light: this is about who comes.)
      if (col === light && row === 0 && fromRow === 0 && dr) continue
      out.push(wayOf(dc !== 0, dc !== 0 ? row : col), node(c, r))
    }
    return out
  }
  const add = (way, a, b, horizontal, k) => {
    const one = horizontal && k === 0 && oneWay
    roads[Math.min(a[1], b[1]) === 0 ? 1 : 0].push([way, node(...a), node(...b), one ? lanes : 1, flags(one, 2), nexts(b[0], b[1], way, a[0], a[1]), b[1] === 0 && b[0] === light ? 2 : 0, ...at(...a), ...at(...b)])
  }
  for (let row = 0; row < ROWS; row++) for (let col = 0; col < COLS; col++) {
    add(wayOf(true, row), [col, row], [col + 1, row], true, row)
    if (open(true, row, true)) add(wayOf(true, row), [col + 1, row], [col, row], true, row)
  }
  for (let col = 0; col <= COLS; col++) for (let row = 0; row + 1 < ROWS; row++) {
    add(wayOf(false, col), [col, row], [col, row + 1], false, col)
    add(wayOf(false, col), [col, row + 1], [col, row], false, col)
  }
  return roads.map((r) => ({ walk: [], roads: r, park: [], rail: [], heads: [], roadTags: {} }))
}

const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (id, long, wide = 19) => {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  return { name: id, kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const MODELS = { saloon: model('saloon', 47), suv: model('suv', 49) }
// The third street of five: cars come over it from both sides.
const STREET_Z = Z0 + 1000


/**
 * A player's car on the street, which runs both ways. With `speed` it comes down it again and again, each time so that it reaches a
 * crossing `late` s after a car that drives up to it would be in the middle; else it stands `parked` cells before one, or is not there.
 */
async function ride({ seed = 1, speed = 0, late = 0, seconds = 120, parked = 0, trace = false }) {
  const kept = { fetch: globalThis.fetch, Worker: globalThis.Worker, matchMedia: globalThis.matchMedia, document: globalThis.document, random: Math.random }
  let state = seed
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  const [first, last] = squares(false, 1)
  const files = {
    'life/index.json': { life: { [FIRST]: { path: 'first.json' }, [LAST]: { path: 'last.json' } } }, 'life/first.json': first, 'life/last.json': last,
    'cars/index.json': { cars: Object.keys(MODELS).map((id) => ({ id, kind: 'car' })) }, ...Object.fromEntries(Object.entries(MODELS).map(([id, m]) => [`cars/${id}.json`, m])),
  }
  globalThis.fetch = async (url) => { const name = Object.keys(files).find((f) => String(url).endsWith(f)); return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 }) }
  // (It drives east, to the right of the middle, clear of who waits at a stop line. The eye stays over the fourth crossing, where the traffic is.)
  const LANE = 14, MID = X0 + 4 * BLOCK, away = X0 - 4000, Z = STREET_Z + LANE
  let clock = 1000 + seed * 17, x = parked ? MID - parked : away
  const view = { eye: [MID - 100, 60, Z], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 }
  const thing = { id: 9001, alive: true, size: [46, 11, 20], motor: { front: 0 }, strobes: null, state: { speed: 0 }, where: { at: [x, 45, Z], front: [1, 0, 0] } }
  try {
    const st = street({
      life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
      land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
      hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => [], feet: () => [MID - 100, 41, Z],
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: { things: [thing], riding: thing, where: (t) => t.where, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
      hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    const step = (dt) => { clock += dt; thing.where.at[0] = x; thing.state.speed = x === away || parked ? 0 : speed; st.frame(dt, view) }
    for (let i = 0; i < 120; i++) { step(0.016); await new Promise((r) => setTimeout(r, 4)) }
    const out = { runs: 0, hit: 0, near: 0, crossed: 0 }, side = new Map(), past = new Map()
    let rest = 0, hit = false, near = false, until = 0
    for (let tick = 0; tick < seconds * 30; tick++) {
      const all = st.snapshot(MID, STREET_Z, 3400).filter((c) => c.kind === 'traffic'), cars = all.filter((c) => Math.abs(Math.sin(c.heading)) > 0.7)
      if (trace && x !== away) for (const c of all) { const h = past.get(c.id) ?? []; h.push([((c.x - x) / speed).toFixed(2), Math.round(Z - c.z), Math.round(c.v), c.wait ?? '-', c.heading.toFixed(1), c.siren ? 'S' : ''].join(' ')); past.set(c.id, h) }
      if (speed && x === away && --rest <= 0) {
        // Who drives up to the street, and is in the player's lane in about two seconds.
        const c = cars.find((c) => { const way = Math.sign(Math.sin(c.heading)), left = (Z - c.z) * way; return c.v > 25 && left > 60 && left / c.v > 1.6 && left / c.v < 2.4 && c.x > MID - 2200 })
        if (c) { x = c.x - speed * (Math.abs(Z - c.z) / c.v + late); until = c.x + 300; hit = near = false; out.runs++; past.clear() }
      } else if (speed && x !== away) { x += speed / 30; if (x > until) { x = away; rest = 60; if (hit) out.hit++; if (near) out.near++ } }
      step(1 / 30)
      for (const c of cars) {
        const was = side.get(c.id), now = Math.sign(c.z - STREET_Z)
        if (was && was !== now) out.crossed++
        side.set(c.id, now)
        if (x === away) continue
        // How long before the player's nose is where the car is, if it is in their way at all.
        const box = (ahead) => boxGap(c.x, c.z, Math.cos(c.heading), Math.sin(c.heading), c.long / 2, c.wide / 2, x + ahead / 2, Z, 1, 0, 23 + ahead / 2, 10) < 0
        if (box(speed * 0.2)) { if (trace && !near) console.log('near', c.id, (past.get(c.id) ?? []).slice(-75).filter((_, i) => i % 5 === 0).join(' | ')); near = true }
        if (box(0)) { if (trace && !hit) console.log('HIT', c.id); hit = true }
      }
    }
    return out
  } finally {
    globalThis.fetch = kept.fetch; globalThis.Worker = kept.Worker; globalThis.matchMedia = kept.matchMedia; globalThis.document = kept.document; Math.random = kept.random
  }
}

console.log('who waits for whom')
{
  // (The car comes up from the south to a street whose lane is 100 cells ahead; the player is `off` seconds from its way.)
  const gap = (speed, off, v = 40, far = 100) => crossingGap({ x: 0, z: 0, hx: 0, hz: 1, halfL: 24, halfW: 10, v }, { x: -speed * off, z: far, hx: 1, hz: 0, long: 23, wide: 10, v: speed }, 60, 18)
  for (const speed of [130, 220, 310]) check(gap(speed, 2) > 0 && gap(speed, 2) < 60, `it stops short of one who comes at ${speed / 10} m/s and would be there with it (in ${gap(speed, 2).toFixed(0)} cells)`)
  check(gap(0, 0) === Infinity && crossingGap({ x: 0, z: 0, hx: 0, hz: 1, halfL: 24, halfW: 10, v: 40 }, { x: -80, z: 100, hx: 1, hz: 0, long: 23, wide: 10, v: 0 }, 60, 18) === Infinity, 'it does not wait for one who is parked')
  check(gap(30, 2) === Infinity, 'nor for one who creeps')
  check(gap(310, 6) === Infinity, 'nor for one who is far off')
  check(gap(310, -1) === Infinity, 'nor for one who is past')
  check(gap(310, 2, 110, 60) === Infinity, 'it goes on if it could only stop in the way')
  const against = (speed, off) => comesAgainst({ x: 0, z: 0, hx: 1, hz: 0, halfL: 24, v: 0 }, { x: 36 + speed * off, z: -34, hx: -1, hz: 0, long: 23, v: speed }, 36, 18)
  check(against(310, 2) && against(130, 2), 'one that turns across the street waits for who comes down it')
  check(!against(0, 0) && !against(310, 6) && !against(310, -1), 'and not for one who stands, is far off or is past')
}

console.log('a player who comes fast')
for (const speed of [130, 220, 310]) {
  const sum = { runs: 0, hit: 0, near: 0, crossed: 0 }
  for (const late of [-0.3, 0, 0.3]) for (const seed of [1, 2]) { const o = await ride({ seed, speed, late, trace: !!process.env.TRACE }); for (const k in sum) sum[k] += o[k] }
  check(sum.runs >= 60 && sum.near <= sum.runs * 0.12, `at ${speed / 10} m/s a car is in the way of ${sum.near} of ${sum.runs} drives (12 % at the most)`)
  check(sum.hit <= 2, `and ${sum.hit} are hit (2 at the most)`)
}

console.log('a player who is parked')
{
  const busy = async (parked) => { let n = 0; for (const seed of [1, 2, 3]) n += (await ride({ seed, parked })).crossed; return n }
  const free = await busy(0)
  for (const parked of [60, 120]) { const n = await busy(parked); check(n >= free * 0.75, `${parked / 10} m before a crossing: ${n} cars cross the street, ${free} without them`) }
}

console.log(failures.length ? `\n${failures.length} failed` : '\nok')
process.exit(failures.length ? 1 : 0)

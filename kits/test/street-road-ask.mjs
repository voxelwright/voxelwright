// What one ask of the street's roads costs (#974): the chase driver (scenarios.mjs runHighSpeedDriveBeat) asks
// `street.roads()` for the roads within 300 m from the page's own thread, and play-gate.mjs voids a run whose driver
// held that thread over half a frame. On a ROG Ally one ask cost up to 8.8 ms: 1.3 to 3.6 ms looking over every
// loaded road (about 18,000) whatever the reach, and 0.1 ms for each new road's clearance probe, 82 of them in the
// ask after an unstick.
//
// Loads four life squares of a lattice of roads (about 4,800) into the real street with a stand-in land, then counts,
// not times: an ask given a probe budget (the driver's) must look only at the roads filed in the grid squares its
// reach covers, probe no more new roads than its budget (counted by the land's own queries too), nearest first, and
// leave the rest unknown for the next ask. Asked again until none is unknown, it must give the roads a brute-force
// pass over the lattice gives, all open; an ask with no budget (the game's own callers) still looks over every loaded
// road in the order they were loaded and probes every new one.
//
//   node kits/test/street-road-ask.mjs
import { street } from '../open-world/street/index.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// Four squares round the corner (210000, 670000) cells: x 200000..220000, z 660000..680000 (street.ts lifeSquareBox).
const SQUARES = [[520, 4182], [521, 4182], [520, 4183], [521, 4183]]
const STEP = 400
const lattice = new Map()
const brute = []
for (const [e, n] of SQUARES) {
  const x0 = (e * 1000 - 500000) * 10, z0 = (4250000 - n * 1000 - 1000) * 10
  const roads = []
  const id = (i, j) => e * 1_000_000 + n % 100 * 10_000 + i * 100 + j
  for (let i = 0; i < 25; i++) for (let j = 0; j < 25; j++) {
    const ax = x0 + 100 + i * STEP, az = z0 + 100 + j * STEP
    if (i < 24) roads.push([9000 + roads.length, id(i, j), id(i + 1, j), 2, 0x20, [], 0, ax, az, ax + STEP, az])
    if (j < 24) roads.push([9000 + roads.length, id(i, j), id(i, j + 1), 2, 0x20, [], 0, ax, az, ax, az + STEP])
  }
  for (const r of roads) brute.push({ key: `${r[0]}/${r[1]}/${r[2]}`, x0: Math.min(r[7], r[9]), z0: Math.min(r[8], r[10]), x1: Math.max(r[7], r[9]), z1: Math.max(r[8], r[10]), mx: (r[7] + r[9]) / 2, mz: (r[8] + r[10]) / 2, len: STEP })
  lattice.set(`${e}_${n}`, { walk: [], roads, park: [], rail: [], heads: [] })
}

// `dry`: a band of land not streamed in yet (ground_at below -25, as the page's land says).
const land = { queries: 0, dry: null, ground_at(x, z) { land.queries++; return land.dry?.(x, z) ? -30 : 42 }, feet_at: () => 43, world_kind: () => 0, top_at: () => 6 }
const fakeEl = () => ({ style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
globalThis.document ??= { hidden: false, documentElement: fakeEl(), head: fakeEl(), body: fakeEl(), addEventListener() {}, removeEventListener() {}, getElementById: () => null, createElement: fakeEl }
globalThis.window ??= globalThis
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener ??= () => {}
globalThis.Worker = class { postMessage() {} terminate() {} }
globalThis.fetch = async (url) => {
  const s = String(url)
  if (s.includes('/cars/')) return new Response(JSON.stringify({ cars: [] }), { status: 200 })
  if (s.endsWith('index.json')) return new Response(JSON.stringify({ life: Object.fromEntries([...lattice.keys()].map((k) => [k, { path: `${k}.json` }])) }), { status: 200 })
  for (const [k, sq] of lattice) if (s.endsWith(`${k}.json`)) return new Response(JSON.stringify(sq), { status: 200 })
  return new Response('', { status: 404 })
}

const st = street({
  life: new URL('http://localhost/life/'), cars: new URL('http://localhost/cars/'), land,
  fine: () => true, hour: () => 12, rain: () => 0, lights: () => 0, clock: () => 1000, shocks: [], taken: new Set(), cuts: [],
  bodies: () => [], feet: () => null,
  pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
  alive: { things: [], struck: [], riding: null, where: () => null, spawn: async () => ({ id: 0, alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
  hud: { cue: () => ({ remove() {} }), notice() {} },
  input: { held: () => false, push: () => () => {}, always: () => () => {} },
})
const AT = [210000, 670000], REACH = 3000, BUDGET = 6
const view = { eye: [AT[0], 30, AT[1]], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5, aspect: 1.5 }
// Loaded when every lattice road is there (the reach is far wider than the lattice, so every loaded road is listed).
const total = brute.length
for (let i = 0; i < 400; i++) {
  st.frame(0.016, view)
  await new Promise((r) => setTimeout(r, 2))
  if (st.roads(AT[0], AT[1], 1e7, 0).length === total) break
}
const loaded = st.roads(AT[0], AT[1], 1e7, 0).length
check(loaded === total, `the four squares are loaded: ${loaded} of ${total} roads`)

// What the old full pass gave for this ask, restricted to roads with a part in the reach's square (the grid's own reach).
const want = brute.filter((r) => Math.hypot(r.mx - AT[0], r.mz - AT[1]) <= REACH + r.len / 2 && r.x1 >= AT[0] - REACH && r.x0 <= AT[0] + REACH && r.z1 >= AT[1] - REACH && r.z0 <= AT[1] + REACH)
// The grid squares (100 m) the reach covers, and the roads filed in them (a road crossing squares counted in each).
const G = 1000, gx0 = Math.floor((AT[0] - REACH) / G), gx1 = Math.floor((AT[0] + REACH) / G), gz0 = Math.floor((AT[1] - REACH) / G), gz1 = Math.floor((AT[1] + REACH) / G)
let filed = 0
for (const r of brute) {
  const ox0 = Math.max(gx0, Math.floor(r.x0 / G)), ox1 = Math.min(gx1, Math.floor(r.x1 / G)), oz0 = Math.max(gz0, Math.floor(r.z0 / G)), oz1 = Math.min(gz1, Math.floor(r.z1 / G))
  if (ox1 >= ox0 && oz1 >= oz0) filed += (ox1 - ox0 + 1) * (oz1 - oz0 + 1)
}

// One probe's land queries, measured on this lattice (every road is as long and as wide).
land.queries = 0
st.roads(AT[0] + 5000, AT[1] + 5000, 200, 1)
const perProbe = land.queries
check(perProbe > 0 && st.roadAsk?.probed === 1, `a one-probe ask probes one road: ${perProbe} land queries (roadAsk ${JSON.stringify(st.roadAsk)})`)

// The roads the street's own frames probed already (an ask with no probes to spend probes none).
const knownBefore = new Set(st.roads(AT[0], AT[1], REACH, 0).filter((r) => r.open !== null).map((r) => r.key))
land.queries = 0
const first = st.roads(AT[0], AT[1], REACH, BUDGET)
const ask = st.roadAsk ?? {}
const unknownFirst = first.filter((r) => r.open === null).length
check(first.length === want.length, `the ask gives the roads within its reach: ${first.length}, a brute-force pass ${want.length}`)
check(ask.scanned === filed && ask.scanned < total / 4, `it looks at the roads filed in the grid squares its reach covers: ${ask.scanned} (${filed} filed there; ${total} loaded)`)
check(ask.probed === BUDGET && land.queries <= BUDGET * perProbe, `it probes at most ${BUDGET} new roads: roadAsk.probed ${ask.probed}, ${land.queries} land queries (${BUDGET * perProbe} for ${BUDGET} probes)`)
check(unknownFirst > 0 && unknownFirst === ask.unknown && unknownFirst === first.length - knownBefore.size - BUDGET, `the rest come back unknown (open null): ${unknownFirst}, roadAsk.unknown ${ask.unknown}, ${knownBefore.size} known before`)
// The nearest go first: the grid squares are walked ring by ring from the reach's middle, so no probed road is in a
// farther ring than an unknown one (a road's ring: the nearest of the squares it is filed in).
const cx = Math.floor(AT[0] / G), cz = Math.floor(AT[1] / G)
const ringOf = (r) => {
  const xs = [r.line[0], r.line[2]], zs = [r.line[1], r.line[3]]
  const ax = Math.floor(Math.min(...xs) / G), bx = Math.floor(Math.max(...xs) / G), az = Math.floor(Math.min(...zs) / G), bz = Math.floor(Math.max(...zs) / G)
  const dx = cx < ax ? ax - cx : cx > bx ? cx - bx : 0, dz = cz < az ? az - cz : cz > bz ? cz - bz : 0
  return Math.max(dx, dz)
}
const probedRing = Math.max(...first.filter((r) => r.open !== null && !knownBefore.has(r.key)).map(ringOf)), unknownRing = Math.min(...first.filter((r) => r.open === null).map(ringOf))
check(probedRing <= unknownRing, `the budget goes to the nearest new roads: the probed are in grid ring ${probedRing} at most, the unknown in ring ${unknownRing} at least`)

let asks = 1, last = first
while (st.roadAsk && st.roadAsk?.unknown > 0 && asks < 500) { last = st.roads(AT[0], AT[1], REACH, BUDGET); asks++ }
const expectAsks = Math.ceil((unknownFirst + BUDGET) / BUDGET)
check(asks === expectAsks, `asked again from the same place, every road is known after ${asks} asks (${expectAsks} expected)`)
const full = st.roads(AT[0], AT[1], REACH)
const lastKeys = new Map(last.map((r) => [r.key, r.open]))
const wantKeys = new Set(want.map((r) => r.key))
const same = last.length === want.length && last.every((r) => wantKeys.has(r.key) && r.open === true) && full.every((r) => !wantKeys.has(r.key) || lastKeys.get(r.key) === r.open)
check(same && st.roadAsk?.probed === full.length - want.length, `an ask with no budget (every loaded road looked over) then gives the same roads, all open, and probes only the ${full.length - want.length} with no part in the reach (${st.roadAsk?.probed} probed)`)
check(st.roadAsk?.scanned === total, `an ask with no budget looks over every loaded road, in the order they were loaded: ${st.roadAsk?.scanned} of ${total}`)

// Land not loaded yet, nearest the ask (a fast car's streaming): the roads on it must not take every ask's budget, or
// the roads behind them would stay unknown and the driver would ask every tick. They come back closed (as a probe
// finds them), are probed again only after a second, and the rest become known in as many asks as the budget allows.
const DRY = [AT[0] + 6000, AT[1] - 6000]
land.dry = (x) => Math.abs(x - DRY[0]) < 900
let dryAsks = 0, dryList = []
do { dryList = st.roads(DRY[0], DRY[1], REACH, BUDGET); dryAsks++ } while (st.roadAsk?.unknown > 0 && dryAsks < 500)
const dryClosed = dryList.filter((r) => r.open === false).length, dryOpen = dryList.filter((r) => r.open === true).length
const dryWant = Math.ceil(dryList.length / BUDGET) + 1
check(dryClosed > BUDGET && dryOpen > 0 && dryAsks <= dryWant, `with the nearest land not loaded, every road is known or closed after ${dryAsks} asks (${dryWant} at most): ${dryClosed} on unloaded land closed, ${dryOpen} open`)
land.queries = 0
const again = st.roads(DRY[0], DRY[1], REACH, BUDGET)
check(st.roadAsk?.probed === 0 && st.roadAsk?.unknown === 0 && land.queries === 0 && again.filter((r) => r.open === false).length === dryClosed, `asked again within a second, the roads on unloaded land are not probed again (${st.roadAsk?.probed} probed, ${land.queries} land queries)`)
land.dry = null

// A fresh place with no budget (the game's callers: summon.ts, scenarios.ts): every new road probed in the one ask.
const far = [AT[0] - 6000, AT[1] - 6000]
const fresh = st.roads(far[0], far[1], 1500)
check(fresh.length > 0 && fresh.every((r) => r.open === true) && st.roadAsk?.unknown === 0 && st.roadAsk?.probed === fresh.length, `with no budget every new road is probed in the one ask: ${st.roadAsk?.probed} probed of ${fresh.length}`)

if (failures.length) { console.error(`\nFAILED: ${failures.length} check(s)`); process.exit(1) }
console.log('\nstreet-road-ask: ok')
process.exit(0)

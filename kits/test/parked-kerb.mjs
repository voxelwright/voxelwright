// Where a car parks when the pavement comes out into its place (#2504, #1740). The game kept only the middle of a parked car off the
// pavement, so a side of it could stand up on the kerb.
//   1. a car that would reach 0.4 m or more over the kerb is not set down, at either kerb and at either end of it; a tyre on the
//      kerb's edge stays, and so does a car in a mapped car park;
//   2. it is asked for the car that is about to stand there: where a wide one is refused, a narrow one may stay;
//   3. every other car of the street stays as it is, and nothing is asked again of cars that stand.
//
//   node kits/test/parked-kerb.mjs
import { street } from '../open-world/street/index.ts'
import { PAVEMENT_TOP } from '../open-world/street/types.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// One street of one lane, east along z = 665500 in a square of the map, with 40 places on each side of it and a car park beside it.
const SQUARE = '551.7_4182.5', X0 = 517000, Z = 665500, OFF = 32, KERB = OFF + 14, LOT = 200
const park = []
for (let i = 0; i < 40; i++) for (const side of [1, -1]) park.push(X0 + 400 + i * 58, Z + side * OFF, 0, 0)
for (let i = 0; i < 20; i++) park.push(X0 + 400 + i * 58, Z + LOT, 0, 1)
const life = { walk: [], roads: [[500, 1, 2, 1, 33, [], 0, X0 + 100, Z, X0 + 3400, Z]], park, rail: [], heads: [], roadTags: {} }
const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (id, long, wide) => {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  return { name: id, kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const NARROW = 20, WIDE = 26, MODELS = { narrow: model('narrow', 47, NARROW), wide: model('wide', 47, WIDE) }
const files = { 'life/index.json': { life: { [SQUARE]: { path: 'one.json' } } }, 'life/one.json': life, 'cars/index.json': { cars: Object.keys(MODELS).map((id) => ({ id, kind: 'car' })) }, 'cars/narrow.json': MODELS.narrow, 'cars/wide.json': MODELS.wide }
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
globalThis.fetch = async (url) => { const name = Object.keys(files).find((f) => String(url).endsWith(f)); return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 }) }

// (The middle of a place that stands empty is asked about at every look for parked cars, as it was before.)
const MIDDLES = new Set(park.flatMap((x, i) => (i % 4 ? [] : [`${x}/${park[i + 1]}`])))
/** The cars that stand along the street, by their places, where the pavement also covers `out`: [x from, x to, z from, z to]. */
async function stands(out = []) {
  let clock = 1000, asked = 0
  const paved = (x, z) => Math.abs(z - Z) >= KERB && Math.abs(z - Z) < 90 || out.some(([x0, x1, z0, z1]) => x >= x0 && x <= x1 && z >= z0 && z <= z1)
  const view = { eye: [X0 + 1600, 60, Z], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 }
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'), place: { trafficDensity: 0 },
    land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: (x, z) => { if (!MIDDLES.has(`${x}/${z}`)) asked++; return paved(x, z) ? PAVEMENT_TOP : 6 } },
    hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => [], feet: () => null,
    pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
    alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
  })
  const step = () => { clock += 0.05; st.frame(0.05, view) }
  // (The street reads its files and takes the map in by the clock: a busy machine needs longer.)
  for (const late = performance.now() + 20_000; !(st.ready && st.debug.heldSquares.length) && performance.now() < late; ) { st.frame(0, view); await new Promise((r) => setTimeout(r, 5)) }
  await new Promise((r) => setTimeout(r, 50))
  for (let i = 0, was = -1, same = 0; i < 600 && same < 20; i++) { step(); const now = st.debug.parked; same = now === was && now ? same + 1 : 0; was = now; await new Promise((r) => setTimeout(r, 1)) }
  const parked = new Map(st.snapshot(X0 + 1600, Z, 2600).filter((c) => c.kind === 'parked').map((c) => [`${c.x}/${c.z}`, c]))
  const first = asked
  asked = 0
  for (let i = 0; i < 60; i++) step()
  st.reset?.()
  return { parked, asked, first }
}

const before = await stands(), all = [...before.parked.values()]
const of = (wide, z) => all.filter((c) => c.wide === wide && c.z === z)
const right = of(WIDE, Z + OFF), left = of(WIDE, Z - OFF), narrow = of(NARROW, Z + OFF), lot = of(WIDE, Z + LOT)
check(right.length >= 5 && left.length >= 2 && narrow.length >= 1 && lot.length >= 1, `on a straight kerb cars stand on both sides and in the car park (${all.length})`)

// The pavement comes out to `reach` cells under the car's side, over the stretch `x0` to `x1` of it.
const under = (c, reach, x0 = -30, x1 = 30) => { const side = Math.sign(c.z - Z), edge = c.z + side * (c.wide / 2 - reach); return [c.x + x0, c.x + x1, side > 0 ? edge : c.z - 40, side > 0 ? c.z + 40 : edge] }
const gone = { 'deep under one at the right-hand kerb': [right[0], 12], 'deep under one at the left-hand kerb': [left[0], 12], '0.4 m under one': [right[1], 4], 'under the front of one only': [right[2], 10, 8, 30], 'under the back of one only': [right[3], 10, -30, -8] }
const kept = { '0.3 m under one, a tyre on the kerb\'s edge': [right[4], 3], '0.3 m under one at the left-hand kerb': [left[1], 3], '0.1 m under a narrow one, where a wide one would reach 0.4 m over': [narrow[0], 1], 'deep under one in a car park': [lot[0], 12] }
const first = before.first, now = await stands([...Object.values(gone), ...Object.values(kept)].map((a) => under(...a)))
const at = ([c]) => now.parked.has(`${c.x}/${c.z}`)
for (const [what, a] of Object.entries(gone)) check(!at(a), `with the pavement ${what}, it is not set down`)
for (const [what, a] of Object.entries(kept)) check(at(a), `with the pavement ${what}, it stays`)
check(under(narrow[0], 1)[2] === Z + OFF + WIDE / 2 - 4, 'that pavement would reach 0.4 m under a wide one')
const lost = Object.values(gone).map(([c]) => `${c.x}/${c.z}`)
check([...before.parked].every(([k, c]) => lost.includes(k) || now.parked.get(k)?.model === c.model) && now.parked.size === all.length - lost.length, `every other car of the street stands as before (${now.parked.size} of ${all.length})`)
check(first > 0 && now.asked === 0, `and in 60 frames more the ground under their sides is not asked about again (${now.asked}; ${first} questions set ${all.length} cars down)`)

if (failures.length) { console.error(`\nparked-kerb: ${failures.length} failed`); process.exit(1) }
console.log('\nparked-kerb: ok')
process.exit(0)

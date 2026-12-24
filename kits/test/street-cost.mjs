// What a step of the street costs, and whether two checkouts of the street do the same (#2590). The real traffic, walkers
// and shop fronts run over the real ground of Clay St: somebody walks along it, past the tables and crates, and then drives
// down it. Every car and walker of every step goes into a hash, bit for bit, so a change that only makes the street
// cheaper leaves the hash as it was. Needs a built city (`dist-sf`); without one it says so and is not run.
//
//   node kits/test/street-cost.mjs [--steps 1500] [--seeds 7,8] [--against <another checkout>] [--rounds 2] [--json]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const arg = (name, or) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? or : process.argv[i + 1] }
const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '../..'), ROOT = resolve(arg('root', HERE)), AGAINST = arg('against', '')
const STEPS = Number(arg('steps', 1500)), SEEDS = arg('seeds', '7,8').split(',').map(Number), DT = 1 / 60

/** One checkout after the other, in turns, each in its own process: what else the machine does falls on both. */
if (AGAINST) {
  const run = (root) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--root', root, '--steps', STEPS, '--seeds', SEEDS.join(','), '--json'].map(String), { encoding: 'utf8', maxBuffer: 1e8 }).trim().split('\n').at(-1))
  const best = {}, hashes = {}
  for (let k = 0; k < Number(arg('rounds', 2)); k++) for (const [name, root] of [['other', resolve(AGAINST)], ['this', HERE]]) for (const r of run(root)) {
    const key = `${r.seed} ${r.how}`
    ;((hashes[key] ??= {})[name] ??= new Set()).add(r.hash)
    const b = (best[key] ??= {})[name]
    if (!b || r.ms < b.ms) best[key][name] = r
  }
  let same = true
  for (const [key, { other, this: mine }] of Object.entries(best)) {
    const { other: theirs, this: ours } = hashes[key], repeats = theirs.size === 1 && ours.size === 1, equal = repeats && [...theirs][0] === [...ours][0]
    same &&= equal
    console.log(`${equal ? 'ok  ' : 'FAIL'} seed ${key}: ${other.ms.toFixed(3)} -> ${mine.ms.toFixed(3)} ms a step (cars ${other.street.toFixed(3)} -> ${mine.street.toFixed(3)}, walkers ${other.folk.toFixed(3)} -> ${mine.folk.toFixed(3)}); ${mine.cars} cars, ${mine.people} people; ${equal ? 'the same to the last bit' : repeats ? 'THEY DO NOT DO THE SAME' : `ONE CHECKOUT DOES NOT REPEAT ITSELF (${theirs.size} and ${ours.size} ways)`}`)
  }
  process.exit(same ? 0 : 1)
}

const dist = join(HERE, 'engine/dist-sf')
if (!existsSync(join(dist, 'sf/current.json'))) { console.log('skip: no built city (dist-sf)'); process.exit(0) }
const from = (path) => import(pathToFileURL(join(ROOT, path)))
const { street } = await from('kits/open-world/street/index.ts')
const { createNeighborhood } = await from('games/voxels-world/src/neighborhood.ts')
const { JunctionRouter, readJunctionGraph } = await from('engine/page/junction-graph.ts')
const { countReads, mapIn } = await from('engine/test/lib/reads.mjs')
const { device, SIZE, COM } = await from('games/voxels-world/test/lib/struck.mjs')

const json = (path) => JSON.parse(readFileSync(path, 'utf8')), release = json(join(dist, 'sf/current.json')), manifest = join(dist, 'sf', release.manifest)
const level = json(manifest).levels.find((l) => l.level === 0), payload = json(join(dist, 'bay/places.json')), wasm = new WebAssembly.Module(readFileSync(join(HERE, 'engine/page/core.wasm')))
const lifeDir = join(HERE, 'engine/sf/pilot-life'), graphs = join(HERE, 'engine/sf/pilot-graph'), exporter = join(HERE, 'engine/bay/junction_graph.py')
const cache = join(tmpdir(), 'voxelwright-junctions'), vjg = join(cache, `${createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16)}.vjg`)
mkdirSync(cache, { recursive: true })
if (!existsSync(vjg)) execFileSync('python3', [exporter, graphs, vjg])
const graph = readJunctionGraph(new Uint8Array(readFileSync(vjg)))

/** From Kearny up to Powell, on the pavement and down the street. */
const FROM = [521650, 668790], TO = [519280, 669290], LONG = Math.hypot(TO[0] - FROM[0], TO[1] - FROM[1]), WAY = [(TO[0] - FROM[0]) / LONG, (TO[1] - FROM[1]) / LONG]

function city() {
  const core = new WebAssembly.Instance(wasm, {}).exports
  core.bay_begin()
  const load = (method, bytes) => { const p = core.bay_room(bytes.length); new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes); if (core[method]() < 0) throw Error(method) }
  for (const [m, f] of [['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin']]) load(m, readFileSync(join(dist, 'bay', f)))
  const [i0, i1] = [Math.min(FROM[0], TO[0]) - 2500, Math.max(FROM[0], TO[0]) + 2500].map((v) => Math.floor(v / level.size)), [j0, j1] = [Math.min(FROM[1], TO[1]) - 2500, Math.max(FROM[1], TO[1]) + 2500].map((v) => Math.floor(v / level.size))
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const t = level.tiles[`${i}_${j}`]; if (t) load('bay_load', readFileSync(join(dirname(manifest), t.path))) }
  return core
}

const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (kind, long, wide, tall) => { const size = [long, tall, wide], cells = runs(long * tall * wide); return { name: `grey ${kind}`, kind, size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } } }
const MODELS = { saloon: model('car', 47, 19, 15), suv: model('car', 47, 20, 18), van: model('van', 54, 20, 22) }
const index = json(join(lifeDir, 'index.json'))
delete index.transit
const answer = (v) => new Response(typeof v === 'string' ? v : JSON.stringify(v), { status: 200 })
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
globalThis.document = { documentElement: { classList: { contains: () => false, toggle: () => false }, dataset: {} }, getElementById: () => null, createElement: () => ({ id: '', textContent: '' }), head: { append() {} } }
globalThis.fetch = async (url) => {
  const s = String(url), sq = s.match(/life\/(\d[\d._]*\.json)$/)?.[1], car = s.match(/cars\/(\w+)\.json$/)?.[1]
  if (s.endsWith('life/index.json')) return answer(index)
  if (sq) return answer(readFileSync(join(lifeDir, sq), 'utf8'))
  if (car === 'index') return answer({ cars: Object.entries(MODELS).map(([id, m]) => ({ id, kind: m.kind })) })
  return car && MODELS[car] ? answer(MODELS[car]) : new Response('{}', { status: 404 })
}
const loaded = countReads(), wall = performance.now.bind(performance)

async function play(seed, how) {
  const core = city(), driving = how === 'driving', shocks = []
  let clock = 1000 + seed * 37, at = 0, sim = 0
  // The page's clock goes by the steps from the start: what is done by the milliseconds (the map taken in, the shops set out so many
  // a frame, the street's own waits) is then the same on every run and every machine.
  performance.now = () => sim * 1000 + 1e6
  const spot = (off) => { const x = FROM[0] + WAY[0] * at - WAY[1] * off, z = FROM[1] + WAY[1] * at + WAY[0] * off; return [x, core.feet_at(Math.round(x), Math.round(z)), z] }
  // On foot along the shops, 6 m from the middle of the street; in the car down its middle.
  const speed = driving ? 95 : 22, side = driving ? -16 : 62, car = { id: 9001, alive: true, size: [47, 15, 19], state: { speed: driving ? speed : 0, horizontalSpeed: driving ? speed : 0, go: driving ? 1 : 0 }, motor: { front: 0 }, controls: 'drive' }
  const parkedAt = spot(-16)
  const carAt = () => { const p = driving ? spot(side) : parkedAt; return { at: [p[0], p[1] + 7, p[2]], front: [WAY[0], 0, WAY[1]], size: car.size, com: [23.5, 7, 9.5], rot: [0, 0, 0, 1] } }
  const pieces = { add: (born) => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: born ?? { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} }
  const yaw = Math.atan2(WAY[0], WAY[1])
  const shops = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => clock, shocks, land: core, pieces, loadPayload: async () => payload, playerFeet: () => (driving ? null : spot(side)),
    cars: () => { const w = carAt(); return [{ id: car.id, pos: [w.at[0], w.at[1] - 7 + COM[1], w.at[2]], rot: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], size: SIZE, com: COM, mass: 1500, front: w.front, along: car.state.speed, ground: car.state.speed }] },
    carStruck: () => {}, propBroke: () => {},
  })
  const EMPTY = []
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'), land: core, hour: () => 12, rain: () => 0, clock: () => clock, shocks,
    bodies: () => (driving ? EMPTY : [spot(side)]), feet: () => (driving ? null : spot(side)), settled: () => shops.settled(), pushOutProps: (x, y, z, r, out) => shops.pushOutFoot(x, y, z, r, out) ?? null,
    pieces, alive: { things: [car], riding: driving ? car : null, where: (t) => (t === car ? carAt() : null), spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    vehicleRagdolls: true, hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
    junctions: async (opts) => (opts ? new JunctionRouter(graph, opts) : graph),
  })
  const view = { eye: [0, 0, 0], forward: [WAY[0], 0, WAY[1]], right: [-WAY[1], 0, WAY[0]], up: [0, 1, 0], tanHalf: 0.9 }
  const look = () => { const p = spot(side); view.eye = [p[0] - WAY[0] * 40, p[1] + 24, p[2] - WAY[1] * 40] }
  look()
  for (let i = 0; i < 3; i++) { st.frame(DT, view); await loaded() }
  await mapIn(st, view)
  await st.macro.load()
  // The whole map round here before the first step, not as much of it as the disk was in time for.
  for (let held = -1, still = 0; still < 8; ) { sim += DT; st.frame(0, view); await loaded(); const n = st.debug.heldSquares.length; still = n === held ? still + 1 : 0; held = n }
  for (let i = 0; i < 40; i++) { shops.frame(view); await new Promise((r) => setTimeout(r, 1)) }
  for (let i = 0; i < 4000 && (i < 60 || !shops.built); i++) { sim += DT; clock += DT; shops.frame(view) }
  for (const c of st.snapshot(...FROM, 1e5)) if (c.kind === 'traffic') st.remove(c.id)
  st.rng = seed
  const hash = createHash('sha256'), put = (...v) => hash.update(new Float64Array(v.map((n) => n ?? -1)))
  let street_ = 0, folk = 0, counted = 0, cars = 0, people = 0
  const WARM = 300
  for (let i = 0; i < WARM + STEPS; i++) {
    clock += DT; sim += DT; at = (at + speed * DT) % LONG; look()
    shops.frame(view)
    const t0 = wall()
    st.frame(DT, view)
    const t1 = wall(), shown = st.folk(view, sim), t2 = wall()
    if (i >= WARM) { street_ += t1 - t0; folk += t2 - t1; counted++ }
    for (const c of st.cars(view.eye[0], view.eye[2], 1e5)) { put(c.id, c.x, c.y, c.z, c.heading, c.v, c.stuck); hash.update(c.wait); if (i >= WARM && c.kind === 'traffic') cars++ }
    for (const c of st.snapshot(view.eye[0], view.eye[2], 1e5)) { put(c.id, c.s, c.lane, c.laneShift); hash.update(c.road) }
    for (const p of shown) put(p.seed, ...p.at, p.yaw, p.stride, p.pace, p.walking, p.time, p.flinch, p.down)
    if (i >= WARM) people += shown.length
  }
  performance.now = wall
  return { seed, how, ms: (street_ + folk) / counted, street: street_ / counted, folk: folk / counted, cars: Math.round(cars / counted), people: Math.round(people / counted), props: shops.stats.activeProps, hash: hash.digest('hex').slice(0, 24) }
}

const out = []
for (const seed of SEEDS) for (const how of arg('only', 'on foot,driving').split(',')) {
  const r = await play(seed, how)
  out.push(r)
  if (!process.argv.includes('--json')) console.log(`seed ${seed}, ${how}: ${r.ms.toFixed(3)} ms a step (cars ${r.street.toFixed(3)}, walkers ${r.folk.toFixed(3)}); ${r.cars} cars, ${r.people} people, ${r.props} things on the pavement; ${r.hash}`)
}
if (process.argv.includes('--json')) console.log(JSON.stringify(out))

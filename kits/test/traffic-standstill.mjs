// Does the street's own traffic lock itself on the real streets (#2602)? The real traffic rules run over the real map of
// the pilot squares for minutes at several places and with several dice, and every car that stands for over 12 s is
// asked why: the light, a stop sign, a person, a bus at its stop, or a car ahead that stands for one of those. What is left stands
// for nothing a person on the pavement could point at: cars that wait for each other, or for a crossing nobody is on.
//
// Before #2602 it was one in five of them on Clay St. No two runs are the same, so the bound is on all the dice together.
// Columbus Ave and Van Ness Ave still have other knots (written down in #2602): they are for looking, with `--places`.
//
//   node kits/test/traffic-standstill.mjs [--seconds 160] [--seeds 7,8,9] [--places clay,columbus,vanness] [--say] [--all]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JunctionRouter, readJunctionGraph } from '../../engine/page/junction-graph.ts'
import { countReads, mapIn } from '../../engine/test/lib/reads.mjs'
import { street } from '../open-world/street/index.ts'

const arg = (name, or) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? or : process.argv[i + 1] }
const SECONDS = Number(arg('seconds', 160)), SEEDS = arg('seeds', '7,8,9').split(',').map(Number), SAY = process.argv.includes('--say')
/** A person calls a car stuck after this long (s); one that has rolled less than this (cells) stands. */
const STANDS_S = 12, STANDS = 2, DT = 0.05, WARM_S = 20
/** Where somebody stands and looks: the middle of the block, and along the street. */
const ALL = {
  clay: { at: [521650, 668790], to: [519280, 669290], what: 'Clay St between Kearny and Powell' },
  columbus: { at: [522551, 664477], to: [521600, 663500], what: 'Columbus Ave and Broadway' },
  vanness: { at: [507555, 666956], to: [508965, 667169], what: 'Van Ness Ave and Broadway' },
}
const PLACES = arg('places', 'clay').split(',')
/** Of the cars that stand that long, how many may stand for no reason: one in twelve. Somebody who watches the block for three minutes sees a busy street, not a stuck one. */
const MOST = 0.08
const EXCUSES = new Set(['lights', 'stop sign', 'person', 'bus stop', 'tram', 'robotaxi-stuck'])

const ROOT = new URL('../../', import.meta.url).pathname, lifeDir = join(ROOT, 'engine/sf/pilot-life')
const graphs = join(ROOT, 'engine/sf/pilot-graph'), exporter = join(ROOT, 'engine/bay/junction_graph.py')
const tag = createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16), cache = join(tmpdir(), 'voxelwright-junctions')
mkdirSync(cache, { recursive: true })
const vjg = join(cache, `${tag}.vjg`)
if (!existsSync(vjg)) execFileSync('python3', [exporter, graphs, vjg], { encoding: 'utf8' })
const graph = readJunctionGraph(new Uint8Array(readFileSync(vjg)))

const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (kind, long, wide, tall) => { const size = [long, tall, wide], cells = runs(long * tall * wide); return { name: `grey ${kind}`, kind, size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } } }
const MODELS = { saloon: model('car', 47, 19, 15), suv: model('car', 47, 20, 18), van: model('van', 54, 20, 22) }
const index = JSON.parse(readFileSync(join(lifeDir, 'index.json'), 'utf8'))
delete index.transit
const json = (v) => new Response(typeof v === 'string' ? v : JSON.stringify(v), { status: 200 })
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
globalThis.document = { documentElement: { classList: { contains: () => false, toggle: () => false }, dataset: {} }, getElementById: () => null, createElement: () => ({ id: '', textContent: '' }), head: { append() {} } }
globalThis.fetch = async (url) => {
  const s = String(url), sq = s.match(/life\/(\d[\d._]*\.json)$/)?.[1], car = s.match(/cars\/(\w+)\.json$/)?.[1]
  if (s.endsWith('life/index.json')) return json(index)
  if (sq) return json(readFileSync(join(lifeDir, sq), 'utf8'))
  if (car === 'index') return json({ cars: Object.entries(MODELS).map(([id, m]) => ({ id, kind: m.kind })) })
  return car && MODELS[car] ? json(MODELS[car]) : new Response('{}', { status: 404 })
}
const loaded = countReads()

async function open(place, seed) {
  let clock = 1000 + seed * 37
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
    land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6, bay_tunnel_y: () => 41 },
    hour: () => 12, rain: () => 0, clock: () => clock, shocks: [], bodies: () => [], feet: () => null,
    pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
    alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
    junctions: async (opts) => (opts ? new JunctionRouter(graph, opts) : graph),
  })
  const d = [place.to[0] - place.at[0], place.to[1] - place.at[1]], l = Math.hypot(...d), f = [d[0] / l, 0, d[1] / l]
  const view = { eye: [place.at[0], 57, place.at[1]], forward: f, right: [-f[2], 0, f[0]], up: [0, 1, 0], tanHalf: 0.9 }
  for (let i = 0; i < 3; i++) { st.frame(DT, view); await loaded() }
  await mapIn(st, view)
  await st.macro.load()
  for (const c of st.snapshot(...place.at, 1e5)) if (c.kind === 'traffic') st.remove(c.id)
  st.rng = seed
  return { st, view, step: () => { clock += DT; st.frame(DT, view) } }
}

/** The car a standing one looks at: the nearest whose body is in the way it faces, within 9 m of its bumper (a file at a light has gaps). */
function ahead(a, all) {
  const c = Math.cos(a.heading), s = Math.sin(a.heading)
  let best = null, near = Infinity
  for (const b of all) {
    if (b === a) continue
    const dx = b.x - a.x, dz = b.z - a.z, along = dx * c + dz * s, across = Math.abs(dz * c - dx * s), turn = b.heading - a.heading
    const halfL = Math.abs(Math.cos(turn)) * b.long / 2 + Math.abs(Math.sin(turn)) * b.wide / 2, halfW = Math.abs(Math.sin(turn)) * b.long / 2 + Math.abs(Math.cos(turn)) * b.wide / 2
    const gap = along - a.long / 2 - halfL
    if (along > 0 && gap < 90 && gap < near && across < a.wide / 2 + halfW) { near = gap; best = b }
  }
  return best
}

/** Why somebody stands, down the file of cars to the one at its head. */
function reason(a, all) {
  const file = [a]
  for (let c = a; ;) {
    if (EXCUSES.has(c.wait)) return { why: c.wait, file }
    const next = ahead(c, all)
    if (!next) return { why: null, said: c.wait, file }
    if (file.includes(next)) return { why: null, said: 'each other', file }
    if (next.v > 2) return { why: 'the file moves off', file }
    file.push(c = next)
  }
}

let failed = 0
for (const name of PLACES) {
 let waited = 0, stuck = 0
 for (const seed of SEEDS) {
  const place = ALL[name], { st, view, step } = await open(place, seed), since = new Map(), stood = new Map(), t0 = performance.now()
  let most = 0, met = new Set(), longest = 0
  for (let t = 0; t < WARM_S + SECONDS; t += DT) {
    step()
    const all = st.snapshot(view.eye[0], view.eye[2], 6000)
    let n = 0
    for (const c of all) {
      if (c.kind !== 'traffic') continue
      n++; met.add(c.id)
      const was = since.get(c.id)
      if (!was || Math.hypot(c.x - was.x, c.z - was.z) > STANDS) { since.set(c.id, { x: c.x, z: c.z, t }); continue }
      longest = Math.max(longest, t - was.t)
      if (t - was.t < STANDS_S) continue
      // One that stands for a reason now and then is excused for all of it: a light turns while the file drives off.
      const why = reason(c, all), key = `${c.id}@${was.t.toFixed(2)}`, told = stood.get(key) ?? { id: c.id, from: was.t, good: 0, bad: 0, whys: {}, c }
      told[why.why ? 'good' : 'bad'] += DT; told.for = t - was.t
      const w = why.why ?? `!${why.said || 'nothing'}`; told.whys[w] = (told.whys[w] ?? 0) + DT
      stood.set(key, told)
    }
    most = Math.max(most, n)
  }
  const bad = [...stood.values()].filter((s) => s.bad > 1)
  waited += stood.size; stuck += bad.length
  console.log(`       ${place.what}, dice ${seed}: ${met.size} cars in ${WARM_S + SECONDS} s (${most} at once), ${stood.size} stood over ${STANDS_S} s, ${bad.length} for no reason; longest ${longest.toFixed(0)} s  [${((performance.now() - t0) / 1000).toFixed(1)} s]`)
  if (SAY) for (const s of stood.values()) if (s.bad > 1 || process.argv.includes('--all')) console.log(`         ${s.id} ${s.c.modelId} at ${s.c.x},${s.c.z} road ${s.c.road} lane ${s.c.lane} s ${s.c.s}: from ${s.from.toFixed(1)} for ${s.for.toFixed(0)} s, ${Object.entries(s.whys).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ')}`)
 }
 // (A street on which hardly anybody has to wait would pass without having been asked.)
 for (const [ok, what] of [
  [waited >= 100, `${ALL[name].what}: a busy street, ${waited} cars stood over ${STANDS_S} s`],
  [stuck <= MOST * waited, `${ALL[name].what}: ${stuck} of them for no reason (${(100 * stuck / Math.max(1, waited)).toFixed(1)}%, at most ${Math.round(100 * MOST)}%)`],
 ]) { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
}
console.log(failed ? `\ntraffic standstill: ${failed} failed` : '\ntraffic standstill: ok')
process.exit(failed ? 1 : 0)

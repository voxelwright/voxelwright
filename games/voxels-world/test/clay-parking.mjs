// Clay's block down to Grant has its parked cars, and moving cars get by them (#2504). On the city's own map, with cars as wide as
// the ones that park there; the ground is flat.
//   1. the rule for that kerb holds for the places of that kerb and for no other of the city;
//   2. as many cars stand there as would if the lanes held none back, and nowhere else does one come or go for it;
//   3. for 6 minutes, twice, no moving car touches a parked one, and the street stays as busy as without them.
//
//   node games/voxels-world/test/clay-parking.mjs [--dist <a built realm>]   (default: engine/dist-sf)
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { boxGap, street } from '../../../kits/open-world/street/index.ts'
import { KERB_LEAN, kerbLean } from '../places/sf/kerb-parking.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const at = process.argv.indexOf('--dist'), dist = resolve(at > 0 ? process.argv[at + 1] : join(import.meta.dirname, '../../../engine/dist-sf'))
if (!existsSync(join(dist, 'sf', 'current.json'))) {
  console.error(`clay-parking: no built realm at ${dist}.\n  Build one: node sf/build.mjs (dist-sf), or node sf/build.mjs --fast --out <dir> and pass --dist <dir>.`)
  process.exit(1)
}
const life = join(dist, 'sf', dirname(JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8')).manifest), 'life')

// 1. The rule's places.
let theirs = 0, others = 0
for (const f of readdirSync(life)) {
  if (!/^\d.*\.json$/.test(f)) continue
  const { park = [] } = JSON.parse(readFileSync(join(life, f), 'utf8'))
  for (let i = 0; i < park.length; i += 4) if (kerbLean(park[i], park[i + 1])) theirs++; else others++
}
check(theirs === 8, `the rule holds for the 8 places at that kerb (${theirs}) and for none of the ${others} others`)

// The cars that park, as long and wide as they are in the city.
const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const FLEET = [['saloon', 'car', 47, 22], ['suv', 'car', 47, 20], ['steiner', 'car', 46, 20], ['pious', 'car', 47, 22], ['polygon', 'car', 57, 24], ['hoshi_wrt', 'car', 46, 21],
  ['caliber_hawk', 'car', 49, 21], ['toro_furia_60', 'car', 45, 21], ['valor_duelist', 'car', 48, 21], ['jager_t_pose', 'car', 47, 22], ['bus', 'bus', 122, 26], ['trolley', 'trolley', 122, 26]]
const files = { 'cars/index.json': { cars: FLEET.map(([id, kind]) => ({ id, kind })) } }
for (const [id, kind, long, wide] of FLEET) {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  files[`cars/${id}.json`] = { name: id, kind, size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
    looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], ...(kind === 'car' ? { sculpted: { base: 'x' } } : {}) }
}
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
globalThis.fetch = async (url) => {
  const u = String(url), own = Object.keys(files).find((n) => u.endsWith(n))
  if (own) return new Response(JSON.stringify(files[own]))
  const f = join(life, u.split('/life/')[1] ?? '-')
  return existsSync(f) ? new Response(readFileSync(f)) : new Response('{}', { status: 404 })
}

const DT = 0.05, MID = [522233, 668568], ALONG = [0.9865, -0.1639]
const inBlock = (x, z) => Math.abs((x - MID[0]) * ALONG[0] + (z - MID[1]) * ALONG[1]) < 330 && Math.abs((z - MID[1]) * ALONG[0] - (x - MID[0]) * ALONG[1]) < 70
/** The street about the block for `seconds`, from `start` on, and what came of it. */
async function visit(lean, start, seconds) {
  let dice = 1
  Math.random = () => { dice = (dice + 0x6d2b79f5) | 0; let t = Math.imul(dice ^ (dice >>> 15), 1 | dice); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  let clock = start
  const view = { eye: [MID[0], 90, MID[1]], forward: [ALONG[0], 0, ALONG[1]], right: [-ALONG[1], 0, ALONG[0]], up: [0, 1, 0], tanHalf: Math.tan(0.5) }
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'), kerbLean: lean,
    land: { ground_at: () => 40, feet_at: () => 41, world_kind: (x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
    hour: () => 18.4, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => [], feet: () => null,
    pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
    alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
  })
  for (let i = 0; i < 100; i++) { clock += 0.016; st.frame(0.016, view); await new Promise((r) => setTimeout(r, 8)) }
  const stand = () => st.snapshot(...MID, 2500).filter((c) => c.kind === 'parked')
  const parked = new Map(stand().map((c) => [`${Math.round(c.x)}/${Math.round(c.z)}`, c]))
  const through = new Set(), touched = []
  for (let tick = 0; tick * DT < seconds; tick++) {
    clock += DT; st.frame(DT, view)
    if (tick % 10 === 0) await new Promise((r) => setTimeout(r, 0))
    if (tick % 2) continue
    const near = st.snapshot(...MID, 700), kerb = near.filter((c) => c.kind === 'parked' && inBlock(c.x, c.z))
    for (const c of near) {
      if (c.kind !== 'traffic' || !inBlock(c.x, c.z)) continue
      through.add(c.id)
      for (const p of kerb) {
        if (Math.abs(p.x - c.x) > 130 || Math.abs(p.z - c.z) > 130) continue
        const gap = boxGap(c.x, c.z, Math.cos(c.heading), Math.sin(c.heading), c.long / 2, c.wide / 2, p.x, p.z, Math.cos(p.heading), Math.sin(p.heading), p.long / 2, p.wide / 2)
        if (gap < 0) touched.push(`${c.model} by ${p.model} ${(-gap / 10).toFixed(2)} m`)
      }
    }
  }
  st.reset?.()
  return { parked, through: through.size, touched }
}
const here = (v) => [...v.parked.values()].filter((c) => inBlock(c.x, c.z)).length
const elsewhere = (v) => [...v.parked].filter(([, c]) => !inBlock(c.x, c.z)).map(([k, c]) => `${k} ${c.model}`).sort().join('\n')

// 2. Who is parked.
const without = await visit(undefined, 1000, 0), all = await visit((x, z) => (kerbLean(x, z) ? 100 : 0), 1000, 0), now = await visit(kerbLean, 1000, 0)
check(here(all) >= 3 && here(now) === here(all), `${here(now)} cars are parked in the block, as many as with lanes that hold nobody back (${here(all)}); without the rule ${here(without)}`)
check(elsewhere(now) === elsewhere(without) && now.parked.size > 50, `the ${now.parked.size - here(now)} parked cars of the streets around are the same with and without it`)

// 3. Who drives by.
let past = 0, before = 0
const touched = []
for (const start of [1000, 1437]) {
  const v = await visit(kerbLean, start, 360), w = await visit(undefined, start, 360)
  past += v.through; before += w.through; touched.push(...v.touched)
}
check(touched.length === 0, `in 12 minutes no moving car touches a parked one (${touched.length}${touched.length ? ': ' + [...new Set(touched)].slice(0, 4).join(', ') : ''})`)
check(past >= before * 0.75 && past > 30, `${past} cars drove through the block, against ${before} without parked ones (a lean of ${KERB_LEAN} cells)`)

if (failures.length) { console.error(`\nclay-parking: ${failures.length} failed`); process.exit(1) }
console.log('\nclay-parking: ok')
process.exit(0)

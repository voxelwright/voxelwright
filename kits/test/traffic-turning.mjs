// The street's own cars turn as a car turns (#2323): their heading changes smoothly along the road and through every
// crossing and turn about, never in a jump from one frame to the next. A car's heading was the direction of the piece of
// OSM polyline under it, so it snapped at every point of the line (up to tens of degrees in a frame, standing on a bend),
// and a turn about spun the car on its spot while sliding it sideways.
//
// The real street (street.ts `street()`) on the pilot squares, mounted as test/racing-traffic.mjs mounts it, at 60 frames a
// second, every car that drives watched every frame:
//   1. curvature: no car spins about its own middle (radius RADIUS_MIN), measured as heading change over the way its middle
//      moved in the frame;
//   2. yaw rate: no car's heading changes by more than YAW_STEP_MAX in one frame;
//   3. steering is continuous: the yaw rate does not jump between frames by more than YAW_JERK_MAX (a corner in the line
//      the car follows shows as a jump in the rate even where the heading itself moves little);
//   4. a right angle and a turn about, on their own;
//   5. the cars drive: enough car-frames and turning frames were watched for the bounds to mean something.
//
//   node kits/test/traffic-turning.mjs [--seconds 120] [--seed 1]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JunctionRouter, readJunctionGraph } from '../../engine/page/junction-graph.ts'
import { lifeSquareBox, street } from '../open-world/street/index.ts'
import { LANE_SMOOTH, YAW_RATE_MAX, smoothLanePose, turnAboutAngle, turnAboutPose } from '../open-world/street/lane-path.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const ROOT = new URL('../../', import.meta.url).pathname
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const SECONDS = Number(arg('seconds', '120'))
const DT = 1 / 60

// ── A right angle and a turn about, on their own ──
{
  const line = (pts) => { const p = pts.flat(), cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])); return { p, cum, len: cum.at(-1) } }
  for (const off of [-15, 0, 15]) {
    const way = [line([[500000, 660000], [500200, 660000]]), line([[500200, 660000], [500200, 660200]])].map((q) => ({ ...q, off }))
    const out = { x: 0, z: 0, heading: 0, pace: 1 }
    let was, rate, sharpest = 0, jump = 0
    for (let s = -150; s <= 150; s++) {
      smoothLanePose(way, -200, s, LANE_SMOOTH, out)
      if (was) {
        const now = out.heading - was.h
        sharpest = Math.max(sharpest, now / Math.hypot(out.x - was.x, out.z - was.z))
        if (rate !== undefined) jump = Math.max(jump, Math.abs(now - rate))
        rate = now
      }
      was = { x: out.x, z: out.z, h: out.heading }
    }
    check(1 / sharpest > 15 && jump < 0.002 && Math.abs(out.heading - Math.PI / 2) < 1e-6, `a right angle in the lane at ${off} is one curve (radius ${(1 / sharpest).toFixed(1)}, the rate changes by ${jump.toFixed(4)} rad a cell at most)`)
  }
  for (const [side, toHeading] of [[30, Math.PI], [-30, Math.PI], [30, -3.1], [-30, 3.1]]) {
    const u = { fromX: 0, fromZ: 0, fromHeading: 0, toX: 4, toZ: side, toHeading }, out = { x: 0, z: 0, heading: 0 }
    const dur = 1.5 * Math.abs(turnAboutAngle(u)) / YAW_RATE_MAX
    let was = { x: 0, z: 0, heading: 0 }, most = 0, crab = 0
    for (let t = DT; t < dur; t += DT) {
      turnAboutPose(u, t / dur, out)
      const dx = out.x - was.x, dz = out.z - was.z, h = (out.heading + was.heading) / 2
      most = Math.max(most, Math.abs(out.heading - was.heading)); crab = Math.max(crab, Math.abs(dz * Math.cos(h) - dx * Math.sin(h)) / Math.hypot(dx, dz))
      was = { ...out }
    }
    turnAboutPose(u, 1, out)
    const there = Math.hypot(out.x - u.toX, out.z - u.toZ) < 1e-6 && Math.abs(Math.sin(out.heading - toHeading)) < 1e-6
    check(there && turnAboutAngle(u) * side > 0 && most < YAW_RATE_MAX * DT * 1.01 && crab < 0.3, `a turn about to ${side} drives an arc to that side (most ${most.toFixed(4)} rad a frame, at most ${(crab * 100).toFixed(0)}% of its way sideways)`)
  }
}

// ── The pilot squares' junction graph (as test/street-macro.mjs builds it) ──
const graphs = join(ROOT, 'engine/sf/pilot-graph'), exporter = join(ROOT, 'engine/bay/junction_graph.py')
const tag = createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16)
const cacheDir = join(tmpdir(), 'voxelwright-junctions')
mkdirSync(cacheDir, { recursive: true })
const vjg = join(cacheDir, `${tag}.vjg`)
if (!existsSync(vjg)) execFileSync('python3', [exporter, graphs, vjg], { encoding: 'utf8' })
const graph = readJunctionGraph(new Uint8Array(readFileSync(vjg)))
const lifeDir = join(ROOT, 'engine/sf/pilot-life')

const runs = (n) => { const bytes = []; let v = n; do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v); bytes.push(0); return Buffer.from(bytes).toString('base64') }
const model = (kind, name, size) => {
  const r = runs(size[0] * size[1] * size[2])
  return { name, kind, size, body: { palette: [0, 12], runs: r }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: r }], variants: [{ name: 'grey', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const lifeIndex = JSON.parse(readFileSync(join(lifeDir, 'index.json'), 'utf8'))
delete lifeIndex.transit
globalThis.fetch = async (url) => {
  const s = String(url)
  if (s.endsWith('life/index.json')) return new Response(JSON.stringify(lifeIndex), { status: 200 })
  const m = s.match(/life\/(\d[\d._]*\.json)$/)
  if (m) { const sq = JSON.parse(readFileSync(join(lifeDir, m[1]), 'utf8')); sq.walk = []; sq.park = []; sq.heads = []; return new Response(JSON.stringify(sq), { status: 200 }) }
  if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'coupe', kind: 'car' }, { id: 'saloon', kind: 'car' }, { id: 'suv', kind: 'car' }] }), { status: 200 })
  if (s.endsWith('cars/coupe.json')) return new Response(JSON.stringify(model('car', 'sports coupe', [44, 15, 18])), { status: 200 })
  if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(model('car', 'grey car', [47, 15, 19])), { status: 200 })
  if (s.endsWith('cars/suv.json')) return new Response(JSON.stringify(model('car', 'grey suv', [49, 18, 20])), { status: 200 })
  return new Response('{}', { status: 404 })
}
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
const html = new Set()
globalThis.document = {
  documentElement: { classList: { toggle: (c, on) => { if (on) html.add(c); else html.delete(c); return on }, contains: (c) => html.has(c) }, dataset: {} },
  getElementById: () => null, createElement: () => ({ id: '', textContent: '' }), head: { append() {} },
}
let clock = 1000
// The same cars every run: the street's own dice and the page's are both seeded once every file is in.
const SEED = Number(arg('seed', '1'))
let dice = SEED
Math.random = () => { dice = (dice + 0x6d2b79f5) | 0; let t = Math.imul(dice ^ (dice >>> 15), 1 | dice); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const st = street({
  life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
  land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6, bay_tunnel_y: () => 41 },
  hour: () => 12, rain: () => 0, clock: () => clock, shocks: [], bodies: () => [], feet: () => null,
  pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
  alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
  hud: { cue: () => ({ remove() {} }), notice() {} },
  input: { held: () => false, always: () => () => {}, push: () => () => {} },
  junctions: async (opts) => (opts ? new JunctionRouter(graph, opts) : graph),
})
const box = lifeSquareBox('550.7_4182.5')
const view = { eye: [(box[0] + box[2]) / 2, 80, (box[1] + box[3]) / 2], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.9 }
const step = (dt) => { clock += dt; st.frame(dt, view) }
for (let i = 0, was = -1, same = 0; i < 400 && (st.squares < 6 || !st.ready || same < 20); i++) {
  step(0.05); await new Promise((r) => setTimeout(r, 10))
  const n = st.roads(view.eye[0], view.eye[2], 30000).length
  same = n === was ? same + 1 : 0; was = n
}
await st.macro.load()
for (const c of st.cars(view.eye[0], view.eye[2], 30000)) st.remove(c.id)
st.rng = SEED; dice = SEED; clock = 2000

// ── Watch every driving car ──
// No car turns about its own middle: that is what a snap at a point of the line looks like (0.3 rad over the 2 cells a car
// moves in a frame is a radius of 7 cells, and most are worse). Right angles turn on 40 cells and more; the inside lane of a
// corner that doubles back past a right angle has room for far less, down to about 7 at the sharpest on these squares.
const RADIUS_MIN = 5
// Yaw rate: 1.6 rad/s is a car on full lock at walking pace; a frame at 60 Hz may turn it 1.6 / 60 rad, with room.
const YAW_STEP_MAX = 2.2 / 60
// The yaw rate's change between frames: a car's steering wheel takes about half a second from straight to full lock.
const YAW_JERK_MAX = 0.8 / 60
const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a }
const last = new Map()
let frames = 0, turning = 0
const bad = { curv: 0, step: 0, jerk: 0 }
const worst = { curv: { v: 0 }, step: { v: 0 }, jerk: { v: 0 } }
const note = (k, v, what) => { if (v > worst[k].v) worst[k] = { v, what } }
const placeAt = (k) => { const b = lifeSquareBox(k); view.eye = [(b[0] + b[2]) / 2, 80, (b[1] + b[3]) / 2] }
const squares = Object.keys(lifeIndex.life ?? {}).filter((k) => /^\d/.test(k))
for (let t = 0, frame = 0; t < SECONDS; t += DT, frame++) {
  // The eye goes round the squares, so cars are made, drive in sight and are let go everywhere.
  if (frame % Math.round(20 / DT) === 0 && squares.length) placeAt(squares[(frame / Math.round(20 / DT)) % squares.length])
  step(DT)
  if (frame % 30 === 0) await new Promise((r) => setTimeout(r, 0))
  const seen = new Set()
  for (const c of st.cars(view.eye[0], view.eye[2], 30000)) {
    if (c.kind !== 'traffic' || c.living) continue
    seen.add(c.id)
    const p = last.get(c.id)
    last.set(c.id, { x: c.x, z: c.z, h: c.heading, rate: p && p.frame === frame - 1 ? wrap(c.heading - p.h) : undefined, frame })
    if (!p || p.frame !== frame - 1) continue
    const moved = Math.hypot(c.x - p.x, c.z - p.z), dh = Math.abs(wrap(c.heading - p.h))
    // A car that jumps far in a frame was put somewhere (made, taken back, backed up out of a standoff): not a turn.
    if (moved > 12) { last.delete(c.id); continue }
    frames++
    if (dh > 1e-3) turning++
    const what = `car ${c.id} v ${c.v.toFixed(1)} at ${t.toFixed(2)} s (moved ${moved.toFixed(2)}, turned ${dh.toFixed(3)})`
    if (dh > YAW_STEP_MAX) bad.step++
    if ((moved > 0.05 ? dh / moved : dh / 0.05) > 1 / RADIUS_MIN && dh > 2e-3) bad.curv++
    note('step', dh, what)
    if (moved > 0.05) note('curv', dh / moved, what)
    else if (dh > 2e-3) note('curv', dh / 0.05, `${what} on its spot`)
    const rate = wrap(c.heading - p.h)
    // A car that stops dead for what it all but touches stops turning too: that is a stop, not a jump of the wheel.
    if (p.rate !== undefined && !(c.v < 12 && Math.abs(rate) < Math.abs(p.rate))) { note('jerk', Math.abs(rate - p.rate), what); if (Math.abs(rate - p.rate) > YAW_JERK_MAX) bad.jerk++ }
  }
  for (const id of last.keys()) if (!seen.has(id)) last.delete(id)
}

console.log(`traffic-turning: ${frames} car-frames watched, ${turning} of them turning, over ${SECONDS} s at 60 Hz; over the bounds: ${bad.curv} too sharp, ${bad.step} too fast, ${bad.jerk} rate jumps`)
check(frames > 20000 && turning > 1000, `the street's cars drive and turn (${frames} car-frames, ${turning} turning)`)
check(worst.curv.v <= 1 / RADIUS_MIN, `no car turns tighter than a ${RADIUS_MIN}-cell radius (sharpest: radius ${(1 / Math.max(worst.curv.v, 1e-9)).toFixed(1)} cells, ${worst.curv.what ?? 'none'})`)
check(worst.step.v <= YAW_STEP_MAX, `no car's heading moves more than ${YAW_STEP_MAX.toFixed(4)} rad in a frame (most: ${worst.step.v.toFixed(4)}, ${worst.step.what ?? 'none'})`)
check(worst.jerk.v <= YAW_JERK_MAX, `no car's yaw rate jumps more than ${YAW_JERK_MAX.toFixed(4)} rad a frame between frames (most: ${worst.jerk.v.toFixed(4)}, ${worst.jerk.what ?? 'none'})`)
if (failures.length) { console.error(`\ntraffic-turning: ${failures.length} failed`); process.exit(1) }
console.log('\ntraffic-turning: ok')

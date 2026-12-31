// What runs on rails stays on them through a bend (#2350): both wheel sets on the line and no jump in heading, for the
// cable cars and the streetcars. Set by its middle alone, a cable car's ends stood a metre off the rails.
//   1. `RAIL_HALF_BASE` is the sculpted cars' own wheelbase.
//   2. Over every track drawn on San Francisco's streets (engine/sf/street-tags.json).
//   3. In the running street, a cable car and a streetcar driven round a corner at 60 Hz.
//   4. Over the routes of the newest release on this machine, where there is one.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RAIL_HALF_BASE, railPose, street, withoutSpurs } from '../open-world/street/index.ts'
import * as manifests from '../../engine/page/sculpted-car-manifest.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
let failed = 0
const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const DEG = 180 / Math.PI
const lineOf = (pts: ArrayLike<number>) => {
  const p = Float64Array.from(pts), n = p.length >> 1, cum = new Float64Array(n)
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(p[2 * i] - p[2 * i - 2], p[2 * i + 1] - p[2 * i - 1])
  return { p, cum, len: cum[n - 1] }
}
const offLine = (p: ArrayLike<number>, x: number, z: number) => {
  let best = Infinity
  for (let i = 0; i + 3 < p.length; i += 2) {
    const dx = p[i + 2] - p[i], dz = p[i + 3] - p[i + 1]
    const f = Math.max(0, Math.min(1, ((x - p[i]) * dx + (z - p[i + 1]) * dz) / (dx * dx + dz * dz || 1)))
    best = Math.min(best, Math.hypot(x - p[i] - dx * f, z - p[i + 1] - dz * f))
  }
  return best
}
// A wheel set may stand this far off the line's middle, in cells: one cell, the grain of the world the rails lie in. (A
// streetcar comes to 0.8 on the sharpest track there is, and to 0.3 on its route.)
const OFF_MAX = 1
// The most a car may turn over one cell (10 cm) of its way: a bend of 5 m radius, tighter than any track in the city.
const TURN_MAX = 1 / 50

/** The worst of a line: how far a wheel set stands off it, and how much the car turns over a cell. */
const worstOf = (l: { p: Float64Array<ArrayBuffer>; cum: Float64Array<ArrayBuffer>; len: number }, half: number) => {
  const at = { x: 0, z: 0, tx: 0, tz: 0 }
  let off = 0, turn = 0, was: number | undefined, offS = 0, turnS = 0
  for (let s = half; s <= l.len - half; s++) {
    railPose(l.p, l.cum, s, half, at)
    for (const e of [-half, half]) { const d = offLine(l.p, at.x + at.tx * e, at.z + at.tz * e); if (d > off) { off = d; offS = s } }
    const h = Math.atan2(at.tz, at.tx)
    if (was !== undefined) { const d = Math.abs(wrap(h - was)); if (d > turn) { turn = d; turnS = s } }
    was = h
  }
  return { off, turn, offS, turnS }
}

console.log('1. the wheel sets are where the cars have them')
for (const [kind, id] of [['cable', 'cable-car'], ['tram', 'streetcar']]) {
  const m = Object.values(manifests).flatMap((v) => v && typeof v === 'object' ? [v, ...Object.values(v)] : []).find((v) => v?.wheelbaseMeters && (v.id ?? v.vehicleId ?? v.carId) === id)
  check(m && Math.abs(m.wheelbaseMeters * 5 - RAIL_HALF_BASE[kind]) < 0.1, `${id}: half of ${m?.wheelbaseMeters} m is ${RAIL_HALF_BASE[kind]} cells`)
}

console.log('2. every track drawn on the streets')
const tracks = JSON.parse(readFileSync(join(ROOT, 'engine/sf/street-tags.json'), 'utf8')).tracks
for (const [kind, gauge] of [['cable', 1067], ['tram', 1435]] as const) {
  let n = 0, off = { v: 0, id: 0, s: 0 }, turn = { v: 0, id: 0, s: 0 }
  for (const t of tracks) {
    if (t.gauge !== gauge) continue
    const l = lineOf(t.line.flat())
    if (l.len < 3 * RAIL_HALF_BASE[kind]) continue
    n++
    const w = worstOf(l, RAIL_HALF_BASE[kind])
    if (w.off > off.v) off = { v: w.off, id: t.id, s: w.offS }
    if (w.turn > turn.v) turn = { v: w.turn, id: t.id, s: w.turnS }
  }
  check(n > 20 && off.v < OFF_MAX, `${n} ${kind} tracks: a wheel set at most ${(off.v * 10).toFixed(1)} cm off (way ${off.id})`)
  check(turn.v < TURN_MAX, `${n} ${kind} tracks: turns at most ${(turn.v * DEG).toFixed(2)} degrees over 10 cm (way ${turn.id})`)
}

{
  const way = [0, 0, 100, 0, 200, 0], bent = [0, 0, 0, 100, 100, 100]
  check(withoutSpurs([20, 1, ...way]).join() === way.join() && withoutSpurs([...way, 180, 1]).join() === way.join() && withoutSpurs(bent) === bent,
    'a line loses a first or last piece that doubles back, and keeps its corners')
}

console.log('3. the running street')
// North, a right angle of 15 m radius in six pieces, as the map's own are, and east.
const corner = [0, 3000, 0, 150]
for (let i = 1; i <= 6; i++) { const a = (i * Math.PI) / 12; corner.push(150 - 150 * Math.cos(a), 150 - 150 * Math.sin(a)) }
corner.push(3000, 0)
const other = corner.map((v, i) => (i % 2 ? v + 5000 : v))
const model = (name: string, kind: string, size: number[]) => ({
  name, kind, size, motor: { front: 0, grip: 1, power: 100, top: 100, steer: 0.5, feet: [] }, body: { palette: [0, 12], runs: '' },
  looks: [{ per: 1, low: [0, 0, 0], size, runs: '', palette: [0, 12] }], variants: [{ name: 'red', body: [0, 12], looks: [[0, 12]] }],
})
const files = {
  'cars/index.json': { cars: [{ id: 'cable-car', kind: 'cable' }, { id: 'streetcar', kind: 'tram' }] },
  'cars/cable-car.json': model('cable car', 'cable', [83, 33, 24]),
  'cars/streetcar.json': model('streetcar', 'tram', [142, 39, 27]),
  'life/index.json': { life: {}, transit: { path: 'transit.json' } },
  'life/transit.json': { routes: [{ ref: 'PH', kind: 'cable', lines: [corner] }, { ref: 'F', kind: 'streetcar', lines: [other] }] },
}
// (A page of only what the street asks of one.)
Object.assign(globalThis, {
  matchMedia: () => ({ matches: false }),
  document: { documentElement: { classList: { contains: () => false } }, querySelector: () => null },
})
globalThis.fetch = async (url) => {
  const f = Object.entries(files).find(([k]) => String(url).endsWith(k))
  return new Response(JSON.stringify(f?.[1] ?? {}), { status: f ? 200 : 404 })
}
for (const [kind, pts, half] of [['cable', corner, RAIL_HALF_BASE.cable], ['tram', other, RAIL_HALF_BASE.tram]] as const) {
  let clock = 1000
  const standIn = {
    life: new URL('http://fake.local/life/'), cars: new URL('http://fake.local/cars/'),
    land: { ground_at: () => 40, feet_at: () => 40, top_at: () => 6, world_kind: () => 0 },
    pieces: { put: () => ({ show() {}, drop() {} }), fine: () => 1, size: () => 0 },
    alive: { things: [], riding: null, spawn: async () => ({ id: 0, alive: false }), place() {}, kick() {}, vanish() {}, where: () => null },
    hud: { notice() {}, cue: () => ({ text: '', remove() {} }), card() {}, panel: () => null },
    input: { held: () => false, live: () => false, always() {}, bind() {} },
    fine: () => true, hour: () => 12, rain: () => 0, clock: () => clock, bodies: () => [], feet: () => null, shocks: [],
    facePool: { attach: () => ({ get: () => ({ postMessage() {} }), touch() {}, end() {}, live: false }) },
  }
  // The street is given stand-ins with only the parts that it uses here, not a whole world, HUD and body store.
  const st = street(standIn as unknown as Parameters<typeof street>[0])
  const view = { eye: [44, 400, pts[3] - 106], forward: [0, 1, 0], right: [0, 0, 1], up: [1, 0, 0], aspect: 1.5, tanHalf: 0.6 } as const
  for (let i = 0; i < 30; i++) { await new Promise((r) => setTimeout(r, 5)); clock += 0.05; st.frame(0.05, view) }
  const last = new Map<number, { x: number; z: number; heading: number }>()
  let inBend = 0, off = 0, turn = 0
  // Long enough for the next one due to come round the corner (a cable car leaves every 120 s).
  for (let f = 0; f < 60 * 420 && inBend < 400; f++) {
    clock += 1 / 60; st.frame(1 / 60, view)
    if (f % 600 === 0) await new Promise((r) => setTimeout(r, 0))
    for (const c of st.cars(view.eye[0], view.eye[2], 2000)) {
      if (c.kind !== kind) continue
      const tx = Math.cos(c.heading), tz = Math.sin(c.heading), p = last.get(c.id)
      last.set(c.id, { x: c.x, z: c.z, heading: c.heading })
      if (Math.abs(tx) > 0.02 && Math.abs(tz) > 0.02) inBend++
      for (const e of [-half, half]) off = Math.max(off, offLine(pts, c.x + tx * e, c.z + tz * e))
      if (p && Math.hypot(c.x - p.x, c.z - p.z) < 20) turn = Math.max(turn, Math.abs(wrap(c.heading - p.heading)))
    }
  }
  check(inBend >= 100, `${kind}: seen in the bend for ${inBend} frames`)
  check(off < OFF_MAX, `${kind}: a wheel set at most ${(off * 10).toFixed(1)} cm off its line`)
  check(turn < TURN_MAX, `${kind}: turns at most ${(turn * DEG).toFixed(2)} degrees in a frame`)
}

console.log('4. the routes of the newest release here')
const releases = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases')
const newest = (existsSync(releases) ? readdirSync(releases) : []).map((d) => join(releases, d, 'life/transit.json')).filter(existsSync)
  .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1)
if (!newest) console.log('  --   no release on this machine')
else for (const r of JSON.parse(readFileSync(newest, 'utf8')).routes) for (const [i, flat] of r.lines.entries()) {
  const l = lineOf(withoutSpurs(flat))
  if (l.len < 3000) continue
  const w = worstOf(l, r.kind === 'cable' ? RAIL_HALF_BASE.cable : RAIL_HALF_BASE.tram)
  check(w.off < OFF_MAX && w.turn < TURN_MAX, `${r.ref} ${i}: a wheel set at most ${(w.off * 10).toFixed(1)} cm off (at ${(w.offS / 10).toFixed(0)} m), turns at most ${(w.turn * DEG).toFixed(2)} degrees over 10 cm (at ${(w.turnS / 10).toFixed(0)} of ${(l.len / 10).toFixed(0)} m)`)
}
if (failed) { console.log(`\n${failed} failed`); process.exit(1) }
console.log('\nall ok')

// SPIKE (#2447, living city): several pages' streets in one process, on the real street graph round Columbus, with a home
// line's lateness between them and frames of different lengths. How far apart two pages have the same car, what it
// costs to tell, whether two cars stand in one another, and what happens as an owner walks off, lags, leaves or is robbed.
//
//   node test/shared-street.mjs [--seconds 120] [--lag 80] [--players 2] [--only near|apart|...]
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, here } from './kit.mjs'
import { boxGap, street } from '../../kits/open-world/street/index.ts'

const seconds = Number(arg('seconds', 120)), lag = Number(arg('lag', 80)), only = arg('only', null)
const failures = [], check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const q = (l, p) => { const s = [...l].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN }
const say = (l) => `median ${q(l, 0.5).toFixed(2)}, 95th ${q(l, 0.95).toFixed(2)}, 99th ${q(l, 0.99).toFixed(2)}, most ${q(l, 1).toFixed(2)}`

const life = join(here, 'sf', 'pilot-life'), index = readFileSync(join(life, 'index.json'), 'utf8')
const runs = (n) => { const b = []; let v = n; do { let x = v & 127; v >>>= 7; if (v) x |= 128; b.push(x) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (id, kind, long, wide, tall) => { const r = runs(long * tall * wide); return { name: id, kind, size: [long, tall, wide], body: { palette: [12], runs: r }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size: [long, tall, wide], per: 1, low: [0, 0, 0], palette: [12], runs: r }], variants: [{ name: 'white', body: [12], looks: [[12]] }], sculpted: { base: `${id}_base.vlod` } } }
const cars = { saloon: model('saloon', 'car', 48, 19, 15), suv: model('suv', 'car', 48, 20, 18), coupe: model('coupe', 'car', 45, 19, 14), van: model('van', 'van', 55, 21, 25), paymo: model('paymo', 'robotaxi', 47, 20, 20), bus: model('bus', 'bus', 120, 26, 32) }
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
globalThis.fetch = async (url) => {
  const s = String(url)
  if (s.endsWith('cars/index.json')) return Response.json({ cars: Object.entries(cars).map(([id, c]) => ({ id, kind: c.kind })) })
  for (const [id, c] of Object.entries(cars)) if (s.endsWith(`cars/${id}.json`)) return Response.json(c)
  if (s.includes('/life/')) { try { return new Response(s.endsWith('index.json') ? index : readFileSync(join(life, s.split('/life/')[1]))) } catch { /* not in the pilot */ } }
  return new Response('{}', { status: 404 })
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

let clock = 0
/** A page: its street, where its player is, and how long its frames are. `shared` false: each its own, as solo is. */
function page(name, eye, { fps = 60, shared = true, seed = 1, late = lag, skew = 0 } = {}) {
  const inbox = [], p = { name, eye: [...eye], fps, inbox, line: [], next: 0, on: true, late, cpu: 0, frames: 0, says: 0, skew }
  p.share = { me: name, now: () => clock + skew, others: () => world.filter((o) => o !== p && o.here).map((o) => ({ by: o.name, at: o.seenAt(clock - 0.1 - late / 1000) })), send: (b) => { p.says += b.length; for (const o of world) if (o !== p && o.here) o.line.push({ at: Math.max(o.line.at(-1)?.at ?? 0, clock + (late + o.late) / 2000 * (1 + Math.random() * 0.5)), by: name, bytes: b }) }, inbox }
  const past = []
  p.seenAt = (t) => { while (past.length > 1 && past[1][0] <= t) past.shift(); return past[0]?.[1] ?? p.eye }
  p.st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
    land: { ground_at: () => 280, feet_at: () => 281, world_kind: (_x, y) => (y < 281 ? 6 : 0), top_at: () => 6 },
    hour: () => 13, rain: () => 0, clock: () => clock + skew, shocks: [], bodies: () => [], feet: () => null, bodiless: true, ...(shared ? { share: p.share } : {}),
    pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
    alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
  })
  p.st.rng = 7919 * seed
  p.view = { eye: p.eye, forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
  p.here = true
  p.frame = () => {
    while (p.line.length && p.line[0].at <= clock) inbox.push(p.line.shift())
    past.push([clock, [...p.eye]])
    const t = performance.now()
    p.st.frame(1 / p.fps, p.view)
    p.cpu += performance.now() - t; p.frames++
  }
  return p
}
let world = []
/** Boots pages and lets what they fetch come. */
const boot = async (...pages) => { world = [...world, ...pages]; for (let i = 0; i < 6; i++) { for (const p of pages) p.st.frame(0, p.view); await wait(25) }; for (const p of pages) p.next = clock }
/** Runs for `s` seconds of the world's clock: every page at its own frames, `each` at every hundredth of a second. */
const go = async (s, each) => {
  const until = clock + s
  while (clock < until) {
    clock += 0.005
    for (const p of world) if (p.on && clock >= p.next) { p.next = Math.max(p.next + 1 / p.fps, clock - 0.1); p.frame() }
    each?.()
  }
  await wait(0)
}
const look = (p) => p.st.shared ? p.st.shared.look() : p.st.snapshot(p.eye[0], p.eye[2], 2600).filter((c) => c.kind === 'traffic').map((c) => ({ gid: c.id, x: c.x, z: c.z, h: c.heading, v: c.v, model: c.model?.id }))
/** What a page has of a car, for a car that is not where it should be. */
const why = (p, gid) => { const c = p.st.shared.byGid.get(gid), o = c.told; return `${o ? `told by ${o.by} ${(clock - o.t).toFixed(2)} s ago (v ${o.v.toFixed(0)}, a ${o.a})` : 'drives'} ${c.road?.key.split('/').slice(1).join('>')} s ${c.s?.toFixed(0)}/${c.road?.len.toFixed(0)} lane ${c.lane} v ${c.v.toFixed(0)} shift ${((c.laneShift ?? 0) + (c.overtakeShift ?? 0) + (c.sirenYieldShift ?? 0)).toFixed(1)}${o ? ` off ${Math.hypot(o.fx, o.fz).toFixed(0)}` : ''} next ${c.next?.key.split('/').slice(1).join('>')} ${c.lifecycle.kind} ${c.wait}` }
/** What two pages make of the cars within `reach` of the first's player, each page reckoned to the same moment by its cars' own speed. */
const compare = (a, b, reach, into) => {
  const there = new Map(look(b).map((c) => [c.gid, c])), dt = (b.st.shared?.steppedAt ?? 0) - (a.st.shared?.steppedAt ?? 0)
  for (const c of look(a)) {
    if (Math.hypot(c.x - a.eye[0], c.z - a.eye[2]) > reach) continue
    const o = there.get(c.gid)
    into.seen++
    if (!o) { into.alone++; continue }
    const d = Math.hypot(o.x - Math.cos(o.h) * o.v * dt - c.x, o.z - Math.sin(o.h) * o.v * dt - c.z) / 10
    into.off.push(d); if (c.v > 5) into.moving.push(d)
    if (d > 2) into.far.push(`${d.toFixed(1)} m at ${clock.toFixed(1)} ${c.model}: ${a.name} ${why(a, c.gid)} | ${b.name} ${why(b, c.gid)}`)
  }
}
/** Pairs of cars standing in one another on a page, by how deep (m): at most a metre and more. */
const overlaps = (p, into) => {
  const l = look(p).filter((c) => Math.hypot(c.x - p.eye[0], c.z - p.eye[2]) < 1600)
  for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) {
    const a = l[i], b = l[j]
    if (Math.abs(a.x - b.x) > 130 || Math.abs(a.z - b.z) > 130) continue
    const ma = cars[a.model].size, mb = cars[b.model].size, g = boxGap(a.x, a.z, Math.cos(a.h), Math.sin(a.h), ma[0] / 2, ma[2] / 2, b.x, b.z, Math.cos(b.h), Math.sin(b.h), mb[0] / 2, mb[2] / 2)
    into.pairs++
    if (g < -5) { into.deep++; const k = [a.gid, b.gid].sort().join(); into.who.set(k, (into.who.get(k) ?? 0) + 1) }
  }
}
const fresh = () => ({ off: [], moving: [], seen: 0, alone: 0, far: [] })
const costs = (p, s, was) => `${p.name} says ${((p.says - was.says) / s).toFixed(0)} B/s, ${((p.st.shared.stats.places - was.places) / s).toFixed(1)} places/s, drives ${p.st.shared.owned.size} of ${look(p).length} cars, frame ${(p.cpu / p.frames).toFixed(2)} ms of which sharing ${p.st.shared.stats.msStep.toFixed(3)} ms; asked again ${p.st.shared.stats.asked}, given ${p.st.shared.stats.given}, taken ${p.st.shared.stats.taken}`
const mark = (p) => ({ says: p.says, places: p.st.shared.stats.places })
const COLUMBUS = [522628, 300, 664243]
/** Walks a page's player round a block, `v` cells a second. */
const strolls = (p, at, v, r) => { const from = clock, a0 = Math.random() * 6; return () => { const a = a0 + (clock - from) * v / r; p.eye[0] = at[0] + Math.cos(a) * r; p.eye[2] = at[2] + Math.sin(a) * r; p.view.forward = [-Math.sin(a), 0, Math.cos(a)]; p.view.right = [-Math.cos(a), 0, -Math.sin(a)] } }

const scenes = {
  async own() {
    console.log('Each page its own street (what turning the street on today would do)')
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { shared: false, seed: 1 }), b = page('bram', [COLUMBUS[0] + 60, 300, COLUMBUS[2]], { shared: false, seed: 1, fps: 47 })
    await boot(a, b)
    await go(40)
    const l = look(a), m = look(b), near = l.map((c) => Math.min(...m.map((o) => Math.hypot(o.x - c.x, o.z - c.z) / 10)))
    console.log(`  ${l.length} cars at Ada's, ${m.length} at Bram's; from each of Ada's to the nearest car of any kind at Bram's: ${say(near)} m; frame ${(a.cpu / a.frames).toFixed(2)} ms`)
  },
  async near() {
    console.log(`Two in one street, walking about for ${seconds} s; ${lag} ms and up to half again each way`)
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { seed: 1 }), b = page('bram', [COLUMBUS[0] + 100, 300, COLUMBUS[2] + 60], { seed: 2, fps: 23 })
    await boot(a, b)
    await go(20)
    const w = [strolls(a, COLUMBUS, 14, 250), strolls(b, COLUMBUS, 40, 500)], got = fresh(), over = { pairs: 0, deep: 0, who: new Map() }, wa = mark(a), wb = mark(b)
    let n = 0
    await go(seconds, () => { for (const f of w) f(); if (++n % 20 === 0) { compare(a, b, 1600, got); compare(b, a, 1600, got); overlaps(a, over) } })
    console.log(`  the same car on both: ${say(got.off)} m (${got.off.length}); while it moves ${say(got.moving)} m\n  ${costs(a, seconds, wa)}\n  ${costs(b, seconds, wb)}`)
    console.log(`  on one page alone ${got.alone} of ${got.seen} sightings; pairs over half a metre into each other ${over.deep} of ${over.pairs} ${JSON.stringify([...over.who].slice(0, 5))}`)
    if (got.far.length) console.log(`  over 2 m: ${got.far.length}, such as\n    ${[...got.far].sort((x, y) => parseFloat(y) - parseFloat(x)).filter((_, i) => i % 6 === 0).slice(0, 6).join('\n    ')}`)
    check(got.off.length > 1000 && q(got.off, 0.99) < 1, 'the same car is within a metre on both pages, 99 times of 100')
    check(got.alone / got.seen < 0.01, 'no car stands on one page alone')
  },
  async four() {
    console.log('Four in one street')
    clock = 1000; world = []
    const l = ['ada', 'bram', 'cleo', 'dov'].map((n, i) => page(n, [COLUMBUS[0] + i * 90, 300, COLUMBUS[2] + i * 50], { seed: i + 1, fps: [60, 23, 47, 31][i] }))
    await boot(...l); await go(20)
    const w = l.map((p, i) => strolls(p, COLUMBUS, 14 + i * 12, 200 + i * 150)), got = fresh(), was = l.map(mark)
    let n = 0
    await go(60, () => { for (const f of w) f(); if (++n % 20 === 0) for (const p of l) for (const o of l) if (p !== o) compare(p, o, 1600, got) })
    console.log(`  the same car on any two pages: ${say(got.off)} m (${got.off.length}); alone ${got.alone} of ${got.seen}`)
    for (const [i, p] of l.entries()) console.log(`  ${costs(p, 60, was[i])}`)
    check(q(got.off, 0.99) < 1 && got.alone / got.seen < 0.01, 'and four agree as two do')
  },
  async hands() {
    console.log('Ada drives off across the city at 25 m/s and Bram stays: his street stays as it was')
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { seed: 1 }), b = page('bram', [COLUMBUS[0] + 60, 300, COLUMBUS[2]], { seed: 2, fps: 40 })
    await boot(a, b); await go(20)
    const steps = [], was = new Map(), lost = []
    let n = 0
    const watch = () => { if (++n % 5) return; const now = new Map(look(b).filter((c) => Math.hypot(c.x - b.eye[0], c.z - b.eye[2]) < 1200).map((c) => [c.gid, c])); for (const [g, c] of now) { const w = was.get(g); if (w && b.st.shared.steppedAt !== w.t) { const dt = b.st.shared.steppedAt - w.t; steps.push(Math.max(0, Math.hypot(c.x - w.x, c.z - w.z) - Math.max(c.v, w.v) * dt) / 10) } } for (const g of was.keys()) if (!now.has(g) && Math.hypot(was.get(g).x - b.eye[0], was.get(g).z - b.eye[2]) < 1100) lost.push(g); was.clear(); for (const [g, c] of now) was.set(g, { ...c, t: b.st.shared.steppedAt }) }
    const own0 = b.st.shared.owned.size, cars0 = look(b).length
    await go(30, () => { a.eye[0] += 250 * 0.005; watch() })
    console.log(`  Bram drove ${own0} of ${cars0} cars and now ${b.st.shared.owned.size} of ${look(b).length}; a car's step beyond its own speed: ${say(steps)} m; gone from within 110 m of him: ${lost.length}`)
    check(q(steps, 1) < 1.5 && !lost.length, 'no car leapt or vanished in front of him as they changed hands')
    console.log('Ada comes back, and her page stops dead (closed, or a tab in the background)')
    await go(30, () => { a.eye[0] -= 250 * 0.005; watch() })
    await go(10, watch)
    const owns = b.st.shared.owned.size, all = look(b).length
    steps.length = 0; lost.length = 0
    a.on = false
    await go(5, watch); a.here = false; await go(10, watch)
    console.log(`  she had ${all - owns} of his ${all} cars; now he drives ${b.st.shared.owned.size} of ${look(b).length}; steps: ${say(steps)} m; vanished near him: ${lost.length}`)
    check(!lost.length && b.st.shared.owned.size === look(b).length, 'her cars go on, his to drive')
  },
  async meet() {
    console.log('Bram drives to Ada from 800 m off at 25 m/s: his traffic and hers become one')
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { seed: 1 }), b = page('bram', [COLUMBUS[0] - 5600, 300, COLUMBUS[2] + 5600], { seed: 2, fps: 40 })
    await boot(a, b); await go(20)
    const quiet = [a.says, b.says], got = fresh(), over = { pairs: 0, deep: 0, who: new Map() }
    let n = 0
    await go(32, () => { b.eye[0] += 177 * 0.005; b.eye[2] -= 177 * 0.005; if (++n % 20 === 0) { compare(a, b, 1600, got); overlaps(a, over); overlaps(b, over) } })
    console.log(`  apart they said ${quiet.join(' and ')} bytes in 20 s; ${Math.round(Math.hypot(a.eye[0] - b.eye[0], a.eye[2] - b.eye[2]) / 10)} m apart now; pairs over half a metre into each other ${over.deep} of ${over.pairs} ${JSON.stringify([...over.who].slice(0, 6))}`)
    const at = fresh(); compare(a, b, 1600, at); compare(b, a, 1600, at)
    console.log(`  the same car on both: ${say(at.off)} m (${at.off.length}), ${at.alone} alone`)
    check(over.deep / Math.max(1, over.pairs) < 0.002 && at.alone <= 1, 'no two cars in one another as the two streets meet')
  },
  async sleep() {
    console.log("Ada's page is in the background for 20 s (no frames, still in the world), and then it is back")
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { seed: 1 }), b = page('bram', [COLUMBUS[0] + 100, 300, COLUMBUS[2] + 60], { seed: 2, fps: 40 })
    await boot(a, b); await go(20)
    const near = () => look(b).filter((c) => Math.hypot(c.x - b.eye[0], c.z - b.eye[2]) < 1000).length, n0 = near(), hers = a.st.shared.owned.size
    a.on = false; const counts = []; let n = 0
    await go(20, () => { if (++n % 200 === 0) counts.push(near()) })
    console.log(`  she drove ${hers}; cars near Bram: ${n0} as she went, ${counts.join(' ')} each second after; he drives ${b.st.shared.owned.size} of ${look(b).length}`)
    a.on = true; a.next = clock; await go(3)
    const got = fresh(); compare(a, b, 1600, got); compare(b, a, 1600, got)
    console.log(`  back for 3 s: ${got.off.length} on both, ${got.alone} alone; ${say(got.off)} m`)
    check(got.alone <= 1 && q(got.off, 1) < 2, 'she comes back to his street')
  },
  async patrol() {
    console.log('A patrol after Ada at 90 km/h, siren on: Bram sees it go by')
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { seed: 1 }), b = page('bram', [COLUMBUS[0] + 100, 300, COLUMBUS[2] + 60], { seed: 2, fps: 40 })
    await boot(a, b); await go(20)
    const got = a.st.spawnEmergency({ at: [COLUMBUS[0] + 500, COLUMBUS[2] + 300], siren: true })
    a.st.pace(got.id, 250)
    await go(1)
    const car = [...a.st.shared.owned.keys()].find((c) => c.id === got.id), off = [], speeds = []
    let siren = 0, n = 0, all = 0
    const p0 = a.st.shared.stats.places
    await go(60, () => { if (++n % 20) return; if (!a.st.shared.owned.has(car) || Math.hypot(car.x - b.eye[0], car.z - b.eye[2]) > 2000) return; const o = b.st.shared.byGid.get(car.gid); all++; if (!o) return; const dt = b.st.shared.steppedAt - a.st.shared.steppedAt; off.push(Math.hypot(o.x - Math.cos(o.heading) * o.v * dt - car.x, o.z - Math.sin(o.heading) * o.v * dt - car.z) / 10); speeds.push(car.v * 0.36); siren += o.emergency === 'police' && b.st.shared.look().some((x) => x.gid === car.gid) ? 1 : 0 })
    console.log(`  on Bram's page ${off.length} of ${all} times, ${say(off)} m off; it went ${say(speeds)} km/h; a police car there ${siren} times`)
    check(off.length === all && q(off, 0.99) < 1.5, 'Bram sees the patrol where Ada has it')
  },
  async teleport() {
    console.log('Ada is suddenly elsewhere (the map), and then suddenly back beside Bram')
    clock = 1000; world = []
    const a = page('ada', COLUMBUS, { seed: 1 }), b = page('bram', [COLUMBUS[0] + 60, 300, COLUMBUS[2]], { seed: 2, fps: 40 })
    await boot(a, b); await go(20)
    const near = () => new Set(look(b).filter((c) => Math.hypot(c.x - b.eye[0], c.z - b.eye[2]) < 1000).map((c) => c.gid)), before = near()
    a.eye[0] += 6000; await go(1.2)
    const after = near()
    console.log(`  near Bram ${before.size} cars before, ${[...before].filter((g) => after.has(g)).length} of them a second after`)
    check([...before].filter((g) => !after.has(g)).length <= 1, 'his street does not empty as she goes')
    a.eye[0] -= 6000; await go(4)
    const got = fresh(); compare(a, b, 1600, got); compare(b, a, 1600, got)
    console.log(`  back beside him for 4 s: ${got.off.length} cars on both, ${got.alone} alone; ${say(got.off)} m ${got.far.join('\n    ')}`)
    check(got.alone <= 1 && got.off.length > 10, 'and she finds his street, not another')
  },
}
for (const [name, f] of Object.entries(scenes)) if (!only || only === name) await f()
console.log(failures.length ? `\nshared-street: ${failures.length} failed` : '\nshared-street: ok')
process.exit(failures.length ? 1 : 0)

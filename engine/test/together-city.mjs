// SPIKE (#2447, living city): two people in one street of one shared city. How far apart the two pictures of the same
// car, the same walker and the same parked car are, what that costs, and one car stolen by one of them.
//
//   node test/together-city.mjs --city 1|own|none [--seconds 120] [--lag 80] [--spot x,z] [--steal] [--built] [--out <dir>]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { arg, has } from './kit.mjs'
import { together } from './lib/together.mjs'

const city = arg('city', '1'), seconds = Number(arg('seconds', 120)), lag = Number(arg('lag', 0))
const out = resolve(arg('out', join(homedir(), '.cache', 'vw-together', 'city'))), tag = `${city}${lag ? `-lag${lag}` : ''}`
const spot = arg('spot', '522655,664285').split(',').map(Number)
const t = await together(['Ada', 'Bram'], { spot, apart: 1.5, out, query: `${city === 'none' ? '' : `&city=${city}`}${lag ? `&citylag=${lag}` : ''}` })
const { ada, bram } = t, both = [ada, bram]
const q = (l, p) => { const s = [...l].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN }
const say = (what, l, unit = 'm') => console.log(`  ${what}: median ${q(l, 0.5).toFixed(2)}, 95th ${q(l, 0.95).toFixed(2)}, 99th ${q(l, 0.99).toFixed(2)}, most ${q(l, 1).toFixed(2)} ${unit} (${l.length})`)

/** The server's processes and the CPU they have used, seconds. */
const cpuOf = () => {
  const all = readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map((p) => { try { const s = readFileSync(`/proc/${p}/stat`, 'utf8'), f = s.slice(s.lastIndexOf(')') + 2).split(' '); return { pid: +p, ppid: +f[1], cpu: (+f[11] + +f[12]) / 100, cmd: readFileSync(`/proc/${p}/cmdline`, 'utf8') } } catch { return null } }).filter(Boolean)
  const mine = new Set(all.filter((p) => p.ppid === process.pid && p.cmd.includes('server.mjs')).map((p) => p.pid))
  for (let more = true; more;) { more = false; for (const p of all) if (!mine.has(p.pid) && mine.has(p.ppid)) { mine.add(p.pid); more = true } }
  return all.filter((p) => mine.has(p.pid)).reduce((n, p) => n + p.cpu, 0)
}
/** Has a page write down, ten times a second on the world's clock, where every car and walker near it is drawn. */
const record = (p) => p.eval((e) => {
  const log = globalThis.cityLog = { rows: [], frames: [], on: true }
  let last = 0, was = performance.now()
  const step = () => {
    if (!log.on) return
    const now = performance.now(); log.frames.push(now - was); was = now
    const st = e.street, sh = st?.shared, at = sh ? sh.steppedAt : e.folkClock?.now?.() ?? 0
    if (st && at - last >= 0.1) {
      last = at
      const eye = [e.pose.x * 10, e.pose.z * 10]
      const cars = sh ? sh.look().map((c) => [c.gid, c.x, c.z, c.told ? 1 : 0, c.v]) : st.snapshot(eye[0], eye[1], 2000).map((c) => [c.id, c.x, c.z, 0, 0])
      log.rows.push({ t: at, eye, cars, folk: st.people.filter((h) => h.seed !== undefined).map((h) => [h.seed, h.at[0], h.at[2]]) })
    }
    requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
})
const stop = (p) => p.eval(() => { globalThis.cityLog.on = false; return globalThis.cityLog })
/** The distance between two pages' tracks of each thing, at the times of the first page's rows. `kind`: 'cars' or 'folk'. */
const apart = (a, b, kind, reach) => {
  const track = new Map()
  for (const r of b.rows) for (const [id, x, z] of r[kind]) { let l = track.get(id); if (!l) track.set(id, l = []); l.push([r.t, x, z]) }
  const off = [], moving = [], only = [], worst = []
  let near = 0
  for (const r of a.rows) {
    if (r.t < b.rows[0].t + 0.5 || r.t > b.rows.at(-1).t - 0.5) continue
    for (const [id, x, z, , v] of r[kind]) {
      if (Math.hypot(x - r.eye[0], z - r.eye[1]) > reach) continue
      near++
      const l = track.get(id)
      let lo = 0, hi = (l?.length ?? 0) - 1
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (l[m][0] <= r.t) lo = m; else hi = m }
      if (!l || hi < 1 || l[hi][0] < r.t || l[lo][0] > r.t || l[hi][0] - l[lo][0] > 0.6) { only.push(id); continue }
      const k = (r.t - l[lo][0]) / (l[hi][0] - l[lo][0] || 1), d = Math.hypot(l[lo][1] + (l[hi][1] - l[lo][1]) * k - x, l[lo][2] + (l[hi][2] - l[lo][2]) * k - z) / 10
      off.push(d); if (v > 5) moving.push(d); worst.push([d, id, r.t, x, z])
    }
  }
  worst.sort((x, y) => y[0] - x[0])
  return { off, moving, only: only.length, onlyIds: new Set(only).size, near, ids: track.size, worst: worst.slice(0, 8) }
}
const parked = (p) => p.eval((e) => [...(e.street?.parkedCars?.values?.() ?? [])].filter((c) => Math.hypot(c.x - e.pose.x * 10, c.z - e.pose.z * 10) < 1000).map((c) => `${c.model.id}/${c.paint}@${Math.round(c.x)},${Math.round(c.z)}`))
const people = (p) => p.eval((e) => e.street ? e.street.people.length : 0)
const stats = (p) => p.eval((e) => { const s = e.street?.shared; return s ? { ...s.stats, jumps: undefined, jumpMost: Math.max(0, ...s.stats.jumps), jumped: s.stats.jumps.filter((j) => j > 10).length, corrections: s.stats.jumps.length, mine: s.owned.size, all: s.look().length, now: e.folkClock.now() } : null })

try {
  t.check(await ada.sees('Bram') && await bram.sees('Ada'), 'each has the other in their world')
  if (city !== 'none') for (const p of both) await p.page.waitForFunction(() => { const l = globalThis.engine.street; return l && l.people.length > 3 && l.snapshot(globalThis.engine.pose.x * 10, globalThis.engine.pose.z * 10, 2000).length > 5 }, null, { timeout: 60_000, polling: 500 }).catch(() => t.check(false, `${p.name} has no street life`))
  await t.wait(8_000)
  // The same place, the same way: the two pictures ought to be of one street.
  await ada.look(-2.4, -0.06); await bram.look(-2.4, -0.06)
  await t.wait(2500)
  await t.shots(`${tag}-same-way`)
  for (const p of both) console.log(`    ${p.name}: ${JSON.stringify(await p.eval((e) => e.street && { ...e.street.count({ eye: [e.pose.x * 10, e.pose.y * 10, e.pose.z * 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tan: 1, aspect: 1.8 }, 1500), hour: undefined }))}`)
  if (city === 'none') {
    for (const p of both) await record(p)
    const c0 = cpuOf(); await t.wait(20_000); console.log(`  the server: ${((cpuOf() - c0) / 20 * 100).toFixed(1)} % of a core`)
    for (const p of both) { const l = await stop(p); say(`${p.name}'s frames`, l.frames.slice(5), 'ms') }
    await t.done()
  }
  const pa = await parked(ada), pb = new Set(await parked(bram)), same = pa.filter((x) => pb.has(x)).length
  console.log(`  parked within 100 m: ${pa.length} at Ada's, ${pb.size} at Bram's, ${same} the same car in the same place`)
  if (city === '1') t.check(same / Math.max(pa.length, pb.size, 1) > 0.95, 'the same cars are parked')

  for (const p of both) await record(p)
  const s0 = await Promise.all(both.map(stats)), c0 = cpuOf(), from = Date.now()
  let turn = 0
  while (Date.now() - from < seconds * 1000) {
    turn++
    await ada.look(turn * 1.1, -0.08); await bram.look(-turn * 0.9 + 1, -0.08)
    await Promise.all([ada.hold('KeyW', 2500), bram.hold('KeyW', 3500)])
    if (turn % 12 === 6) await t.shots(`${tag}-walking-${turn}`)
  }
  const took = (Date.now() - from) / 1000, cpu = (cpuOf() - c0) / took, s1 = await Promise.all(both.map(stats)), [la, lb] = await Promise.all(both.map(stop))
  writeFileSync(join(out, `${tag}-log.json`), JSON.stringify({ la: { rows: la.rows.filter((_, i) => i % 5 === 0) }, lb: { rows: lb.rows.filter((_, i) => i % 5 === 0) } }))
  console.log(`  ${Math.round(took)} s, both walking about; the server used ${(cpu * 100).toFixed(1)} % of a core`)
  for (const [i, p] of both.entries()) {
    const l = [la, lb][i]
    say(`${p.name}'s frames`, l.frames.slice(5), 'ms')
    if (s1[i]) { const d = (k) => s1[i][k] - s0[i][k], s = s1[i].now - s0[i].now; console.log(`    says ${(d('sentBytes') / s).toFixed(0)} B/s in ${(d('sentMessages') / s).toFixed(1)} messages, hears ${(d('heardBytes') / s).toFixed(0)} B/s; places told ${(d('places') / s).toFixed(1)}/s; drives ${s1[i].mine} of ${s1[i].all} cars; given ${d('given')}, taken ${d('taken')}; no road ${d('unknownRoad')}, no model ${s1[i].unknownModel}, asked again ${s1[i].asked}; corrections ${s1[i].corrections}, over a metre ${s1[i].jumped}, most ${(s1[i].jumpMost / 10).toFixed(2)} m; step ${s1[i].msStep.toFixed(3)} ms`) }
  }
  const near = (l) => q(l.rows.map((r) => r.cars.filter((c) => Math.hypot(c[1] - r.eye[0], c[2] - r.eye[1]) < 1600).length), 0.5), men = (l) => q(l.rows.map((r) => r.folk.filter((c) => Math.hypot(c[1] - r.eye[0], c[2] - r.eye[1]) < 1100).length), 0.5)
  console.log(`  cars within 160 m: ${near(la)} at Ada's, ${near(lb)} at Bram's; walkers within 110 m: ${men(la)} and ${men(lb)}`)
  const cars = apart(la, lb, 'cars', 1600), folk = apart(la, lb, 'folk', 1100)
  if (cars.off.length) { say('the same car on both pages', cars.off); say('  while it moves', cars.moving); console.log(`    worst ${JSON.stringify(cars.worst.slice(0, 4))}`) }
  console.log(`  cars only one page has: ${cars.only} of ${cars.near} sightings (${cars.onlyIds} cars)`)
  if (folk.off.length) { say('the same walker on both pages', folk.off); console.log(`    worst ${JSON.stringify(folk.worst.slice(0, 4))}`) }
  console.log(`  walkers only one page has: ${folk.only} of ${folk.near} sightings (${folk.onlyIds} people of ${folk.ids})`)
  if (city === '1') {
    t.check(q(cars.off, 0.99) < 1, 'the same car is within a metre on both pages, 99 times of 100')
    t.check(cars.only / cars.near < 0.02, 'no car is on one page alone')
    t.check(q(folk.off, 0.95) < 1, 'the same walker is within a metre on both pages, 95 times of 100')
  }
  // The same two pages with no street at all, for what the street costs them.
  for (const p of both) await p.eval((e) => { if (e.street) e.street.enabled = false })
  await t.wait(1500)
  await t.shots('today-no-street')
  for (const p of both) await record(p)
  { const c = cpuOf(); await t.wait(10_000); console.log(`  with the street turned off: the server ${((cpuOf() - c) / 10 * 100).toFixed(1)} % of a core`) }
  for (const p of both) say(`${p.name}'s frames with no street`, (await stop(p)).frames.slice(5), 'ms')
  for (const p of both) await p.eval((e) => { if (e.street) e.street.enabled = true })
  await t.wait(5000)
  if (has('steal')) {
    const pick = await ada.eval((e) => {
      const l = e.street.shared.look().filter((c) => !/bus|tram|trolley|robotaxi|rove/.test(c.model)).map((c) => ({ ...c, d: Math.hypot(c.x - e.pose.x * 10, c.z - e.pose.z * 10) + (c.v > 3 ? 1000 : 0) })).sort((a, b) => a.d - b.d)[0]
      return l
    })
    console.log(`  Ada takes ${JSON.stringify(pick)}`)
    // Both beside it first, looking at it.
    const beside = async (p, dx, dz) => { await p.put(pick.x + dx, pick.z + dz, Math.atan2(-dx, dz)) }
    await Promise.all([beside(ada, 60, 10), beside(bram, -70, 30)])
    const target = await ada.eval((e) => { const l = e.street.shared.look().filter((c) => !/bus|tram|trolley|robotaxi/.test(c.model)).map((c) => ({ ...c, d: Math.hypot(c.x - e.pose.x * 10, c.z - e.pose.z * 10) + (c.v > 3 ? 300 : 0) })).sort((a, b) => a.d - b.d); return l[0] })
    for (const p of both) await p.eval((e, c) => Object.assign(e.pose, { yaw: Math.atan2(c.x - e.pose.x * 10, -(c.z - e.pose.z * 10)), pitch: -0.12 }), target)
    // Each page writes down, every frame, whether it has the street's car and whether it has the thing.
    for (const p of both) await p.eval((e, gid) => { const l = globalThis.theft = []; const f = () => { l.push([e.folkClock.now(), e.street.shared.byGid.has(gid) ? 1 : 0, e.alive.things.some((x) => x.ref === `street-${gid}`) ? 1 : 0]); if (l.length < 2000) requestAnimationFrame(f) }; f() }, target.gid)
    await t.shots(`${tag}-theft-0-before`)
    const both2 = await Promise.all([ada, bram].map((p) => p.eval(async (e, gid) => { const from = performance.now(), got = await e.street.shared.steal(gid); return { got: !!got, ms: Math.round(performance.now() - from) } }, target.gid)))
    console.log(`  both take ${target.model} ${target.gid} at once: Ada ${JSON.stringify(both2[0])}, Bram ${JSON.stringify(both2[1])}`)
    await t.wait(700)
    await t.shots(`${tag}-theft-1-taken`)
    const see = () => Promise.all(both.map((p) => p.eval((e, gid) => { const th = e.alive.things.find((x) => x.ref === `street-${gid}`), w = th && e.alive.where(th); return { street: e.street.shared.byGid.has(gid), at: w ? w.at.map((v) => +v.toFixed(1)) : null } }, target.gid)))
    const s2 = await see(); console.log(`    Ada: ${JSON.stringify(s2[0])}\n    Bram: ${JSON.stringify(s2[1])}`)
    t.check(s2.every((x) => !x.street && x.at), 'the car is a thing of the world on both pages and no street car on either')
    const holes = await Promise.all(both.map((p) => p.eval(() => { const l = globalThis.theft, first = l.findIndex((r) => r[2]); return { neither: l.filter((r) => !r[1] && !r[2]).length, twice: l.filter((r) => r[1] && r[2]).length, at: first < 0 ? null : l[first][0] } })))
    console.log(`    frames with no car / with two: Ada ${holes[0].neither}/${holes[0].twice}, Bram ${holes[1].neither}/${holes[1].twice}; the change came ${((holes[1].at - holes[0].at) * 1000).toFixed(0)} ms apart`)
    const rode = await ada.eval((e, gid) => { const th = e.alive.things.find((x) => x.ref === `street-${gid}`); if (th) e.alive.mount(th); return !!e.alive.riding }, target.gid)
    await ada.page.keyboard.down('KeyW'); await t.wait(2500)
    await t.shots(`${tag}-theft-2-driven`)
    await ada.page.keyboard.up('KeyW'); await t.wait(1500)
    const s3 = await see(), went = (i) => s3[i].at && s2[i].at ? Math.hypot(s3[i].at[0] - s2[i].at[0], s3[i].at[2] - s2[i].at[2]) / 10 : NaN
    console.log(`    Ada in it: ${rode}; it went ${went(0).toFixed(1)} m on Ada's page and ${went(1).toFixed(1)} m on Bram's`)
    t.check(went(0) > 3 && Math.abs(went(0) - went(1)) < 1, 'Ada drives it off and Bram sees it go')
  }
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 900)) }
await t.done()

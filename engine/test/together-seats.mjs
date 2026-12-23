// Two friends in one car (#2447): Ada drives, Bram gets in beside her with the enter key, they go up the street together
// (with `--three`, while Cleo looks on), Bram gets out at his own door, and when Ada gets out with him in it he takes the wheel.
//
//   node test/together-seats.mjs [--out <dir>] [--spot x,z] [--built] [--car saloon] [--three]
import { together } from './lib/together.mjs'

const car = process.argv.includes('--car') ? process.argv[process.argv.indexOf('--car') + 1] : 'saloon'
// (A whole city is 4 GB of memory a page: Cleo comes with `--three`. No traffic, which would also be in the way.)
const three = process.argv.includes('--three')
const t = await together(three ? ['Ada', 'Bram', 'Cleo'] : ['Ada', 'Bram'], { query: '&street=0&quality=med' })
const { ada, bram, cleo } = t
const cm = (v) => (v * 10).toFixed(1)
/**
 * A straight and nearly level stretch of street `long` cells long near where someone stands, for the car to go up: its low
 * end (cells) and its way, radians from +x toward +z, never far from +x because a car is made facing that way. The city's
 * streets do not lie along the cells.
 */
const straight = (p, long) => p.eval((e, long) => {
  const road = (x, z) => (e.top(Math.round(x), Math.round(z)) & 15) === 6, high = (x, z) => e.ground(x / 10, z / 10) * 10, ox = e.pose.x * 10, oz = e.pose.z * 10
  let best = null, roads = 0
  for (let dz = -3500; dz <= 3500; dz += 25) for (let dx = -3500; dx <= 3500; dx += 100) {
    const x0 = ox + dx, z0 = oz + dz
    if (!road(x0, z0)) continue
    roads++
    for (let a = -0.4; a <= 0.4; a += 0.04) {
      const c = Math.cos(a), s = Math.sin(a)
      let ok = true, least = Infinity, most = -Infinity
      for (let d = -40; ok && d <= long; d += 40) { const x = x0 + c * d, z = z0 + s * d; ok = road(x, z) && road(x - s * 28, z + c * 28) && road(x + s * 28, z - c * 28); if (ok) { const y = high(x, z); least = Math.min(least, y); most = Math.max(most, y) } }
      // (A metre of climb is worth forty of walking.)
      const cost = Math.hypot(dx, dz) + (most - least) * 40
      if (ok && (!best || cost < best.cost)) best = { x: Math.round(x0), z: Math.round(z0), a, climb: most - least, cost }
    }
  }
  return best ?? { roads, from: [ox, oz], under: e.top(Math.round(ox), Math.round(oz)) & 15 }
}, long)
const riding = (p) => p.eval((e) => ({ thing: e.alive.riding?.ref ?? null, seat: e.alive.seat }))
const until = (p, f, arg, ms = 25_000) => p.page.waitForFunction(`(${f})(globalThis.engine, ${JSON.stringify(arg ?? null)})`, null, { timeout: ms, polling: 50 }).then(() => true, () => false)
/** Writes down, each frame, where a car is drawn, where its rider and the eye are against it, and when. */
const watch = (p) => p.page.evaluate(() => {
  const e = globalThis.engine, rows = (globalThis.rode = [])
  const back = (q, v) => { const [x, y, z, w] = [-q[0], -q[1], -q[2], q[3]], a = 2 * (y * v[2] - z * v[1]), b = 2 * (z * v[0] - x * v[2]), c = 2 * (x * v[1] - y * v[0]); return [v[0] + w * a + y * c - z * b, v[1] + w * b + z * a - x * c, v[2] + w * c + x * b - y * a] }
  const look = (now) => {
    if (globalThis.rode !== rows) return
    const r = e.alive.riding, w = r && e.alive.where(r), me = e.alive.rider
    if (w && me) rows.push({ now, at: [...w.at], me: back(w.rot, me.at.map((v, a) => v - w.at[a])), eye: back(w.rot, [e.pose.x * 10 - w.at[0], e.pose.y * 10 - w.at[1], e.pose.z * 10 - w.at[2]]), kmh: e.alive.telemetry?.kmh ?? 0, hits: e.alive.damage(r)?.impactCount ?? 0 })
    requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
})
/** Ada keeps to the middle of the street by A and D, at a town's pace by W, as anyone would, until she is told to stop. */
const steers = async (p, { x, z, a }, on) => {
  const down = {}
  while (on()) {
    const { err, kmh } = await p.eval((e, x, z, a) => {
      const w = e.alive.riding && e.alive.where(e.alive.riding), kmh = e.alive.telemetry?.kmh ?? 0
      if (!w) return { err: 0, kmh }
      const along = (w.at[0] - x) * Math.cos(a) + (w.at[2] - z) * Math.sin(a) + 200, now = Math.atan2(w.front[2], w.front[0]), t = performance.now()
      const to = Math.atan2(z + Math.sin(a) * along - w.at[2], x + Math.cos(a) * along - w.at[0]) - now, was = globalThis.steered ?? { now, t }
      globalThis.steered = { now, t }
      // (Turning that way already, she lets go before she is there.)
      const rate = t > was.t ? Math.atan2(Math.sin(now - was.now), Math.cos(now - was.now)) / ((t - was.t) / 1000) : 0
      return { err: Math.atan2(Math.sin(to), Math.cos(to)) - rate * 0.35, kmh }
    }, x, z, a)
    for (const [key, want] of [['KeyD', err > 0.05], ['KeyA', err < -0.05], ['KeyW', kmh < 42]]) if (want !== !!down[key]) { down[key] = want; await p.page.keyboard[want ? 'down' : 'up'](key) }
    await p.page.waitForTimeout(30)
  }
  for (const key of Object.keys(down)) if (down[key]) await p.page.keyboard.up(key)
}
const watched = (p) => p.page.evaluate(() => { const r = globalThis.rode; globalThis.rode = null; return r })

try {
  const street = await straight(ada, 1300)
  if (!t.check(street.x !== undefined, `a straight street of 130 m near by (${JSON.stringify(street)})`)) throw new Error('nowhere to drive')
  const { x, z } = street
  await Promise.all([ada.put(x + 20, z - 28, Math.PI), bram.put(x + 24, z + 26, 0), cleo?.put(x + 110, z + 30, -Math.PI / 2 - 0.3)])
  const made = await ada.eval(async (e, car, x, z) => {
    const m = await e.fleetCar(car), low = [x, Math.round(e.ground(x / 10, z / 10) * 10) + 4, z - (m.size[2] >> 1)]
    const thing = await e.alive.spawn({ ...m, low })
    return { ref: thing.ref, alive: thing.alive, seats: e.alive.seats(thing).map((s) => s.seat) }
  }, car, x, z)
  t.check(made.alive, `a ${car} stands in the street`)
  t.check(made.seats.join() === 'driver,front,rearLeft,rearRight', `it has four seats (${made.seats})`)
  for (const p of t.players.slice(1)) t.check(await until(p, (e, ref) => e.alive.things.some((o) => o.ref === ref), made.ref), `${p.name} has it too`)
  await t.wait(1500)

  // Ada takes the wheel.
  await ada.look(Math.PI)
  await until(ada, (e) => !!e.alive.near)
  await ada.press('KeyF')
  t.check(await until(ada, (e) => e.alive.seat === 'driver', null, 40_000), 'Ada is at the wheel')
  t.check(await until(bram, (e, ref) => e.alive.company(e.alive.things.find((o) => o.ref === ref)).some((c) => c.name === 'Ada' && c.seat === 'driver'), made.ref), 'Bram knows whose car it is')

  // Bram walks up on the other side.
  await bram.look(0)
  t.check(await until(bram, (e) => !!e.alive.near), 'Bram is beside it')
  await t.wait(400)
  const prompt = await bram.page.evaluate(() => document.querySelector('.vw-enter-hint:not([hidden])')?.textContent ?? '')
  t.check(/Get in beside Ada/.test(prompt), `the prompt says whose car it is ("${prompt}")`)
  await t.shots('1-beside', t.players.slice(1))
  await bram.press('KeyF')
  t.check(await until(bram, (e) => e.alive.seat === 'front'), `Bram sits beside Ada (${JSON.stringify(await riding(bram))})`)
  t.check((await riding(ada)).seat === 'driver', 'and Ada still drives')
  if ((await riding(bram)).seat !== 'front') throw new Error(`Bram is not in the car: ${JSON.stringify(await bram.eval((e) => ({ near: !!e.alive.near, feet: e.me.feet && [...e.me.feet.at], cars: e.alive.things.filter((o) => o.ref).map((o) => e.alive.where(o)?.at), company: e.alive.things.filter((o) => o.ref).map((o) => e.alive.company(o)), said: [...document.querySelectorAll('.vw-enter-hint, [data-panel="notice"], #notice')].map((n) => n.textContent) })))}`)
  const bar = await bram.page.evaluate(() => ({ dial: document.querySelector('[data-panel="drive-hud"] .dh-dial')?.checkVisibility() ?? false, card: document.querySelector('#card')?.textContent ?? '' }))
  t.check(!bar.dial, 'Bram has no speedometer of his own')
  await t.wait(1200)
  await t.shots('2-seated')

  // Up the street together.
  const from = await ada.eval((e) => [...e.alive.where(e.alive.riding).at])
  await watch(bram)
  let going = true
  const steering = steers(ada, street, () => going)
  // What Bram presses drives nothing.
  await bram.page.keyboard.down('KeyS')
  await t.wait(2500)
  await t.shots('3-under-way')
  await bram.press('KeyV')
  await t.wait(1200)
  t.check(await bram.eval((e) => e.alive.inside), 'V puts Bram’s eye in his seat')
  await t.shots('4-from-the-seat', [bram])
  await bram.press('KeyV')
  await until(ada, (e, from) => { const w = e.alive.riding && e.alive.where(e.alive.riding).at; return w && Math.hypot(w[0] - from[0], w[2] - from[2]) > 1050 }, from, 25_000)
  going = false
  await steering
  await bram.page.keyboard.up('KeyS')
  const rows = await watched(bram)
  await ada.page.keyboard.down('Space')
  await t.wait(3500)
  await ada.page.keyboard.up('Space')
  const [a, b] = await Promise.all([ada, bram].map((p) => p.eval((e) => [...e.alive.where(e.alive.riding).at])))
  t.check(Math.hypot(a[0] - from[0], a[2] - from[2]) > 1000, `they went ${(Math.hypot(a[0] - from[0], a[2] - from[2]) / 10).toFixed(0)} m together`)
  t.check(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 3, `and their car is in one place (${cm(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]))} cm apart)`)
  const off = rows.map((r) => Math.hypot(r.me[0] - rows[0].me[0], r.me[1] - rows[0].me[1], r.me[2] - rows[0].me[2])), worst = Math.max(...off)
  t.check(rows.length > 60 && worst < 0.05, `Bram's figure keeps its place in the car: ${cm(worst)} cm at most in ${rows.length} frames`)
  // How evenly the car goes under him: each frame's way against the two before it, at speed. Only where the page itself ran
  // evenly (three frames on end, none over 40 ms) and the car had hit nothing for half a second: a machine with too much to
  // do, or a tree, makes any car uneven. Too few of those is a run that says nothing, and it fails as that.
  const steps = rows.slice(1).map((r, i) => ({ dt: (r.now - rows[i].now) / 1000, went: Math.hypot(...r.at.map((v, k) => v - rows[i].at[k])), eye: Math.hypot(...r.eye.map((v, k) => v - rows[i].eye[k])), kmh: r.kmh, hit: r.hits !== rows[i].hits, now: r.now }))
  const hits = steps.filter((s) => s.hit).map((s) => s.now)
  const even = (s) => s.dt > 0.002 && s.dt < 0.04 && s.kmh > 15 && !hits.some((h) => s.now >= h - 50 && s.now < h + 500)
  const jumps = steps.flatMap((s, i) => { const by = steps.slice(i - 2, i + 1); if (i < 2 || !by.every(even)) return []; const [a, b, c] = by.map((s) => s.went / s.dt); return [Math.abs(c - (a + b) / 2) / Math.max(20, c)] }).sort((x, y) => x - y)
  const slow = steps.filter((s) => s.dt >= 0.04).length, p95 = jumps[Math.floor(jumps.length * 0.95)] ?? 1
  if (t.check(jumps.length >= 120, `there are frames enough to judge the ride by: ${jumps.length} (of ${steps.length}, ${slow} took over 40 ms, the car hit something in ${hits.length}); with few, the machine was busy: run it by itself`)) {
    t.check(p95 < 0.2, `the car goes evenly under him: its pace differs by ${(p95 * 100).toFixed(1)} % from the frames before in 19 of 20 (${jumps.length} frames)`)
  }
  const eye = steps.filter(even).map((s) => s.eye).sort((x, y) => x - y)
  console.log(`  the eye moves against the car ${cm(eye[eye.length >> 1])} cm a frame, ${cm(eye[Math.floor(eye.length * 0.95)])} in one of twenty`)

  // Cleo sees both, side by side.
  if (cleo) {
    await cleo.put(Math.round(a[0]) + 60, Math.round(a[2]) + 45, -Math.PI / 4)
    await t.wait(800)
    const seen = await cleo.eval((e, ref) => {
      const thing = e.alive.things.find((o) => o.ref === ref), w = e.alive.where(thing), of = (n) => { const o = e.folkHere().find((f) => f.name === n); return o && { at: [...o.at], riding: o.riding } }
      return { car: [...w.at], ada: of('Ada'), bram: of('Bram'), size: thing.size, company: e.alive.company(thing).map((c) => `${c.name}:${c.seat}`).sort() }
    }, made.ref)
    const apart = seen.ada && seen.bram ? Math.hypot(...seen.ada.at.map((v, k) => v - seen.bram.at[k])) : 0
    t.check(seen.company.join() === 'Ada:driver,Bram:front', `Cleo knows who sits where (${seen.company})`)
    t.check(apart > 6 && apart < 10, `and sees them ${cm(apart)} cm apart`)
    for (const who of ['ada', 'bram']) t.check(Math.hypot(seen[who].at[0] - seen.car[0], seen[who].at[2] - seen.car[2]) < seen.size[0] / 2, `${who} is in the car there`)
    await cleo.lookAt('Bram', -0.05)
    await t.wait(400)
    await t.shots('5-cleo-sees', [cleo, bram])
  }

  // Bram gets out, on his side, and in again.
  await bram.press('KeyF')
  t.check(await until(bram, (e) => !e.alive.riding && !!e.me.feet), 'Bram gets out')
  const out = (await bram.feet()).at, side = await ada.eval((e, out) => { const w = e.alive.where(e.alive.riding); return (out[0] - w.at[0]) * -w.front[2] + (out[2] - w.at[2]) * w.front[0] }, out)
  t.check(side > 5, `at his own door (${cm(side)} cm to the right of the middle)`)
  t.check(await until(cleo ?? ada, (e, ref) => e.alive.company(e.alive.things.find((o) => o.ref === ref)).every((c) => c.name !== 'Bram'), made.ref), 'and his seat is empty for the others')
  await bram.eval((e) => { const n = e.alive.things.find((o) => o.ref), w = e.alive.where(n), f = e.me.feet.at; e.pose.yaw = Math.atan2(w.at[0] - f[0], -(w.at[2] - f[2])) })
  t.check(await until(bram, (e) => !!e.alive.near, null, 5000), 'the door he left is still in reach')
  await bram.press('KeyF')
  t.check(await until(bram, (e) => e.alive.seat === 'front'), 'and in again')

  // Ada gets out: he stays, and slides over.
  await ada.press('KeyF')
  t.check(await until(ada, (e) => !e.alive.riding, null, 40_000), 'Ada gets out')
  await t.wait(700)
  t.check((await riding(bram)).seat === 'front', 'Bram stays in')
  await t.shots('6-the-wheel-is-free', [bram])
  await bram.press('KeyR')
  t.check(await until(bram, (e) => e.alive.seat === 'driver'), 'and takes the wheel')
  const stood = await bram.eval((e) => [...e.alive.where(e.alive.riding).at])
  await bram.hold('KeyW', 1800)
  const gone = await bram.eval((e) => [...e.alive.where(e.alive.riding).at])
  t.check(Math.hypot(gone[0] - stood[0], gone[2] - stood[2]) > 15, `and drives (${(Math.hypot(gone[0] - stood[0], gone[2] - stood[2]) / 10).toFixed(1)} m)`)
  await ada.lookAt('Bram', -0.05)
  await t.wait(300)
  await t.shots('7-bram-drives')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 900)); await t.shots('failed').catch(() => {}) }
await t.done()

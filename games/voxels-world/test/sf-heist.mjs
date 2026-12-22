// The Marconi heist (#2359) played in the built city with the keys a player presses: the call, the answer on the phone,
// the walk into the showroom, the gold car taken, out through the glass, down Van Ness to Mack and the pay.
//
//   - Near the store the phone rings; the thread takes "I'm in" and the map routes to the showroom.
//   - F by the gold car takes it; the goal and the route change to Mack's.
//   - W alone drives it out through the glass. The room, its cars and the broken pane are what the page drew.
//   - Unseen (the default: 4 in the morning with nobody on foot, and a wait for a gap in the traffic, as a player would), no
//     police come. With --seen it is a busy afternoon and police are called; the run ends the chase the way a player can, by Mack's respray, and is paid less.
//   - In the bay the car is handed over, the wallet has the money, and the player stands beside it with the wheel free.
//   - A reload afterwards starts clean: no stolen car comes back, and the showroom has its gold car again.
//   - With --leave the job is left instead, twice: out of the car and away in flight, then called off at the wheel. Each time
//     that car goes, one new one stands in the window, the save never has it, and no courier shift starts while the job is on.
//
// The drive between the two (1.8 km of traffic lights) is made by keys with --whole; without it the car is set down 90 m
// before Mack's door, as `?delivery=1` does. Turning the head on foot is set, not dragged: a headless page has no mouse lock.
// The street view at noon and at night is saved with --shots.
//
//   node test/sf-heist.mjs [--dist dist-sf] [--code <engine folder>] [--seen] [--whole] [--leave] [--night] [--shots <folder>]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has, here, IGPU, launchChrome, shotBuffer, turn } from '../../../engine/test/kit.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.mjs'
import { plain } from '../../../engine/player/serve.mjs'
import { overlay } from '../../../engine/test/sf-overlay.mjs'
import { SHOWROOM_FRONT } from '../places/sf/auto-stores.ts'
import { DROP, GOLD, PAY, SAYS } from '../places/sf/heist.ts'

const seen = has('seen'), whole = has('whole'), leave = has('leave'), shots = arg('shots', null)
if (shots) mkdirSync(resolve(shots), { recursive: true })
await using cleanup = new AsyncDisposableStack()
const release = await turn()
cleanup.defer(release)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { release(); process.exit(1) })
const dist = resolve(here, arg('dist', 'dist-sf'))
const site = has('code') ? await overlay(dist, resolve(arg('code', here))) : await plain(dist, '127.0.0.1', 0)
cleanup.defer(() => site.stop())
const browser = await launchChrome()
cleanup.defer(() => browser.close())
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
if (!IGPU) await mirrorPage(page.context())
const errors = []
page.on('pageerror', (e) => { errors.push(e.message); console.error(e.message.slice(0, 200)) })
page.on('console', (m) => { if (/heist|showroom|play features init failed|boot failed/i.test(m.text())) console.log(`  page: ${m.text().slice(0, 240)}`) })
let step = 0
const shot = async (name) => { if (shots) writeFileSync(join(resolve(shots), `${String(++step).padStart(2, '0')}-${name}.png`), await shotBuffer(page)) }
const say = (text) => console.log(`  ok   ${text}`)
const on = (out, along = 0) => [SHOWROOM_FRONT.x + SHOWROOM_FRONT.nx * out - SHOWROOM_FRONT.nz * along, SHOWROOM_FRONT.z + SHOWROOM_FRONT.nz * out + SHOWROOM_FRONT.nx * along]
const read = () => page.evaluate(() => {
  const e = globalThis.engine, h = e.heist, r = e.alive.riding, w = r && e.alive.where(r), goal = document.getElementById('garage-goal')
  return {
    stage: h.job.stage, on: h.on, shown: Object.values(h.shown).filter(Boolean).length, gold: h.gold && r === h.gold, lines: h.job.lines.map((l) => l.text),
    at: w ? w.at.map((v) => v / 10) : null, front: w?.front, kmh: e.alive.telemetry?.kmh ?? 0, health: r ? e.alive.damage(r)?.health ?? 1 : null,
    goal: goal && !goal.hidden ? goal.textContent.trim() : null, route: e.map?.destination?.name ?? null, stars: e.police?.stars ?? 0, money: e.save.get('money')?.balance ?? null, saved: e.save.get('car')?.car?.respray?.colour ?? null,
    hold: e.alive.race.hold, feet: e.me.feet?.at.map((v) => v / 10) ?? null, phase: e.garages.phase,
  }
})
const until = (fn, what, ms = 30_000, given = null) => page.waitForFunction(fn, given, { timeout: ms }).catch(async () => { await shot('stuck'); throw new Error(`${what}: ${JSON.stringify(await read())}`) })

async function arrive() {
  const [x, z] = on(24, 18)
  await page.goto(`${site.url}/sf/index.html?intro=0&first=0&walk=1&weather=clear&hour=${has('night') ? 22 : seen ? 14 : 4}&at=${x.toFixed(1)},30,${z.toFixed(1)}&look=${-SHOWROOM_FRONT.nx},0,${-SHOWROOM_FRONT.nz}${seen ? '' : '&people=0'}`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  await page.waitForFunction(() => document.documentElement.dataset.failed === '1' || (globalThis.engine?.heist?.job && !document.querySelector('#loading')), null, { timeout: 420_000 })
  assert.equal(await page.evaluate(() => document.documentElement.dataset.failed === '1'), false, 'the city failed to load')
  const resume = page.getByRole('button', { name: /^Resume$/ })
  if (await resume.isVisible()) await resume.click()
}
/** Walks to a place (metres) by W, looking where it goes. */
async function walk(to, near = 0.6, ms = 30_000) {
  await page.keyboard.down('w')
  try {
    const got = await page.evaluate(({ to, near, ms }) => new Promise((done) => {
      const e = globalThis.engine, t0 = performance.now()
      const id = setInterval(() => {
        const at = e.me.feet?.at
        if (!at) { clearInterval(id); done(null); return }
        const dx = to[0] - at[0] / 10, dz = to[1] - at[2] / 10, d = Math.hypot(dx, dz)
        if (d < near || performance.now() - t0 > ms) { clearInterval(id); done(d); return }
        e.pose.yaw = Math.atan2(dx, -dz)
      }, 30)
    }), { to, near, ms })
    assert.ok(got !== null && got < near + 0.5, `walked to within ${got?.toFixed(2)} m of ${to.map((v) => v.toFixed(1))}`)
  } finally { await page.keyboard.up('w') }
}
/** Drives along places (metres) by W, A, S and D until `stop` is true, from the one nearest on; stuck against something, it backs off it as a player would. */
async function drive(route, stop, ms, fast = 45, last = 10) {
  const down = new Set(), hold = async (key, want) => { if (want !== down.has(key)) { if (want) { down.add(key); await page.keyboard.down(key) } else { down.delete(key); await page.keyboard.up(key) } } }
  let i = -1, slowSince = null, backUntil = 0
  const t0 = Date.now(), track = []
  try {
    while (Date.now() - t0 < ms) {
      const s = await read()
      if (!s.at || stop(s)) return { s, track }
      track.push({ t: (Date.now() - t0) / 1000, at: s.at, kmh: s.kmh })
      if (i < 0) { const far = route.map(([x, z]) => Math.hypot(x - s.at[0], z - s.at[2])); i = Math.min(route.length - 1, far.indexOf(Math.min(...far)) + (route.length > 10 ? 2 : 0)) }
      while (i < route.length - 1 && Math.hypot(route[i][0] - s.at[0], route[i][1] - s.at[2]) < (i >= route.length - 3 ? 3 : 9)) i++
      let d = Math.atan2(route[i][0] - s.at[0], -(route[i][1] - s.at[2])) - Math.atan2(s.front[0], -s.front[2])
      d = Math.atan2(Math.sin(d), Math.cos(d))
      const want = i >= route.length - 3 ? last : Math.abs(d) > 0.5 ? 18 : fast, now = Date.now()
      if (now < backUntil) { await hold('w', false); await hold('s', true); await hold('a', d > 0); await hold('d', d < 0); await page.waitForTimeout(40); continue }
      if (s.kmh > 2) slowSince = null; else slowSince ??= now
      if (slowSince && now - slowSince > 1500) { slowSince = null; backUntil = now + 2200; continue }
      await hold('w', s.kmh < want); await hold('s', s.kmh > want + 8)
      await hold('a', d < -0.06); await hold('d', d > 0.06)
      await page.waitForTimeout(40)
    }
    throw new Error(`the drive ran out of time at point ${i} of ${route.length}: ${JSON.stringify(await read())}`)
  } finally { for (const key of [...down]) await hold(key, false) }
}

/** Opens the boss's thread on the phone and presses one of its keys. */
async function answer(key) {
  await page.keyboard.press('ArrowUp')
  await until(() => globalThis.engine.phone.open, 'the phone opens', 5000)
  // (It opens where it was left: in the thread, the second time.)
  if (await page.evaluate(() => globalThis.engine.phone.activeAppId) !== 'messages') await page.locator('.ph-app-btn[data-app-id="messages"]').first().click({ timeout: 10_000 })
  await page.waitForTimeout(700)
  await shot('thread')
  await page.locator(`.boss-chat button[data-answer="${key}"]`).click()
}
async function accept() {
  await answer('accept')
  await until(() => globalThis.engine.heist.job.stage === 'steal', 'the job is taken')
  await until(() => globalThis.engine.map?.destination?.name === 'Marconi Van Ness', 'the map routes to the showroom')
  await page.waitForTimeout(500)
  await shot('accepted')
  await page.keyboard.press('Escape')
  await until(() => !globalThis.engine.phone.open, 'Escape puts the phone away', 5000)
  say('"I’m in" takes the job and the map routes to the showroom')
}
/** Walks in from the pavement and gets into the gold car, unseen unless --seen. */
async function take() {
  const place = await page.evaluate(() => {
    const e = globalThis.engine, room = e.heist.room, f = room.fit, gold = e.alive.where(e.heist.gold).at
    const at = (lx, lz) => { const dl = lx - f.doorLocalX * 10; return [(f.doorX * 10 + dl * -f.nz + lz * -f.nx) / 10, (f.doorZ * 10 + dl * f.nx + lz * -f.nz) / 10] }
    const way = room.door.left - 2 - 7
    // (The gold car is 2.2 m wide and stands in the middle of the lane: 0.7 m from its door.)
    return { before: at(way, -25), inside: at(way, 14), beside: at(room.lane - 18, 50), gold: [gold[0] / 10, gold[2] / 10] }
  })
  await walk(place.before, 1); await walk(place.inside); await walk(place.beside, 0.4)
  await page.evaluate((g) => { const e = globalThis.engine, at = e.me.feet.at; e.pose.yaw = Math.atan2(g[0] - at[0] / 10, -(g[1] - at[2] / 10)) }, place.gold)
  await page.waitForTimeout(600)
  await shot('inside')
  say('a person walks in beside the middle pane')
  if (!seen) {
    // (police.ts's witnesses: a driver within 48 m, or a police car within 75. Getting in takes three seconds, so where each will be by then counts too.)
    const t0 = Date.now()
    await until(() => {
      const e = globalThis.engine, [x, , z] = e.alive.where(e.heist.gold).at
      const comes = (c, r) => [0, 1, 2, 3, 4].some((t) => Math.hypot(c.x + Math.cos(c.heading) * c.v * t - x, c.z + Math.sin(c.heading) * c.v * t - z) < r)
      return !e.street.policeCars(x, z, 1500).some((c) => comes(c, 780)) && !e.street.snapshot(x, z, 1200).some((c) => c.kind === 'traffic' && comes(c, 500))
    }, 'a gap in the traffic', 180_000)
    say(`nobody is near after ${((Date.now() - t0) / 1000).toFixed(0)} s`)
  }
  await page.keyboard.press('f')
  await until(() => globalThis.engine.alive.riding === globalThis.engine.heist.gold && globalThis.engine.heist.on, 'F takes the gold car', 15_000)
  await page.waitForTimeout(1500)
  await shot('wheel')
}

/** Out of the car by F, up by B, and this far down Van Ness from the showroom (metres; the eye is put there: flying it is not the point). */
async function flyOff(metres) {
  await page.keyboard.press('f')
  await until(() => !globalThis.engine.alive.riding && globalThis.engine.me.feet, 'F gets out', 15_000)
  await page.waitForTimeout(800)
  await page.keyboard.press('b')
  await until(() => !globalThis.engine.me.feet, 'B flies', 5000)
  await eye(metres)
}
const eye = (metres) => page.evaluate(([x, z]) => { const e = globalThis.engine, p = e.pose; p.x = x; p.z = z; p.y = Math.max(e.ground(x, z), 0) + 12 }, on(12, metres))
/** One gold car in the window, and none left where the last one was. */
const restocked = (what) => until(() => globalThis.engine.heist.shown.gold?.alive && !globalThis.vwOldGold.alive, what, 40_000)
/** The two ways out that need no police, from the wheel of the gold car on the street. */
async function leaving() {
  const shift = () => page.evaluate(() => [globalThis.engine.delivery.startShift({ focus: 'citywide' }), globalThis.engine.delivery.shift.active])
  assert.deepEqual(await shift(), [false, false], 'no courier shift starts while the job is on')
  await page.evaluate(() => { globalThis.vwOldGold = globalThis.engine.heist.gold })
  await flyOff(210)
  await until(() => globalThis.engine.heist.job.stage === 'offered', 'flying off leaves the car, and the job', 8000)
  let s = await read()
  assert.equal(s.lines.at(-1), SAYS.left)
  assert.ok(!s.goal && !s.route && !s.on, JSON.stringify(s))
  await eye(100)
  await restocked('the car left behind is gone and another stands in the window')
  assert.notEqual((await read()).saved, GOLD.paint.colour)
  await shot('restocked')
  say('left in flight: the job is back on offer, and one gold car is back in the window')

  await eye(18)
  await page.keyboard.press('b')
  await until(() => globalThis.engine.me.feet, 'B lands', 10_000)
  await page.waitForTimeout(1500)
  await accept()
  assert.deepEqual(await shift(), [false, false], 'nor on the way to the showroom')
  await take()
  await page.evaluate(() => { globalThis.vwOldGold = globalThis.engine.heist.gold })
  await answer('quit')
  await page.keyboard.press('Escape')
  await until(() => globalThis.engine.heist.job.stage === 'idle', 'it is called off', 5000)
  // (Down the block with the car: put there, as the drive out is the other runs'.)
  await page.evaluate(([x, z]) => { const e = globalThis.engine, car = e.alive.riding; e.alive.place(car, [x, e.feet(x, z) + 8, z], e.alive.where(car).rot) }, on(12, 100).map((v) => Math.round(v * 10)))
  await page.waitForTimeout(6000)
  s = await read()
  const about = await page.evaluate(() => [globalThis.engine.alive.riding === globalThis.vwOldGold, !!globalThis.engine.heist.shown.gold])
  assert.deepEqual(about, [true, false], 'still at its wheel, and no second gold car in the window')
  assert.notEqual(s.saved, GOLD.paint.colour, 'the save does not have it')
  assert.ok(!s.goal && !s.route, JSON.stringify(s))
  await shot('called-off')
  // (Past 60 m from both, so neither is seen to come or go.)
  await flyOff(-75)
  await restocked('once it is left it goes, and another stands in the window')
  say('called off at the wheel: never saved, no second one meanwhile, and the window is full again')
}

try {
  await arrive()
  await until(() => Object.values(globalThis.engine.heist.shown).every(Boolean), 'the three cars are brought out', 60_000)
  await page.waitForTimeout(1500)
  // The showroom as the street sees it: from the far lane, and from the pavement.
  if (shots) {
    const back = await page.evaluate(() => { const e = globalThis.engine, p = e.pose; e.me.walk(false); return [p.x, p.y, p.z, p.yaw, p.pitch] })
    for (const [name, out, along, up] of [['across', 24, 8, 2], ['street', 13, -4, 2], ['window', 6, 2, 1.7]]) {
      const [x, z] = on(out, along)
await page.evaluate(([x, z, up, f]) => { const e = globalThis.engine, p = e.pose; p.x = x; p.z = z; p.y = e.ground(x, z) + up; p.yaw = Math.atan2(f.x - x, z - f.z); p.pitch = 0 }, [x, z, up, SHOWROOM_FRONT])
      await page.waitForTimeout(1500)
      await shot(name)
    }
    await page.evaluate((b) => { const e = globalThis.engine, p = e.pose; [p.x, p.y, p.z, p.yaw, p.pitch] = b; e.me.walk(true) }, back)
    await page.waitForTimeout(500)
  }
  say('the showroom is cut and its three cars stand in it')
  await until(() => globalThis.engine.heist.job.stage === 'offered', 'the boss calls')
  await page.waitForTimeout(400)
  await shot('call')
  say('the boss calls')
  await accept()
  await take()
  let s = await read()
  assert.equal(s.stage, 'deliver')
  assert.match(s.goal, s.stars ? /Lose the police/ : /gold Marconi/)
  say(`at its wheel: "${s.goal}"`)

  // Out through the glass by W alone.
  await until(() => globalThis.engine.input.live('mounted'), 'the wheel answers', 15_000)
  const from = s.at
  await page.keyboard.down('w')
  const speeds = []
  let through = false
  for (let i = 0; i < 160; i++) {
    s = await read()
    const out = (s.at[0] - SHOWROOM_FRONT.x) * SHOWROOM_FRONT.nx + (s.at[2] - SHOWROOM_FRONT.z) * SHOWROOM_FRONT.nz
    speeds.push([out, s.kmh, s.health])
    if (out > 5) break
    // (A picture takes a second, in which it would cross the street: it is held for it once its front is out.)
    if (shots && !through && out > 0.5) {
      through = true
      await page.keyboard.up('w'); await page.keyboard.down('Space')
      await shot('glass')
      await page.keyboard.up('Space'); await page.keyboard.down('w')
    }
    await page.waitForTimeout(25)
  }
  await page.keyboard.up('w')
  await page.keyboard.down('Space')
  await shot('out')
  await page.waitForTimeout(1000)
  await page.keyboard.up('Space')
  const lowest = Math.min(...speeds.filter(([out]) => out > -2.6 && out < 0.6).map(([, v]) => v))
  assert.ok(speeds.at(-1)[0] > 5, `it is out on the street (${speeds.at(-1)[0].toFixed(1)} m out from ${from.map((v) => v.toFixed(1))})`)
  assert.ok(lowest > 10, `the glass does not stop it (${lowest.toFixed(0)} km/h at its slowest)`)
  // (Traffic and people pass the window by day, and a car that hits one is dented by it, not by the glass.)
  assert.ok(speeds.at(-1)[2] > (seen ? 0.5 : 0.9), `and it is hardly hurt (${speeds.at(-1)[2]})`)
  say(`out through the glass by W alone, never under ${lowest.toFixed(0)} km/h, health ${speeds.at(-1)[2].toFixed(2)}`)
  await page.waitForTimeout(seen ? 6000 : 3000)
  s = await read()
  if (seen) assert.ok(s.stars > 0, `people on the street called the police (${s.stars} stars)`)
  else assert.equal(s.stars, 0, 'nobody saw it, so nobody comes')
  say(seen ? `seen: ${s.stars} stars, "${s.goal}"` : 'unseen: no police')
  assert.match(s.route ?? '', /^Mack at /)

  if (leave) await leaving()
  else {
    // To Mack's.
    const door = await page.evaluate((drop) => ({ x: drop.x, z: drop.z, nx: drop.nx, nz: drop.nz }), DROP)
    if (whole) {
      const route = await page.evaluate(() => { const { points } = globalThis.engine.map.route; return Array.from({ length: points.length / 2 }, (_, i) => [points[i * 2], points[i * 2 + 1]]) })
      assert.ok(route.length > 10 && route.flat().every(Number.isFinite), `a route of ${route.length} points to drive`)
      const { track } = await drive(route.slice(0, -1), (v) => Math.hypot(v.at[0] - door.x, v.at[2] - door.z) < 45 || v.stage !== 'deliver', 420_000)
      s = await read()
      assert.equal(s.stage, 'deliver', `the car got there: ${s.lines.at(-1)}`)
      say(`driven to Mack's street by keys in ${track.at(-1).t.toFixed(0)} s, health ${s.health.toFixed(2)}`)
      await shot('street-to-mack')
    } else {
      await page.evaluate(async () => {
        const e = globalThis.engine, car = e.alive.riding, x = 512845, z = 698450
        const q = (heading) => { const yaw = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] - heading; return [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] }
        // (Once to bring its tiles in, again once the ground is there.)
        for (let i = 0; i < 80 && !(e.feet(x, z) > 0 && e.garages.bays.some((b) => b.site.name === 'Avenue Body Shop')); i++) { e.alive.place(car, [x, (e.feet(x, z) > 0 ? e.feet(x, z) : 330) + 12, z], q(-Math.PI / 2)); await new Promise((r) => setTimeout(r, 250)) }
        e.alive.place(car, [x, e.feet(x, z) + 8, z], q(-Math.PI / 2))
      })
      await page.waitForTimeout(2500)
    }
    s = await read()
    assert.equal(s.stage, 'deliver', JSON.stringify(s))
    if (seen && s.stars < 2) {
      // (Set down two kilometres on, the car has lost them, or is about to: they are put back on it, as a chase that lasted would have them.)
      await page.evaluate(() => { globalThis.engine.police.setWanted(2) })
      await until(() => globalThis.engine.police.stars >= 2, 'police are after the car', 5000)
      say('police are after the car again at Mack’s street')
    }
    if (seen) {
      // The way out of a chase that Mack sells: his bay takes the car, sprays it, and the police have nobody to look for.
      await drive([[51284.5, 69792], [51285.5, 69783], [51288.5, 69777], [51292, 69774.8], [51299, 69774.4]], (v) => v.phase !== 'idle', 60_000, 24, 9)
      await until(() => globalThis.engine.garages.phase === 'paint', 'the garage mends it', 20_000)
      await shot('respray')
      await page.locator('#garage-card [data-paint-grid]:not([hidden]) .paint-swatch').nth(3).click()
      await page.locator('#garage-card .spray').click()
      await page.waitForTimeout(1200)
      await until(() => globalThis.engine.garages.phase === 'paint', 'the garage sprays it', 20_000)
      assert.equal((await read()).stage, 'deliver', 'the job follows the car the garage made again')
      await page.locator('#garage-card .out').click()
    } else {
      await drive([[51284.5, 69792], [51285.5, 69783], [51288.5, 69777], [51292, 69774.8], [51299, 69774.4]], (v) => v.stage === 'idle' || v.hold, 60_000, 24, 9)
    }
    await until(() => globalThis.engine.heist.job.stage === 'idle', 'the car is handed over', 30_000)
    await shot('paid')
    await until(() => !globalThis.engine.alive.riding, 'the player gets out', 8000)
    await page.waitForTimeout(1500)
    await shot('after')
    s = await read()
    const pay = Number(/\$([\d,]+)/.exec(s.lines.at(-1))[1].replace(',', ''))
    assert.ok(seen ? pay <= PAY.whole - PAY.respray : pay > PAY.whole - PAY.dents && pay <= PAY.whole, `$${pay}`)
    assert.equal(s.money, 75 + pay, 'the money is in the wallet')
    assert.ok(!s.hold && !s.on && !s.goal && !s.route && s.saved !== GOLD.paint.colour, JSON.stringify(s))
    say(`paid $${pay}: "${s.lines.at(-1)}"`)

    // A reload keeps the money and nothing else.
    await arrive()
    await until(() => Object.values(globalThis.engine.heist.shown).every(Boolean), 'the showroom is full again', 60_000)
    s = await read()
    assert.equal(s.money, 75 + pay)
    const kept = await page.evaluate(() => globalThis.engine.save.get('car')?.car?.respray?.colour ?? null)
    assert.notEqual(kept, GOLD.paint.colour, 'the stolen car does not come home')
    await until(() => globalThis.engine.heist.job.stage === 'offered', 'and the boss calls again', 20_000)
    assert.equal((await read()).lines[0], SAYS.offer[0])
    say('after a reload the money is there, the stolen car is not, and the showroom has its gold car back')
  }
  assert.deepEqual(errors, [])
  console.log(leave ? '\nthe Marconi heist can be left and tried again' : '\nthe Marconi heist plays from the call to the pay')
} catch (e) {
  await shot('failed').catch(() => {})
  console.error(`  FAIL ${e.message}`)
  process.exitCode = 1
}

// The real phone, city, car, solver, delivery and save. No synthetic scores
// or order events. Only this check supplies steering.
// `--foot` instead takes the run on foot and gets out of the car: a minute, with its controls.
import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has, here, IGPU, launchChrome, shotBuffer, turn } from '../../../engine/test/kit.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.ts'
import { plain } from '../../../engine/player/serve.ts'
import { START, FINISH, acrossSquare } from '../places/sf/north-beach-course.ts'

const dist = resolve(here, arg('dist', 'dist-sf'))
const out = resolve(arg('out', join(here, '..', '.check', 'north-beach')))
mkdirSync(out, { recursive: true })
const back = await turn()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { back(); process.exit(1) })
const site = await plain(dist, '127.0.0.1', 0)
const browser = await launchChrome()
const page = await browser.newPage({ viewport: has('phone') ? { width: 390, height: 844 } : { width: 1280, height: 720 }, hasTouch: has('phone') })
if (has('shots') && !IGPU) await mirrorPage(page.context())
const errors = []
page.on('pageerror', e => { errors.push(e.message); console.error(e.message.slice(0, 220)) })
page.on('console', m => { if (!m.text().startsWith("Failed to load resource") && /pick(up|ing)|failed|error|Trial/i.test(m.text())) console.log('browser', m.text().slice(0, 150)) })
const shot = async name => {
  if (!has('shots')) return
  const png = await shotBuffer(page, { requireCanvas: name !== 'failed' })
  writeFileSync(join(out, name + '.png'), png)
}
const read = () => page.evaluate(() => {
  const e = globalThis.engine, d = e?.delivery, n = d?.northBeach, car = e?.alive?.riding
  return { at: car && e.alive.where(car)?.at.map(v => +(v/10).toFixed(1)), speed: Math.round(e?.alive?.telemetry?.kmh ?? 0),
    hero: car?.modelId, active: n?.active, clock: +n?.records.seconds.toFixed(2), order: n?.orderId, running: n?.records.running,
    stars: e.police?.stars, opened: n?.history.opened, cash: d?.profile.cash, cargo: d?.cargo.items.map(i => [i.kind, Math.round(i.integrity), i.sealed]),
    text: document.querySelector('[data-panel="north-beach"]')?.innerText,
    recs: n?.records.records.slice(0,3), ghost: n?.records.bestSeconds, history: n?.history, result: n?.result }
})
const wait = (check, timeout = 100_000) => page.waitForFunction(check, null, { timeout })
const hit = async css => has('phone') ? page.locator(css).tap() : page.locator(css).click()
const app = () => page.evaluate(() => engine.phone.openPhone('doorsmash'))
const streets = has('streets')
// Who is standing, where, and what the eye is over (metres), with the prompts on the screen.
const person = () => page.evaluate(() => {
  const e = globalThis.engine, f = e.me.feet, c = e.alive.things.find(t => t.id === globalThis.leftCar) , car = c && e.alive.where(c)?.at
  const over = (x, y, z) => +(y - e.ground(x, z)).toFixed(2)
  const { x, y, z } = e.pose
  return { on: e.me.on, riding: !!e.alive.riding, feet: f && f.at.map(v => +(v / 10).toFixed(2)), feetUp: f && over(f.at[0] / 10, f.at[1] / 10, f.at[2] / 10),
    eye: [x, y, z].map(v => +v.toFixed(2)), eyeUp: over(x, y, z), fromCar: f && car ? +Math.hypot(f.at[0] - car[0], f.at[2] - car[2]).toFixed(0) / 10 : null,
    order: !!e.delivery.northBeach.active, walkCue: [...document.querySelectorAll('.words')].some(w => w.textContent === 'Walk' && w.checkVisibility({ opacityProperty: true, visibilityProperty: true })) }
})
const apart = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
const begin = async () => {
  await app()
  await hit('.nb-start')
  await wait(() => !engine.delivery.northBeach.pending && engine.delivery.northBeach.records.running, 45_000)
  await page.evaluate(() => { globalThis.leftCar = engine.alive.riding.id })
  await page.waitForTimeout(600)
}
const getOut = async () => {
  await page.keyboard.press('KeyF', { delay: 200 })
  await wait(() => !engine.alive.riding, 10_000)
}
const footing = (s, what) => {
  assert.ok(s.on && !s.riding && s.feet, what + ': on their feet')
  assert.ok(Math.abs(s.feetUp) < 0.6, what + ': standing on the street')
  assert.ok(s.eyeUp > 0.5, what + ': the eye is over the street')
  assert.ok(!s.walkCue, what + ': no offer to walk')
}
/** #2061: a run taken on foot ended with nobody there to get out, and the keys flew the view under the street. */
async function onFoot() {
  const standing = () => wait(() => engine.me.on && engine.me.feet, 20_000).catch(async e => { console.log('Not standing', await person(), await page.evaluate(() => [engine.me.id, engine.pose, engine.settling, engine.world?.stats, document.visibilityState])); throw e })
  // The realm opens on its menu, which holds the world still.
  const resume = page.getByRole('button', { name: 'Resume', exact: true })
  await resume.click({ timeout: 10_000 }).catch(() => {})
  // Columbus & Union, a few streets from the pickup.
  await page.evaluate(([x, z]) => { engine.me.walk(false); Object.assign(engine.pose, { x, z, y: 60, yaw: 0, pitch: -0.1 }) }, line.at(-3))
  await wait(() => engine.ground(engine.pose.x, engine.pose.z) > 0 && !engine.settling, 40_000)
  await page.evaluate(() => { const p = engine.pose; p.y = engine.ground(p.x, p.z) + 2; engine.me.walk(true) })
  await standing()
  await page.waitForTimeout(1500)
  const home = await person()
  // Given up with the player already in the car: nothing can come between in play but a refusal, so it is asked for here.
  const aborted = await page.evaluate(async () => {
    const { alive, me, delivery: { northBeach: n } } = engine, { mount } = alive, { walk } = me
    let seated = false, stood = 0
    me.walk = (on, ...rest) => { if (on) stood++; return walk(on, ...rest) }
    alive.mount = (thing, opts) => { mount(thing, opts); if (thing && !seated) { seated = true; queueMicrotask(() => n.stop()) } }
    try { return { started: await n.start(), seated, stood, riding: !!alive.riding, held: engine.remembering.held.includes('pickup') } } finally { alive.mount = mount; me.walk = walk }
  })
  console.log('Aborted', aborted)
  assert.deepEqual(aborted, { started: false, seated: true, stood: 1, riding: false, held: false })
  await standing()
  await page.waitForTimeout(1500)
  const back = await person()
  console.log('Back', home, back)
  footing(back, 'after an aborted pickup')
  assert.ok(apart(back.feet, home.feet) < 2, 'an aborted pickup leaves them where they were')

  await begin()
  await page.keyboard.down('KeyW')
  await page.waitForTimeout(1500)
  await page.keyboard.up('KeyW')
  const cash = (await read()).cash
  await getOut()
  const at0 = await person()
  console.log('F', at0)
  await shot('foot-out')
  // (Out of a rolling car they may go down first.)
  await page.waitForTimeout(3500)
  const out = await person()
  console.log('F, settled', out)
  await shot('foot-beside')
  await page.keyboard.down('ShiftLeft')
  await page.keyboard.down('KeyW')
  await page.waitForTimeout(1000)
  const one = await person()
  console.log('Shift+W 1 s', one)
  await page.waitForTimeout(2000)
  const three = await person()
  console.log('Shift+W 3 s', three)
  await shot('foot-run')
  await page.keyboard.up('KeyW')
  await page.keyboard.up('ShiftLeft')
  footing(out, 'out of the courier car')
  assert.ok(out.fromCar < 4, 'beside the car')
  assert.ok(!out.order && !(await read()).cargo.length, 'getting out calls the order off')
  assert.equal((await read()).cash, cash)
  footing(three, 'after the run')
  assert.ok(apart(three.feet, out.feet) > 3, 'the next keys walk them')

  // An ordinary parked car, and a run taken at its wheel.
  await page.evaluate(() => { const a = engine.alive; a.mount(a.things.find(t => t.id === globalThis.leftCar)) })
  await page.waitForTimeout(600)
  await getOut()
  await standing()
  await page.waitForTimeout(1200)
  footing(await person(), 'out of a parked car')
  await page.evaluate(() => { const a = engine.alive; a.mount(a.things.find(t => t.id === globalThis.leftCar)) })
  await begin()
  await getOut()
  await standing()
  await page.waitForTimeout(1200)
  footing(await person(), 'out of their own car on a run')

  // The free camera keeps what it has: nobody was there to set down.
  await page.evaluate(() => engine.me.walk(false))
  await begin()
  await getOut()
  await page.waitForTimeout(1200)
  const free = await person()
  console.log('Free camera', free)
  assert.ok(!free.on && !free.riding, 'from the free camera the exit sets nobody down')
}
const line = streets ? [[START.x, START.z], [52044,66154], [51961,66168], [51941,66171], [51935,66172], [51929,66172], [51922,66170.5], [51916,66166], [51906,66157], [51887,66141], [51853,66112], [51831,66093], [51813,66077], [51770,66039], [51759,66030], [51739,66013]] :
  [[START.x, START.z], [52045, 66154], [52030,66156], [52022,66156.6], [52017,66156.2], [52012,66155.5],
  ...[16,24,30,35,43,54,65,75,89,98].map(s => { const {x,z}=acrossSquare(s);return [x,z] }),
  ...[[110,1.2],[125,2.3],[134,2.55],[139,2.05],[145,2],[152,2.7],[157,3.1],[163,4.3],[170,4.8],[177,3]].map(([s,r]) => { const {x,z}=acrossSquare(s,r);return [x,z] }),
  [51844,66085], [51830,66087], [51813,66076], [51770,66039], [51759,66030], [51739,66013]]
// Apply speed changes and braking on the driving clock. A GPU readback can
// take several seconds on a busy machine, long enough to miss the curb.
const driveToJune = speed => page.evaluate(({ pts, speed, finish, traffic }) => {
  const e = globalThis.engine, car = e.alive.riding, course = Float32Array.from(pts)
  const trip = e.delivery.northBeach
  if (!e.alive.pilot(car, course, 0, speed)) return false
  let braking = false, slowed = false, next = 0
  function steer() {
    if (!trip.active || e.alive.riding !== car) return
    const pos = e.alive.where(car)?.at
    if (pos) {
      const x = pos[0] / 10, z = pos[2] / 10
      const distance = Math.hypot(x - finish.x, z - finish.z)
      if (!traffic && next <= trip.records.seconds) {
        // Scheduled buses have a separate timetable from car density.
        e.street.holdLine(course)
        next = trip.records.seconds + 0.6
      }
      if (!slowed && x < 51849) {
        slowed = true
        e.alive.pilot(car, course, 0, Math.min(speed, 120))
      }
      if (!braking && distance < 24) {
        e.alive.unpilot(car)
        braking = true
      }
      if (braking) {
        const close = distance < 8.75, kmh = e.alive.telemetry?.kmh ?? 0
        e.alive.drive(car, close ? kmh > 3 ? -0.8 : 0 : kmh > 20 ? -0.5 : 0.3, 0, close ? 1 : 0)
      }
    }
    requestAnimationFrame(steer)
  }
  requestAnimationFrame(steer)
  return true
}, { pts: line.flat().map(v => v * 10), speed, finish: FINISH, traffic: has('traffic') })

try {
  // The cancel case also exercises placement without mover lookahead.
  await page.goto(site.url + '/sf/index.html?intro=0&first=0&sound=0&scale=0.58&weather=clear' + (has('cancel') ? '&ahead=0' : ''))
  await wait(() => globalThis.engine?.delivery?.northBeach && !document.querySelector('#loading'))
  // A repeatable line for the steering test. A live traffic run can
  // have a car stop across the programmed turn with no driver to evade it.
  if (!has('traffic')) await page.evaluate(pts => {
    engine.street.raceTraffic({ line: pts, density: 0 })
    engine.street.holdLine(pts)
  }, line.flat().map(v => v * 10))
  if (has('foot')) {
    await onFoot()
    assert.deepEqual(errors, [])
    console.log('sf-north-beach on foot: passed')
  } else {
  await app()
  await page.locator('.nb-start').waitFor()
  await page.waitForTimeout(320)
  await shot('offer')
  const before = await read()
  const kept = await page.evaluate(async () => {
    const summary = document.querySelector('.ds-beach summary')
    summary.parentElement.open = true
    summary.focus()
    // Wait for the phone's own update. Its tick need not coincide with
    // the very next render frame, especially during the initial city load.
    const reflects = async disabled => {
      const end = performance.now() + 3000
      while (document.querySelector('.nb-start')?.disabled !== disabled && performance.now() < end) {
        await new Promise(requestAnimationFrame)
      }
      return document.querySelector('.nb-start')?.disabled === disabled && summary.parentElement?.open && document.activeElement === summary
    }
    engine.police.setWanted(1)
    const disabled = await reflects(true)
    engine.police.clear()
    const ok = disabled && await reflects(false)
    if (summary.parentElement) summary.parentElement.open = false
    return !!ok
  })
  assert.ok(kept, 'changing wanted status preserves the open street records and their focus')
  await hit('.nb-start')
  await wait(() => !engine.delivery.northBeach.pending, 45_000)
  console.log('Pickup', await read())
  assert.equal((await read()).running, true)
  await page.waitForTimeout(1700)
  await shot('pickup')
  const picked = await read()
  assert.ok(picked.at[1] > 30 && picked.at[1] < 39, 'start on the Union Street slope, above the water fallback')
  assert.equal(picked.cargo.length, 2)
  assert.equal(picked.cash, before.cash)
  assert.equal(await page.evaluate(() => engine.delivery.deliverOrder(engine.delivery.northBeach.orderId)), null)
  await hit('[data-panel="north-beach"] .nb-actions button:first-child')
  await page.locator('.ds-tab.on[data-tab="cargo"]').waitFor({ timeout: 5000 })
  await hit('.ds-tab[data-tab="orders"]')
  const visibleControl = async selector => {
    if (!has('phone')) return
    await page.locator(selector).waitFor()
    await page.waitForTimeout(450)
    const fullyVisible = await page.locator(selector).evaluate(el => {
      const b = el.getBoundingClientRect(), list = el.closest('.ds-scroll').getBoundingClientRect()
      return b.height >= 43 && b.top >= list.top && b.bottom <= list.bottom &&
        [b.top + 3, b.bottom - 3].every(y => el.contains(document.elementFromPoint(b.left + b.width / 2, y)))
    })
    assert.ok(fullyVisible, selector + ' must fit above the dock tabs')
  }
  const left = page.locator('.ds-left').first()
  const seconds = parseInt(await left.innerText())
  await page.waitForFunction(before => parseInt(document.querySelector('.ds-left')?.textContent) < before, seconds, { timeout: 9000 })
  await visibleControl('.nb-seal')
  await hit('.nb-seal')
  await visibleControl('.nb-resume')
  await shot('sealed')
  await hit('.nb-resume')
  if (has('cancel')) {
    // A witnessed street incident still counts on the shortcut.
    const witnessed = await page.evaluate(({x,z}) => {
      const e = engine, car = e.alive.riding, w = e.alive.where(car)
      e.alive.place(car, [x * 10, 254, z * 10], w.rot)
      return e.police.reportCrime('reckless_crash', e.alive.where(car).at, { policeWitness: true })
    }, acrossSquare(65))
    assert.ok(witnessed, 'the course must not silence unrelated incidents')
    await page.evaluate(() => engine.delivery.cancelOrder(engine.delivery.northBeach.orderId))
    const stopped = await read()
    assert.ok(!stopped.active && !stopped.running && !stopped.ghost && !stopped.cargo.length)
    assert.equal(stopped.cash, before.cash)
  } else {
    if (has('trace')) await page.evaluate(() => {
      const e = globalThis.engine
      const car = e.alive.riding
      let prev = 0
      const timer = setInterval(() => {
        const at = e.alive.where(car)?.at
        if (!at || !e.delivery.northBeach.active) { clearInterval(timer); return }
        if (at[0] > 519775 || at[0] < 518500) return
        const hits = e.alive.struck.filter(s => car.id === s.a || car.id === s.b)
        console.log('Trial', Math.round(at[0]/10), car.state?.feet,
          document.querySelector('[data-panel="stunts"]')?.dataset.state,
          e.police?.stars,JSON.stringify(hits.slice(prev).map(h=>[h.kindB&15, Math.round(h.speed), h.b, Math.round(h.at[1]-at[1])])))
        prev=hits.length
      },180)
    })
    assert.ok(await driveToJune(Number(arg('speed', streets ? '117' : '152'))))
    // Bound the drive on the same clock as its steering. At reduced frame
    // rates 82 wall seconds can be only half a trip. Still bound a hung tab.
    const end = Date.now() + 210_000
    let s, last = 0, stuck = 0
    const taken = new Set()
    const capture = async name => { if (!taken.has(name)) { taken.add(name); await shot(name) } }
    do {
      await page.waitForTimeout(320)
      s = await read()
      if (!s.at || !s.running) break
      const [x, ,z] = s.at
      if (Date.now() >= last) { last = Date.now() + 1700; console.log('Drive', s.clock,s.at,s.speed,s.opened,s.cargo.map(i=>i[1])) }
      if (x < 52033) await capture('turn')
      if (x < 52004) await capture('fence')
      if (x < 51967) await capture('ramp')
      if (x < 51945) await capture('jump')
      if (x < 51904) await capture('land')
      if (x < 51849) await capture('exit')
      if (x < 51812) await capture('columbus')
      if (Math.hypot(x - FINISH.x, z - FINISH.z) < 24) break
      stuck = s.speed < 4 ? stuck + 1 : 0
      if (stuck > 15) throw new Error('Car stopped before Columbus')
    } while (s.clock < 82 && Date.now() < end)
    console.log('Last block', s)
    await wait(() => engine.delivery.northBeach.result, 12_000)
    await shot('finish')
    const plates = await page.evaluate(() => {
      const view = { eye: engine.alive.rider.at }
      return engine.delivery.folk(view, 0).filter(p => p.name === 'June').map(p => [p.name, p.says ?? ''])
    })
    assert.deepEqual(plates, [['June', '']], 'one single-line name above June, with her reaction on the receipt')
    const done = await read()
    console.log('Receipt',done)
    assert.ok(done.result.paid >= 65)
    if (streets) {
      assert.equal(done.result.cut, false)
      assert.equal(done.history.opened, false)
      assert.equal(done.history.clean, 1)
      assert.match(done.result.reward, /Sea Glass/)
    } else {
      assert.ok(done.result.cut && done.history.opened && done.history.gap > 0)
      assert.ok(done.history.jump && done.history.bronze, 'the landing has to bank before the handoff')
      assert.ok(done.recs.some(r => r.street === 'Washington Square' && r.biggestJump >= 6))
    }
    assert.ok(done.ghost > 0 && !done.running)
    assert.equal(done.cargo.length, 0)
    assert.equal(+done.cash.toFixed(2), +(picked.cash + done.result.paid).toFixed(2))
    if (!has('traffic')) await page.evaluate(() => engine.street.holdLine(null))
    await hit('[data-panel="north-beach"] .nb-actions button:nth-child(2)')
    await page.locator('.ds-tab.on[data-tab="upgrades"]').waitFor({ timeout: 5000 })
    await page.evaluate(() => engine.phone.closePhone())
    await app()
    await page.locator('.ds-tab.on[data-tab="upgrades"]').waitFor({ timeout: 5000 })
    await hit('.ds-tab[data-tab="orders"]')
    await page.waitForTimeout(400)
    await shot('receipt')
    await hit('.nb-shocks')
    assert.equal(await page.evaluate(() => { const d=engine.delivery; return d.upgradesFor(d.activeVehicleId).fragileShock }), 1)
    // Cancel after placement, while the mover has yet to settle. An old
    // request must not adopt the car or move it again after cancellation.
    const rolledBack = await page.evaluate(async () => {
      const n = engine.delivery.northBeach, a = engine.alive, car = a.riding
      // A witnessed crash on the test line legitimately locks rematches.
      // Check that first, then isolate rollback from the pursuit.
      if (engine.police.stars) {
        if (await n.start()) throw new Error('Rematch started with wanted stars')
        engine.police.clear()
      }
      const before = [...a.where(car).at]
      const request = n.start()
      while (n.pending && !engine.remembering.held.includes('pickup')) await new Promise(requestAnimationFrame)
      const placed = engine.remembering.held.includes('pickup')
      const stayed = a.riding === car && Math.hypot(...a.where(car).at.map((v, i) => v - before[i])) < 20
      n.stop()
      const after = a.where(car)?.at
      const restored = a.riding === car && after && Math.hypot(...after.map((v, i) => v - before[i])) < 20
      return { placed, stayed, restored, started: await request, active: n.active, held: engine.remembering.held.includes('pickup') }
    })
    assert.deepEqual(rolledBack, { placed: true, stayed: true, restored: true, started: false, active: false, held: false },
      'cancelled pickup restores the car at June’s curb')
    await app()
    await hit('.nb-start')
    await wait(() => engine.delivery.northBeach.records.running, 30_000)
    await page.waitForTimeout(2000)
    await shot('rematch')
    assert.equal((await read()).ghost, done.ghost)
    await page.evaluate(() => engine.alive.mount(null))
    await wait(() => !engine.delivery.northBeach.active, 5000)
    const left = await read()
    assert.ok(!left.running && !left.cargo.length && left.ghost === done.ghost)
    // Wear a real prize on a different model and see what the car and the
    // save actually received. Opening the shelf alone proves neither.
    await page.evaluate(() => engine.phone.openPhone('garage'))
    await page.locator('.garage').getByLabel('Model', { exact: true }).selectOption('furia')
    const glass = page.getByRole('radio', { name: 'Sea Glass pearl' })
    const wheels = page.locator('.garage-rims input')
    assert.equal(await glass.isVisible(), done.history.clean > 0)
    assert.equal(await wheels.isVisible(), done.history.bronze)
    if (streets) {
      await glass.check()
      await page.locator('.garage-portrait').evaluate(image => image.decode())
      assert.match(await page.locator('.garage-portrait').getAttribute('alt'), /Sea Glass pearl/)
    } else await wheels.check()
    await hit('.garage-shelf summary')
    await shot('collection')
    await page.locator('.garage').getByRole('button', { name: 'Request vehicle', exact: true }).click()
    await wait(() => document.querySelector('.garage output')?.value.includes('parked'), 25_000)
    const actual = await page.evaluate(() => {
      const e = globalThis.engine
      e.phone.closePhone()
      const car = e.alive.things.find(t => t.alive && t.modelId === 'furia')
      if (!car) return null
      e.alive.mount(car)
      return car.motor.wheels?.rim
    })
    if (!streets) assert.deepEqual(actual, [0.84, 0.56, 0.28])
    await wait(() => engine.save.get('car')?.car?.model === 'furia', 10_000)
    const prize = await page.evaluate(() => engine.save.get('car').car)
    if (streets) {
      assert.deepEqual(prize.respray, { colour: '#29c6af', finish: 1 })
      await wait(() => {
        const car = engine.alive.riding
        return Boolean(car?.husk) || engine.alive.heroStatus(car).status === 'ready'
      }, 12_000)
      const pearl = await page.evaluate(() => {
        const car = engine.alive.riding
        if (car?.husk) return car.husk.paint?.finish?.pearl === true && Array.isArray(car.husk.paint?.color)
        return engine.alive.pieces(car).worn[0]?.hero?.paintMaterialId === 1
      })
      assert.equal(pearl, true, 'Sea Glass pearl finish is applied to the summoned vehicle')
    } else assert.equal(prize.rims, 'bronze')
    await page.waitForTimeout(1200)
    await shot('prize')
    await page.reload()
    await wait(() => globalThis.engine?.delivery?.northBeach && !document.querySelector('#loading'))
    const after = await read()
    assert.deepEqual(await page.evaluate(() => engine.save.get('car')?.car), prize)
    assert.equal(after.ghost,done.ghost)
    assert.deepEqual(after.history,done.history)
    assert.equal(after.cash, +(done.cash-140).toFixed(2))
  }
  assert.deepEqual(errors, [])
  console.log('sf-north-beach: passed')
  }
} catch (e) {
  await shot('failed').catch(()=>{})
  console.log('Failed',await read().catch(()=>null))
  throw e
} finally {
  await browser.close()
  site.stop()
  back()
}

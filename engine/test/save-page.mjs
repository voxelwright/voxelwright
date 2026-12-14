// The game's save in the real page (#709, page/save.ts and page/remember.ts): a player walks a little, summons the
// garage's car, drives it, gets out and reloads; the next page load finds the `place` and `car` records as they were
// left, in the one save under `voxelwright.save`, flushed as the page went away (pagehide), and the store opens it
// cleanly. Then Reset saved place & car forgets both, and a reload finds them gone. The Node check (test/save.mjs)
// covers the store's failure paths; this covers the wiring in main.ts.
//
//   node test/save-page.mjs
import { start, still } from './kit.mjs'
import { SAVE_VERSION } from '../page/save.ts'

const { browser, url, check, failures, finish } = await start()
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  // What the save holds as each page load begins, before any of the page's modules run (they write once they tick).
  await context.addInitScript(() => { globalThis.savedAtLoad = localStorage.getItem('voxelwright.save') })
  const page = await context.newPage()
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  page error: ${m.text().slice(0, 400)}`) })
  page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
  const open = async () => { await page.waitForFunction(() => globalThis.engine?.remembering && globalThis.engine?.save, null, { timeout: 90_000 }) }
  await page.goto(`${url}/city?fly=0&fire=0&people=0`)
  await open()
  await still(page)
  check(await page.evaluate(() => globalThis.savedAtLoad === null), 'a first visit starts with no save')

  // ── On foot: walk forward a little.
  await page.evaluate(() => globalThis.engine.me.walk(true))
  await page.waitForFunction(() => !!globalThis.engine.me.feet, null, { timeout: 10_000 })
  await page.keyboard.down('KeyW'); await page.waitForTimeout(1500); await page.keyboard.up('KeyW')
  await page.waitForTimeout(1300)
  const afoot = await page.evaluate(() => ({ place: globalThis.engine.save.get('place'), feet: globalThis.engine.me.feet, held: globalThis.engine.remembering.held, visit: globalThis.engine.save.get('visit') }))
  const near = (a, b, d) => !!a && !!b && Math.hypot(a.x - b.at[0], a.y - b.at[1], a.z - b.at[2]) <= d
  check(afoot.held.length === 0, `nothing holds what is remembered on the city page (${JSON.stringify(afoot.held)})`)
  check(near(afoot.place, afoot.feet, 10.5), `the place on foot is written as the player walks (${JSON.stringify(afoot.place)})`)
  check(afoot.visit?.count === 1, `the visit is counted (${JSON.stringify(afoot.visit)})`)

  // ── The garage's car: summoned, driven, got out of.
  const summoned = await page.evaluate(async () => { const e = globalThis.engine, car = await e.summonCar(); if (!car) return false; e.alive.mount(car); return true })
  check(summoned, 'the garage car is summoned and mounted')
  await page.waitForFunction(() => !!globalThis.engine.alive.riding, null, { timeout: 10_000 })
  await page.keyboard.down('KeyW'); await page.waitForTimeout(2000); await page.keyboard.up('KeyW')
  await page.keyboard.down('Space'); await page.waitForTimeout(1500); await page.keyboard.up('Space')
  const driving = await page.evaluate(() => globalThis.engine.save.get('car'))
  check(driving?.car?.from === 'summon' && typeof driving.car.model === 'string', `the car is written while it is driven (${JSON.stringify(driving?.car)})`)
  await page.evaluate(() => { const e = globalThis.engine; globalThis.leftCar = e.alive.riding; e.alive.mount(null) })
  await page.waitForFunction(() => !globalThis.engine.alive.riding, null, { timeout: 10_000 })
  // (It rolls to a stop, and is followed until it does.)
  await page.waitForTimeout(4000)
  const left = await page.evaluate(() => {
    const e = globalThis.engine, w = e.alive.where(globalThis.leftCar)
    return { car: e.save.get('car'), place: e.save.get('place'), at: w ? w.at : null, feet: e.me.feet }
  })
  check(!!left.at && near(left.car?.pose, { at: left.at }, 5.5), `the car record says where it was left (${JSON.stringify(left.car?.pose)} against ${JSON.stringify(left.at)})`)

  // ── Gone and back: the records are found as they were left.
  await page.reload()
  await open()
  const back = await page.evaluate(() => {
    const kept = JSON.parse(globalThis.savedAtLoad ?? 'null')
    return { v: kept?.v, place: kept?.records?.place?.value ?? null, car: kept?.records?.car?.value ?? null, state: globalThis.engine.save.state, problem: globalThis.engine.save.problem, carNow: globalThis.engine.save.get('car'), visit: globalThis.engine.save.get('visit') }
  })
  check(back.v === SAVE_VERSION && back.state === 'kept' && back.problem === null, `the save is kept and opens cleanly (v${back.v}, ${back.state}, ${back.problem})`)
  check(JSON.stringify(back.place) === JSON.stringify(left.place), `the place is found as it was left (${JSON.stringify(back.place)})`)
  check(JSON.stringify(back.car) === JSON.stringify(left.car) && JSON.stringify(back.carNow) === JSON.stringify(left.car), `the car is found as it was left (${JSON.stringify(back.car)})`)
  check(back.visit?.count === 1, `a reload within half an hour is the same visit (${back.visit?.count})`)

  // ── Reset saved place & car (what the settings' row calls; the city page has no settings panel): forgotten now and after a reload.
  await page.evaluate(() => globalThis.engine.savedGame.forget())
  await page.keyboard.down('KeyW'); await page.waitForTimeout(1500); await page.keyboard.up('KeyW')
  await page.waitForTimeout(1200)
  check(await page.evaluate(() => globalThis.engine.save.get('place') === null), 'after a reset nothing more is written on this page')
  await page.reload()
  await open()
  const reset = await page.evaluate(() => { const kept = JSON.parse(globalThis.savedAtLoad ?? 'null'); return { place: kept?.records?.place, car: kept?.records?.car } })
  check(reset.place?.gone === true && reset.car?.gone === true, `the reset reaches the next visit (${JSON.stringify(reset)})`)
  await context.close()
} catch (e) {
  failures.push(String(e?.stack ?? e))
}
await finish('save-page')

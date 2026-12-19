// The full intro on the real streets. Run on a fast SF build with --dist <directory>.
// The test supplies steering. The retry case also cancels a pending garage route.
import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has, here, launchChrome, turn } from '../../../engine/test/kit.mjs'
import { assertStablePaint, assertStarterPaint } from '../../../engine/test/lib/car-inspection.mjs'
import { assertHoodJoints } from '../../../engine/test/lib/hood-joint.mjs'
import { decodeHuskPack } from '../../../engine/sf/husk-read.mjs'
import { parseQualityTier } from '../../../engine/page/perf-mode.ts'
import { plain } from '../../../engine/player/serve.mjs'
import { OPENING_M, TORO, downtownRoute } from '../places/sf/intro/act-zero.ts'
import { FACES, isStarter } from '../../../engine/page/driver.ts'
import { finishIntro, REPLAY_PURCHASE } from './lib/mack.mjs'
import { drive, BAY_ROUTE } from '../../../engine/test/lib/drive.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), out = resolve(arg('out', join(here, '..', '.check', 'act-zero')))
const route = downtownRoute()
mkdirSync(out, { recursive: true })
const back = await turn()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { back(); process.exit(1) })
const site = await plain(dist, '127.0.0.1', 0)
const browser = await launchChrome()
const page = await browser.newPage({ viewport: has('phone') ? has('landscape') ? { width: 844, height: 390 } : { width: 390, height: 844 } : { width: 1280, height: 720 }, hasTouch: has('phone') })
const errors = []
page.on('response', response => {
  // Fleet JSON and portraits have to resolve from both page/ and the bundled assets/ chunks.
  const path = new URL(response.url()).pathname
  if (/\/valet\/[^/]+\.(json|webp)$/.test(path) && response.status() >= 400) {
    errors.push(`Valet asset ${path} returned ${response.status()}`)
    console.error(errors.at(-1))
  }
})
page.on('console', m => {
  if (m.type() === 'error' && /frame error|device lost|unhandled|validation error/i.test(m.text())) {
    errors.push(m.text().slice(0, 240))
    console.error(errors.at(-1))
  }
})
page.on('pageerror', e => { errors.push(e.message); console.error(e.message.slice(0, 220)) })
const shot = async name => {
  const ultraHoshi = name === 'hoshi_wrt' && !has('phone') && arg('quality', '') === 'ultra'
  const inspect = (name === 'hoshi_wrt' || (name === 'valor_duelist' && !has('phone'))) &&
    !has('landscape') && (!has('quality') || ultraHoshi) && !has('service') && !has('replay')
  if (!inspect && !has('shots')) return
  const png = await page.screenshot(has('shots') ? { path: join(out, name + '.png') } : {})
  if (inspect) {
    assertStarterPaint(png, name)
    if (name === 'hoshi_wrt') {
      const file = has('phone') ? 'hoshi_wrt.phone.bin' : 'hoshi_wrt.bin'
      assertHoodJoints(decodeHuskPack(readFileSync(join(dist, 'sf/husk', file))))
    }
    if (has('phone') || name !== 'hoshi_wrt') return
    let previous = png
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const next = await page.screenshot()
      assertStablePaint(previous, next)
      previous = next
    }
  }
}
const read = () => page.evaluate(() => {
  const e = globalThis.engine, hero = e.alive.riding && e.alive.pieces(e.alive.riding).worn[0]?.hero
  const huskPaint = e.alive.riding?.husk?.paint
  return { failed: document.querySelector('#vw-fail-detail')?.textContent, state: e.intro?.state, scene: e.intro?.scene, m: Math.round(e.intro?.metres), model: e.alive.riding?.modelId,
    hour: e.hour, fov:e.fov, lens:e.alive.telemetry?.fovAdd, mesh: e.alive.riding && e.alive.heroStatus(e.alive.riding), bareMounts: hero ? hero.livery?.bareMounts : Boolean(e.alive.riding?.husk), finish: hero?.paintMaterialId ?? huskPaint?.finish, speed: Math.round(e.alive.telemetry?.kmh ?? 0),
    cops: e.intro?.police.length, stars: e.police?.stars, events: e.intro?.events.map(v => v.kind), saved: e.save.get('intro')?.state,
    at: e.alive.rider?.at.map(v => Math.round(v / 10)), goal: e.garages?.delivery,
    held: e.remembering?.held, text: document.querySelector('[data-panel="bay-run"]')?.innerText }
})
const wait = (check, timeout = 120_000) => page.waitForFunction(check, null, { timeout })
const resume = arg('resume', ''), model = arg('starter', 'hoshi_wrt')
const replay = has('replay') ? { name: 'Sol Ray', avatar: FACES[3], starter: 'hoshi_wrt' } : null

// Seed only a previously reached checkpoint. All choices, exits, app actions and reloads run in the game.
async function begin() {
  assert.ok(isStarter(model) && ['', 'reveal', 'id', 'starter'].includes(resume))
  if (has('cold')) {
    assert.equal(resume, 'reveal', 'use --cold with --resume reveal')
    // Hold the real car's readiness signal past the former 30 s loader fallback,
    // even on a machine with warm shader caches. Never mask a genuine failure.
    await page.addInitScript(model => {
      function install() {
        const alive = globalThis.engine?.alive
        if (!alive) return requestAnimationFrame(install)
        const status = alive.heroStatus.bind(alive)
        alive.heroStatus = car => {
          const result = status(car)
          if (car.modelId !== model || result.status === 'failed') return result
          globalThis.coldUntil ??= performance.now() + 35_000
          if (performance.now() < globalThis.coldUntil) return { status: 'loading' }
          alive.heroStatus = status
          return result
        }
      }
      install()
    }, TORO.model)
  }
  if (resume || replay) {
    const at = Date.now()
    const records = {}
    if (resume) {
      const bay = resume === 'starter' ? { stage: 'starter', identity: { name: 'Nova Tide', avatar: FACES[2] } } : { stage: resume }
      records.intro = { at, value: { state: 'unseen', bay } }
    }
    if (replay) {
      records.driver = { at, value: replay }
      records.owned = { at, value: { cars: [REPLAY_PURCHASE] } }
      records.money = { at, value: { balance: 145, earned: 95, spent: 25 } }
      records['pref:vw.north-beach.v1'] = { at, value: JSON.stringify({ deliveries: 2, clean: 1, jump: true, rep: 22 }) }
    }
    await page.addInitScript(records => {
      if (!localStorage.getItem('voxelwright.save')) localStorage.setItem('voxelwright.save', JSON.stringify({ v: 1, records }))
    }, records)
  }
  const url = new URL('/sf/index.html?newGame=1&sound=0&weather=clear', site.url)
  url.searchParams.set('scale', arg('scale', '0.88'))
  if (has('quality')) {
    const quality = parseQualityTier(arg('quality', ''))
    assert.ok(quality, 'choose a supported graphics quality')
    url.searchParams.set('quality', quality)
  }
  await page.goto(url.href)
  await wait(() => globalThis.engine?.bootGate?.failed || (globalThis.engine?.intro && !document.querySelector('#loading')),
    ['ultra', 'high'].includes(arg('quality', '')) ? 400_000 : 120_000)
  assert.equal(await page.evaluate(() => engine.bootGate?.failed), false, 'the opening must pass the startup checks')
  console.log('Opening ready after', await page.evaluate(() => Math.round(performance.now())), 'ms')
  if (resume) {
    const gate = await page.evaluate(() => engine.bootGate)
    assert.ok(gate.ready && gate.dismissed && !gate.failed, 'resuming must wait for the boot gate before revealing the scene')
    assert.equal((await read()).scene, resume)
    if (resume === 'reveal') {
      const status = await page.evaluate(() => {
        const car = engine.carSummon.car
        return car && engine.alive.heroStatus(car).status
      })
      assert.equal(status, 'ready', 'the loading screen must cover the unfinished Toro on a return to Bay 2')
      if (has('cold')) assert.ok(await page.evaluate(() => performance.now() >= globalThis.coldUntil))
    }
    return
  }
  await wait(() => engine.intro.state === 'failed' || (engine.intro.state === 'chase' && engine.alive.telemetry?.kmh > 0))
  const start = await read()
  console.log('Opening', start)
  assert.equal(start.state, 'chase')
  assert.equal(start.scene, 'bridge')
  assert.equal(start.model, TORO.model)
  assert.ok(start.bareMounts && (start.finish === 1 || (start.finish?.metallic > 0 && start.finish?.clearcoat > 0)))
  assert.equal(start.cops, 2)
  assert.ok(start.hour > 6 && start.hour < 6.6, 'start with the sun low over the East Bay')
  assert.ok(start.m < OPENING_M + 100, 'the car ran away while the game was loading')
  assert.ok(start.held.includes('intro'))
  assert.equal(start.saved, 'unseen')
  // Steer for the open lane before taking either picture. GPU readback can
  // otherwise take the entire 150 m approach to the first barrier.
  const line = Array.from(route.line)
  const steer = (offset, speed) => page.evaluate(({ line, offset, speed }) => engine.alive.pilot(engine.alive.riding, Float32Array.from(line), offset, speed), { line, offset, speed })
  if (has('drive') || has('no-traffic')) await page.evaluate(() => engine.street.raceTraffic({ line: null, density: 0 }))
  if (!has('short') && !has('retry') && (!has('phone') || has('drive'))) {
    await steer(48, 365)
    // Register the bridge weave on the page before taking screenshots so GPU readback never misses a gate.
    await page.evaluate(({ line }) => {
      const e = globalThis.engine, car = e.alive.riding, pts = Float32Array.from(line)
      let leg = 0
      const weave = () => {
        if (!e.intro || e.alive.riding !== car || e.intro.events.some(v => v.kind === 'retry')) return
        const m = e.intro.metres
        if (leg === 0 && m >= 2320) { leg = 1; e.alive.pilot(car, pts, 0, 320) }
        else if (leg === 1 && m >= 2380) { leg = 2; e.alive.pilot(car, pts, -44, 320) }
        else if (leg === 2 && m >= 2655) { leg = 3; e.alive.pilot(car, pts, 0, 300) }
        else if (leg === 3 && m >= 2705) { leg = 4; e.alive.pilot(car, pts, 44, 300) }
        else if (leg === 4 && m >= 2850) { leg = 5; e.alive.pilot(car, pts, 42, 360) }
        else if (leg === 5 && m >= 3020) { leg = 6; e.alive.pilot(car, pts, 22, 240) }
        else if (leg === 6 && m >= 3200) { leg = 7; e.alive.pilot(car, pts, 20, 210); return }
        requestAnimationFrame(weave)
      }
      requestAnimationFrame(weave)
    }, { line })
  }
  await wait(() => engine.intro.events.some(v => v.kind === 'barricade'))
  await shot('bridge')
  assert.ok(await page.evaluate(() => {
    const toast = document.querySelector('#hood-toast')
    const panel = document.querySelector('[data-panel="bay-run"]')
    return panel?.getBoundingClientRect().width > 0 && (!toast || getComputedStyle(toast).visibility === 'hidden')
  }), 'place label covers mission instructions')
  assert.ok(start.fov >= (has('phone') && !has('landscape') ? 80 : 58), 'the driver needs a wide view')
  if (has('phone')) {
    const blocked = await page.evaluate(() => {
      const strip = document.querySelector('[data-panel="bay-run"]').getBoundingClientRect()
      return [...document.querySelectorAll('#minimap, [data-panel="drive-hud"], [data-panel="phone-trigger"], [data-panel="living"] button, .fold')].filter(el => {
        const b = el.getBoundingClientRect()
        return b.width && b.height && getComputedStyle(el).visibility !== 'hidden' &&
          b.left < strip.right && b.right > strip.left && b.top < strip.bottom && b.bottom > strip.top
      }).map(e => e.id || e.dataset.panel || e.getAttribute('aria-label'))
    })
    assert.deepEqual(blocked, [], 'driving controls must clear the prompt')
  }
  await page.keyboard.down('x')
  await page.waitForTimeout(530)
  await shot('behind')
  await page.keyboard.up('x')
  if (has('retry')) {
    // Cancel in the same turn that requests the map. Even if it loads
    // during recovery, a cancelled route must never appear on the GPS.
    await page.evaluate(() => {
      const g = engine.garages
      g.deliver(engine.alive.riding)
      g.onTick(0, { seconds: 0 })
      g.cancelDelivery()
    })
    await wait(() => engine.map?.data, 15_000)
    await page.evaluate(() => new Promise(requestAnimationFrame))
    assert.equal(await page.evaluate(() => engine.map.destination), null, 'no late Bay 2 destination')
    await page.evaluate(() => engine.alive.mount(null))
    await wait(() => engine.intro.events.some(e => e.kind === 'wreck'))
    await shot('retry')
    await wait(() => engine.intro.events.some(e => e.kind === 'retry') && engine.intro.state === 'chase')
    const fresh = await read()
    assert.equal(fresh.scene, 'bridge')
    assert.equal(fresh.cops, 2)
    assert.equal(fresh.saved, 'unseen')
    assert.equal(fresh.model, TORO.model)
    const starts = await page.evaluate(() => engine.intro.events.filter(e => e.kind === 'handover' || e.kind === 'retry').map(e => Math.round(e.s)))
    assert.ok(starts.length === 2 && Math.abs(starts[0] - OPENING_M) <= 10 && starts[1] === OPENING_M, `a retry starts at handover in the same bridge lane (${starts.join(', ')})`)
    assert.ok(fresh.held.includes('intro'))
    await wait(() => engine.alive.telemetry?.kmh > 0 && engine.intro.metres > 1980, 10_000)
    await page.locator('[data-panel="bay-run"] button').click()
    await wait(() => globalThis.engine?.save && !engine.intro && engine.save.get('intro')?.state === 'skipped')
  } else if (has('phone') && !has('short') && !has('drive')) {
    await page.locator('[data-panel="bay-run"] button').tap()
    await wait(() => globalThis.engine?.save && !engine.intro && engine.save.get('intro')?.state === 'skipped')
  } else {
    // Exercise cover on Ecker in the standard test. The optional long drive
    // stays on Mission all the way to South Van Ness after the first turn.
    // Only supply test-driver controls on streets in this release.
    const town = [
      [53325,67467],[53263,67405],[53186,67328],[53135,67277],[53128,67270],[53124,67266],
      [53120,67264.8],[53116,67265.4],[53111,67268.8],[53033.7,67346.3],
      ...(has('drive') ? [[52970,67410],[52885.4,67496]] : [
      [52991,67389],[52983,67397],[52979.5,67399.4],[52976,67400.1],[52972,67399.3],
      [52968.2,67396.5],[52958,67381],[52937,67362],[52932,67357.5],[52926,67356.5],[52921,67358.5],
      [52915,67364],[52870.4,67409.1],[52844,67435.9],[52839,67441.5],[52837.5,67445.7],
      [52838.1,67449.1],[52840.6,67452.1],[52860,67470.8],[52877.4,67487.8],[52880,67492],
      [52880.4,67496],[52878,67500.7],[52870,67509],
      ]), [52846.4,67535.5],
      [52778.8,67604.2],[52630,67749.5],[52461.9,67919.1],[52317.3,68069.7],[52219.1,68168.1],
      [52066.5,68321.4],[51949.5,68440.4],[51786.9,68604.1],[51669.8,68721.8],[51541.8,68851.2],
      [51436.7,68957.3],[51322.4,69071.3],[51270.9,69125],[51247.5,69154.8],[51230.6,69175.3],
      [51215.7,69183.6],[51203.9,69193.5],[51198,69199],[51195,69205],[51196,69214],[51200.3,69230.4],
      [51216.3,69295.9],[51243.8,69406.7],[51249.7,69430.5],[51261.5,69466.1],[51267.6,69477.3],
      [51279.1,69495.3],[51281.1,69501],[51281.8,69509.7],[51280.4,69521.2],[51273.4,69572.6],
      [51270.1,69605.3],[51268.4,69648.9],[51269.5,69677],[51275,69720],[51279,69775],[51288,69852],
    ]
    for (const [x, z] of town.slice(1)) line.push(x * 10, z * 10)
    // Go through the open lanes (2130 m right, 2640 m left, 2790 m right) via the page-side weave registered above.
    if (has('short')) {
      await page.evaluate(() => engine.intro.jump(3910, 'chase'))
      await wait(() => engine.intro.metres > 3900)
    } else {
      await wait(() => engine.intro.metres >= 2960 || engine.intro.events.some(v => v.kind === 'retry'))
      assert.ok((await read()).m >= 2960, 'cleared the bridge barriers without a retry')
      await wait(() => engine.intro.metres >= 3260)
    }
    // The route, boost and braking are real driver inputs. Feed them on
    // the page, so a slow screenshot cannot drive us past a whole block.
    await steer(0, 165)
    await page.evaluate(({ line }) => {
      const e = globalThis.engine, car = e.alive.riding, pts = Float32Array.from(line)
      let rampShifted = false, burn = false, cleared = false, cornered = false, slowed = false
      let laneOff = 0, stuckSince = 0, lastDodge = 0, retries = 0
      const advance = () => {
        if (!e.intro || e.alive.riding !== car) return
        const rCount = e.intro.events.filter(v => v.kind === 'retry').length
        if (rCount !== retries) { retries = rCount; burn = false; cleared = false; cornered = false; slowed = false; laneOff = 0; stuckSince = 0 }
        const x = e.alive.rider.at[0], now = performance.now()
        if (!rampShifted && e.intro.scene === 'bridge' && e.intro.metres >= 3850) {
          rampShifted = true
          e.alive.pilot(car, pts, -24, 240)
        }
        if (!burn && e.intro.scene === 'boost' && x < 533220) {
          e.alive.pilot(car, pts, 14, 360)
          e.alive.race.boost = true
          burn = true
        }
        if (burn && !cleared && (x < 532330 || e.intro.scene !== 'boost')) {
          e.alive.race.boost = null
          e.alive.pilot(car, pts, 0, 150)
          cleared = true
        }
        // Under normal traffic, steer around any stopped civilian car in our lane on Fremont/Mission instead of parking behind it.
        if (cleared && !cornered) {
          const kmh = e.alive.telemetry?.kmh ?? 99
          if (kmh < 12) {
            if (!stuckSince) stuckSince = now
            else if (now - stuckSince > 450 && now - lastDodge > 1500) {
              laneOff = laneOff === 0 ? -32 : laneOff < 0 ? 32 : 0
              lastDodge = now
              stuckSince = 0
              e.alive.pilot(car, pts, laneOff, 185)
            }
          } else stuckSince = 0
        }
        if (x < 512900 || e.alive.rider.at[2] > 692000) return
        // Brake cleanly into the 90-degree Ecker Alley turn, carry pace round Stevenson, then lay low behind two corners.
        if (cleared && !cornered && x < 530120) {
          cornered = true
          e.alive.pilot(car, pts, 0, 105)
        }
        if (cornered && !slowed && x < 529100) {
          slowed = true
          e.alive.pilot(car, pts, 0, 65)
        }
        if (slowed && x < 528200) {
          e.alive.pilot(car, pts, 0, 165)
          return
        }
        requestAnimationFrame(advance)
      }
      requestAnimationFrame(advance)
    }, { line })
    const end = Date.now() + 220_000
    let s, last = 0
    do {
      await page.waitForTimeout(900)
      s = await read()
      if (s.failed) throw new Error(s.failed)
      if (Date.now() >= last) { last = Date.now() + 5500; console.log('Road', s.m, s.speed, s.cops, s.scene, s.at, s.events.at(-1)) }
    } while (s.scene === 'bridge' && !s.events.includes('retry') && Date.now() < end)
    await shot('downtown')
    console.log('Downtown', s)
    assert.ok(s.events.includes('cutoff') && s.events.includes('downtown'))
    assert.match(s.text, /BURN PAST THE ROADBLOCK|GET OFF THE MAIN GRID/)
    await wait(() => engine.intro.events.some(v => v.kind === 'boost'), 30_000)
    await shot('boost')
    await wait(() => engine.intro.scene === 'hide' || engine.intro.events.some(v => v.kind === 'retry'))
    const search = await read()
    console.log('Search', search)
    assert.equal(search.scene, 'hide')
    assert.doesNotMatch(search.text, /Hit the boost|lighting up my scanner|Russian Hill/)
    await shot('search')
    const sweep = Date.now() + 110_000
    let alley = false, hidden = false
    while (Date.now() < sweep) {
      const here = await read()
      if (here.failed) throw new Error(here.failed)
      if (here.state === 'escaped' || here.events.includes('retry')) break
      if (here.at && here.at[0] < 52970 && !alley) { alley = true; await shot('alley') }
      if (here.events.includes('lost') && !hidden) { hidden = true; await shot('sweep') }
      console.log('Sweep', here.at, here.speed, here.events.at(-1))
      await page.waitForTimeout(2400)
    }
    console.log('Escape', await read())
    await shot('escape')
    const escaped = await read()
    assert.equal(escaped.state, 'escaped')
    assert.equal(escaped.cops, 0)
    assert.ok(escaped.events.includes('boost'))
    assert.equal(escaped.goal, 'going')
    assert.equal(escaped.saved, 'unseen')
    assert.match(escaped.text, /BAY 2/)
    assert.doesNotMatch(escaped.text, /Duck into|Visual lost|both cooked/)
    assert.equal(escaped.stars, 0)
    assert.ok(await page.evaluate(() => document.querySelector('#garage-goal')?.hidden))
    await wait(() => engine.map?.route?.routed, 14_000)
    const routeToBay = await page.evaluate(() => {
      const r = engine.map.route
      return { where: r.destName, metres: r.totalM }
    })
    assert.ok(routeToBay.metres > 2000 && /Bay 2/.test(routeToBay.where))
    let entry = BAY_ROUTE
    if (has('drive')) {
      let still = 0, last = null, frame = 0
      while (true) {
        await page.waitForTimeout(1500)
        const point = await read()
        if (!point.at || point.scene !== 'garage') throw new Error('Drive interrupted')
        assert.equal(point.stars, 0, 'a second pursuit started while delivering to Mack')
        const [x,,z] = point.at
        if (frame++ % 5 === 0) console.log('Town', point.at, point.speed, point.events.at(-1))
        if (z >= 69738 && x < 51300) break
        if (x < 51290 && z > 69675) await steer(0,75)
        still = point.speed < 4 && last && Math.hypot(last[0]-x,last[2]-z) < 2 ? still+1 : 0
        if (still > 6 || frame > 310) throw new Error('Stopped short of Bay 2 at ' + x + ', ' + z)
        last = point.at
      }
      await page.evaluate(() => { engine.alive.unpilot(engine.alive.riding); engine.street.raceTraffic(null) })
      entry = [[51278,69761],[51279.5,69768],[51282,69772],[51288.5,69774.5],[51294,69774.7],[51299,69774.4]]
    } else {
      await page.evaluate(() => { engine.alive.unpilot(engine.alive.riding); engine.street.raceTraffic(null) })
      assert.ok(await page.evaluate(() => engine.intro.approachBay()))
      await wait(() => engine.alive.rider.at[2] > 698500 && (engine.alive.telemetry?.kmh ?? 200) < 2)
    }
    await page.waitForTimeout(2800)
    console.log('Approach', await read())
    const arriving = drive(page, entry, e => e.garages.delivery === 'done', 60_000)
    // Closing the browser on an earlier assertion also ends the pending drive.
    void arriving.catch(() => {})
    await wait(() => engine.alive.rider.at[2] < 697790 && engine.alive.rider.at[0] > 512850, 50_000)
    const entering = await read()
    assert.equal(entering.stars, 0, 'Mack’s scanner should still be quiet at the shutter')
    if (entering.goal === 'going') {
      assert.ok(await page.evaluate(() => /Bay 2/.test(engine.map.destination?.name)), 'keep guiding into the bay past the kerb')
    }
    await shot('shutter')
    const arrived = await arriving
    console.log('Arrival', arrived)
    await wait(() => engine.intro.scene === 'reveal', 5000)
    const bay = await read()
    console.log('Bay 2', bay)
    assert.ok(bay.events.includes('delivered') && bay.held.includes('intro'))
    assert.equal(bay.goal, 'done')
    assert.equal(bay.stars, 0)
    assert.equal(await page.evaluate(() => engine.save.get('car')), null, 'the Toro is a delivery, never your saved car')
    assert.ok(arrived.at[0] > 51289, 'the Toro must cross the threshold')
  }
}

try {
  await begin()
  if (await page.evaluate(() => engine.save.get('intro')?.state === 'skipped')) {
    await wait(() => engine.phone?.apps.some(a => a.id === 'garage'))
    assert.deepEqual(await page.evaluate(() => engine.save.get('driver')), replay)
  } else {
    await finishIntro(page, { wait, shot, model, phone: has('phone'), interrupt: has('interrupt'), start: resume || 'reveal',
      replay, reloadInstall: has('reload-install'), service: has('service'), skipMessage: has('skip-message'), noSpace: has('no-space') })
  }
  assert.deepEqual(errors, [])
  console.log('sf-act-zero: passed')
} catch (e) {
  await shot('failed').catch(() => {})
  console.log(await page.evaluate(() => ({ text: document.querySelector('#mack')?.innerText, apps: globalThis.engine?.phone?.apps.map(a => a.id), avatar: globalThis.engine?.avatar?.status()?.lastError, trace: globalThis.engine?.intro?.events.map(e => `${e.kind}@${Math.round(e.s)}${e.note ? ':' + e.note : ''}`) })).catch(() => null))
  console.log(await read().catch(() => 'page unavailable'))
  throw e
} finally {
  await browser.close()
  site.stop()
  back()
}

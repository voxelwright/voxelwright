import assert from 'node:assert/strict'
import { FACES, STARTERS } from '../../../../engine/page/driver.ts'
import { OPENING_WAIT_S } from '../../places/sf/intro/opening.ts'
import { powertrainOf } from '../../../../engine/page/living.ts'
import { FREE_ROAM } from '../../places/sf/north-beach-course.ts'
import { drive as byAxes } from '../../../../engine/test/lib/drive.mjs'

export const REPLAY_PURCHASE = { model: 'saloon', bought: 567, respray: { colour: '#cd8502', finish: 2 } }

/** Drive all the way out and click the real install, then ask the app for another physical car. */
export async function finishIntro(page, { wait, shot, model, phone, interrupt, start, replay, reloadInstall, service, skipMessage, noSpace, slowLanding = 0, drive = byAxes }) {
  const hit = async (locator, timeout = 9000) => {
    const el = typeof locator === 'string' ? page.locator(locator) : locator
    if (phone) await el.tap({ timeout })
    else await el.click({ timeout })
  }
  const app = id => page.evaluate(id => engine.phone.apps.some(a => a.id === id), id)
  const reload = async stage => {
    await page.reload()
    await page.waitForFunction(({ stage, model }) => {
      if (globalThis.engine?.intro?.scene !== stage || document.querySelector('#loading')) return false
      if (stage === 'keys') return engine.alive.riding?.modelId === model && document.querySelector('.mk-quote span')?.textContent.includes('Solid choice')
      return stage !== 'exit' || engine.alive.riding?.modelId === model
    }, { stage, model }, { timeout: (OPENING_WAIT_S + 30) * 1000 })
    assert.deepEqual(await page.evaluate(() => engine.intro.events.map(e => e.kind)), ['resumed'])
    assert.equal(await app('garage'), false)
  }
  const read = () => page.evaluate(() => {
    const e = engine, car = e.alive.riding, p = e.avatar?.status()
    return { scene:e.intro?.scene, avatar:p?.playerAvatar, actors:p?.drawnInstances, car: car?.modelId,
      phase:e.garages?.phase, view:document.querySelector('#mack')?.dataset.view, pose:e.alive.rider?.at,
      label:document.querySelector('#mack')?.innerText?.slice(0,100), phone:e.phone?.activeAppId }
  })
  async function snap(name, millis = 550) {
    await page.waitForTimeout(millis)
    console.log(name, await read())
    await shot(name)
    assert.deepEqual(await page.evaluate(() => {
      const root = document.querySelector('#mack')
      const stray = [...document.querySelectorAll('#mack [hidden]')].filter(el => el.getClientRects().length)
      if (document.documentElement.classList.contains('mack-scene')) {
        for (const el of document.querySelectorAll('.vw-enter-hint,.vw-enter-key,#ask,#cues,#cues p,#realm .cue.on,#garage-card')) {
          if (el.offsetWidth && getComputedStyle(el).visibility === 'visible') stray.push(el)
        }
      }
      for (const el of document.querySelectorAll('#mack :is(button,input), .phone-open .mack-chat button')) {
        if (!el.offsetWidth || getComputedStyle(el).visibility !== 'visible') continue
        const rect = el.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
        if (rect.left < 0 || rect.right > innerWidth || rect.top < 0 || rect.bottom > innerHeight ||
          rect.height < 44 || rect.width < 44 || !el.contains(hit)) stray.push(el)
      }
      return stray.map(el => [root?.dataset.view,el.id || el.className,el.innerText.slice(0,30),el.getBoundingClientRect().toJSON()])
    }), [], 'only active, reachable controls are visible')
  }
  // The same button advances every line. A slow screenshot can outlast
  // a caption, so never spend its click on the following one.
  async function line(words, capture) {
    const quote = page.locator('#mack .mk-quote').filter({ hasText: words })
    await quote.waitFor({ timeout: 25000 })
    await capture?.()
    // It also goes on by itself, between our look and our click as well (run 28 waited nine seconds for a button that had gone).
    await hit(quote.getByRole('button'), 2500).catch(async (e) => { if (await quote.isVisible()) throw e })
  }
  async function stepOut(label) {
    await page.keyboard.press('f')
    await wait(() => !engine.alive.riding, 12000)
    assert.equal(await page.evaluate(() => engine.me.on), true, 'leaving the starter starts walking')
    await wait(() => engine.me.feet && !engine.me.carEntryPose, 15000)
    assert.notEqual((await read()).view, 'error', 'stepping out is not a lost car')
    await snap(label)
  }
  const action = '#mack button[type=submit]'
  async function waitReady() {
    await wait(() => document.querySelector('#mack button[type=submit]')?.disabled === false ||
      /unavailable|couldn’t/i.test(document.querySelector('#mack output')?.textContent ?? ''), (OPENING_WAIT_S + 12) * 1000)
    assert.ok(await page.locator(action).isEnabled(), await page.locator('#mack output').textContent())
  }
  assert.equal(await app('garage'), false, 'install is still pending')
  const name = 'Nova Tide'
  if (start === 'reveal') {
    let parked
    await line('bring it in clean', async () => {
      await snap('arrival', 1250)
      assert.equal(await page.evaluate(() => engine.garages.phase), 'idle')
      assert.equal(await page.evaluate(() => !!engine.alive.riding), false, 'the driver has left the delivered car')
      parked = await page.evaluate(() => engine.alive.where(engine.carSummon.car).at)
      // Exercise automatic dialogue advance as well as the Continue button.
      if (interrupt) await wait(() => document.querySelector('.mk-quote span')?.textContent.includes('Nobody seals'), 20000)
    })
    await line('Nobody seals', async () => {
      await snap('core', 2900)
      const parts = await page.evaluate(() => {
        const car = engine.carSummon.car
        return engine.alive.pieces(car).worn.find(p => p.hero)?.hero?.partMask ?? car?.partMask
      })
      const still = await page.evaluate(() => engine.alive.where(engine.carSummon.car).at)
      assert.ok(Math.hypot(parked[0] - still[0], parked[2] - still[2]) < 2, 'Toro stays parked while Mack lifts the Core')
      assert.ok(Number.isInteger(parts) && !(parts & 8), 'Toro hood has left the body')
    })
    await line('Buyer needs time', async () => {
      await snap('case', 1580)
      await snap('latch', 1220)
    })
    await line("What's your name", () => snap('terminal', 1350))
    await wait(() => document.querySelector('#mack')?.dataset.view === 'id')
    if (interrupt) await reload('id')
  }
  if (start !== 'starter') {
    const field = page.getByLabel('Driver name')
    await field.waitFor()
    await snap('id')
    await field.fill('   ')
    assert.ok(await page.locator(action).isDisabled())
    await field.fill(name)
    await hit(page.getByRole('button', { name: 'Next face' }))
    await hit(page.getByRole('button', { name: 'Next face' }))
    await waitReady()
    await snap('portrait')
    await hit(action)
    await wait(() => document.querySelector('#mack')?.textContent.includes('Hash queued'))
    assert.match(await page.locator('.mk-quote').innerText(), /Nova Tide/)
    assert.equal((await read()).avatar, FACES[2])
    await line(name)
    await line('take your pick', () => snap('offer', 1550))
  }
  await wait(() => document.querySelector('#mack')?.dataset.view === 'starter')
  await waitReady()
  await snap('showcase')
  if (interrupt) {
    // Lose a single asset request. A retry must work, without keys for a car we never saw.
    await page.evaluate(() => {
      const summon = engine.carSummon, make = summon.remake
      summon.remake = async () => { summon.remake = make; return null }
    })
    await hit('#mack [data-model=valor_duelist]')
    await wait(() => document.querySelector('#mack output').textContent.includes('unavailable'))
    assert.ok(await page.locator(action).isDisabled())
    await hit('#mack [data-model=valor_duelist]')
    await waitReady()
    await hit('#mack [data-model=hoshi_wrt]')
    await reload('starter')
    await wait(() => document.querySelector('#mack')?.dataset.view === 'starter')
    assert.deepEqual(await page.evaluate(() => [engine.save.get('driver'),engine.save.get('owned')]), [replay, replay ? { cars: [REPLAY_PURCHASE] } : null])
  }
  await hit('#mack [data-model="' + model + '"]')
  await waitReady()
  await snap(model)
  assert.equal((await read()).avatar, FACES[2], 'the printed face survives a picker reload before the keys are issued')
  assert.ok((await page.locator(action).textContent()).includes(STARTERS[model].name))
  if (noSpace) await page.evaluate(() => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'voxelwright.save') throw new DOMException('Full', 'QuotaExceededError')
      write.call(this, key, value)
    }
    globalThis.restoreWrites = () => { Storage.prototype.setItem = write }
  })
  await hit(action)
  await wait(() => engine.intro.scene === 'keys', 8000)
  const picked = { name, starter: model, avatar: FACES[2] }
  const issued = replay ?? picked
  assert.deepEqual(await page.evaluate(() => engine.save.get('driver')), issued)
  assert.equal((await read()).car, model)
  const chosen = await page.evaluate(() => {
    const car = engine.alive.riding
    const pack = car.husk && engine.huskStreet?.()?.models[car.husk.id]
    return {
      name: car.name, model: car.modelId, husk: car.husk?.id, wheelId: car.motor.wheels?.wheelId,
      feet: car.wheelProfile?.feet?.length, bodyHidden: !!engine.alive.pieces(car).body?.meshDrawn,
      near: pack?.levelsReady[pack.variant === 'phone' ? 1 : 0], powertrain: car.powertrain,
      wheels: car.motor.feet.map(f => [!!f.steers, !!f.drives]),
    }
  })
  assert.equal(chosen.name, STARTERS[model].name)
  if (model === 'hoshi_wrt') {
    assert.ok(chosen.near && chosen.bodyHidden, 'the near mesh replaces the coarse body before the keys are handed over')
    assert.equal(chosen.model, model)
    assert.equal(chosen.husk, model, 'the driver gets the live mesh reference, not the release file list')
    assert.equal(chosen.feet, 4, 'the four wheel measurements are bound to the car')
    assert.match(chosen.wheelId, /^hoshi_wrt_/, 'the starter uses its own Factory body and wheels')
  }
  assert.equal(powertrainOf(chosen), model === 'saloon' ? 'electric' : 'combustion')
  if (model !== 'saloon') {
    assert.ok(chosen.wheels.some(([steers]) => steers) && chosen.wheels.some(([steers]) => !steers))
    assert.ok(chosen.wheels.every(([steers, drives]) => drives === (model === 'hoshi_wrt' || !steers)), 'AWD or rear drive on the actual car')
  }
  if (interrupt) {
    await reload('keys')
    await page.keyboard.press('f')
    assert.equal((await read()).car, model, 'keys dialogue owns input until the shutter opens')
  }
  if (noSpace) {
    assert.equal(await page.evaluate(() => engine.save.state), 'this-visit')
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('voxelwright.save')).records.driver), undefined)
    await line('couldn’t save your ID and keys')
  } else await line('Solid choice')
  await line('swap your tags', () => snap('heat', 2200))
  assert.equal((await read()).avatar, picked.avatar, 'the driver keeps the chosen face through the exit')
  await wait(() => engine.intro.scene === 'exit')
  if (interrupt) await reload('exit')
  await snap('exit')
  if (interrupt) {
    const original = await page.evaluate(() => engine.alive.riding.id)
    await stepOut('walk-out')
    assert.match(await page.locator('#mack').innerText(), /Get back in/)
    await page.keyboard.press('f')
    await wait(() => engine.alive.riding && !engine.me.carEntryPose, 15000)
    assert.equal(await page.evaluate(() => engine.alive.riding.id), original, 'return to the same car without a reset')
  }
  await page.waitForTimeout(3100)
  assert.equal(await app('messages'), false, 'time in the bay cannot trigger the message')
  const route = [[51292,69775],[51287,69775.3],[51283,69777],[51280,69783],[51281,69798],[51284,69832]]
  let moving
  if (interrupt) {
    await drive(page, route, e => e.intro.scene === 'street', 20000)
    assert.equal((await read()).scene, 'street', 'left Bay 2 in the saved starter')
    await reload('street')
    assert.equal((await read()).car, model)
    assert.equal(await app('messages'), false)
    moving = drive(page, route.slice(2), e => e.intro.scene === 'message', 28000)
  } else {
    moving = drive(page, route, e => e.intro.scene === 'message', 28000)
    await wait(() => engine.intro.scene === 'street', 20000)
  }
  const left = Date.now()
  await wait(() => engine.phone?.activeAppId === 'messages' && engine.phone.open, 22000)
  console.log('Exit', await moving)
  assert.ok(Date.now() - left > 2400, 'three seconds of road time')
  await snap('message')
  await page.evaluate(() => engine.phone.closePhone())
  await page.locator('.mk-pass').waitFor({ state: 'visible' })
  if (skipMessage) {
    await snap('stowed')
    const started = await page.evaluate(() => performance.timeOrigin)
    await hit('.mk-pass')
    if (noSpace) {
      await wait(() => !globalThis.restoreWrites || engine.save.get('intro')?.state === 'skipped', 8000)
      assert.equal(await page.evaluate(() => performance.timeOrigin), started, 'visit-only keys cannot survive navigation')
      assert.deepEqual(await page.evaluate(() => [engine.save.collection().map(c => c.model), engine.alive.riding?.modelId,
        engine.remembering.held.includes('intro'), engine.phone.apps.some(a => a.id === 'messages')]), [[issued.starter], issued.starter, false, false])
    }
    await wait(() => globalThis.engine?.phone?.apps.some(a => a.id === 'garage') && !engine.intro)
    if (!noSpace) assert.notEqual(await page.evaluate(() => performance.timeOrigin), started, 'durable Skip navigates normally')
    assert.equal(await page.evaluate(() => engine.save.get('intro').state), 'skipped')
    assert.deepEqual(await page.evaluate(() => engine.save.get('driver')), issued)
    return
  }
  if (interrupt || service) await reload('message')
  else await hit('.mk-inbox')
  assert.equal(await app('garage'), false)
  await wait(() => engine.phone.activeAppId === 'messages' && engine.phone.open)
  let repainted
  if (service) {
    // Stow the message, back up along South Van Ness and turn back into the same bay.
    await page.evaluate(() => engine.phone.closePhone())
    await wait(() => {
      if (engine.alive.rider.at[2] < 697675) return true
      engine.alive.drive(engine.alive.riding, engine.alive.telemetry.kmh < 10 ? -0.48 : 0.2, 0, 0)
    }, 16000)
    const returned = await drive(page, [[51286,69769],[51288,69773.5],[51292,69775.5],[51299,69775]], e => e.garages.phase !== 'idle', 16000)
    console.log('Back for service', returned)
    await wait(() => engine.garages.phase === 'paint', 16000)
    await hit('#garage-card [data-paint-family="green"]')
    await hit(page.locator('#garage-card [data-paint-grid="green"] input[aria-label="Teal"]').locator('..'))
    await hit(page.locator('#garage-card input[name="garage-finish"][value="2"]').locator('..'))
    await hit('#garage-card .spray')
    await wait(() => engine.garages.phase === 'spraying', 5000)
    await wait(() => engine.garages.phase === 'paint', 16000)
    await snap('serviced')
    await hit('#garage-card .out')
    await wait(() => engine.garages.phase === 'leaving', 10000)
    await drive(page, route, e => e.garages.phase === 'idle', 18000)
    assert.deepEqual(await page.evaluate(() => engine.save.get('intro').bay.respray), { colour: '#127c7a', finish: 2 })
    if (interrupt) {
      // Replay the few seconds before the message, using the service record
      // we just earned. Losing the car here must not undo its new coat.
      await page.evaluate(() => {
        const record = engine.save.get('intro')
        engine.save.set('intro', { ...record, bay: { ...record.bay, stage: 'street' } })
        engine.save.flush()
      })
      await reload('street')
      await page.evaluate(() => engine.alive.vanish(engine.alive.riding))
      await hit('#mack .mk-error button')
      await wait(() => engine.intro.scene === 'exit' && engine.alive.riding && engine.save.get('intro').bay.stage === 'exit')
      assert.deepEqual(await page.evaluate(() => engine.save.get('intro').bay.respray), { colour: '#127c7a', finish: 2 })
      await drive(page, route, e => e.intro.scene === 'message', 28000)
    } else await hit('.mk-inbox')
    repainted = await page.evaluate(() => engine.alive.riding.id)
    await wait(() => engine.phone.activeAppId === 'messages' && engine.phone.open)
  }
  assert.equal(await page.locator('.mack-chat article').count(), 1, 'one message on reopening or resuming')
  // What the landing waits on, behind the cover: the frames drawn, and the car's reports they saw. `slowLanding` holds every
  // one of those frames to at least that many ms, as a machine busy with the city's tiles does.
  await page.evaluate((slow) => {
    const log = globalThis.__landing = { frames: 0, longest: 0, reports: 0, wheeled: 0, lastReport: 0, solverWentOn: 0, over: null }
    const others = new Map()
    let was = engine.alive.riding?.state, at = engine.alive.where(engine.alive.riding)?.at, t = performance.now(), from = 0
    const tick = () => {
      while (from && !log.over && performance.now() - t < slow);
      const now = performance.now(), car = engine.alive.riding, here = car && engine.alive.where(car)?.at
      // (The cut is the jump across town: counted from there on, until the mission is over or has given up.)
      if (!from && here && at && Math.hypot(here[0] - at[0], here[2] - at[2]) > 5000) from = now
      if (from && !log.over) {
        log.frames++; log.longest = Math.max(log.longest, Math.round(now - t))
        if (car?.state !== was) { log.reports++; log.lastReport = Math.round(now - from); log.solverWentOn = 0; if ((car?.state?.feet ?? 0) >= 2) log.wheeled++ }
        // Reports of any other car after this one's last: the solver goes on, and it is this car that is asleep.
        let news = false
        for (const o of engine.alive.things) if (o !== car && others.get(o.id) !== o.state) { if (others.has(o.id)) news = true; others.set(o.id, o.state) }
        if (news && car?.state === was) log.solverWentOn++
        const landed = engine.save.get('intro')?.state === 'completed'
        if (landed || document.querySelector('#mack')?.dataset.view === 'error') log.over = { ms: Math.round(now - from), landed, feet: car?.state?.feet, drawn: here?.map(Math.round), solver: engine.alive.where(car, 'solver')?.at.map(Math.round) ?? null }
      }
      was = car?.state; at = here; t = now
      if (!log.over) requestAnimationFrame(tick)
    }
    tick()
  }, slowLanding)
  await hit('.mack-chat button')
  if (replay && !reloadInstall) {
    // Open the app as soon as the install chimes. BayOS keeps this first mount across the cut.
    await hit('.ph-btn-home')
    await hit('.ph-app-btn[data-app-id=garage]')
    assert.equal((await read()).scene, 'handoff')
    assert.equal(await page.locator('.garage select').inputValue(), issued.starter, 'Valet starts with the earned car')
  }
  await snap('installed', 350)
  if (noSpace) assert.match(await page.locator('.mack-chat output').innerText(), /this visit/)
  assert.equal(await app('garage'), true)
  if (reloadInstall) {
    assert.equal(await page.evaluate(() => engine.save.get('intro').bay.stage), 'handoff')
    await page.reload()
  }
  // Sample the first frame of free roam. Waiting for the welcome screenshot can
  // hide a falling car if the mover catches up before the stunt panel appears.
  const landing = await page.waitForFunction(() => {
    const failed = document.querySelector('#mack')?.dataset.view === 'error'
    return (failed || globalThis.engine?.save?.get('intro')?.state === 'completed') &&
      { failed, wheels: engine.alive.riding?.state?.feet ?? 0, welcome: document.querySelector('#mack .mk-banner')?.innerText, seen: globalThis.__landing }
  }, null, { timeout: 120000 })
  const arrived = await landing.jsonValue()
  console.log('Landing in North Beach', JSON.stringify(arrived.seen))
  // With ?motion=1 the page kept every frame: what the solver was asked for and answered since the cut, and where a slow answer's time went.
  if (arrived.failed) console.log('The solver since the cut', JSON.stringify(await page.evaluate(() => {
    const d = globalThis.__motion?.dump(), ms = globalThis.__landing.over.ms
    if (!d?.rows.length) return 'not recorded: add --query motion=1'
    const end = performance.now(), col = (r, n) => r[d.columns.indexOf(n)]
    return { rows: d.rows.filter((r) => col(r, 'now') > end - ms - 1500).slice(0, 40).map((r) => Object.fromEntries(['now', 'simDt', 'skipped', 'paused', 'askedS', 'steppedS', 'answers', 'answerAgeMs', 'bodies', 'carId', 'drawnX', 'solverX', 'solverY', 'waitingS'].map((n) => [n, Math.round(col(r, n) * 1000) / 1000]))),
      slow: d.slowAnswers.filter((a) => a.at > end - ms - 1500).slice(0, 20), end: Math.round(end) }
  })))
  assert.ok(!arrived.failed, 'North Beach loads the first time, without Try again')
  assert.ok(arrived.wheels >= 2, 'the starter has landed before scoring resumes')
  if (noSpace) assert.match(arrived.welcome, /Couldn’t save progress/)
  const serviced = service && issued.starter === model
  if (serviced && !reloadInstall) assert.equal(await page.evaluate(() => engine.alive.riding.id), repainted, 'keep the serviced car at the handoff')
  await snap('free-roam')
  assert.equal(await page.locator('[data-panel=north-beach]').isVisible(), false, 'a courier tip must not cover the welcome')
  assert.equal(await page.locator('[data-panel=stunts]').getAttribute('data-state'), null, 'the handoff is not a scored jump')
  const result = await page.evaluate(() => {
    const e = engine
    return { intro:e.intro.scene, car:e.save.get('car'), app:e.phone.open, held:e.remembering.held, owned:e.save.collection().map(c => c.model),
      job:e.delivery.northBeach.active, starred:e.police?.stars, inShop:e.garages.phase, map:e.map.destination?.name }
  })
  assert.deepEqual(result.owned, replay ? [REPLAY_PURCHASE.model, issued.starter] : [issued.starter])
  if (noSpace) {
    assert.ok(await page.evaluate(() => { restoreWrites(); return engine.save.flush() }))
  }
  assert.equal(result.car.car.model, issued.starter)
  if (serviced) assert.deepEqual(result.car.car.respray, { colour: '#127c7a', finish: 2 })
  else assert.equal(result.car.car.respray.colour, STARTERS[issued.starter].colour)
  assert.equal((await read()).avatar, issued.avatar)
  assert.ok(Math.hypot(result.car.pose.x / 10 - FREE_ROAM.x, result.car.pose.z / 10 - FREE_ROAM.z) < 6)
  assert.ok(!result.held.includes('intro') && !result.intro && !result.app && !result.job && !result.starred && !result.map && result.inShop === 'idle')
  if (interrupt) {
    await stepOut('on-foot')
    await wait(() => document.getElementById('hood-toast')?.textContent === 'North Beach', 12000)
  }
  await page.reload()
  // Landing the body precedes the end of the arrival swoop. Its skip handler
  // still owns a keypress until the camera hands back control.
  await wait(() => globalThis.engine?.homecoming?.landed && engine.carSummon?.car &&
    !engine.remembering.held.includes('arrival') && !document.querySelector('#loading'), 150000)
  await snap('return')
  assert.deepEqual(await page.evaluate(() => [!!engine.intro, engine.save.get('driver'), engine.avatar.status().playerAvatar, engine.carSummon.car.modelId]), [false, issued, issued.avatar, issued.starter])
  assert.equal(await app('garage'), true)
  if (phone) await hit('.ph-trig')
  else await page.keyboard.press('ArrowUp')
  await hit('.ph-app-btn[data-app-id=garage]')
  await wait(() => document.querySelector('.garage-portrait')?.naturalWidth > 0, 15000)
  assert.equal(await page.locator('.garage select').inputValue(), issued.starter)
  if (serviced) assert.match(await page.locator('.garage legend strong').innerText(), /Teal/i)
  const fleet = await page.locator('.garage select option').evaluateAll(options => options.map(o => o.value))
  assert.ok(fleet.includes('scooter') && fleet.includes('coupe') && fleet.includes('saloon'), 'keep existing free rides')
  assert.ok(fleet.includes(issued.starter), 'the issued starter is in Valet')
  await hit('.garage-shelf summary')
  await snap('valet')
  assert.equal(await page.locator('#entry-title').isVisible(), false, 'the arrival title clears the open phone')
  if (replay) {
    assert.deepEqual(await page.evaluate(() => engine.save.get('owned')), { cars: [REPLAY_PURCHASE] })
    assert.deepEqual(await page.evaluate(() => engine.save.get('money')), { balance: 145, earned: 95, spent: 25 })
    assert.match(await page.locator('.garage-shelf').innerText(), /22 rep/)
    assert.match(await page.locator('.garage-shelf').innerText(), /Sea Glass pearl.*Bronze twin spokes/)
  }
  const before = await page.evaluate(() => engine.carSummon.car.id)
  await hit(page.locator('.garage').getByRole('button', { name: 'Request vehicle', exact: true }))
  await wait(() => document.querySelector('.garage output')?.value.includes('parked'), 25000)
  const summoned = await page.evaluate(() => {
    const car = engine.carSummon.car
    return { id: car.id, model: car.modelId, alive: car.alive, at: engine.alive.where(car)?.at }
  })
  assert.ok(summoned.id !== before && summoned.model === issued.starter && summoned.alive && summoned.at[1] > 0)
  console.log('Delivered by Valet', summoned)
}

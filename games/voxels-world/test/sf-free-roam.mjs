// Drive an unmodified solo SF build through the normal keys or touch controls.
// Setup supplies a car and approach, plus a following cruiser for --pursuit.
// No jobs, fabricated contacts or scores.
// node games/voxels-world/test/sf-free-roam.mjs --dist dist-sf --spot plaza [--phone] [--rolling] [--live] [--pursuit] [--slow] [--reload] [--interrupt] [--shots]
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has, here, IGPU, launchChrome, shotBuffer, turn } from '../../../engine/test/kit.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.mjs'
import { plain } from '../../../engine/player/serve.mjs'
import { SPOTS, entry } from '../places/sf/free-roam-spots.ts'
import { validGhost } from '../../../engine/page/street-records.ts'

const spot = SPOTS.find(s => s.id === arg('spot', 'plaza'))
assert.ok(spot, 'choose a known SF dare')
const pursuit = has('pursuit'), slow = has('slow')
assert.ok(!pursuit || spot.kind === 'speed', 'use a speed trap for the roadside pursuit check')
assert.ok(!slow || (spot.kind === 'speed' && !pursuit), 'use --slow for a below-target speed trap and retry')
const phone = has('phone'), live = has('live') || pursuit, out = resolve(arg('out', join(here, '..', '.check', 'free-roam')))
if (has('bark')) assert.ok(live && spot.cut, 'use --live at a jump for a bystander and FM check')
const prefix = spot.id + (phone ? '-touch' : '-desk') + (pursuit ? '-chase' : live ? '-live' : '') + (slow ? '-slow' : '')
mkdirSync(out, { recursive: true })
await using cleanup = new AsyncDisposableStack()
const release = await turn()
cleanup.defer(release)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { release(); process.exit(1) })
const site = await plain(resolve(here, arg('dist', 'dist-sf')), '127.0.0.1', 0)
cleanup.defer(() => site.stop())
const browser = await launchChrome()
cleanup.defer(() => browser.close())
const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 720 }, hasTouch: phone })
if (has('shots') && !IGPU) await mirrorPage(page.context())
const cdp = await page.context().newCDPSession(page), touches = new Map()
const errors = []
page.on('pageerror', err => { errors.push(err.message); console.error(err.message.slice(0, 200)) })
page.on('console', m => {
  if (m.text().includes('minimap layer failed')) errors.push(m.text())
  if (/play features init failed|boot failed|could not open/i.test(m.text())) console.error(m.text().slice(0, 240))
})
const shot = async name => {
  if (!has('shots')) return
  const png = await shotBuffer(page, { requireCanvas: name !== 'failure' })
  writeFileSync(join(out, prefix + '-' + name + '.png'), png)
}
const panel = '[data-panel="free-roam"]'
const waitPhase = phase => page.waitForFunction(([css, phase]) => {
  const p = document.querySelector(css)
  return phase === 'hidden' ? p.hidden : !p.hidden && p.dataset.phase === phase
}, [panel, phase], { timeout: 30_000 })
const button = async i => {
  const b = page.locator(panel + ' button').nth(i)
  if (phone) await b.tap()
  else if (i === 0) await page.keyboard.press('e')
  else await b.click()
}
async function press(act, down) {
  if (!phone) {
    const key = { gas: 'w', boost: 'Shift', right: 'd', left: 'a', drift: 'Space', brake: 's' }[act]
    return down ? page.keyboard.down(key) : page.keyboard.up(key)
  }
  if (down) {
    const b = await page.locator('.dt-cluster [data-act="' + act + '"]').first().boundingBox()
    assert.ok(b, act + ' touch target')
    touches.set(act, { id: ['gas', 'boost', 'right', 'left', 'drift', 'brake'].indexOf(act) + 1, x: b.x + b.width / 2, y: b.y + b.height / 2 })
  }
  // With explicit touch ids, touchEnd names the finger being lifted.
  // Sending the remaining finger would take the driver's foot off the gas.
  const touchPoints = down ? [...touches.values()] : [touches.get(act)]
  if (!down) touches.delete(act)
  await cdp.send('Input.dispatchTouchEvent', { type: down ? 'touchStart' : 'touchEnd', touchPoints })
}

const read = () => page.evaluate(({ spot: s, panel }) => {
  const e = globalThis.engine, c = e.alive.riding, at = c && e.alive.where(c)?.at
  const dx = at ? at[0] / 10 - s.x : 0, dz = at ? at[2] / 10 - s.z : 0
  const hud = document.querySelector(panel), stunt = e.stunts.state, nb = e.delivery.northBeach
  return {
    car: c?.id, job: e.delivery.shift.active || !!e.delivery.activeOrders.length || nb.active,
    along: +(dx * s.ax + dz * s.az).toFixed(1), right: +(dz * s.ax - dx * s.az).toFixed(1),
    kmh: Math.round(e.alive.telemetry?.kmh ?? 0), feet: c?.state?.feet, boost: c?.state?.boost,
    chain: stunt.chain.map(c => c.kind), label: stunt.label, score: stunt.score,
    phase: hud.hidden ? 'hidden' : hud.dataset.phase, prompt: hud.innerText.replaceAll('\n', ' '),
    nb: !document.querySelector('[data-panel="north-beach"]').hidden, wanted: e.police?.stars ?? 0,
    gap: JSON.parse(e.save.prefs.getItem('vw.free-roam.v1') || '{}')[s.id]?.gap ?? 0,
    best: JSON.parse(e.save.prefs.getItem('vw.free-roam.v1') || '{}')[s.id]?.best?.score ?? 0,
    ghost: nb.records.bestSeconds, barks: e.street?.people.filter(p => p.says).map(p => p.says),
    fm: e.ears?.radio.state.cityNews?.map(n => n.headline),
  }
}, { spot, panel })

// Sample the world itself along the run, before driving it. A single tree or
// pole can occupy just a few cells between samples taken a metre apart.
async function lane() {
  const result = await page.evaluate(s => {
    const e = engine, hits = []
    const pos = (u, v) => [Math.round((s.x + u * s.ax - v * s.az) * 10), Math.round((s.z + u * s.az + v * s.ax) * 10)]
    const boards = [0, 0, 0]
    for (let i = 0; i < 3; i++) {
      for (let u = -5; u <= 5; u++) for (let v = -3; v <= 3; v++) {
        const [x,z] = pos(s.cut.fence + u / 10, (i - 1) * 3.7 + v / 10)
        const y = e.feet(x,z)
        for (let dy = 1; dy <= 14; dy++) if (e.kind(x, y + dy, z) & 16) boards[i]++
      }
    }
    for (let u = 2; u < (s.cut.scaffold + 32) * 10; u += 2) {
      if (u / 10 > s.mark - 13 && u / 10 < s.mark + 1) continue
      for (let v = -17; v <= 17; v += 2) {
        const [x,z] = pos(u / 10, v / 10), y = e.feet(x,z)
        const k = e.kind(x, y + 10, z)
        if (y > 0 && (k & 15) && (k & 15) !== 13 && !(k & 16) && hits.length < 5) hits.push([x,y,z,k & 15])
      }
    }
    return { hits, boards }
  }, spot)
  assert.deepEqual(result.hits, [], 'clear approach and rollout')
  return result.boards
}

async function enter(reload = false) {
  const navigation = { waitUntil: 'domcontentloaded', timeout: 120_000 }
  if (reload) await page.reload(navigation)
  else await page.goto(site.url + '/sf/index.html?intro=0&first=0&weather=clear&hour=14&scale=0.58&at=' +
    [spot.x, spot.id === 'park' ? 78 : 24, spot.z].join(',') + '&look=' + spot.ax + ',0,' + spot.az +
    (live ? '' : '&people=0&sound=0') + (has('ahead-off') ? '&ahead=0' : ''), navigation)
  await page.waitForFunction(() => document.documentElement.dataset.failed === '1' ||
    (globalThis.engine?.delivery?.northBeach && !document.querySelector('#loading')), null, { timeout: 160000 })
  assert.equal(await page.evaluate(() => document.documentElement.dataset.failed === '1'), false, 'city failed to load')
  const resume = page.getByRole('button', { name: /^Resume$/ })
  if (await resume.isVisible()) await resume.click()
  await page.waitForTimeout(1200)
  const approach = pursuit ? 65 - spot.mark : !reload && has('rolling') && spot.kind === 'speed' ? 55 : 0
  await page.evaluate(async ({ s, live, approach, pursuit }) => {
    const e = engine
    if (pursuit) {
      const line = [s.x * 10, s.z * 10, (s.x + s.ax * 215) * 10, (s.z + s.az * 215) * 10]
      e.street.raceTraffic({ line, density: 0 })
      e.street.holdLine(line)
    } else if (e.street && !live) {
      e.street.enabled = false
      Object.defineProperty(e.street, 'enabled', { get: () => false, set() {}, configurable: true })
    }
    e.me.walk(false)
    const c = e.alive.riding ?? await e.summonCar()
    const t = pursuit ? 3.05 : 0
    const x = Math.round((s.x - approach * s.ax - t * s.az) * 10), z = Math.round((s.z - approach * s.az + t * s.ax) * 10)
    const yaw = [0, Math.PI, -Math.PI / 2, Math.PI / 2][c.motor.front] - Math.atan2(s.az, s.ax)
    e.alive.place(c, [x, e.feet(x, z) + 8, z], [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)])
    e.alive.mount(c)
    if (live) {
      e.ears?.radio.tune(1, true)
      e.ears?.radio.setVolume(0.5)
    }
  }, { s: spot, live, approach, pursuit })
  await page.waitForFunction(() => engine.alive.riding.state?.feet >= 2)
  if (pursuit) {
    await page.waitForFunction(() => engine.input.live('mounted'))
    return read()
  }
  if (approach) {
    await page.waitForFunction(() => engine.input.live('mounted'))
    assert.equal((await read()).phase, 'hidden', 'start outside the discovery radius')
    await press('gas', true)
  }
  await waitPhase('offer')
  if (approach) await press('gas', false)
  // A fading district toast must yield to the free-roam dare banner (#1479).
  const toastHidden = await page.evaluate(() => {
    const toast = document.getElementById('hood-toast')
    if (!toast) return true
    const wasOn = toast.classList.contains('on')
    toast.classList.add('on')
    const vis = getComputedStyle(toast).visibility
    if (!wasOn) toast.classList.remove('on')
    return vis === 'hidden'
  })
  assert.ok(toastHidden, '#hood-toast must stay hidden while the free-roam dare banner is visible (#1479)')
  const state = await read()
  if (!phone) assert.match(state.prompt, /E · Line up/i, 'keyboard hint survives a mouse click')
  if (approach) assert.ok(state.along > -43 && state.along < -10, 'the offer appears as the driver pulls up')
  assert.ok(!state.job && !state.nb && state.prompt.toLowerCase().includes(spot.name.toLowerCase()))
  console.log(prefix, reload ? 'reload' : 'arrive', state.prompt)
  await shot(reload ? 'reload' : 'offer')
  return state
}

// Start another timed run and take a real job halfway through. The street
// clock and retry must disappear before the courier can relocate the car.
async function interrupt(result) {
  await lineUp(result.car)
  // Cancel in the gap between acceptance and the first landing reports.
  // The car must still be back at this start after the mover catches up.
  const transfer = await page.evaluate(async () => {
    const e = engine, a = e.alive, car = a.riding, n = e.delivery.northBeach
    const before = [...a.where(car).at]
    const distance = () => Math.hypot(...a.where(car).at.map((v, i) => v - before[i]))
    const started = await n.start()
    const moved = n.arriving && distance() > 500, held = e.remembering.held.includes('pickup')
    if (n.orderId) e.delivery.cancelOrder(n.orderId)
    for (let i = 0; i < 14; i++) await new Promise(requestAnimationFrame)
    return { started, moved, held, restored: a.riding === car && distance() < 20,
      released: !e.remembering.held.includes('pickup'), active: n.active, items: e.delivery.cargo.items.length }
  })
  assert.deepEqual(transfer, { started: true, moved: true, held: true, restored: true, released: true, active: false, items: 0 })
  await waitPhase('offer')
  await press('gas', true)
  await waitPhase('running')
  if (spot.kind === 'speed') await page.waitForFunction(css =>
    engine.alive.telemetry?.kmh >= 100 || document.querySelector(css).dataset.phase !== 'running', panel)
  await page.evaluate(({ css, speed }) => {
    const hud = document.querySelector(css)
    if (hud.hidden || hud.dataset.phase !== 'running' || (speed && !(engine.alive.telemetry?.kmh >= 100))) {
      throw new Error('Expected a moving retry before opening the phone, got ' + hud.dataset.phase)
    }
    engine.phone.openPhone('doorsmash')
  }, { css: panel, speed: spot.kind === 'speed' })
  await press('gas', false)
  await waitPhase('hidden')
  const start = page.locator('.nb-start')
  if (phone) await start.tap()
  else await start.click()
  await page.waitForFunction(() => engine.delivery.northBeach.records.running, null, { timeout: 60_000 })
  const picked = await read()
  assert.ok(picked.job && picked.phase === 'hidden' && picked.best === result.best)
  await page.waitForFunction(() => {
    const e = engine, car = e.alive.riding, y = car && e.alive.where(car)?.at[1]
    return e.delivery.northBeach.records.seconds >= 1.5 && y > 300 && y < 390 && car.state?.feet >= 2
  }, null, { timeout: 15_000 })
  assert.deepEqual(await page.evaluate(() => engine.delivery.cargo.items.map(i => i.integrity)), [100, 100],
    'the transfer to North Beach must not drop the car and damage the order')
  await shot('north-beach')
  await page.evaluate(() => engine.delivery.cancelOrder(engine.delivery.northBeach.orderId))
  const done = await read()
  assert.ok(!done.job && done.phase === 'hidden')
  assert.deepEqual([done.gap, done.best, done.ghost], [result.gap, result.best, result.ghost])
  console.log(prefix, 'North Beach interrupted the retry and cancelled cleanly')
}

async function lineUp(car, fast = false) {
  await button(0)
  if (fast && !phone) for (let i = 0; i < 3; i++) await page.keyboard.press('e')
  await waitPhase('ready')
  const state = await read()
  assert.equal(state.car, car)
  assert.ok(state.along >= -15 && state.along <= 6 && Math.abs(state.right) < 1 && state.kmh < 6, JSON.stringify(state))
  const bounds = await page.evaluate(css => {
    const p = document.querySelector(css)
    const box = el => { const b = el.getBoundingClientRect(); return [b.left,b.top,b.right,b.bottom] }
    return { buttons: [...p.querySelectorAll('button:not([hidden])')].map(box), banner: box(p) }
  }, panel)
  assert.ok(bounds.buttons.length > 0, 'at least Cancel stays available during a pursuit')
  if (phone) assert.ok(bounds.banner[3] - bounds.banner[1] <= 55, 'keep the dare and buttons on a single row')
  for (const [x,y,r,b] of bounds.buttons) {
    assert.ok(r - x >= 44 && b - y >= 44, 'reachable button')
    assert.ok(x >= 0 && y >= 0 && r <= page.viewportSize().width && b <= page.viewportSize().height)
  }
}

async function drive(car) {
  let gas = true, braking = false, boost = spot.kind === 'air', drift = false, drifted = false
  let low = 1, gained = false, combo = false, first = true, last = 0, shotRamp = false, shotChain = false
  const calls = new Set(), barks = new Set()
  await press('gas', true)
  if (boost) await press('boost', true)
  const end = Date.now() + 160000
  let state
  while (Date.now() < end) {
    await page.waitForTimeout(125)
    state = await read()
    assert.ok(!state.job && !state.nb, 'solo dare without a competing job or invitation')
    assert.equal(state.car, car)
    for (const line of state.barks ?? []) barks.add(line)
    for (const line of state.fm ?? []) calls.add(line)
    if (state.phase === 'result' || state.phase === 'hidden') break
    if (state.along > last + 20) {
      console.log(prefix, state.along, state.right, state.kmh, state.phase, state.label, state.score)
      last = state.along
    }
    if (slow && gas && state.kmh >= 56) { gas = false; await press('gas', false) }
    if (slow && !gas && state.kmh < 48 && state.along < spot.mark - 10) { gas = true; await press('gas', true) }
    if (boost && state.along >= 21) {
      boost = false
      await press('boost', false)
      if (phone) await page.waitForFunction(() => engine.alive.wheelDrive?.throttle === 1 && engine.alive.telemetry?.boosting === false,
        null, { timeout: 5000 })
    }
    if (spot.kind === 'drift' && !drifted && state.along >= entry(spot)) {
      drift = drifted = true
      gas = false
      await press('gas', false)
      await press('drift', true)
      await press('right', true)
    }
    if (drift && (Math.abs(state.right) >= 1.6 || state.kmh < 16)) {
      drift = false
      await press('right', false)
      await press('drift', false)
    }
    if (gas && state.along >= (spot.cut?.scaffold ?? spot.mark) - 1) {
      gas = false
      await press('gas', false)
      if (spot.cut) { braking = true; await press('brake', true) }
    }
    if (braking && state.kmh < 12) { braking = false; await press('brake', false) }
    if (first && state.along > 12) {
      first = false
      await shot('approach')
    }
    if (spot.cut) {
      low = Math.min(low, state.boost)
      if (state.gap && state.boost - low >= 0.1) gained = true
      if (state.chain.includes('smash') && state.chain.includes('air')) combo = true
      if (!shotRamp && state.along >= spot.mark - 22) { shotRamp = true; await shot('ramp') }
      if (!shotChain && state.along >= spot.cut.scaffold) { shotChain = true; await shot('chain') }
    }
  }
  if (braking) await press('brake', false)
  if (gas) await press('gas', false)
  if (boost) await press('boost', false)
  if (drift) { await press('right', false); await press('drift', false) }
  await shot('result')
  console.log(prefix, 'finish', state, { gained, combo, barks: [...barks], calls: [...calls] })
  assert.ok(state.phase === 'result' && state.best > 0 && /best/i.test(state.prompt), 'recorded a valid run')
  if (spot.cut) {
    assert.ok(gained && combo, 'wood earns real boost and chains into a landed stunt')
    assert.ok(state.gap > 0 && state.gap < 511)
    if (live && (state.best >= 9 || has('bark'))) {
      assert.deepEqual([...calls].filter(line => line.includes(spot.name)), ['All four wheels off the ground near ' + spot.name + '.'])
      if (has('bark')) {
        // The landing and the bank are several car lengths apart. The first
        // pedestrian within earshot may witness only the end of the chain.
        const heard = () => barks.has('Did you see that landing?') ||
          (state.label === 'BANKED' && state.score >= 1800 && barks.has('Do that again!'))
        if (!heard()) {
          await page.waitForTimeout(300) // give the bank a frame to reach the street
          for (const line of (await read()).barks ?? []) barks.add(line)
        }
        assert.ok(heard(), 'a local pedestrian reacted to the landing or the banked combo')
      }
    }
  }
  if (slow) {
    assert.ok(state.best > 0 && state.best < spot.target, 'set a first best below the target')
    assert.match(state.prompt, /new best.*(aim for|just under)/i)
    const fits = await page.locator(panel + ' .vx-event-banner-detail').evaluate(d => {
      const rect = d.getBoundingClientRect()
      return d.scrollWidth <= d.clientWidth + 1 && rect.x >= 0 && rect.right <= innerWidth
    })
    assert.ok(fits, 'both the best and target fit the screen')
  } else assert.ok(state.best >= spot.target, 'beat the target')
  const best = await page.evaluate(id => JSON.parse(engine.save.prefs.getItem('vw.free-roam.v1'))[id].best, spot.id)
  assert.ok(validGhost(best.ghost))
  assert.equal(state.ghost, 0, 'delivery still has no ghost')
  return state
}

// Count the gold pixels in the actual minimap overlay. The PB colour is
// absent on the approach and appears as soon as the next trace starts.
async function ghost() {
  return page.evaluate(() => {
    const c = document.querySelector('#minimap .mm-ov')
    if (!c?.width) return 0
    const p = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    let gold = 0
    for (let i = 0; i < p.length; i += 4) {
      // The two-pixel dashed ring is antialiased against its dark keyline.
      if (p[i] > 185 && Math.abs(p[i+1] - 0.82 * p[i]) < 17 && Math.abs(p[i+2] - 0.35 * p[i]) < 18 && p[i+3] > 180) gold++
    }
    return gold
  })
}

// Join the real street on the right shoulder. Police must be able to use
// the lane behind the scaffold, not just react to a synthetic coordinate.
async function chase() {
  const initial = await enter()
  await press('gas', true)
  await page.waitForFunction(s => {
    const a = engine.alive, [x,,z] = a.where(a.riding).at
    return (x / 10 - s.x) * s.ax + (z / 10 - s.z) * s.az >= s.mark - 42
  }, spot, { timeout: 30_000 })
  const cruiser = await page.evaluate(s => {
    const e = engine, u = s.mark - 62
    const at = [(s.x + s.ax * u - s.az * 1.7) * 10, (s.z + s.az * u + s.ax * 1.7) * 10]
    e.police.setWanted(2)
    return e.street.spawnRacer({ at, heading: Math.atan2(s.az, s.ax), emergency: 'police', speed: 110 })
  }, spot)
  assert.ok(cruiser, 'street has a lane for a following cruiser')
  await page.waitForFunction(() => engine.stunts.state.chain.some(c => c.label === 'Pursuit broken'), null, { timeout: 10_000 })
  await press('gas', false)
  const hit = await read()
  assert.equal(hit.car, initial.car)
  assert.ok(hit.wanted && !hit.job && hit.chain.includes('smash'))
  await shot('breaker')
  await page.waitForFunction(c => engine.street.policeCars(c.x, c.z, 650).some(p =>
    p.id === c.id && p.v < 5 && Math.hypot(p.x - c.x, p.z - c.z) > 10), cruiser, { timeout: 15_000 })
  assert.ok((await read()).wanted, 'a stalled cruiser buys time without clearing wanted stars')
  assert.deepEqual(errors, [])
  console.log('sf-free-roam', prefix, 'pursuit passed on', cruiser.road)
}

async function replay() {
  const initial = await enter()
  if (spot.cut) assert.ok((await lane()).every(n => n > 0), 'striped timber is present in the world')
  if (!has('rolling')) await lineUp(initial.car, true)
  const result = await drive(initial.car)
  if ((await read()).wanted) {
    assert.ok(await page.locator(panel + ' button').first().isHidden(), 'cannot warp out of a chase')
    await page.keyboard.press('e')
    assert.ok((await read()).along > 50, 'the shortcut did not teleport the pursued driver back')
    // End the chase for the separate retry test, as in sf-north-beach.
    await page.evaluate(() => engine.police.clear())
    await page.locator(panel + ' button').first().waitFor()
  }
  if (has('interrupt')) await interrupt(result)
  if (has('reload') || has('interrupt')) {
    await page.evaluate(() => engine.save.flush())
    const after = await enter(true)
    assert.deepEqual([after.gap, after.best, after.ghost], [result.gap, result.best, result.ghost])
    if (spot.cut) {
      const [left, middle, right] = await lane()
      assert.ok(left && right && !middle, 'only the broken sections stay open')
    }
  }
  const again = await read()
  await lineUp(again.car, true)
  const before = await ghost()
  await press('gas', true)
  await waitPhase('running')
  await page.waitForTimeout(800)
  let painted = await ghost()
  for (let i = 0; i < 10 && painted <= before + 10; i++) {
    await page.waitForTimeout(200)
    painted = await ghost()
  }
  await shot('ghost')
  assert.ok(painted > before + 10, 'previous PB appears on the map during retry (' + before + ' to ' + painted + ')')
  await press('gas', false)
  if (phone) await button(1)
  else await page.keyboard.press('Escape')
  await waitPhase('hidden')
  if (!phone) assert.ok(await page.locator('.esc-resume').isHidden(), 'Escape leaves the driver in play')
  const cancelled = await read()
  assert.equal(cancelled.best, result.best)
  assert.ok(!cancelled.job)
  assert.deepEqual(errors, [])
  console.log('sf-free-roam', prefix, 'ok, ghost pixels', before, painted)
}
try {
  if (pursuit) await chase()
  else await replay()
} catch (err) {
  console.error(prefix, err.message, await read().catch(() => null))
  console.error(await page.evaluate(() => ({
    loading: document.querySelector('#loading')?.getAttribute('aria-valuetext'),
    failure: document.querySelector('.vw-fail')?.innerText?.slice(0, 300),
    first: globalThis.engine?.seen?.first, whole: globalThis.engine?.seen?.whole,
  })).catch(() => null))
  await shot('failure').catch(() => {})
  throw err
}

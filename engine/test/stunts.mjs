// Driving Stunt & Combo System check (#30):
// 1. Fast deterministic unit tests of createStuntEngine (drift tiers, Big Air distance & upright
//    landing vs rollover bust, 180/360 J-turns, near-miss events, Speed Demon, x1->x5 multiplier,
//    2.8s grace timer banking, hard impact >45 cells/s COMBO BUSTED, localStorage persistence).
// 2. Real Chrome WebGPU browser check on /city?living=finecar: verifies zero HUD clutter while
//    parked/cruising, active drift combo HUD visibility & layout (no overlap with car/#card/drive-hud),
//    custom `voxelwright:nearmiss` event chaining, banking, busting, reduced-motion, and captures
//    screenshots when `--out <dir>` is passed.
//
//   node test/stunts.mjs [--unit-only] [--out dir]
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createStuntEngine } from '../page/stunts.ts'
import { createStreetRecords, streetNameAt } from '../page/street-records.ts'
import { arg, has, start, still } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ── 1. Deterministic Node unit tests ─────────────────────────────────────────
console.log('stunts unit tests')
{
  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v) } }
  const feedback = []
  const eng = createStuntEngine({ storage })
  eng.onFeedback = (kind, meta) => feedback.push({ kind, ...meta })

  const upright = [0, 0, 0, 1]
  const rolled = [1, 0, 0, 0] // 180° roll (upside down: up = -1)
  const frontOf = (yaw) => [Math.sin(yaw), 0, -Math.cos(yaw)]

  // Idle / parked / normal cruise must stay completely idle
  for (let i = 0; i < 60; i++) {
    eng.step({ driving: true, dt: 1 / 60, kmh: 50, slip: 0.05, drifting: false, feet: 4, at: [i * 2, 10, 0], rot: upright, front: [1, 0, 0] })
  }
  check(eng.state.phase === 'idle' && eng.state.score === 0, 'cruising at 50 km/h stays completely idle')

  // Drift progression: Drift -> Great Drift -> Ultimate Drift
  let x = 0
  const labelsSeen = new Set()
  for (let i = 0; i < 240; i++) {
    x += 220 * (1 / 60) // ~79 km/h
    eng.step({ driving: true, dt: 1 / 60, kmh: 85, slip: 0.9, drifting: true, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
    if (eng.state.phase === 'active') labelsSeen.add(eng.state.label)
  }
  check(
    labelsSeen.has('Drift') && labelsSeen.has('Great Drift') && labelsSeen.has('Ultimate Drift'),
    `continuous drift upgrades labels cleanly (${[...labelsSeen].join(' -> ')})`,
  )
  check(eng.state.multiplier === 1 && eng.state.driftPoints >= 1200, `active drift score ${eng.state.driftPoints} at x${eng.state.multiplier}`)

  // Stop drifting -> commits drift and starts 2.8s grace timer
  for (let i = 0; i < 15; i++) {
    x += 200 * (1 / 60)
    eng.step({ driving: true, dt: 1 / 60, kmh: 72, slip: 0.05, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
  }
  check(eng.state.phase === 'active' && !eng.state.drifting && eng.state.chain.length === 1 && eng.state.grace > 2.4, `drift committed to chain with grace timer (${eng.state.grace.toFixed(2)}s)`)

  // Chain Near Miss (matching reactive SF traffic #29 payload: speedKmh + clearance) -> bumps multiplier to x2
  const nmOk = eng.nearMiss({ speedKmh: 115, clearance: 1.4 })
  check(nmOk && eng.state.multiplier === 2 && eng.state.label === 'Near Miss', `near-miss chains onto drift and bumps multiplier to x${eng.state.multiplier}`)

  // Chain Big Air (32m horizontal jump off an SF hill, clean upright landing) -> bumps multiplier to x3
  const jumpStartX = x
  for (let i = 0; i < 72; i++) {
    // 1.2s airborne covering 32m (320 cells)
    const t = (i + 1) / 72
    const jx = jumpStartX + 320 * t
    const jy = 10 + Math.sin(t * Math.PI) * 35
    eng.step({ driving: true, dt: 1 / 60, kmh: 96, slip: 0, drifting: false, feet: 0, at: [jx, jy, 0], rot: upright, front: [1, 0, 0] })
  }
  check(eng.state.airborne && /Air/.test(eng.state.label), `mid-jump shows live airborne state ("${eng.state.label}", ${eng.state.airDistance}m)`)
  x = jumpStartX + 320
  eng.step({ driving: true, dt: 1 / 60, kmh: 96, slip: 0, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
  check(!eng.state.airborne && eng.state.label === 'Big Air 32m!' && eng.state.multiplier === 3, `clean upright 32m landing awards "${eng.state.label}" and bumps multiplier to x${eng.state.multiplier}`)

  // Chain 180° J-Turn and 360° Spin -> bumps multiplier to x4
  let yaw = 0
  const spinLabels = new Set()
  for (let i = 0; i < 65; i++) {
    yaw += (Math.PI * 2.05) / 65 // rapid ~370° spin in ~1.08s
    x += 120 * (1 / 60)
    eng.step({ driving: true, dt: 1 / 60, kmh: 45, slip: 0.75, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: frontOf(yaw) })
    spinLabels.add(eng.state.label)
  }
  check(spinLabels.has('180° J-Turn') && spinLabels.has('360° Spin!'), `rapid slide spin awards 180° J-Turn and 360° Spin! (${[...spinLabels].join(', ')})`)
  check(eng.state.multiplier === 4, `spin chained onto air bumps multiplier to x${eng.state.multiplier}`)

  // Chain Speed Demon (>130 km/h sustained 2.5s) -> bumps multiplier to x5 (capped at x5!)
  for (let i = 0; i < 160; i++) {
    x += 400 * (1 / 60)
    eng.step({ driving: true, dt: 1 / 60, kmh: 145, slip: 0, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
  }
  check(eng.state.label === 'Speed Demon' && eng.state.multiplier === 5, `sustained >130 km/h awards "${eng.state.label}" and caps multiplier at x${eng.state.multiplier}`)

  // Let grace timer (2.8s) expire cleanly -> banks points & persists localStorage records!
  for (let i = 0; i < 180; i++) {
    x += 150 * (1 / 60)
    eng.step({ driving: true, dt: 1 / 60, kmh: 60, slip: 0, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
  }
  check(eng.state.phase === 'banked' && eng.state.lastBanked > 10000, `grace timer banks combo cleanly (+${eng.state.lastBanked})`)
  check(feedback.some((f) => f.kind === 'bank'), 'banking triggers audio/UI bank feedback')

  // Verify localStorage persistence across fresh instance
  const reloaded = createStuntEngine({ storage })
  check(
    reloaded.records.bestCombo === eng.state.lastBanked && reloaded.records.longestDrift > 50 && reloaded.records.biggestJump >= 31,
    `localStorage persists bestCombo=${reloaded.records.bestCombo}, longestDrift=${reloaded.records.longestDrift}m, biggestJump=${reloaded.records.biggestJump}m`,
  )

  // Hard crash (>45 cells/s) busts active combo without banking
  const bankedBeforeBust = eng.records.totalBanked
  eng.nearMiss({ kmh: 100 })
  check(eng.state.phase === 'active' && eng.state.score > 0, 'fresh combo started before crash')
  eng.step({ driving: true, dt: 1 / 60, kmh: 80, slip: 0.1, drifting: false, feet: 4, at: [x + 2, 10, 0], rot: upright, front: [1, 0, 0], impacts: [62] })
  check(eng.state.phase === 'busted' && eng.state.label === 'COMBO BUSTED', `hard crash (62 cells/s) triggers "${eng.state.label}"`)
  check(eng.records.totalBanked === bankedBeforeBust, 'busted combo does not add to banked score')

  // Upside-down jump landing busts active combo
  eng.resetSession()
  check(!eng.nearMiss({ kmh: 90 }), 'reset rejects a late near miss before the next driving sample')
  eng.step({ driving: true, dt: 1 / 60, kmh: 90, slip: 0, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
  eng.nearMiss({ kmh: 90 })
  for (let i = 0; i < 30; i++) {
    eng.step({ driving: true, dt: 1 / 60, kmh: 80, slip: 0, drifting: false, feet: 0, at: [x + i * 3, 25, 0], rot: rolled, front: [1, 0, 0] })
  }
  eng.step({ driving: true, dt: 1 / 60, kmh: 80, slip: 0, drifting: false, feet: 4, at: [x + 95, 10, 0], rot: rolled, front: [1, 0, 0] })
  check(eng.state.phase === 'busted' && eng.state.label === 'COMBO BUSTED', 'upside-down landing busts active combo')
}

// #1455. Feed driving frames to the real scorer, then inspect the save and a fresh driver's map.
console.log('street records and personal ghost')
{
  const key = 'vw.street-records.v1'
  const store = new Map()
  const prefs = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  // A MAP1 segment of Columbus Avenue in North Beach, in metres. Keep Node checks independent of dist-sf.
  const map = {
    nodes: [51611.67, 65907.98, 51683.53, 65970.34], edgeA: [0], edgeB: [1], edgeName: [0],
    names: ['Columbus Avenue'], roadGrid: { cell: 100, gx0: 516, gz0: 659, nx: 1, nz: 1, off: [0, 1], list: [0] },
  }
  const columbus = streetNameAt(map, 516476, 659392)
  check(columbus === 'Columbus Avenue' && !streetNameAt(map, 516476, 658392) && !streetNameAt(null, 0, 0),
    'street lookup snaps world cells to a named road only within 18 m, with no label fallback')

  const banks = []
  const stale = createStreetRecords(undefined, prefs)
  const book = createStreetRecords((r, score) => banks.push({ ...r, score }), prefs)
  const core = createStuntEngine({ storage: null })
  book.attach(core)
  let x = 516117, street = columbus
  const frame = (n, extra = {}, skip = false) => {
    for (let i = 0; i < n; ++i) {
      x += 10
      if (!skip) book.update(0.05, x, 10, 659080, Math.PI / 2, street)
      core.step({ driving: true, dt: 0.05, kmh: 72, slip: 0.8, drifting: false, feet: 4,
        at: [x, 10, 659080], rot: [0, 0, 0, 1], front: [1, 0, 0], ...extra })
    }
  }
  const drift = n => frame(n, { drifting: true })
  book.start()
  drift(20)
  street = 'Stockton Street'
  frame(5)
  frame(12, { feet: 0 })
  frame(1)
  check(!banks.length && !store.has(key) && !book.records.length, 'drift and landed jump stay pending through grace')
  street = 'Broadway'
  frame(60)
  const first = banks[0]
  check(banks.length === 1 && first?.street === 'Stockton St' && first.biggestJump === 12 && first.longestDrift === 0
    && first.score === core.state.lastBanked && first.score === book.bestCombo && first.score === first.bestCombo
    && book.records[1]?.street === 'Columbus Ave' && book.records[1].longestDrift === 20 && !book.records[1].bestCombo,
    'clean timed bank credits the drift, jump and combo at their scoring streets, never the road reached in grace')
  street = 'COLUMBUS AVE'
  drift(10)
  frame(64)
  check(banks.length === 2 && book.records.length === 2 && book.records[0]?.longestDrift === 20
    && book.records[0]?.bestCombo === 121 && book.bestCombo === first.score, 'map aliases share records and a smaller bank cannot overwrite a best')
  const reloaded = createStreetRecords(() => banks.push(null), prefs)
  check(JSON.stringify(reloaded.records) === JSON.stringify(book.records) && banks.length === 2 && !reloaded.bestCombo,
    'reload keeps the anonymous history without replaying a prize or restoring run progress')

  const kept = store.get(key)
  for (const [reason, interrupt] of [
    ['hard hit', () => frame(1, { impacts: [62] })], ['reset', () => core.resetSession()],
    ['manual bank', () => core.bank()], ['dismount', () => core.stepIdle(0.05, true)],
    ['stale sample', () => frame(1, {}, true)], ['teleport', () => { x += 10000; frame(1) }],
    ['retry', () => book.start()], ['cancel', () => book.cancel()],
  ]) {
    book.start()
    drift(30)
    frame(5)
    interrupt()
    frame(64)
    check(store.get(key) === kept && banks.length === 2 && !book.bestCombo, reason + ' drops pending distance, combo and street prize')
  }
  for (street of ['', 'Unnamed Road', '123 Stockton St', 'Columbus Ave · 626 Vallejo St']) {
    drift(30)
    street = 'Broadway'
    frame(64)
  }
  check(store.get(key) === kept && banks.length === 2, 'unnamed segments, addresses and HUD strings cannot mint a named record')
  book.start()
  frame(1, { kmh: 0 })
  core.nearMiss({ speedKmh: 180, clearance: 0.5 })
  frame(60)
  check(!book.bestCombo && store.get(key) === kept && banks.length === 2, 'a parked near-miss event cannot mint a street prize')
  book.cancel()
  drift(30)
  frame(5)
  book.dismount()
  core.stepIdle(0.05, true)
  check(core.state.phase === 'banked' && core.state.lastBanked > 0 && store.get(key) === kept && banks.length === 2,
    'free-roam dismount keeps the global bank but drops pending street prizes')
  for (let i = 0; i < 140; i++) {
    street = (i + 1) + 'th Ave'
    drift(10)
    frame(64)
  }
  check(book.records.length === 128 && book.records[0]?.street === '140th Ave' && !book.records.some(r => r.street === '1th Ave')
    && !book.bestCombo && banks.length === 142, 'free roam banks once per chain and keeps 128 recent streets outside trial progress')

  // The real layer draws into the caller's clipped canvas. Read its projected marker and bearing.
  const draw = (run, behind = false, offset = 0) => {
    const drawn = { count: 0 }
    const noop = () => {}
    const ctx = { save: noop, restore: noop, beginPath: noop, arc: noop, fill: noop, stroke: noop, setLineDash: noop,
      moveTo: noop, lineTo: noop, closePath: noop, roundRect: noop, translate: (x, y) => { drawn.xy = [x, y] },
      rotate: a => { drawn.angle = a } }
    run.mapLayer(ctx, {
      width: 140, height: 70, yaw: 0, northX: 70, northY: 8.3,
      project: (x, z) => { drawn.count++; return behind ? null : [70 + x - 51611.7 + offset, 35 + z - 65908] },
      label: (text, x, y) => { drawn.text = text; drawn.label = [x, y] },
    })
    return drawn
  }
  const drive = (run, n) => {
    for (let i = 0; i < n; i++) run.update(0.1, 516117 + i * 8, 15, 659080 + i * 6, (i < 2 ? 179 : -179) * Math.PI / 180, columbus)
  }
  book.start()
  drive(book, 30)
  book.update(0.05, 516353, 15, 659257, -3, columbus)
  check(!book.bestSeconds && !draw(book).count, 'first run has no phantom rival')
  book.finish()
  book.finish()
  check(!book.running && book.seconds === 3.05 && book.bestSeconds === 3.05 && !draw(book).count, 'one successful finish keeps precise play time and stops capture')
  let sink
  stale.attach({ setStreetStunts(s) { sink = s }, resetSession() { sink?.settle(0) } })
  sink.award('Lombard Street', 'drift', 32)
  sink.settle(250)
  stale.start()
  drive(stale, 50)
  stale.finish()
  const run = createStreetRecords(undefined, prefs)
  check(run.bestSeconds === 3.05 && run.records.some(r => r.street === '140th Ave') &&
    run.records.some(r => r.street === 'Lombard St' && r.longestDrift === 32),
    'a bank and slower finish in a stale tab retain other streets and the faster ghost')
  run.start()
  drive(run, 3)
  const a = draw(run), b = draw(run, true)
  check(a.text === 'PB' && a.count === 1 && Math.abs(a.xy[0] - 71.6) < 1e-6 && Math.abs(a.xy[1] - 36.2) < 1e-6
    && Math.abs(Math.abs(a.angle) - Math.PI) < 1e-6, 'reloaded ghost interpolates between points, turns through ±π, and converts cells to map metres')
  check(b.text === 'PB' && b.xy.every((v, i) => v >= 15 && v <= [125, 55][i]), 'a rival behind the camera keeps a visible rim marker')
  check(Math.hypot(b.xy[0] - 70, b.xy[1] - 8.3) >= 20, 'the compass cannot obscure a northbound rival')
  check(draw(run, false, -25).label[0] < 40, 'a rival on the left keeps its legend away from the player')
  const beforeReset = store.get(key)
  stale.forgetRun()
  check(!draw(run).count && run.running, 'a reset in another tab drops the active ghost but keeps recording')
  store.set(key, beforeReset)
  run.cancel()
  run.finish()
  check(!run.running && !draw(run).count && !run.seconds && run.bestSeconds === 3.05, 'cancel removes the ghost and prevents a late finish')
  run.start()
  drive(run, 30)
  run.update(0.025, 516351, 15, 659255, -3, columbus)
  const end = draw(run)
  check(end.count === 1 && Math.abs(end.xy[0] - 93.4) < 1e-6, 'a partial final interval interpolates all the way to the finish')
  run.update(0.05, 516354, 15, 659258, -3, columbus)
  check(!draw(run).count, 'the rival stops at its own finish while the player still drives')
  run.finish()
  check(run.bestSeconds === 3.05, 'a slower delivery cannot replace the personal best')
  for (const bad of [NaN, Infinity, -1, 3]) {
    run.start()
    drive(run, 16)
    run.update(bad, 516247, 15, 659177, 0, columbus)
    run.finish()
    check(!run.running && run.bestSeconds === 3.05, 'invalid frame time ' + bad + ' cannot create a faster record')
  }
  run.start()
  drive(run, 16)
  run.update(0.05, 519999, 15, 659999, 0, columbus)
  run.finish()
  run.start()
  for (let i = 0; i < 20; i++) run.update(0.1, 516117, 15, 659080, 0, columbus)
  run.finish()
  check(run.bestSeconds === 3.05, 'teleported and stationary finishes cannot overwrite a real path')
  run.start()
  drive(run, 18)
  run.finish()
  check(createStreetRecords(undefined, prefs).bestSeconds === 1.8, 'a faster genuine run replaces the saved path')
  run.start()
  drive(run, 11)
  run.finish()
  run.start()
  drive(run, 11)
  check(run.seconds < run.bestSeconds && !draw(run).count, 'the exact finish frame clears the ghost despite fractional time steps')
  const good = JSON.parse(store.get(key))
  good.ghost.path[3] += 50000
  good.records.push({ street: 'Stockton St', bestCombo: -1, longestDrift: 0, biggestJump: 0 })
  store.set(key, JSON.stringify(good))
  const broken = createStreetRecords(undefined, prefs)
  check(!broken.bestSeconds && !broken.records.some(r => r.bestCombo < 0), 'corrupt path and invalid street scores are discarded on read')
  for (const [bad, raw] of [['broken JSON', '{'], ['oversized', ' '.repeat(100001)], ['null', 'null']]) {
    store.set(key, raw)
    const empty = createStreetRecords(undefined, prefs)
    check(!empty.bestSeconds && !empty.records.length, bad + ' history safely starts empty')
  }
  store.clear()
  const bounded = createStreetRecords(undefined, prefs)
  bounded.start()
  drive(bounded, 6000)
  bounded.finish()
  check(bounded.bestSeconds === 600 && store.get(key)?.length < 60000, 'ten minutes at 10 fps fits under 60 KB with fixed 5 Hz samples')
  store.clear()
  const tooLong = createStreetRecords(undefined, prefs)
  tooLong.start()
  drive(tooLong, 6002)
  tooLong.finish()
  check(!tooLong.bestSeconds && !store.has(key), 'over-limit run never saves a truncated trace')
}

if (has('unit-only')) {
  console.log(failures.length ? `FAILED (${failures.length})` : 'stunts unit tests ok')
  process.exit(failures.length ? 1 : 0)
}

// ── 2. Real Chrome WebGPU browser check ──────────────────────────────────────
console.log('\nstunts browser check (/city?living=finecar)')
const out = arg('out', '') && resolve(arg('out', ''))
if (out) await mkdir(out, { recursive: true })
const { city, check: bCheck, failures: bFailures, finish } = await start()
try {
  const page = await city('fire=0&people=0&living=finecar', { size: [1280, 720], dpr: 1 })
  await still(page)
  await page.waitForFunction(() => globalThis.engine?.stunts && globalThis.engine.alive.things.length === 1 && globalThis.engine.alive.where(globalThis.engine.alive.things[0]), null, { timeout: 30_000 })

  // Mount the car and confirm stunt HUD is completely hidden when parked
  await page.evaluate(() => {
    const e = globalThis.engine
    e.alive.mount(e.alive.things[0])
  })
  await page.waitForFunction(() => !!globalThis.engine.alive.riding, null, { timeout: 5000 })
  await page.waitForTimeout(300)

  const parkedVis = await page.evaluate(() => {
    const el = document.querySelector('[data-panel="stunts"]')
    return { exists: !!el, display: el ? getComputedStyle(el).display : null, state: globalThis.engine.stunts.state.phase }
  })
  bCheck(parkedVis.exists && parkedVis.display === 'none' && parkedVis.state === 'idle', `parked in car: [data-panel="stunts"] is completely hidden (display=${parkedVis.display})`)
  if (out) await page.screenshot({ path: join(out, '01-parked.png') })

  // Accelerate down the open street, then kick into a real drift with W + Space + A!
  await page.keyboard.down('KeyW')
  await page.waitForTimeout(1900)
  await page.keyboard.down('Space')
  await page.keyboard.down('KeyA')
  await page.waitForFunction(() => globalThis.engine.stunts.state.phase === 'active' && globalThis.engine.stunts.state.drifting, null, { timeout: 6000 }).catch(() => {})
  await page.waitForTimeout(180)
  const driftOnly = await page.evaluate(() => ({ state: globalThis.engine.stunts.state, tel: globalThis.engine.alive.telemetry }))
  if (out) await page.screenshot({ path: join(out, '02a-active-drift.png') })
  // Release steering/throttle right away so the car coasts cleanly in the street instead of hitting the kerbside wall.
  await page.keyboard.up('KeyA')
  await page.keyboard.up('Space')
  await page.keyboard.up('KeyW')
  await page.waitForTimeout(260)

  // Dispatch a real `voxelwright:nearmiss` custom event within the 2.8s grace window to verify event wiring + x2 combo multiplier!
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('voxelwright:nearmiss', { detail: { kmh: 112 } }))
  })
  await page.waitForTimeout(100)

  const activeInfo = await page.evaluate(() => {
    const e = globalThis.engine
    const panel = document.querySelector('[data-panel="stunts"]')
    const card = document.querySelector('#card')
    const hud = document.querySelector('#hud')
    const driveHud = document.querySelector('[data-panel="drive-hud"]')
    const r = panel.getBoundingClientRect()
    const meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    const cardOverlap = card && !card.hidden ? meets(r, card.getBoundingClientRect()) : false
    const hudOverlap = hud && getComputedStyle(hud).display !== 'none' ? meets(r, hud.getBoundingClientRect()) : false
    const dhOverlap = driveHud && getComputedStyle(driveHud).display !== 'none' ? meets(r, driveHud.getBoundingClientRect()) : false
    return {
      display: getComputedStyle(panel).display,
      state: e.stunts.state,
      rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) },
      cardOverlap,
      hudOverlap,
      dhOverlap,
      text: panel.textContent.trim(),
    }
  })
  if (out) await page.screenshot({ path: join(out, '02-active-combo.png') })

  bCheck(driftOnly.state.phase === 'active' && driftOnly.state.driftPoints > 0, `real driving drift activates stunt HUD (driftPts=${driftOnly.state.driftPoints}, kmh=${Math.round(driftOnly.tel?.kmh ?? 0)})`)
  bCheck(activeInfo.display === 'flex' && activeInfo.state.phase === 'active' && activeInfo.state.score > 0, `real drift + nearmiss shows active combo HUD ("${activeInfo.text}", mult x${activeInfo.state.multiplier})`)
  bCheck(activeInfo.state.multiplier >= 2, `chaining nearmiss onto drift bumps multiplier (x${activeInfo.state.multiplier})`)
  bCheck(!activeInfo.cardOverlap && !activeInfo.hudOverlap && !activeInfo.dhOverlap && activeInfo.rect.top >= 18 && activeInfo.rect.bottom < 160, `stunts HUD sits cleanly in top-center sky (${JSON.stringify(activeInfo.rect)}, overlaps: card=${activeInfo.cardOverlap}, hud=${activeInfo.hudOverlap}, driveHud=${activeInfo.dhOverlap})`)

  // Let grace timer (2.8s) bank the combo cleanly
  await page.waitForFunction(() => globalThis.engine.stunts.state.phase === 'banked', null, { timeout: 6000 }).catch(() => {})
  const bankedInfo = await page.evaluate(() => ({
    state: globalThis.engine.stunts.state,
    stored: globalThis.engine.save.prefs.getItem('voxelwright.stunts.v1'),
    text: document.querySelector('[data-panel="stunts"]').textContent.trim(),
  }))
  if (out) await page.screenshot({ path: join(out, '03-banked.png') })
  bCheck(bankedInfo.state.phase === 'banked' && bankedInfo.state.lastBanked > 0 && !!bankedInfo.stored, `combo banks cleanly and persists to localStorage ("${bankedInfo.text}")`)

  // Wait for banked banner to fade out completely back to display: none
  await page.waitForFunction(() => globalThis.engine.stunts.state.phase === 'idle', null, { timeout: 4000 }).catch(() => {})
  const afterBankDisplay = await page.evaluate(() => getComputedStyle(document.querySelector('[data-panel="stunts"]')).display)
  bCheck(afterBankDisplay === 'none', `after banking, stunts HUD hides completely again (display=${afterBankDisplay})`)

  // Trigger a fresh combo + bust and verify COMBO BUSTED state
  const bustedInfo = await page.evaluate(async () => {
    // (One pass is counted and not announced, #2591: a run worth saying is what a bust is shown for.)
    for (let i = 0; i < 4; i++) { window.dispatchEvent(new CustomEvent('voxelwright:nearmiss', { detail: { kmh: 160 } })); await new Promise((done) => setTimeout(done, 450)) }
    globalThis.engine.stunts.bust()
    const el = document.querySelector('[data-panel="stunts"]')
    return { state: globalThis.engine.stunts.state.phase, label: globalThis.engine.stunts.state.label, display: getComputedStyle(el).display, text: el.textContent.trim() }
  })
  if (out) await page.screenshot({ path: join(out, '04-busted.png') })
  bCheck(bustedInfo.state === 'busted' && bustedInfo.label === 'COMBO BUSTED' && bustedInfo.display === 'flex', `bust state renders cleanly ("${bustedInfo.text}")`)

  // Verify prefers-reduced-motion disables bounce animation
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reducedAnim = await page.evaluate(() => {
    const el = document.querySelector('[data-panel="stunts"]')
    el.classList.add('pop')
    return getComputedStyle(el).animationName
  })
  bCheck(reducedAnim === 'none', `prefers-reduced-motion disables pop animation (animationName=${reducedAnim})`)

  for (const f of failures) bFailures.push(f)
} catch (e) {
  bFailures.push(String(e.stack ?? e))
}
await finish('stunts')

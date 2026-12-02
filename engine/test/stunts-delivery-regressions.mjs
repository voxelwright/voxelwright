// Scenario regression checks for #411 (delivery & stunts) and #397 (delivery storefront normal).
// Plays each mechanic through its real interruption or edge state in Node without a browser:
//   1. delivery onCrashEvent: filters out non-ridden crashes and uses cells/s without * 10
//   2. delivery alive.struck: keeps hearing impacts after the 64-entry ring reaches capacity
//   3. stunts onCrash: ignores crashes of other vehicles and busts on ridden vehicle crashes
//   4. stunts Speed Demon: stays active past 2.8 s grace so the 3.0 s repeat fires on sustained >130 km/h
//   5. stunts overturned car: never counts upside-down time as Big Air and busts after 0.5 s inverted
//   6. delivery interactHangout: caps payouts to once per spot per shift and never calls generateOffer
//   7. delivery play clock: pauses offer expiry, order deadlines and follow-ups during wall-clock pauses
//   8. stunts reset(): clears wasRidingId/session so Reset + alive.forget() never banks a live combo
//   9. delivery pickDropoffFrom: preserves (0, ±1) storefront normals instead of turning them into (1, ±1)
//
//   node engine/test/stunts-delivery-regressions.mjs
import assert from 'node:assert/strict'

// Minimal browser-event & DOM shim for `delivery.ts` and `stunts.ts` in Node.
const eventBus = new EventTarget()
const makeEl = (tag = 'div') => {
  const attrs = new Map()
  const classes = new Set()
  return {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    hidden: false,
    dataset: {},
    style: { transform: '' },
    offsetWidth: 0,
    children: [],
    setAttribute(k, v) { attrs.set(k, String(v)) },
    removeAttribute(k) { attrs.delete(k) },
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = [...nodes] },
    remove() {},
    classList: {
      add(...cs) { for (const c of cs) classes.add(c) },
      remove(...cs) { for (const c of cs) classes.delete(c) },
      toggle(c, on) { if (on) classes.add(c); else classes.delete(c) },
    },
  }
}

globalThis.window = eventBus
globalThis.addEventListener = eventBus.addEventListener.bind(eventBus)
globalThis.removeEventListener = eventBus.removeEventListener.bind(eventBus)
globalThis.dispatchEvent = eventBus.dispatchEvent.bind(eventBus)
globalThis.document = {
  createElement: (tag) => makeEl(tag),
  getElementById: () => null,
}

const { createDeliveryEngine } = await import('../page/delivery.ts')
const { createStuntEngine, stunts } = await import('../page/stunts.ts')

let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed++
  console.log(`  ok   ${msg}`)
}

const upright = [0, 0, 0, 1]
const rolled = [1, 0, 0, 0] // 180 deg roll -> up = -1

const makeDeliveryHarness = ({ places = null, riding = null, struck = [] } = {}) => {
  const notices = []
  let ridingRef = riding
  let pos = [500, 10, 500]
  const alive = {
    get riding() { return ridingRef },
    set riding(v) { ridingRef = v },
    struck,
    telemetry: { kmh: 25, slip: 0, drifting: false },
    where(t) {
      if (!t) return null
      return { at: pos, rot: upright, front: [1, 0, 0] }
    },
  }
  const hud = {
    notice(msg) { notices.push(msg) },
    panel() { return makeEl('div') },
    cue() { return { remove() {} } },
  }
  const phone = {
    setStatusChip() {},
    notify() {},
    dismissNotification() {},
  }
  const pieces = {
    add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } },
  }
  const interiors = { active: false, currentPlace: null, setTask() {}, enter() {} }
  const land = {
    ground_at: () => 10,
    feet_at: () => 10,
    top_at: () => 10,
    world_kind: () => 4, // sidewalk/concrete
  }
  const ctrl = createDeliveryEngine({
    land,
    alive,
    hud,
    pieces,
    phone,
    interiors,
    map: () => null,
    street: () => null,
    places: () => places,
    player: () => ({ x: 50, y: 1, z: 50, yaw: 0, driving: !!ridingRef, onFoot: !ridingRef }),
    engaged: () => true,
    sound: () => null,
    hour: () => 12,
  })
  return { ctrl, alive, notices, setPos: (p) => { pos = p } }
}

const makeScooter = (id = 7) => ({
  id,
  alive: true,
  controls: 'drive',
  size: [18, 12, 8],
  state: { feet: 4 },
  motor: { feet: [0, 0, 0, 0] },
})

console.log('1. Delivery onCrashEvent: ridden filter and cells/s scale (#411 item 1)')
{
  const scooter = makeScooter(7)
  const { ctrl } = makeDeliveryHarness({ riding: scooter })
  ctrl.startShift()
  const ord = ctrl.generateOffer({ pizza: true })
  assert.ok(ctrl.acceptOffer(ord.id))
  ord.delayRemaining = 0
  assert.ok(ctrl.collectOrder(ord.id))
  assert.ok(ctrl.cargo.items.length > 0, 'order loaded cargo items')
  ctrl.frame(1 / 60, 0.016)
  // Seal any drinks and place items into slots so bump damage is deterministic across order RNG.
  for (const it of ctrl.cargo.items) {
    if (it.isLiquid) ctrl.sealCargoItem(it.id)
  }
  ctrl.cargo.items[0] && ctrl.cargo.moveItem(ctrl.cargo.items[0].id, 0, 0)
  const before = ctrl.cargo.items.map((i) => i.integrity)

  // Another car crashes elsewhere (explicit ridden: false, distant at, and mismatched thingId).
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 95, at: [500, 10, 500], ridden: false } }))
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 95, at: [900, 10, 900] } }))
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 95, at: [500, 10, 500], thingId: 99 } }))
  ok(
    ctrl.cargo.items.every((it, idx) => it.integrity === before[idx]),
    'non-ridden street crashes cause zero cargo damage',
  )

  // Walking-pace bump (20 cells/s = 2.0 m/s) in the ridden scooter: modest bump (~7-18%), never ~81% (* 10 bug).
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 20, at: [500, 10, 500], ridden: true, thingId: 7 } }))
  const worstLoss = Math.max(...ctrl.cargo.items.map((it, idx) => before[idx] - it.integrity))
  ok(worstLoss > 0 && worstLoss <= 25, `walking-pace ridden bump (20 cells/s) deals modest damage (${worstLoss}%, not ~81%)`)
  ctrl.destroy()
}

console.log('2. Delivery alive.struck ring buffer past 64 entries (#411 item 2)')
{
  const scooter = makeScooter(7)
  const struck = []
  const { ctrl } = makeDeliveryHarness({ riding: scooter, struck })
  ctrl.startShift()
  const ord = ctrl.generateOffer({ pizza: true })
  assert.ok(ctrl.acceptOffer(ord.id))
  ord.delayRemaining = 0
  assert.ok(ctrl.collectOrder(ord.id))
  ctrl.frame(1 / 60, 0.016)

  // Fill alive.struck to its 64-item ring cap with unrelated rubble/other-body hits.
  for (let i = 0; i < 64; i++) {
    struck.push({ a: 99, b: 100, speed: 50, at: [0, 0, 0], flags: 1 })
  }
  ctrl.frame(1 / 60, 0.032)
  // Advance past the 350 ms impact debounce.
  for (let i = 0; i < 25; i++) ctrl.frame(1 / 60, 0.032 + i / 60)
  const before = ctrl.cargo.items.map((i) => i.integrity)

  // Ring rolls over: drop oldest, push a new hard hit on the ridden vehicle while keeping length === 64!
  struck.shift()
  struck.push({ a: 7, b: 0, speed: 65, at: [510, 10, 500], flags: 1 })
  assert.equal(struck.length, 64)
  ctrl.frame(1 / 60, 0.5)
  const lost = Math.max(...ctrl.cargo.items.map((it, idx) => before[idx] - it.integrity))
  ok(lost > 0, `65th impact in 64-capped struck ring still damages cargo (-${lost}%)`)
  ctrl.destroy()
}

console.log('3. Stunts onCrash ignores non-ridden crashes and busts on ridden crash (#411 item 3)')
{
  const scooter = makeScooter(7)
  let ridingRef = scooter
  const alive = {
    get riding() { return ridingRef },
    set riding(v) { ridingRef = v },
    struck: [],
    telemetry: { kmh: 85, slip: 0.1, drifting: false },
    where: () => ({ at: [500, 10, 500], rot: upright, front: [1, 0, 0] }),
  }
  const hud = { panel: () => makeEl('div'), notice() {} }
  const s = stunts({ alive, hud })
  s.frame(1 / 60)
  assert.ok(s.nearMiss({ kmh: 110 }))
  assert.equal(s.state.phase, 'active')

  // Unrelated crashes must NOT bust the player's combo.
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500], ridden: false } }))
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [900, 10, 900] } }))
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500], thingId: 99 } }))
  ok(s.state.phase === 'active', 'non-ridden street crashes do not bust an active stunt combo')

  // Player's own hard crash MUST bust the combo.
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500], ridden: true, thingId: 7 } }))
  ok(s.state.phase === 'busted', 'ridden vehicle hard crash busts the stunt combo')
  s.destroy()
}

console.log('4. Stunts Speed Demon repeats during a sustained >130 km/h run (#411 item 4)')
{
  const eng = createStuntEngine({ storage: null })
  let x = 0
  let bankedMidRun = false
  // Hold 150 km/h for 6.2 s: first Speed Demon at 2.5 s, second at 5.5 s (past old 2.8 s grace expiry at 5.3 s).
  for (let i = 0; i < 372; i++) {
    x += (150 / 0.36) * (1 / 60)
    eng.step({ driving: true, dt: 1 / 60, kmh: 150, slip: 0, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
    if (eng.state.phase === 'banked') bankedMidRun = true
  }
  const speedCount = eng.state.chain.filter((e) => e.kind === 'speed').length
  ok(!bankedMidRun && eng.state.phase === 'active' && speedCount >= 2, `sustained >130 km/h stays active and repeats Speed Demon (${speedCount} awards)`)

  // Slow down -> grace expires and banks both Speed Demon awards cleanly.
  for (let i = 0; i < 190; i++) {
    x += (60 / 0.36) * (1 / 60)
    eng.step({ driving: true, dt: 1 / 60, kmh: 60, slip: 0, drifting: false, feet: 4, at: [x, 10, 0], rot: upright, front: [1, 0, 0] })
  }
  ok(eng.state.phase === 'banked' && eng.state.lastBanked >= 650, `slowing below 130 km/h banks accumulated Speed Demon combo (+${eng.state.lastBanked})`)
}

console.log('5. Stunts overturned car is never airborne and busts after 0.5 s (#411 item 5)')
{
  const eng = createStuntEngine({ storage: null })
  // Roll over on flat ground from idle, stay upside down 1.5 s, then roll back upright.
  let sawAir = false
  for (let i = 0; i < 90; i++) {
    eng.step({ driving: true, dt: 1 / 60, kmh: 10, slip: 0, drifting: false, feet: 0, at: [100 + i * 0.2, 10, 0], rot: rolled, front: [1, 0, 0] })
    if (eng.state.airborne) sawAir = true
  }
  // Right the car back onto 4 wheels.
  eng.step({ driving: true, dt: 1 / 60, kmh: 10, slip: 0, drifting: false, feet: 4, at: [120, 10, 0], rot: upright, front: [1, 0, 0] })
  ok(!sawAir && eng.state.phase === 'idle' && eng.state.score === 0, 'overturned car from idle never shows airborne and gets 0 Big Air payout when righted')

  // Active combo flipped upside down busts after >0.5 s without waiting for wheels to touch.
  eng.step({ driving: true, dt: 1 / 60, kmh: 80, slip: 0, drifting: false, feet: 4, at: [130, 10, 0], rot: upright, front: [1, 0, 0] })
  assert.ok(eng.nearMiss({ kmh: 100 }))
  assert.equal(eng.state.phase, 'active')
  for (let i = 0; i < 36; i++) {
    eng.step({ driving: true, dt: 1 / 60, kmh: 20, slip: 0, drifting: false, feet: 0, at: [135, 10, 0], rot: rolled, front: [1, 0, 0] })
  }
  ok(eng.state.phase === 'busted', 'active combo busts after >0.5 s overturned on roof')
}

console.log('6. Delivery interactHangout caps likes and does not spawn offers (#411 item 6)')
{
  const { ctrl } = makeDeliveryHarness()
  ctrl.startShift()
  const spot = ctrl.hangouts[0]
  const offersBefore = ctrl.offers.length
  const likesBefore = ctrl.profile.likes

  const first = ctrl.interactHangout(spot.id)
  ok(first !== null && first.likes > 0 && ctrl.profile.likes === likesBefore + first.likes, `first hangout tap pays +${first?.likes} likes`)
  ok(ctrl.offers.length === offersBefore, `interactHangout does not call generateOffer (offers=${ctrl.offers.length})`)

  const likesAfterFirst = ctrl.profile.likes
  const second = ctrl.interactHangout(spot.id)
  ok(second === null && ctrl.profile.likes === likesAfterFirst, 'second tap on the same hangout in the same shift pays 0 likes')
  ctrl.destroy()
}

console.log('7. Delivery deadlines & offers freeze while paused / hidden / in map (#411 item 7)')
{
  const realPerfNow = performance.now.bind(performance)
  let wallOffset = 0
  performance.now = () => realPerfNow() + wallOffset
  try {
    const { ctrl } = makeDeliveryHarness()
    ctrl.startShift()
    const offerA = ctrl.offers[0]
    const offerB = ctrl.generateOffer({ pizza: true })
    assert.ok(ctrl.acceptOffer(offerB.id))
    offerB.delayRemaining = 0
    assert.ok(ctrl.collectOrder(offerB.id))

    // Play for 1 second.
    for (let i = 0; i < 60; i++) ctrl.frame(1 / 60, i / 60)
    const remBeforePause = ctrl.orderRemainingSeconds(offerB.id)

    // Simulate a 3-minute pause (wall clock jumps +180 s, frame() does not run).
    wallOffset += 180_000
    // Resume with one frame.
    ctrl.frame(1 / 60, 181)

    ok(ctrl.offers.some((o) => o.id === offerA.id), 'pending offer survives a 180 s wall-clock pause')
    const remAfterPause = ctrl.orderRemainingSeconds(offerB.id)
    ok(Math.abs(remBeforePause - remAfterPause) < 0.2, `order remaining time stays frozen across 180 s pause (${remBeforePause.toFixed(1)}s -> ${remAfterPause.toFixed(1)}s)`)
    const receipt = ctrl.deliverOrder(offerB.id)
    ok(receipt !== null && receipt.timeBonus > 0, `delivering right after 180 s pause still earns timeBonus ($${receipt?.timeBonus})`)
    ctrl.destroy()
  } finally {
    performance.now = realPerfNow
  }
}

console.log('8. Stunts reset() discards active combo without banking on alive.forget() (#411 item 8)')
{
  const scooter = makeScooter(7)
  let ridingRef = scooter
  const alive = {
    get riding() { return ridingRef },
    set riding(v) { ridingRef = v },
    struck: [],
    telemetry: { kmh: 95, slip: 0.4, drifting: true },
    where: () => ({ at: [500, 10, 500], rot: upright, front: [1, 0, 0] }),
  }
  const hud = { panel: () => makeEl('div'), notice() {} }
  const s = stunts({ alive, hud })
  for (let i = 0; i < 30; i++) s.frame(1 / 60)
  assert.ok(s.nearMiss({ kmh: 110 }))
  assert.equal(s.state.phase, 'active')

  // Simulate Reset: stuntHud.reset() runs before alive.forget() clears alive.riding.
  s.reset()
  alive.riding = null
  s.frame(1 / 60)
  ok(s.state.phase === 'idle' && s.records.totalBanked === 0, 'stunts.reset() before alive.forget() discards live combo with 0 banked')
  s.destroy()
}

console.log('9. Delivery storefront dropoff preserves (0, 1) normal (#397 nit)')
{
  const places = {
    styles: [],
    shops: [
      { n: 'North Face Cafe', c: 'coffee', x: 50, z: 320, nx: 0, nz: 1, w: 6, h: 4, a: '100 Lombard St', s: 0 },
      { n: 'South Face Bistro', c: 'restaurant', x: 50, z: 620, nx: 0, nz: -1, w: 6, h: 4, a: '200 Chestnut St', s: 0 },
    ],
  }
  const { ctrl } = makeDeliveryHarness({ places })
  let sawStorefrontDrop = 0
  for (let i = 0; i < 40; i++) {
    const ord = ctrl.generateOffer()
    if (ord.dropoff.address.includes('Lombard') || ord.dropoff.address.includes('Chestnut')) {
      sawStorefrontDrop++
      const len = Math.hypot(ord.dropoff.roadNx ?? 0, ord.dropoff.roadNz ?? 0)
      assert.ok(Math.abs(ord.dropoff.roadNx ?? 9) < 1e-6, `expected roadNx=0 for (0, ±1) storefront, got ${ord.dropoff.roadNx}`)
      assert.ok(Math.abs(len - 1) < 1e-6, `expected unit normal length 1, got ${len}`)
    }
  }
  ok(sawStorefrontDrop > 0, `checked ${sawStorefrontDrop} (0, ±1) storefront dropoffs: roadNx stays 0 and normal length stays 1`)
  ctrl.destroy()
}

console.log(`stunts-delivery-regressions: ${passed} checks passed`)

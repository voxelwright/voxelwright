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
//  12. stunts beached car: no wheel down but its hull touching (LIVE touches) is never airborne (#333)
//  13. stunts score text: commas as en-US writes them, with no Intl formatter on the frame (#958)
//
//   node games/voxels-world/test/stunts-delivery-regressions.mjs
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'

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
    getAttribute(k) { return attrs.get(k) ?? null },
    querySelector: () => makeEl(),
    querySelectorAll: () => [makeEl('button'), makeEl('button')],
    setAttribute(k, v) { attrs.set(k, String(v)) },
    removeAttribute(k) { attrs.delete(k) },
    append(...nodes) { this.children.push(...nodes) },
    appendChild(node) { this.children.push(node); return node },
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
  // (stunts.ts writes its read-outs into text nodes of their own, #974.)
  createTextNode: (data) => ({ data, textContent: data }),
  getElementById: () => null,
}

const { createDeliveryEngine } = await import('../places/sf/delivery.ts')
const { createStuntEngine, fmtScore, stunts } = await import('../../../engine/page/stunts.ts')

let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed++
  console.log(`  ok   ${msg}`)
}

const upright = [0, 0, 0, 1]
const rolled = [1, 0, 0, 0] // 180 deg roll -> up = -1

const makeDeliveryHarness = ({ places = null, riding = null, struck = [], northBeach, crashFeel = 1 } = {}) => {
  const notices = []
  let ridingRef = riding
  let pos = [500, 10, 500]
  const alive = {
    get riding() { return ridingRef },
    set riding(v) { ridingRef = v },
    struck,
    tune: { crashFeel },
    telemetry: { kmh: 25, slip: 0, drifting: false },
    where(t) {
      if (!t) return null
      return { at: pos, rot: upright, front: [1, 0, 0] }
    },
    asleep: () => false,
  }
  const hud = {
    notice(msg) { notices.push(msg) },
    panel() { return makeEl('div') },
    cue() { return { remove() {} } },
  }
  const phone = {
    closePhone() {},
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
    northBeach,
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
  assert.equal(ctrl.profile.signedUp, false, 'nobody is signed up for DoorSmash before their first shift (#2504)')
  ctrl.startShift()
  assert.equal(ctrl.profile.signedUp, true)
  ctrl.endShift()
  assert.equal(makeDeliveryHarness({}).ctrl.profile.signedUp, true, 'signing up outlasts the shift and the page')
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

  // Another car crashes elsewhere (explicit ridden: false, distant at, adjacent-lane untagged, and mismatched thingId).
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 95, at: [500, 10, 500], ridden: false } }))
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 95, at: [900, 10, 900] } }))
  window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 95, at: [500, 10, 500] } }))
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

// The report that settles a transfer is still a placement report. Deliver
// its crash both ways, then hit the same car again just after the cutoff.
{
  const { START, PIZZA } = await import('../places/sf/north-beach-course.ts')
  const car = makeScooter(), at = [START.x * 10, 35, START.z * 10], struck = []
  const { ctrl, setPos } = makeDeliveryHarness({ riding: car, struck, northBeach: {
    ready: () => false, busy: () => '', radioVolume: () => 0,
    engine: { setStreetStunts() {}, resetSession() {} },
    prepare: async () => ({ car, pickupAt: at, shop: { ...PIZZA, name: 'Counter', category: 'pizza' } }),
  } })
  setPos(at)
  const run = ctrl.northBeach
  const hit = () => ({ a: car.id, b: 0, speed: 90, at, flags: 1, took: [90, 0], way: [-1, 0, 0] })
  assert.ok(await run.start())
  for (let i = 0; i < 6; i++) {
    car.state = { feet: 4, horizontalSpeed: 0 }
    if (i === 5) {
      struck.push(hit())
      window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 90, ridden: true, thingId: car.id } }))
    }
    run.beforeStunts(0.1, false)
    ctrl.frame(0.1, 0.1 * i)
  }
  assert.ok(!run.arriving && run.records.seconds > 0)
  ok(ctrl.cargo.items.length === 2 && ctrl.cargo.items.every(i => i.integrity === 100), 'last placement impact is ignored by both cargo paths')
  struck.push(hit())
  ctrl.frame(0.1, 0.6)
  ok(ctrl.cargo.items.some(i => i.integrity < 100), 'the first real courier impact still damages cargo')
  ctrl.destroy()
}

console.log('1b. A crash shakes the food by what it took of the car, once (#2017)')
{
  // Each record is [frame, closing speed, what the car lost, more flags]. How hard each blow that reached the food was.
  // (More flags `'old'`: told by a server from before, with no way. `'event'`: not by the solver, but by the street that stopped it.)
  const reached = (records, crashFeel = 1) => {
    const struck = [], { ctrl } = makeDeliveryHarness({ riding: makeScooter(7), struck, crashFeel }), blows = []
    ctrl.startShift()
    const ord = ctrl.generateOffer({ pizza: true })
    assert.ok(ctrl.acceptOffer(ord.id))
    ord.delayRemaining = 0
    assert.ok(ctrl.collectOrder(ord.id))
    const apply = ctrl.cargo.applyImpact.bind(ctrl.cargo)
    ctrl.cargo.applyImpact = (blow) => { blows.push(blow.localUp === -1 ? `road ${blow.speedCells}` : blow.speedCells); return apply(blow) }
    for (let i = 0; i < 40; i++) {
      for (const [at, speed, took, more = 0] of records) if (at === i - 5) {
        if (more === 'event') window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed, ridden: true, thingId: 7 } }))
        else struck.push({ a: 7, b: 0, speed, at: [510, 10, 500], flags: 1 | (more === 'old' ? 0 : more), took: [more === 'old' ? speed : took, 0], way: more === 'old' ? [0, 0, 0] : [-1, 0, 0] })
      }
      ctrl.frame(1 / 60, i / 60)
    }
    ctrl.destroy()
    return blows.join()
  }
  const AGAIN = 128, ROAD = 32
  ok(reached([[0, 250, 240]]) === '240' && reached([[0, 250, 12]]) === '', 'a wall shakes it, a fender brushed as fast does not')
  ok(reached([[0, 250, 12]], 0) === '250', 'where the old answers took that for a wall')
  ok(reached([[0, 250, 240], [1, 120, 90, AGAIN], [12, 80, 60, AGAIN]]) === '240', 'what comes of the same crash after does not shake it again')
  ok(reached([[0, 250, 100], [10, 180, 139]]) === '100,139', 'the wall behind the car it clipped does')
  ok(reached([[0, 90, 0, 'old'], [1, 60, 0, 'old']]) === '90', 'an old server marks no repeats, so what comes soon after is let go, as before')
  ok(reached([[0, 262, 0, 'event'], [6, 60, 48]]) === '262' && reached([[0, 60, 0, 'event'], [6, 250, 200]]) === '60,200', 'a car the street stopped it with is not charged again by the solver, and a harder wall after is')
  ok([0, 1].every((felt) => reached([[0, 90, 0, ROAD], [5, 80, 0, ROAD]], felt) === 'road 90'), 'a hard landing reaches it from below, once, as before')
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
  struck.push({ a: 7, b: 0, speed: 65, at: [510, 10, 500], flags: 1, took: [65, 0], way: [-1, 0, 0] })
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
  const crashes = []
  s.engine.spotter = { award() {}, settle() {}, crash(speed) { crashes.push(speed) } }
  s.frame(1 / 60)
  assert.ok(s.nearMiss({ kmh: 110 }))
  assert.equal(s.state.phase, 'active')

  // Unrelated crashes (including adjacent-lane untagged crashes right at [500, 10, 500]) must NOT bust the player's combo.
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500], ridden: false } }))
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [900, 10, 900] } }))
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500] } }))
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500], thingId: 99 } }))
  ok(s.state.phase === 'active', 'non-ridden street crashes do not bust an active stunt combo')

  alive.struck.push({ a: 7, b: 0, at: [500, 5, 500], speed: 61, flags: 1 | 32 })
  s.frame(1 / 60)
  ok(s.state.phase === 'active', 'an upright landing above the impact threshold keeps a clean combo')

  // Player's own hard crash MUST bust the combo.
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 80, at: [500, 10, 500], ridden: true, thingId: 7 } }))
  ok(s.state.phase === 'busted', 'ridden vehicle hard crash busts the stunt combo')
  dispatchEvent(new CustomEvent('voxelwright:crash', { detail: { speed: 120, ridden: true, thingId: 7 } }))
  assert.deepEqual(crashes, [80, 120], 'only our real traffic collisions reach street dares, including with no live combo')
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
  alive.riding = scooter
  for (let i = 0; i < 30; i++) s.frame(1 / 60)
  assert.equal(s.state.phase, 'active')
  alive.riding = makeScooter(8)
  alive.telemetry.drifting = false
  s.frame(1 / 60)
  ok(s.state.phase === 'idle' && !s.records.totalBanked, 'a direct vehicle swap drops the old chain')
  assert.ok(s.nearMiss({ kmh: 90 }))
  alive.telemetry = null
  s.frame(1 / 60)
  ok(s.state.phase === 'idle' && !s.nearMiss({ kmh: 90 }), 'lost telemetry drops the combo and blocks stale near misses')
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

console.log('10. Delivery UI countdowns and shift/receipt timers freeze on play clock during pause (#411)')
{
  const { createDoorSmashApp } = await import('../places/sf/delivery-ui.ts')
  // Minimal HTML-capable element shim scoped to this check so sections 1-9 stay untouched.
  class UiEl {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase()
      this.id = ''
      this.className = ''
      this.dataset = {}
      this.style = {}
      this.hidden = false
      this.value = ''
      this.scrollTop = 0
      this.scrollHeight = 0
      this.clientHeight = 0
      this.children = []
      this.parentNode = null
      this._text = ''
      this._listeners = new Map()
    }
    get textContent() {
      return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text
    }
    set textContent(v) {
      this.children = []
      this._text = String(v ?? '')
    }
    get classList() {
      const self = this
      const list = () => self.className.split(/\s+/).filter(Boolean)
      return {
        contains: (c) => list().includes(c),
        add: (...cs) => { const s = new Set(list()); for (const c of cs) s.add(c); self.className = [...s].join(' ') },
        remove: (...cs) => { const s = new Set(list()); for (const c of cs) s.delete(c); self.className = [...s].join(' ') },
        toggle: (c, on) => { const s = new Set(list()); const next = on ?? !s.has(c); if (next) s.add(c); else s.delete(c); self.className = [...s].join(' ') },
      }
    }
    set innerHTML(html) {
      this.children = []
      this._text = ''
      const stack = [this]
      const tok = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g
      let m
      while ((m = tok.exec(String(html ?? '')))) {
        if (m[4] !== undefined) {
          const text = m[4].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          if (text.trim()) { const n = new UiEl('#text'); n._text = text; stack.at(-1).append(n) }
        } else if (m[1]) {
          if (stack.length > 1) stack.pop()
        } else {
          const el = new UiEl(m[2])
          const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g
          let a
          while ((a = attrRe.exec(m[3] ?? ''))) {
            const k = a[1], v = a[2] ?? ''
            if (k === 'class') el.className = v
            else if (k === 'id') el.id = v
            else if (k.startsWith('data-')) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v
          }
          stack.at(-1).append(el)
          if (!/\/\s*$/.test(m[3]) && !['input', 'br', 'hr', 'img'].includes(m[2].toLowerCase())) stack.push(el)
        }
      }
    }
    append(...nodes) {
      for (const n of nodes) { if (n && typeof n === 'object') { n.parentNode = this; this.children.push(n) } }
    }
    insertBefore(node, ref) {
      if (!node || typeof node !== 'object') return node
      node.parentNode = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i >= 0) this.children.splice(i, 0, node)
      else this.children.push(node)
      return node
    }
    replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes) }
    remove() {
      if (!this.parentNode) return
      const i = this.parentNode.children.indexOf(this)
      if (i >= 0) this.parentNode.children.splice(i, 1)
      this.parentNode = null
    }
    addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, []); this._listeners.get(type).push(fn) }
    setAttribute() {}
    removeAttribute() {}
    querySelectorAll(sel) {
      const out = []
      const classes = [...sel.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1])
      const id = /#([a-zA-Z0-9_-]+)/.exec(sel)?.[1]
      const walk = (n) => {
        for (const c of n.children) {
          if (c.tagName !== '#TEXT') {
            const okId = !id || c.id === id
            const okCls = classes.every((cl) => c.classList.contains(cl))
            if (okId && okCls) out.push(c)
          }
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
  }

  const origDoc = globalThis.document
  const realPerfNow = performance.now.bind(performance)
  let wallOffset = 0
  performance.now = () => realPerfNow() + wallOffset
  const head = new UiEl('head')
  globalThis.document = {
    head,
    createElement: (tag) => new UiEl(tag),
    getElementById: (id) => head.querySelector(`#${id}`),
  }
  try {
    const { ctrl } = makeDeliveryHarness()
    const host = new UiEl('div')
    const app = createDoorSmashApp(ctrl)
    const inst = app.mount(host, { sfx() {}, setBadge() {}, close() {} })

    ctrl.startShift()
    // Advance 10 s of active play.
    for (let i = 0; i < 100; i++) ctrl.frame(0.1, i * 0.1)
    const offer = ctrl.generateOffer({ pizza: true })
    assert.ok(ctrl.acceptOffer(offer.id))
    inst.onShow()

    const shiftBefore = host.querySelector('.ds-shift-meta')?.textContent ?? ''
    const orderMetaBefore = host.querySelectorAll('.ds-meta').map((el) => el.textContent).find((t) => /s left$/.test(t)) ?? ''
    const remBeforeMatch = /(\d+)s left$/.exec(orderMetaBefore)
    assert.ok(shiftBefore.includes('0:10'), `expected shift elapsed 0:10 before pause, got "${shiftBefore}"`)
    assert.ok(remBeforeMatch, `expected active order countdown before pause, got "${orderMetaBefore}"`)
    const remBeforeS = Number(remBeforeMatch[1])

    // Simulate a 3-minute pause (wall clock jumps +180 s, ctrl.frame() does NOT run).
    wallOffset += 180_000
    inst.onShow()
    inst.onTick(1.1)

    const shiftDuringPause = host.querySelector('.ds-shift-meta')?.textContent ?? ''
    const orderMetaDuringPause = host.querySelectorAll('.ds-meta').map((el) => el.textContent).find((t) => /s left$/.test(t)) ?? ''
    const remDuringPauseMatch = /(\d+)s left$/.exec(orderMetaDuringPause)
    ok(shiftDuringPause.includes('0:10'), `shift timer stays frozen across 180 s wall-clock pause ("${shiftDuringPause}")`)
    ok(remDuringPauseMatch && Number(remDuringPauseMatch[1]) === remBeforeS, `order countdown stays frozen across 180 s wall-clock pause (${remBeforeS}s -> ${remDuringPauseMatch?.[1]}s)`)

    // Deliver order -> receipt card must stay visible across a 60 s wall-clock pause (> 45 s wall time).
    offer.delayRemaining = 0
    assert.ok(ctrl.collectOrder(offer.id))
    const receipt = ctrl.deliverOrder(offer.id)
    assert.ok(receipt !== null)
    wallOffset += 60_000
    inst.onShow()
    const receiptVisible = host.querySelectorAll('.ds-card.receipt').some((c) => c.textContent.includes('Delivered ·'))
    ok(receiptVisible, 'delivery receipt stays visible across 60 s wall-clock pause')

    // End shift -> shift summary card must stay visible across a 150 s wall-clock pause (> 120 s wall time).
    ctrl.endShift()
    wallOffset += 150_000
    inst.onShow()
    const summaryVisible = host.querySelectorAll('.ds-card.receipt').some((c) => c.textContent.includes('Shift Signed Off'))
    ok(summaryVisible, 'shift summary stays visible across 150 s wall-clock pause')

    // Advancing the play clock past 120 s expires both the receipt (> 45 s) and shift summary (> 120 s).
    for (let i = 0; i < 1210; i++) ctrl.frame(0.1, 10 + i * 0.1)
    inst.onShow()
    const expiredCards = host.querySelectorAll('.ds-card.receipt').length
    ok(expiredCards === 0, `receipt and shift summary expire once play clock advances > 120 s (remaining=${expiredCards})`)

    inst.destroy()
    ctrl.destroy()
  } finally {
    performance.now = realPerfNow
    globalThis.document = origDoc
  }
}

console.log('11. street.ts onCrash emits exact ridden & thingId fields (#411 items 1 & 3)')
{
  const { street } = await import('../../../kits/open-world/street/index.ts')
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocEl = globalThis.document?.documentElement
  const encodeSingleRun = (n) => {
    const bytes = []
    let v = n
    do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
    bytes.push(0)
    return Buffer.from(bytes).toString('base64')
  }
  const saloon = {
    name: 'grey saloon', kind: 'car', size: [44, 15, 18],
    body: { palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18) },
    motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
    looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs: encodeSingleRun(44 * 15 * 18) }],
    variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }],
    // (Only a car that ships a sculpted package is drawn, and so put on the road, since #2239.)
    sculpted: { base: 'x' },
  }
  const sq = {
    walk: [],
    roads: [
      [7001, 1, 2, 1, 0x30, [7002, 3], 0, 100, 500, 900, 500],
      [7002, 2, 3, 1, 0x30, [7003, 4], 0, 900, 500, 900, 900],
      [7003, 3, 4, 1, 0x30, [7004, 1], 0, 900, 900, 100, 900],
      [7004, 4, 1, 1, 0x30, [7001, 2], 0, 100, 900, 100, 500],
    ],
    park: [], rail: [], heads: [],
  }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  if (globalThis.document && !globalThis.document.documentElement) {
    globalThis.document.documentElement = { classList: { contains: () => false }, dataset: {} }
  }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }] }), { status: 200 })
    if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  try {
    const crashes = []
    const shocks = []
    const playerCar = { id: 7, size: [44, 15, 18], controls: 'drive', motor: saloon.motor, state: { speed: 0 } }
    const things = [playerCar]
    const poses = new Map([
      [playerCar, { at: [680, 48.5, 516.5], front: [1, 0, 0], rot: [0, 0, 0, 1] }],
    ])
    let wokenNpc = null
    let clk = 1000
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
      hour: () => 13, rain: () => 0, clock: () => clk,
      shocks, bodies: () => [], feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: {
        // The old answers, told as the street foresees them. The new ones wait for the solver (traffic-impact.mjs, #2017).
        tune: { crashFeel: 0 }, struck: [],
        things, riding: playerCar,
        where: (th) => poses.get(th) ?? null,
        spawn: async (m) => {
          const th = { id: 99, alive: true, size: m.size ?? [44, 15, 18], controls: 'drive', motor: saloon.motor, state: { speed: 120 } }
          things.push(th)
          poses.set(th, { at: [300, 48.5, 516.5], front: [1, 0, 0], rot: [0, 0, 0, 1] })
          wokenNpc = th
          return th
        },
        place(th, at) { const p = poses.get(th); if (p) poses.set(th, { ...p, at: [at[0], 48.5, at[2]] }) },
        kick() {}, vanish() {}, hit() {}, mount() {},
      },
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, always: () => () => {}, push: () => () => {} },
      onCrash: (info) => crashes.push(info),
    })
    const view = { eye: [500, 80, 500], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    /** Goes on until something is there, however long a busy machine takes over it; no time goes by in the street. */
    const until = async (there) => {
      const late = performance.now() + 20_000
      for (;;) {
        const got = there()
        if (got || performance.now() > late) return got
        st.frame(0, view)
        await new Promise((r) => setTimeout(r, 5))
      }
    }
    st.frame(0.05, view)
    // Blast behind car 1 wakes it as an unmounted thrown car (`id=99`, `ridden: false`), which strikes car 2 ahead (#411 item 3).
    const thrown = await until(() => st.spawnEmergency({ roadKey: '7001/1/2', s: 200, siren: false }))
    assert.ok(thrown, 'spawned blast-thrown car')
    shocks.push({ at: [260, 41, 516.5], radius: 20, t: clk })
    clk += 0.05; st.frame(0.05, view)
    await until(() => wokenNpc)
    const struck = st.spawnEmergency({ roadKey: '7001/1/2', s: 280, siren: false })
    assert.ok(wokenNpc && struck, 'woke thrown NPC car and spawned target ahead')
    for (let i = 0; i < 20 && !crashes.some((c) => c.ridden === false); i++) {
      clk += 0.05
      const p = poses.get(wokenNpc)
      poses.set(wokenNpc, { ...p, at: [p.at[0] + 12, p.at[1], p.at[2]] })
      st.frame(0.05, view)
    }
    const npcCrash = crashes.find((c) => c.ridden === false)
    ok(
      !!npcCrash && npcCrash.ridden === false && npcCrash.thingId === 99,
      `blast-thrown non-ridden crash emits ridden=false & thingId=99 (got ${JSON.stringify(npcCrash ?? crashes[0])})`,
    )
    // Now drive the ridden player car (id=7, x=680 => s=580) into another street car and verify ridden=true & thingId=7!
    crashes.length = 0
    playerCar.state.speed = 120
    const target2 = st.spawnEmergency({ roadKey: '7001/1/2', s: 625, siren: false })
    assert.ok(target2, 'spawned second target street car')
    for (let i = 0; i < 15 && !crashes.some((c) => c.thingId === 7); i++) {
      clk += 0.05
      const p = poses.get(playerCar)
      poses.set(playerCar, { ...p, at: [p.at[0] + 10, p.at[1], p.at[2]] })
      st.frame(0.05, view)
    }
    const riddenCrash = crashes.find((c) => c.thingId === 7)
    ok(
      !!riddenCrash && riddenCrash.ridden === true && riddenCrash.thingId === 7,
      `ridden player crash emits ridden=true & thingId=7 (got ${JSON.stringify(riddenCrash ?? crashes[0])})`,
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    if (globalThis.document) globalThis.document.documentElement = origDocEl
  }
}

console.log('12. Stunts: a car with no wheel down that lies on its hull is not airborne (#333)')
{
  const eng = createStuntEngine({ storage: null })
  // Beached upright on rubble: no wheel touches, the hull does (LIVE touches > 0), for 1.5 s, then the wheels come down.
  let sawAir = false
  for (let i = 0; i < 90; i++) {
    eng.step({ driving: true, dt: 1 / 60, kmh: 12, slip: 0, drifting: false, feet: 0, touches: 3, at: [200 + i * 0.2, 10, 0], rot: upright, front: [1, 0, 0] })
    if (eng.state.airborne) sawAir = true
  }
  eng.step({ driving: true, dt: 1 / 60, kmh: 12, slip: 0, drifting: false, feet: 4, touches: 4, at: [220, 10, 0], rot: upright, front: [1, 0, 0] })
  ok(!sawAir && eng.state.score === 0, `a car beached on its hull never shows airborne and earns no air (airborne seen: ${sawAir}, score ${eng.state.score})`)

  // A real jump (nothing touching) still counts, so the gate is not simply off.
  const jump = createStuntEngine({ storage: null })
  let jumped = false
  for (let i = 0; i < 60; i++) {
    jump.step({ driving: true, dt: 1 / 60, kmh: 90, slip: 0, drifting: false, feet: 0, touches: 0, at: [300 + i * 2.5, 12 + Math.sin(i / 60 * Math.PI) * 20, 0], rot: upright, front: [1, 0, 0] })
    if (jump.state.airborne) jumped = true
  }
  ok(jumped, 'a car with no wheel down and nothing touching is still airborne')

  // A jump that scrapes a wall for a few frames in the air still pays out when it lands on its wheels (review of #502).
  const scrape = createStuntEngine({ storage: null })
  let scraped = false
  for (let i = 0; i < 60; i++) {
    const touches = i >= 30 && i < 33 ? 2 : 0
    scrape.step({ driving: true, dt: 1 / 60, kmh: 90, slip: 0, drifting: false, feet: 0, touches, at: [400 + i * 2.5, 12 + Math.sin(i / 60 * Math.PI) * 20, 0], rot: upright, front: [1, 0, 0] })
    if (i === 34 && scrape.state.airborne) scraped = true
  }
  scrape.step({ driving: true, dt: 1 / 60, kmh: 90, slip: 0, drifting: false, feet: 4, touches: 4, at: [552, 12, 0], rot: upright, front: [1, 0, 0] })
  ok(scraped && scrape.state.score > 0, `a jump that scrapes a wall for 3 frames stays airborne and pays out on landing (airborne after the scrape: ${scraped}, score ${scrape.state.score})`)
}

console.log('13. Delivery: browsing upgrades while driving never shrinks CargoBay or spills cargo, and non-drive rides are ignored (#1087)')
{
  const suv = { id: 88, alive: true, name: 'Richter K3', controls: 'drive', size: [47, 18, 23] }
  const { ctrl, alive } = makeDeliveryHarness({ riding: suv })
  ctrl.frame(1 / 60, 0)
  ok(ctrl.activeVehicleId === 'suv' && ctrl.cargo.cols === 5 && ctrl.cargo.rows === 3,
    `mounting Richter K3 activates 5x3 SUV bay (${ctrl.activeVehicleId}, ${ctrl.cargo.cols}x${ctrl.cargo.rows})`)
  for (let i = 0; i < 10; i++) {
    ctrl.cargo.addItem({
      id: `item-${i}`, orderId: 'o1', orderLabel: '#1', name: `Snack ${i}`, emoji: '🍔', kind: 'burger',
      baseW: 1, baseH: 1, rotated: false, x: null, y: null, weight: 1, fragile: false, isLiquid: false,
      sealed: true, hot: false, cold: false, integrity: 100, temp: 100, eaten: 0,
      contaminated: false, verticalRuined: false, crushedBy: null, hazard: null,
    }, true)
  }
  ok(ctrl.cargo.snapshot().looseCount === 0, 'all 10 items packed cleanly into 5x3 SUV bay')
  ctrl.selectVehicle('scooter')
  ctrl.frame(1 / 60, 0.016)
  ok(ctrl.activeVehicleId === 'suv' && ctrl.cargo.cols === 5 && ctrl.cargo.snapshot().looseCount === 0,
    `selecting scooter in Upgrades while driving SUV keeps 5x3 bay and 0 loose items (active=${ctrl.activeVehicleId}, cols=${ctrl.cargo.cols}, loose=${ctrl.cargo.snapshot().looseCount})`)

  // Mounting a non-drive ride (e.g. flying broom/carpet) must not replace activeVehicleId or reshuffle cargo.
  alive.riding = { id: 89, alive: true, name: 'Magic Broom', controls: 'fly', size: [12, 4, 4] }
  ctrl.frame(1 / 60, 0.032)
  ok(ctrl.mountedVehicleId === null && ctrl.activeVehicleId === 'suv' && ctrl.cargo.snapshot().looseCount === 0,
    `non-drive ride ignored by delivery cargo bay (mounted=${ctrl.mountedVehicleId}, active=${ctrl.activeVehicleId}, loose=${ctrl.cargo.snapshot().looseCount})`)
  ctrl.destroy()
}

// 13. The combo HUD's score is written every frame a combo runs: `toLocaleString` loaded the browser's number formats
// on its first call, 9 ms on the page's thread in a traced chase (#958). Same text, without Intl.
{
  const cases = [0, 7, 999, 1000, 12345, 999999, 1000000, 1234567.4, 98765432, 999999999999999999999, 1e21, 1.5e23, -5, 2.5]
  const want = (n) => Math.max(0, Math.round(n)).toLocaleString('en-US')
  ok(cases.every((n) => fmtScore(n) === want(n)), `stunt scores read as en-US writes them (${cases.map(fmtScore).join(' ')})`)
  ok(!/Intl/.test(String(fmtScore)) && String(fmtScore).indexOf('toLocaleString') > String(fmtScore).indexOf('1e21'), 'and a score under 1e21 is written without Intl')
}

// The public controller can generate a preview off shift. Dispatch clears it
// on the next frame, and a new shift must use the current order list (#2240).
{
  const beforeKeys = getEventListeners(eventBus, 'keydown')
  const { ctrl } = makeDeliveryHarness()
  const preview = ctrl.generateOffer({ pizza: true })
  ctrl.frame(1 / 60, 0)
  ok(!ctrl.offers.length && !ctrl.acceptOffer(preview.id), 'off-shift previews expire on the next frame')
  ctrl.startShift({ focus: 'supermarkets' })
  const market = ctrl.offers[0]
  assert.ok(market.isSupermarket && ctrl.acceptOffer(market.id))
  ctrl.resetProgress()
  ctrl.startShift({ focus: 'restaurants' })
  const fresh = ctrl.offers[0]
  assert.ok(ctrl.shift.focus === 'restaurants' && ctrl.acceptOffer(fresh.id))
  ok(ctrl.activeOrders.length === 1 && ctrl.activeOrders[0] === fresh &&
    ctrl.routeStops.length === 2 && ctrl.routeStops.every(stop => stop.orderId === fresh.id) &&
    ctrl.orderRemainingSeconds(market.id) === 0, 'dispatch, clocks and GPS agree after reset and clock-in')
  ctrl.destroy()
  assert.deepEqual(getEventListeners(eventBus, 'keydown'), beforeKeys, 'destroy detaches the fallback interact key')
}

console.log(`stunts-delivery-regressions: ${passed} checks passed`)

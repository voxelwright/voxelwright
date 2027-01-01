// Free-roam North Beach rules. The city drive and phone are exercised by sf-north-beach.mjs.
import { test } from 'node:test'
import { pickupCompletion, seatForPickup } from '../places/sf/main/play-features.ts'
import assert from 'node:assert/strict'
import { atCustomer, createNorthBeach, dinner, greeting, localHistory, mechanicLine, mergeHistory } from '../places/sf/north-beach.ts'
import { createLab, loadCar, openCore, PAD_Y, WIDE_PAD } from '../../../engine/test/lib/drive-lab.ts'
import { createLivingHeard } from '../../../kits/vehicles/living/heard.ts'
import { acrossSquare, createSquare, FENCE, FINISH, fenceEdit, inSquare, JUMP, jumpEdit, landmark, nicoSays, pickupSettled, RAMP, START } from '../places/sf/north-beach-course.ts'
import { runTime } from '../places/sf/north-beach-ui.ts'
import { openSave, SAVE_KEY, save } from '../../../engine/page/save.ts'
import { createStreetRecords } from '../../../engine/page/street-records.ts'

const blank = () => localHistory({ getItem: () => null })
test('a regular, a mechanic and an earned finish respond to the actual dinner', () => {
  const h = blank()
  assert.equal(mechanicLine(h, 0), '')
  assert.equal(dinner(h, 'missing', 90, false).rep, 0)
  assert.equal(dinner(h, 'soup', 0, false).reward, '')
  assert.match(greeting(h.last), /lid/)
  assert.match(mechanicLine(h, 0), /Fit shocks/)
  assert.doesNotMatch(mechanicLine(h, 1), /Fit shocks/)
  const clean = dinner(h, 'perfect', 300, false)
  assert.match(clean.reward, /Sea Glass/)
  assert.match(clean.review, /remembered/)
  assert.equal(clean.rep, 4)
  assert.equal(dinner(h, 'perfect', 0, true).reward, '')
  assert.equal(h.deliveries, 4)
  assert.equal(h.clean, 2)
  assert.equal(h.rep, 8)
  assert.match(greeting(h.last), /nailed/)
  assert.match(dinner(h, 'pizza', 0, true).review, /olive/)
  assert.match(dinner(h, 'late', 0, false).review, /oven/)
})

test('saved progress rejects malformed data, made-up dinners, impossible counts and unearned prizes', () => {
  for (const s of ['[]', 'null', 'bad', '{"last":"perfect","clean":6,"bronze":true,"gap":999,"jump":1,"rep":-5}']) {
    assert.deepEqual(localHistory({ getItem: () => s }), blank())
  }
  const h = localHistory({ getItem: () => '{"deliveries":3,"clean":9,"last":"unknown","drift":true,"gap":12}' })
  assert.ok(h.clean === 3 && h.last === null && h.bronze && h.opened)
})

test('stop within the customer circle and include tenths across the minute boundary', () => {
  assert.ok(atCustomer(FINISH.x + 6, FINISH.z - 4, -5))
  for (const speed of [7, -8, NaN]) assert.ok(!atCustomer(FINISH.x, FINISH.z, speed))
  assert.ok(!atCustomer(FINISH.x, FINISH.z + 10.01, 0))
  assert.deepEqual([0, 9.12, 59.95, 600].map(runTime), ['0:00.0', '0:09.1', '1:00.0', '10:00.0'])
})

const land = { feet_at: () => 101, world_kind: () => 7 }
test('the marked jump rises gradually, and the Union Street road stays clear', () => {
  const edit = jumpEdit(land)
  assert.equal(edit.words[0], 5)
  const tops = new Set(), colours = new Set()
  for (let i = 2; i < edit.words.length; i += 7) {
    const [x, x1, , y, z, , k] = edit.words.subarray(i, i + 7)
    const p = inSquare((x + x1) / 20, (z + 0.5) / 10)
    assert.ok(Math.abs(p.right) < 3.81 && p.along >= RAMP && p.along <= RAMP + 12)
    assert.ok(Math.abs(y - (101 + p.along - RAMP)) <= 1.01)
    tops.add(y)
    colours.add(k)
  }
  assert.equal(tops.size, 12)
  assert.equal(colours.size, 3)
  const p = acrossSquare(101)
  assert.equal(landmark(p.x, p.z), JUMP)
  assert.equal(landmark(START.x, START.z), '')
})

test('only a real breach opens boards, persists its location, and leaves both striped ends intact', () => {
  let loaded = false, gap = 0, calls = 0
  const edits = []
  const site = {
    ready: () => loaded, lay: e => edits.push(e), retained: seq => seq <= edits.length,
    land: { ...land, world_kind: () => 0 },
  }
  const square = createSquare(site, () => gap, bits => { gap = bits; calls++ })
  const check = (s, r) => { const p = acrossSquare(s, r); square.check(p.x, p.z) }
  check(FENCE + 3, 0)
  assert.equal(edits.length, 0)
  loaded = true
  check(FENCE + 3, 0)
  assert.equal(edits.length, 2)
  assert.equal(gap, 0)
  const full = fenceEdit(site.land).data, cut = []
  for (let i = 0; i < full.length; i += 7) {
    if (Math.abs(inSquare(full[i] / 10, full[i + 4] / 10).right) < 1.2) {
      cut.push(3, full[i], full[i + 2], full[i + 4], full[i + 6])
    }
  }
  square.contact(9, [Int32Array.from(cut)])
  check(FENCE - 1, 0)
  check(FENCE + 1, 7)
  assert.equal(gap, 0)
  check(FENCE + 4, 0)
  assert.equal(calls, 0, 'following another vehicle through earns no discovery')
  square.contact(3, [Int32Array.from(cut)])
  square.contact(3, [Int32Array.from(cut)])
  check(FENCE + 8, 0)
  assert.equal(calls, 1)
  const { data } = fenceEdit(site.land, gap)
  const sides = new Set()
  for (let i = 0; i < data.length; i += 7) {
    const right = inSquare(data[i] / 10, data[i+4] / 10).right
    assert.ok(Math.abs(right) >= 1.2)
    assert.ok(data[i+6] & 16, 'standing rigid timber would stop the car')
    sides.add(Math.sign(right))
  }
  assert.equal(sides.size, 2)
  square.reset()
  assert.ok(square.prepare())
  assert.deepEqual(edits.at(-1).words.slice(2), data)
})

test('a gap received after placement removes only the affected boards once', () => {
  let gap = 0
  const edits = []
  const square = createSquare({ land, ready: () => true, retained: () => true, lay: e => edits.push(e) },
    () => gap, () => assert.fail('adopting a breach must not award it again'))
  square.prepare()
  gap = 16
  square.prepare()
  square.prepare()
  assert.equal(edits.length, 3)
  const cleared = edits.at(-1).words.slice(2)
  assert.ok(cleared.length > 0)
  for (let i = 0; i < cleared.length; i += 7) {
    assert.equal(cleared[i+6], 0)
    assert.ok(Math.abs(inSquare(cleared[i]/10, cleared[i+4]/10).right) <= 0.5)
  }
})

function fixture(transfer = false, signedUp = true) {
  const car = { alive: true, state: { horizontalSpeed: 0 } }
  const landings = []
  let moved = { ...START }, deliveries = 0, cancelled = 0, pickups = 0, notice = '', sink
  let release, paused = false, blocked = '', active = true, broadcasts = 0, onAir = false
  const control = () => ({ dataset: {}, getAttribute: () => null, setAttribute() {}, querySelector: () => null })
  const sub = control(), cargo = control(), title = control(), detail = control()
  const strip = { ...control(), querySelector: s => s === '.vx-event-banner-title' ? title : detail }
  const panel = { ...control(), querySelector: s => s === '.nb-line' ? sub : strip, querySelectorAll: () => [cargo, control()], remove() {} }
  const alive = { riding: car, telemetry: { kmh: 0 }, asleep: () => false, where: () => ({ at: [moved.x * 10, 35, moved.z * 10], front: [0, 0, -1] }) }
  const engine = { setStreetStunts: s => { sink = s }, resetSession: () => sink?.settle(0) }
  const run = createNorthBeach({
    land, alive, player: () => ({ ...moved, driving: true }), phone: { closePhone() {} },
    hud: { panel: () => panel, notice: line => { notice = line } }, sound: () => null, map: () => null,
  }, {
    engine, busy: () => blocked, ready: () => false, radioVolume: () => onAir ? 1 : 0,
    bulletin() { broadcasts++; return 'Bay Drive' },
    async prepare(live) {
      if (paused) await new Promise(resolve => { release = resolve })
      const pickupAt = transfer ? [START.x * 10, 35, START.z * 10] : undefined
      return live() ? { car, shop: {}, pickupAt, accept: () => transfer ? landed => landings.push(landed) : undefined } : null
    },
  }, {
    available: () => active, signedUp: () => signedUp, changed() {}, arrived() {},
    pickup() { pickups++; return { id: 'june' } },
    cancel() { cancelled++ },
    deliver(orderId) { deliveries++; run.finish('perfect', { orderId, totalPay: 80, flags: [] }) },
  })
  return {
    run, alive, sub, cargo, landings, title, detail, strip, panel, pause() { paused = true }, resume() { release() },
    get state() { return { deliveries, cancelled, pickups, notice, broadcasts } },
    block(reason) { blocked = reason }, available(v) { active = v },
    radio() { onAir = true },
    place(pos) { moved = pos },
    award(street, kind, distance) { sink.award(street, kind, distance) },
    bank(street, kind, distance, score) { sink.award(street, kind, distance); sink.settle(score) },
    tick(t) {
      moved = { x: START.x + (FINISH.x - START.x) * t, z: START.z + (FINISH.z - START.z) * t }
      run.beforeStunts(0.1, false)
      run.frame(0.1)
    },
  }
}

test('an interrupted pickup cannot place a retired body or save the optimistic pose during mover backoff', () => {
  const original = {}
  for (const current of [original, null, {}]) for (const landed of [false, true]) {
    const events = []
    const finish = pickupCompletion({
      getMoverWorker: () => current,
      remembering: { hold(reason, on) { events.push([reason, on]) } },
      over: { notice() { events.push('interrupted') } },
    }, original, () => events.push('return'), () => events.push('release'))
    finish(landed)
    if (!current) assert.deepEqual(events, ['interrupted', 'release'])
    else assert.deepEqual(events, [...(!landed && current === original ? ['return'] : []), 'release', ['pickup', false]])
  }
})

test('a late position from the previous street cannot cancel the new delivery or seed its ghost', async () => {
  const f = fixture(true)
  assert.ok(await f.run.start())
  const report = t => {
    f.alive.riding.state = { horizontalSpeed: 0, feet: 4 }
    f.tick(t)
  }
  report(1) // The last pre-placement response is still in flight.
  for (let i = 0; i < 4; i++) report(0)
  assert.equal(f.state.cancelled, 0)
  assert.equal(f.run.records.seconds, 0)
  assert.ok(f.run.arriving)
  assert.deepEqual(f.landings, [], 'keep the road pinned through the last settling report')
  report(0)
  assert.ok(!f.run.arriving && f.run.records.seconds > 0)
  assert.deepEqual(f.landings, [true])
  report(1) // The same jump after placement really is a discontinuity.
  assert.equal(f.state.cancelled, 1)
  assert.equal(f.run.records.bestSeconds, 0)
  f.run.destroy()
  assert.deepEqual(f.landings, [true], 'later interruptions cannot undo a completed transfer')
})

test('an interrupted courier placement rolls back exactly once and releases the cargo', async () => {
  for (const cause of ['timeout', 'cancel', 'reset', 'interrupted']) {
    const f = fixture(true)
    assert.ok(await f.run.start())
    if (cause === 'timeout') for (let i = 0; i < 35; i++) {
      f.alive.riding.state = { feet: 4 }
      f.tick(1) // missed the pickup despite fresh reports
    }
    if (cause === 'cancel') f.run.stop()
    if (cause === 'reset') f.run.reset()
    if (cause === 'interrupted') f.run.beforeStunts(0.1, true)
    assert.equal(f.state.cancelled, 1, cause)
    assert.ok(!f.run.arriving && !f.run.active && !f.run.records.running)
    f.run.destroy()
    assert.deepEqual(f.landings, [false], cause)
  }
})

test('Nico calls out only to a player near enough to read it between the houses', () => {
  assert.equal(nicoSays(80, false), undefined, 'from 80 m his line was drawn half behind a corner')
  const line = nicoSays(45, false)
  assert.match(line, /fence/, 'he names what to drive through')
  assert.match(line, /Stockton/, 'and where the run-up starts: a driver from Columbus arrives at its other end')
  assert.doesNotMatch(line, /stripes/, 'the stripes in view from there are the crossing')
  assert.match(nicoSays(10, true), /again/)
})

test('waiting out the welcome in the square preserves Nico’s tip and the optional invitation', () => {
  const f = fixture()
  f.place(acrossSquare(8, 0))
  f.run.welcome()
  f.run.frame(5.9)
  assert.ok(f.run.bySquare && f.panel.hidden)
  f.run.frame(0.2)
  assert.ok(!f.panel.hidden && !f.strip.hidden && !f.title.hidden)
  assert.match(f.title.textContent ?? '', /Nico/)
  const tip = f.detail.textContent
  assert.match(tip, /Stockton & Union/, 'the corner the run-up starts from, as the map and the street signs spell it')
  assert.match(tip, /\b6 m\b/)
  assert.match(tip, /land clean/)
  assert.match(tip, /bronze wheels/)
  f.run.frame(3)
  assert.ok(!f.panel.hidden && !f.strip.hidden && !f.title.hidden)
  assert.match(f.title.textContent, /Nico/)
  f.run.frame(2)
  assert.ok(!f.panel.hidden && !f.cargo.hidden && typeof f.cargo.onclick === 'function')
  assert.equal(f.cargo.textContent, 'DoorSmash')
  assert.ok(!f.run.active)
  f.run.destroy()
})

test('no job is offered to a driver who never signed up for DoorSmash', () => {
  for (const signedUp of [false, true]) {
    const f = fixture(false, signedUp)
    f.place({ x: START.x + 2000, z: START.z + 2000 })
    let offered = false
    for (let i = 0; i < 900; i++) {
      f.run.frame(0.1)
      offered ||= !f.panel.hidden && f.title.textContent === 'North Beach'
    }
    assert.equal(offered, signedUp)
    f.run.destroy()
  }
})

test('a reward at the welcome deadline delays Nico without losing his tip or the invitation', t => {
  for (const key of ['vw.north-beach.v1', 'vw.street-records.v1']) {
    const before = save.prefs.getItem(key)
    save.prefs.removeItem(key)
    t.after(() => before ? save.prefs.setItem(key, before) : save.prefs.removeItem(key))
  }
  const f = fixture()
  t.after(() => f.run.destroy())
  f.place(acrossSquare(8, 0))
  f.run.welcome()
  f.run.frame(5.9)
  f.bank('Union St', 'drift', 12, 180)
  f.run.frame(0.2)
  assert.match(f.title.textContent, /Union slide/)
  f.run.frame(4.5)
  assert.ok(!f.panel.hidden && !f.strip.hidden && !f.title.hidden)
  assert.match(f.title.textContent, /Nico/)
  f.run.frame(5)
  assert.ok(!f.panel.hidden && !f.cargo.hidden && typeof f.cargo.onclick === 'function')
  assert.equal(f.cargo.textContent, 'DoorSmash')
})

test('cargo damage shares the tap target and later lines can still be read', async () => {
  const f = fixture()
  assert.ok(await f.run.start())
  f.tick(0)
  assert.match(f.sub.textContent, /June/)
  for (let i = 0; i < 44; i++) f.tick(i / 400)
  assert.equal(f.sub.hidden, true)
  f.run.impact(9, false)
  assert.equal(f.cargo.textContent, 'Cargo −9%')
  assert.equal(f.sub.hidden, true)
  f.run.impact(20, true)
  assert.equal(f.cargo.textContent, 'Soup spilled')
  for (let i = 0; i < 31; i++) f.tick(0.15)
  assert.equal(f.cargo.textContent, 'Cargo')
  f.bank('Washington Square', 'jump', 9, 246)
  assert.ok(!f.sub.hidden)
  f.run.destroy()
})

test('a stale controller keeps adopted fence gaps, deliveries and independent unlocks', () => {
  const key = 'vw.north-beach.v1', previous = save.prefs.getItem(key)
  save.prefs.removeItem(key)
  const a = fixture(), b = fixture(), valet = a.run.history
  try {
    save.prefs.setItem(key, JSON.stringify({ ...blank(), gap: 5, deliveries: 1, clean: 1, last: 'perfect', rep: 3 }))
    b.bank(JUMP, 'air', 12, 180)
    a.bank('Union St', 'drift', 17, 110)
    assert.deepEqual([valet.clean, valet.jump, valet.drift, valet.bronze, valet.gap, valet.rep], [1, true, true, true, 5, 7])
    b.run.reset(true)
    assert.deepEqual([a.run.history.clean, valet.jump, valet.drift, valet.bronze, valet.gap, valet.rep], [0, true, true, true, 5, 4])
  } finally {
    a.run.destroy()
    b.run.destroy()
    if (previous) save.prefs.setItem(key, previous)
    else save.prefs.removeItem(key)
  }
})

test('two feats in one chain pay once each, even after an unnamed final spin', () => {
  const key = 'vw.north-beach.v1', before = save.prefs.getItem(key)
  save.prefs.removeItem(key)
  const f = fixture()
  try {
    const prior = f.run.records.records.find(r => r.street === JUMP)?.bestCombo ?? 0
    f.award('Union St', 'drift', 12)
    f.award(JUMP, 'air', 7)
    f.bank('', 'spin', 0, 480)
    assert.equal(f.run.history.rep, 4)
    assert.ok(f.run.history.bronze && f.run.history.drift && f.run.history.jump)
    assert.equal(f.run.records.records.find(r => r.street === JUMP).bestCombo, prior)
    f.run.reset(true)
    assert.equal(f.run.history.rep, 4)
  } finally {
    f.run.destroy()
    if (before) save.prefs.setItem(key, before)
    else save.prefs.removeItem(key)
  }
})

test('independent unflushed records converge in either write order, including a clock tie', () => {
  const key = 'vw.north-beach.v1'
  for (const reverse of [false, true]) {
    let raw = null
    const storage = {
      getItem: k => k === SAVE_KEY ? raw : null,
      setItem: (_, s) => { raw = s }, removeItem() {},
    }
    const open = () => {
      const tab = openSave({ storage, now: () => 100, setTimer: () => 1, clearTimer() {} })
      tab.prefs.reconcile(key, mergeHistory)
      const book = createStreetRecords(undefined, tab.prefs)
      let sink
      book.attach({ setStreetStunts(s) { sink = s }, resetSession() { sink.settle(0) } })
      return { tab, book, bank(street, n) { sink.award(street, 'air', n); sink.settle(n * 10) } }
    }
    const a = open(), b = open()
    a.tab.prefs.setItem(key, JSON.stringify({ ...blank(), deliveries: 1, clean: 1, rep: 5, jump: true, gap: 2 }))
    b.tab.prefs.setItem(key, JSON.stringify({ ...blank(), drift: true, rep: 2, gap: 4 }))
    a.bank('Union St', 11)
    b.bank('Grant Ave', 9)
    b.bank('Union St', 7)
    a.book.start()
    for (let i = 0; i < 30; i++) a.book.update(0.1, 1000 + i * 6, 12, 900, 0, 'Union St')
    a.book.finish()
    const ghost = JSON.parse(a.tab.prefs.getItem('vw.street-records.v1')).ghost
    assert.ok(ghost)
    for (const {tab} of reverse ? [b, a] : [a, b]) tab.flush()
    const c = open(), h = localHistory(c.tab.prefs)
    assert.deepEqual([h.clean, h.gap, h.bronze, h.jump, h.drift, h.rep], [1, 6, true, true, true, 7])
    assert.equal(c.book.records.find(r => r.street === 'Union St').biggestJump, 11)
    assert.equal(c.book.records.find(r => r.street === 'Grant Ave').biggestJump, 9)
    assert.deepEqual(JSON.parse(c.tab.prefs.getItem('vw.street-records.v1')).ghost, ghost)
    c.book.forgetRun()
    c.tab.prefs.setItem(key, JSON.stringify({ ...blank(), reset: 1 }))
    c.tab.flush()
    a.bank('Lombard St', 14)
    a.tab.prefs.setItem(key, JSON.stringify({ ...h, gap: 7 }))
    a.tab.flush()
    const d = open(), after = localHistory(d.tab.prefs)
    assert.deepEqual([after.clean, after.deliveries, after.rep, after.gap, d.book.bestSeconds], [0, 0, 4, 7, 0])
    assert.equal(d.book.records.length, 3)
    const stable = raw
    b.tab.flush()
    c.tab.flush()
    assert.equal(raw, stable, 're-reading a settled record must not cause a write loop')
  }
})

test('a full book compares an older high score before evicting its street', () => {
  const key = 'vw.street-records.v1'
  const records = Array.from({ length: 128 }, (_, i) => ({ street: 'Road ' + i, bestCombo: 1000, longestDrift: 0, biggestJump: 0 }))
  let raw = null
  const storage = { getItem: k => k === SAVE_KEY ? raw : null, setItem: (_, v) => { raw = v }, removeItem() {} }
  const open = clock => openSave({ storage, now: () => clock, setTimer: () => 1, clearTimer() {} })
  const a = open(1), b = open(2)
  const book = createStreetRecords(undefined, b.prefs)
  a.prefs.setItem(key, JSON.stringify({ records }))
  b.prefs.setItem(key, JSON.stringify({ records: [{ ...records[0], street: 'New St' }, { ...records[0], bestCombo: 5 }] }))
  a.flush()
  b.flush()
  assert.equal(book.records.length, 128)
  assert.equal(book.records.find(r => r.street === 'Road 0').bestCombo, 1000)
})

test('the optimistic render position cannot count as a settled pickup', () => {
  const at = [30, 24, 70], old = { feet: 4 }
  const settled = pickupSettled(old, 30, 16, 70)
  for (let i = 0; i < 50; i++) assert.equal(settled(old, at), false)
  const inFlight = { feet: 4 }
  for (let i = 0; i < 50; i++) assert.equal(settled(inFlight, at), false)
  // The far side of town can still be missing in the mover. Being close
  // to the requested altitude for several reports isn't a landing.
  for (let i = 0; i < 10; i++) assert.equal(settled({ feet: 0 }, [30, 24 - i, 70]), false)
  for (let i = 0; i < 4; i++) assert.equal(settled({ feet: 4 }, at), false)
  assert.equal(settled({ feet: 4 }, [30, -2, 70]), false)
  for (let i = 0; i < 4; i++) assert.equal(settled({ feet: 4 }, at), false)
  assert.equal(settled({ feet: 4 }, at), true)
})

/** What the page's ear keeps beside the cars, with nothing in it but one. */
const hearing = (thing) => new Proxy({ things: [thing], riding: null, left: null, advanced: 0, struck: [], tune: { crashFeel: 1, chaseJolt: 1 }, o: { input: {} } }, {
  get: (ls, key) => (key in ls ? ls[key] : (ls[key] = new Map())),
})

// The Hoshi as measured: awake and told of for 1.3 s after it is put down, then asleep. The page looks once a drawn frame.
function drop(ms, { feet = 4, awake = 1300, stops = Infinity, pose = () => [30, 24, 70] } = {}) {
  const old = { feet: 4 }, settled = pickupSettled(old, 30, 16, 70)
  let report = old, told = 0
  for (let t = ms; t <= 10000; t += ms) {
    const solver = Math.min(t, stops) // The solver's own clock: past `stops` no answer comes.
    if (Math.min(solver, awake) > told) { report = { feet }; told = Math.min(solver, awake) }
    if (settled(report, pose(t), solver > awake)) return t
  }
  return Infinity
}

test('a car that falls asleep before a slow page has seen five reports has landed', () => {
  for (const ms of [17, 100, 250, 300, 400, 600]) assert.ok(drop(ms) < 3000, `a frame every ${ms} ms: ${drop(ms)} ms`)
  assert.ok(drop(17) < 200, 'a fast page waits for no sleep')
  assert.equal(drop(300, { feet: 0 }), Infinity, 'asleep with no wheel down is not landed')
  assert.equal(drop(300, { awake: 0 }), Infinity, 'nor is one never told of since it was put there')
})

test('the real Hoshi, dropped in the real solver, has landed for a page that draws slowly', () => {
  // The core's own answers, through the page's own ear (kits/vehicles/living/heard.ts), to the rule.
  const lab = createLab(openCore(), WIDE_PAD), id = lab.spawn(loadCar('hoshi_wrt'), [1000, PAD_Y + 3, 4040]), at = [3000, PAD_Y, 4050]
  lab.settle(id, 2)
  const thing = { id, alive: true, motor: { feet: [], steer: 0, upright: 0 } }
  const ear = createLivingHeard(hearing(thing)), answer = { step: true, steps: 2 }
  const look = (ms, stops = Infinity) => {
    thing.toldAt = undefined // as `Living.place` does
    lab.core.living_place(id, at[0], at[1] + 8, at[2], 0, 0, 0, 1)
    const settled = pickupSettled(thing.state, ...at)
    for (let i = 1, next = ms; i <= 600; i++) {
      const t = i * 1000 / 60
      if (t <= stops) ear.heard(answer, lab.advance())
      if (t < next) continue
      next += ms
      if (settled(thing.state, lab.get(id).pos, ear.asleep(thing))) return t
    }
    return Infinity
  }
  for (const ms of [17, 250, 300, 400, 600]) { const t = look(ms); assert.ok(t < 3000, `a frame every ${ms} ms: ${t} ms`) }
  assert.equal(ear.asleep(thing), true, 'it sleeps where it was put')
  assert.equal(look(300, 1000), Infinity, 'the solver stopped a second in: no landing')
  assert.equal(ear.asleep(thing), false, 'and that is not called sleep')
})

test('a step asked for before the car was put down cannot leave it hanging there, whichever comes first', async () => {
  // The real bridge, the real solver and the landing rule. Only the way between the page and the worker is the test's:
  // asks are done in order, and an answer is handed over when the test says. In the arrival that hung (2026-12-19) the
  // last step's answer came 5 ms after the car was placed, and said that nothing moved. The others had it before.
  const asks = [], was = { Worker: globalThis.Worker, location: globalThis.location, engine: globalThis.engine, setInterval: globalThis.setInterval }
  // (The page's bridge lives as long as the page, and so do its timer and its worker, with a line to it and a ping. Any of them left keeps this process from ending.)
  const timers = [], workers = []
  globalThis.setInterval = (...of) => { const timer = was.setInterval(...of); timers.push(timer); return timer }
  globalThis.Worker = class { constructor() { workers.push(this) } postMessage(ask) { asks.push(ask) } addEventListener() {} terminate() {} }
  globalThis.location = new URL('http://localhost/')
  globalThis.engine = {}
  try {
    const { createMoverBridge } = await import('../places/sf/main/physics-bridge.ts')
    const { createToldScratch } = await import('../../../engine/page/told.ts')
    for (const order of ['after', 'before']) {
      const lab = createLab(openCore(), WIDE_PAD), id = lab.spawn(loadCar('hoshi_wrt'), [1000, PAD_Y + 3, 4040]), at = [3000, PAD_Y, 4050]
      for (let i = 0; i < 480; i++) lab.advance()
      assert.equal(lab.core.bodies_count(), 0, 'parked at Mack’s, it sleeps')
      const thing = { id, alive: true, state: { feet: 4 }, motor: { feet: [], steer: 0, upright: 0 } }, ear = createLivingHeard(hearing(thing))
      const piece = { pos: [...lab.get(id).pos], rot: [0, 0, 0, 1] }, noop = () => {}
      let bodies = 1, ticking = false, sent = 0
      asks.length = 0
      const bridge = await createMoverBridge({
        query: location.searchParams, stageWorkbench: false, world: { stats: {}, paged: {}, edit: noop }, off: new Set(), moverBudget: { tier: 2 },
        getPodiumActive: noop, getResetInProgress: noop, getAlive: () => ({ riding: thing, things: [thing], tune: { crashFeel: 1 }, heard: ear.heard }),
        getMe: () => ({ heard: noop, asked: noop, drawn: noop, edit: noop }), shots: () => ({ heard: noop }),
        getBodies: () => bodies, setBodies: (n) => { bodies = n }, onRoadContact: noop, getTicking: () => ticking, setTicking: (on) => { ticking = on },
        getTickSentAt: () => sent, setTickSentAt: (t) => { sent = t }, getWorldPace: () => 1, march: { rain: 0 },
        getRewind: noop, getShadow: noop, getEars: noop, onCollision: noop, water: { landings: [] }, getFrameMs: () => 17, getScale: () => 1, post: noop,
        getCleave: noop, getPillars: noop, getRubble: noop, getStreetLife: noop, getThrown: () => [], getFlames: () => [], folkSeen: new Map(),
        staff: { changed: noop }, farModel: {}, markGiEditPending: noop, spoiled: [],
        createToldScratch, readInto: (told) => told, extrapolatePose: noop, spent: { heard: 0 }, report: { notes: [] },
      })
      bridge.moving.set(id, piece)
      const coming = []
      const work = () => {
        for (const ask of asks.splice(0)) {
          if (ask.place) lab.core.living_place(ask.place.id, ...ask.place.at, ...ask.place.rot)
          if (ask.tick === undefined) continue
          const words = lab.advance(ask.tick)
          coming.push({ words, step: true, steps: Math.round(ask.tick * 120), bodies: lab.core.bodies_count(), burning: 0, flowing: false, released: false, ms: 0, age: ask.age })
        }
      }
      const hear = () => { while (coming.length) bridge.mover.onmessage({ data: coming.shift() }) }
      bridge.fallOn(1 / 60); work()
      assert.deepEqual(coming.map((a) => a.bodies), [0], 'the last step before the cut is on its way back, and nothing moved in it')
      if (order === 'before') hear()
      const settled = pickupSettled(thing.state, ...at)
      // (As `Living.place` does.)
      thing.toldAt = undefined
      bridge.mover.postMessage({ place: { id, at: [at[0], at[1] + 8, at[2]], rot: [0, 0, 0, 1] } })
      bridge.wake()
      if (order === 'after') hear()
      let landed = 0
      for (let frame = 1; frame <= 600 && !landed; frame++) {
        bridge.fallOn(1 / 60); work()
        if (frame === 1) assert.equal(coming.length, 1, `the answer ${order} the car was put down: a step goes out for it`)
        hear()
        if (settled(thing.state, bridge.went.get(piece)?.toPos, ear.asleep(thing))) landed = frame
      }
      assert.ok(landed > 0 && landed < 120, `the answer ${order}: it lands by its own report (frame ${landed})`)
      assert.ok(thing.state.feet >= 2 && Math.abs(bridge.went.get(piece).toPos[0] - at[0]) < 50)
      for (let i = 0; i < 400; i++) { bridge.fallOn(1 / 60); work(); hear() }
      assert.equal(ticking || bodies > 0, false, 'and once it sleeps no more steps are asked for')
    }
  } finally { timers.forEach(clearInterval); for (const worker of workers) worker.terminate(); Object.assign(globalThis, was) }
  // It hung the machine's queue for forty minutes on 2026-12-19.
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(process.getActiveResourcesInfo().filter((r) => r === 'MessagePort'), [], 'nothing of the bridge is left open')
})

test('a solver that stops is not a car that sleeps', () => {
  // One, two and three reports in place, and then no answer of any kind.
  for (const stops of [700, 1000, 1250]) assert.equal(drop(300, { stops }), Infinity, `the solver stops after ${stops} ms`)
})

test('a car asleep has to be where it was put, by the solver, at the moment it is asked', () => {
  // Four reports in place, the last at 1.5 s, and only then, with the car silent, is it somewhere else.
  const after = (bad) => (t) => (t > 1500 ? bad : [30, 24, 70])
  for (const [why, bad] of [['no position', undefined], ['not a number', [NaN, 24, 70]], ['five metres along', [81, 24, 70]],
    ['two metres up', [30, 36, 70]], ['under the world', [30, -2, 70]]]) assert.equal(drop(300, { pose: after(bad) }), Infinity, why)
})

test('an unstreamed Grant Avenue cannot start a timer or take custody of a delivery', async () => {
  const f = fixture()
  f.alive.where = () => ({ at: [START.x * 10, -21, START.z * 10] })
  assert.equal(await f.run.start(), false)
  assert.ok(!f.run.records.running && !f.state.pickups && !f.state.deliveries)
  f.run.destroy()
})

test('a busy driver, a cancelled load and an order arriving mid-load cannot start or pay a trip', async () => {
  const f = fixture()
  f.block('Lose the police first.')
  assert.equal(await f.run.start(), false)
  assert.equal(f.state.notice, 'Lose the police first.')
  f.block('')
  f.pause()
  const late = f.run.start()
  assert.ok(f.run.pending)
  f.run.stop()
  f.resume()
  assert.equal(await late, false)
  const interrupted = f.run.start()
  f.available(false)
  f.resume()
  assert.equal(await interrupted, false)
  assert.ok(!f.run.active && !f.run.records.running && !f.state.pickups && !f.state.deliveries)
  f.run.destroy()
})

test('dismount, hard reset, rewind, destroyed car and a discontinuous ride each cancel exactly once', async () => {
  for (const why of ['mount', 'reset', 'rewind', 'wreck', 'teleport']) {
    const f = fixture()
    assert.ok(await f.run.start())
    f.tick(0)
    if (why === 'mount') f.alive.riding = {}
    if (why === 'reset') f.run.reset()
    if (why === 'rewind') f.run.beforeStunts(0.1, true)
    if (why === 'wreck') f.alive.riding.alive = false
    if (why === 'teleport') f.tick(1)
    f.run.beforeStunts(0.1, false)
    assert.equal(f.state.cancelled, 1, why)
    assert.equal(f.run.result, null, why)
    assert.equal(f.run.records.bestSeconds, 0, why)
    f.run.destroy()
  }
})

test('an ordinary street record does not fill the station before a real free-roam sighting', () => {
  const f = fixture()
  f.radio()
  f.bank('Sunset Blvd', 'smash', 0, 110)
  assert.equal(f.state.broadcasts, 0)
  assert.ok(f.run.records.records.some(row => row.street === 'Sunset Blvd' && row.bestCombo >= 110))
  assert.ok(f.run.report('Big crunch near the beach.', 'Ocean Beach'))
  assert.equal(f.run.report('Another one.', 'Ocean Beach'), false)
  assert.equal(f.state.broadcasts, 1)
  f.run.destroy()
})

test('only a clean bank earns wheels and one bulletin, a record needs a real stopped handoff and survives ordinary reset', async () => {
  const f = fixture()
  f.run.reset(true)
  assert.ok(await f.run.start())
  f.radio()
  f.bank(JUMP, 'air', 12, 0)
  assert.equal(f.run.history.bronze, false)
  f.bank(JUMP, 'air', 9, 400)
  f.bank(JUMP, 'air', 6, 120)
  assert.equal(f.state.broadcasts, 1)
  assert.ok(f.run.history.bronze)
  assert.equal(f.run.history.rep, 2)
  f.alive.riding.state.horizontalSpeed = 100
  f.alive.telemetry.kmh = 0 // sideways slide at 36 km/h
  for (let i = 0; i <= 100; i++) f.tick(i / 100)
  assert.ok(!f.run.atDoor() && !f.state.deliveries && !f.run.records.bestSeconds)
  f.alive.riding.state.horizontalSpeed = 11
  f.alive.telemetry.kmh = 4
  for (let i = 0; i < 6; i++) f.tick(1)
  assert.equal(f.state.deliveries, 1)
  assert.ok(f.run.result.best && f.run.atCurb)
  assert.ok(f.run.records.bestSeconds > 10)
  const best = f.run.records.bestSeconds
  f.run.reset()
  assert.equal(f.run.records.bestSeconds, best)
  assert.equal(localHistory(save.prefs).deliveries, 1)
  f.run.reset(true)
  assert.equal(f.run.records.bestSeconds, 0)
  assert.equal(localHistory(save.prefs).deliveries, 0)
  assert.equal(f.run.history.bronze, true)
  f.run.destroy()
})

/** The run over the game's own wiring, seat, body on foot and solver, on a flat street at the pickup. No page and no GPU. */
async function street() {
  const element = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, prepend() {}, replaceChildren() {}, remove() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    addEventListener() {}, removeEventListener() {}, querySelector: element, querySelectorAll: () => Array.from({ length: 24 }, element), checkVisibility: () => true })
  globalThis.document ??= { ...element(), documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, querySelector: () => null }
  globalThis.window ??= globalThis
  globalThis.innerWidth ??= 1280
  globalThis.innerHeight ??= 720
  globalThis.addEventListener ??= () => {}
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const [{ living }, { createLivingWiring }, { person }, { createToldScratch, read: readTold }] = await Promise.all([
    import('../../../kits/vehicles/living/controller.ts'), import('../places/sf/main/living-wiring.ts'), import('../../../engine/page/person.ts'), import('../../../engine/page/told.ts')])
  const x = 4000, z = 4000, dt = 1 / 60, east = START.x * 10 - x, south = START.z * 10 - z
  const lab = createLab(openCore(), [[x - 1500, x + 1500, PAD_Y - 2, PAD_Y, z - 1500, z + 1500, 6]])
  // (The pad is an edit, which the height of the land does not count.)
  const core = { ...lab.core, ground_at: () => PAD_Y }
  const words = (at, n) => new Uint32Array(core.memory.buffer, at, n).slice()
  const floats = list => { const at = core.edits_room(list.length); new Float32Array(core.memory.buffer, at, list.length).set(list) }
  const asks = [], modes = [], moving = new Map(), stick = [0, 0], held = new Set()
  const pose = { x: x / 10 - 40, y: PAD_Y / 10 + 1.75, z: z / 10, yaw: 0, pitch: -0.1 }
  const controls = { stick, thumb: null, stickSide: 'left', held: code => held.has(code), turn: () => [0, 0], live: () => true, always() {}, use() {}, hold() {},
    push(mode) { modes.push(mode); return () => { const i = modes.indexOf(mode); if (i >= 0) modes.splice(i, 1) } } }
  const hud = { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} }
  const send = ask => asks.push(ask), wake = () => {}
  let walks = 0
  const me = person({ send, wake, own: true, kind: core.world_kind, pose, seed: 1, input: controls, hud, folk: { from: [], draw() {}, drop() {} } })
  const { walk } = me
  me.walk = (on, ...rest) => { if (on && !me.on) walks++; walk(on, ...rest) }
  const look = size => ({ born: { low: [0, 0, 0], com: [0, 0, 0], size, faces: new Uint32Array(0) }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} })
  const { alive, exitOnFoot } = createLivingWiring({
    query: new URLSearchParams(), core, getInner: () => core, mover: { postMessage: send }, moving, controls, pose, living, far: null, getMade: () => ({ on() {} }),
    getMe: () => me, getStreetLife: () => null, getEars: () => null, getPillars: () => null, getPolice: () => null, getRacing: () => null, getGarages: () => null,
    over: hud, march: { rain: 0, day: 1 }, roadTracks: { lift() {}, mark() {} }, tireRubber: { lift() {}, lay() {} }, racingMix: { crash() {} },
    smoke: { tireSmoke() {}, exhaust() {}, engine() {}, glint() {}, crash() {} }, debris: { spark() {}, dust() {}, burst() {} }, hue: () => [0.5, 0.5, 0.5],
    lookFaces: new WeakMap(), smoothing: new Map(), smoothen() {}, falling: { add: born => ({ ...look(born.size), born }), refit() {} },
    thing: (_, size) => look(size).born, wake, setDriveLens() {}, setPlayerSiren() {}, isBeforeGarageDoor: () => false, worldPace: () => 1, stunts: () => ({}),
  })
  const making = loadCar('steiner')
  /** The mover's part, for what is asked here. */
  const work = ask => {
    if (ask.spawn) {
      const id = lab.spawn(making, ask.spawn.low), { pos, rot } = lab.get(id), { low, size } = ask.spawn, com = pos.map((v, i) => v - low[i])
      moving.set(id, { pos: [...pos], rot: [...rot], cell: 1, born: { low: [...low], size, com, faces: new Uint32Array(0) }, destroy() {} })
      const { told } = createToldScratch()
      told.born.push({ id, cells: 100, low, size, com, faces: new Uint32Array(0) })
      alive.heard({ spawned: id }, told)
    }
    if (ask.figure) {
      const { low, size, motor } = ask.figure, n = core.living_figure(...low, ...size), told = readTold(words(core.bodies_words(), n)), figure = core.living_last()
      assert.ok(figure, 'the solver made the body')
      floats(motor)
      core.living_motor(figure, motor.length)
      me.heard({ figure, bodies: core.bodies_count() }, told)
    }
    if (ask.walk) core.living_walk(ask.walk.id, ask.walk.heading, ask.walk.go, ask.walk.side, ask.walk.rise, ask.walk.jump ? 1 : 0)
    if (ask.motor) { floats(ask.motor.numbers); core.living_motor(ask.motor.id, ask.motor.numbers.length) }
    if (ask.ways) core.living_ways(ask.ways.id, ask.ways.fall, ask.ways.climb)
    if (ask.down) core.living_down(ask.down.id, ...ask.down.way, ask.down.cling ? 1 : 0)
    if (ask.drive) lab.drive(ask.drive.id, ask.drive.go, ask.drive.turn, ask.drive.rise)
    if (ask.vanish !== undefined) { core.living_vanish(ask.vanish); moving.delete(ask.vanish) }
  }
  const settle = () => { while (asks.length) work(asks.shift()) }
  const tick = (seconds = dt) => {
    for (let i = 0; i < Math.round(seconds / dt); i++) {
      // (The free camera's own flight, main/camera.ts: forward along the look.)
      if (!alive.frame(dt) && !me.on) pose.z += stick[1] * dt * 60
      me.frame(dt)
      settle()
      me.asked(0)
      const told = lab.advance(), at = core.bodies_draw_moves()
      for (const [id, piece] of moving) { const s = lab.get(id); piece.pos = [...s.pos]; piece.rot = [...s.rot] }
      const answer = { step: true, steps: core.bodies_last_steps(), steppedSeconds: core.bodies_last_dt(), simDt: core.bodies_last_pose_dt(), poseHorizon: core.bodies_pose_horizon(), bodies: core.bodies_count(), drawMoves: words(at, 2 + words(at, 2)[1]) }
      me.heard(answer, told)
      alive.heard(answer, told)
      settle()
    }
  }
  const spawn = async at => {
    const coming = alive.spawn({ ...making, low: [at - 20, PAD_Y + 1, z] })
    settle()
    const car = await coming
    tick(1)
    return car
  }
  const control = () => ({ dataset: {}, getAttribute: () => null, setAttribute() {}, querySelector: () => control() })
  const panel = { ...control(), querySelectorAll: () => [control(), control()], remove() {} }
  let customer = false, sink, cancelled = 0, delivered = 0, undo
  const run = createNorthBeach({
    // (The pad lies near the solver's origin. The run is told where it would be in the city.)
    land, alive: Object.create(alive, { where: { value: (...of) => { const w = alive.where(...of); return w && { ...w, at: [w.at[0] + east, w.at[1], w.at[2] + south] } } } }),
    phone: { closePhone() {} }, hud: { ...hud, panel: () => panel }, sound: () => null, map: () => null,
    player: () => { const at = alive.rider?.at ?? me.feet?.at ?? [0, 0, 0]; return customer ? { ...FINISH, driving: true } : { x: (at[0] + east) / 10, z: (at[2] + south) / 10, driving: !!alive.riding } },
  }, {
    engine: { setStreetStunts: s => { sink = s }, resetSession: () => sink?.settle(0) }, busy: () => '', ready: () => false, radioVolume: () => 0, bulletin: () => '',
    // What play-features' pickup does once its car stands at the kerb.
    async prepare(_live, signal) {
      if (alive.riding) return { car: alive.riding, shop: {} }
      const car = await spawn(x)
      undo = seatForPickup({ me, alive, pose, exitOnFoot }, car)
      const abort = () => { undo(); alive.vanish(car) }
      signal.addEventListener('abort', abort, { once: true })
      return { car, shop: {}, accept: () => signal.removeEventListener('abort', abort) }
    },
  }, {
    available: () => true, signedUp: () => true, changed() {}, arrived() {}, pickup: () => refuse ? null : { id: 'june' }, cancel() { cancelled++ },
    deliver(orderId) { delivered++; run.finish('perfect', { orderId, totalPay: 80, flags: [] }) },
  })
  let refuse = false
  const play = seconds => { for (let i = 0; i < Math.round(seconds / dt); i++) { tick(); run.beforeStunts(dt, false); run.frame(dt) } }
  return {
    run, me, alive, pose, stick, play, spawn, get walks() { return walks }, get cancelled() { return cancelled }, get delivered() { return delivered },
    refuse() { refuse = true }, atCustomer(v) { customer = v },
    /** F, and the time it takes to be out. */
    getOut() { assert.equal(modes.at(-1).key('KeyF', {}), true); play(1); assert.equal(alive.riding, null) },
    /** On their feet on the street, and how far from `to` (metres). */
    standing(to, what) {
      assert.ok(me.on && me.feet, what + ': on foot')
      assert.ok(Math.abs(me.feet.at[1] - PAD_Y) < 1.5, `${what}: grounded, not ${me.feet.at[1] - PAD_Y} cells off`)
      assert.ok(pose.y > PAD_Y / 10 + 0.5, what + ': the eye is over the street')
      return Math.hypot(me.feet.at[0] - to[0], me.feet.at[2] - to[2]) / 10
    },
  }
}

test('a run taken on foot is left on foot, beside the car, and the next keys walk', async () => {
  for (const ending of ['cancelled by getting out', 'delivered first']) {
    const s = await street()
    s.me.walk(true)
    s.play(1)
    assert.ok(await s.run.start())
    const car = s.alive.riding
    assert.ok(car && !s.me.on)
    s.play(5)
    if (ending === 'delivered first') {
      s.atCustomer(true)
      s.play(1)
      s.atCustomer(false)
      assert.equal(s.delivered, 1)
    }
    s.getOut()
    assert.deepEqual([s.run.active, s.cancelled, s.walks], [false, ending === 'delivered first' ? 0 : 1, 2], ending)
    assert.ok(s.standing(s.alive.where(car).at, ending) < 4, 'beside the car')
    const from = [...s.me.feet.at]
    s.stick[1] = -1
    s.play(3)
    assert.ok(s.standing(from, ending + ', walking') > 3, 'the keys move the feet')
    s.run.destroy()
  }
})

test('a pickup given up puts the player back on foot where they were, once, and the next car is an ordinary one', async () => {
  const s = await street()
  s.me.walk(true)
  s.play(1)
  const home = [...s.me.feet.at], { yaw } = s.pose
  s.refuse()
  assert.equal(await s.run.start(), false)
  s.play(1)
  assert.equal(s.alive.riding, null)
  assert.ok(s.standing(home, 'given up') < 1)
  assert.deepEqual([s.walks, s.pose.yaw], [2, yaw])
  const car = await s.spawn(home[0] + 60)
  s.alive.mount(car)
  assert.ok(!s.me.on, 'nobody is left standing beside the car they are in')
  s.play(0.5)
  s.getOut()
  assert.ok(s.standing(s.alive.where(car).at, 'a parked car') < 4)
  s.run.destroy()
})

test('a run taken at the wheel or from the free camera ends as it did', async () => {
  for (const before of ['wheel', 'camera']) {
    const s = await street()
    if (before === 'wheel') {
      s.me.walk(true)
      s.play(1)
      s.alive.mount(await s.spawn(4000))
    }
    const { riding } = s.alive
    assert.ok(await s.run.start())
    if (riding) assert.equal(s.alive.riding, riding)
    s.play(1)
    s.getOut()
    assert.equal(s.cancelled, 1)
    assert.equal(s.me.on, before === 'wheel')
    s.run.destroy()
  }
})

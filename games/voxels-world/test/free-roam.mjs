// Logic and failure paths. sf-free-roam.mjs drives the built player and real solver.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freeRoam } from '../places/sf/free-roam.ts'
import { SPOTS, clearStart, project } from '../places/sf/free-roam-spots.ts'
import { spotRecords } from '../places/sf/free-roam-records.ts'
import { dareLine } from '../places/sf/free-roam-ui.ts'
import { along, timberEdit } from '../places/sf/street-course.ts'
import { createStreetRecords, validGhost } from '../../../engine/page/street-records.ts'
import { createStuntEngine } from '../../../engine/page/stunts.ts'
import { createToldScratch, readInto, STRUCK_POST, STRUCK_ROAD_LOAD } from '../../../engine/page/told.ts'
import { openSave, SAVE_KEY } from '../../../engine/page/save.ts'
import { checkFenceBoards, waitForFence } from './lib/fence-ready.mjs'

const [plaza, marina, pier, ocean, palace, park] = SPOTS
const land = { feet_at: () => 100 }
// Distance and crossing speed are unrounded floating-point measurements.
const measured = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' vs ' + expected)
const memory = () => {
  const data = new Map()
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }
}
function rig(spot, prefs = memory()) {
  const book = spotRecords(prefs), streets = createStreetRecords(undefined, prefs)
  const car = { id: 29, alive: true, state: { feet: 4, speed: 0, boost: 0.32, wear: 0.2 } }
  const stunts = createStuntEngine({ storage: null })
  streets.attach(stunts)
  const front = [spot.ax, 0, spot.az], state = { ready: true, allowed: true, wanted: false, busy: false, fm: true,
    warms: 0, released: 0, placed: 0, edits: [], awards: [], delays: [], calls: [], people: [] }
  const at = (s, t = 0, y = 108) => {
    const p = along(spot, s, t)
    return [p.x * 10, y, p.z * 10]
  }
  let pos = at(0)
  const alive = { riding: car, asleep: () => !!state.asleep, where: (_, source) => ({ at: source === 'solver' ? pos : state.drawn ?? pos, front }), tune: { crashFeel: 1 } }
  const roam = freeRoam({
    land, alive, stunts, ready: () => state.ready, lay: e => state.edits.push(e), retained: n => !!state.edits[n - 1],
    available: (broken = false) => (alive.riding || broken) && state.allowed, wanted: () => state.wanted,
    warm() {
      state.warms++
      const release = () => { state.released++ }
      return state.preparing ? state.preparing.then(ok => ok ? release : null) : Promise.resolve(release)
    },
    lineUp: (_, c) => {
      assert.equal(car, c)
      if (state.busy) return null
      state.placed++
      return pos = at(0)
    },
    refill: (id, n) => state.awards.push([id, n]), collapse: (...args) => state.delays.push(args),
    people: () => state.people, canSpeak: p => !p.injured, street: () => 'Street',
    radio: (words, place) => { if (state.fm) state.calls.push([words, place]); return state.fm },
  }, { show() {}, hide() {}, map() {}, wipeout(s) { state.wipeout = s.name } }, book)
  function drive(s, { dt = 0.1, feet = 4, t = 0, y = 108, speed = 200, drift = false, interrupted = false, impacts = [] } = {}) {
    pos = at(s, t, y)
    car.state = { ...car.state, speed, horizontalSpeed: speed, feet }
    roam.frame(dt, interrupted)
    streets.update(dt, ...pos, 0, 'Grove St')
    stunts.step({ driving: true, dt, kmh: speed * 0.36, feet, touches: 0, slip: drift ? 0.8 : 0,
      drifting: drift, at: pos, rot: [0,0,0,1], front, impacts })
  }
  function through(from, to, options) { for (let s = from; s <= to; s += 2) drive(s, options) }
  const contact = (struck = [], ploughed = [], broke = []) => roam.contact(car, { struck, ploughed, broke })
  drive(0)
  return { state, drive, through, car, alive, stunts, spot, roam, prefs, streets, book, contact, at }
}

function jump(h, offset = 0) {
  const lip = h.spot.mark + offset
  h.through(2, lip - 2)
  h.through(lip, lip + 10, { feet: 0, y: 122 })
  h.drive(lip + 12)
}

test('two cuts, two measured traps and two drift zones have unique persistent identities', () => {
  assert.equal(new Set(SPOTS.map(s => s.id)).size, 6)
  assert.equal(SPOTS.filter(s => s.cut).length, 2)
  for (const spot of SPOTS) {
    const h = rig(spot)
    assert.equal(h.roam.current.phase, 'offer')
    assert.equal(h.state.edits.length, spot.kind === 'drift' ? 2 : 3)
    h.drive(1)
    assert.equal(h.state.edits.length, spot.kind === 'drift' ? 2 : 3)
    const line = dareLine(h.roam.current, 0, 'mph')
    assert.match(line, spot.kind === 'speed' ? /Speed trap .* mph/ : /^(Jump|Drift) .* m$/)
  }
})

test('real stunt scorer banks a jump once and keeps existing street totals and the delivery ghost', () => {
  const h = rig(plaza)
  h.streets.start()
  for (let i = 0; i < 30; i++) h.streets.update(0.1, ...h.at(i), 0, 'Grove St')
  h.streets.update(0.05, ...h.at(29.5), 0, 'Grove St')
  h.streets.finish()
  assert.equal(h.streets.seconds, 3.05)
  const before = h.prefs.getItem('vw.street-records.v1')
  const delivery = JSON.parse(before).ghost
  assert.equal(delivery.seconds, 3.05)
  h.streets.dismount()
  jump(h)
  assert.equal(h.roam.current.phase, 'bank')
  assert.ok(!h.book.get(plaza).best)
  assert.equal(h.prefs.getItem('vw.street-records.v1'), before)
  h.through(plaza.mark + 14, plaza.mark + 74)
  assert.equal(h.roam.current.phase, 'result')
  const best = h.book.get(plaza).best
  assert.ok(h.roam.current.pb && validGhost(best.ghost))
  measured(best.score, 12)
  assert.equal(h.streets.records[0].biggestJump, 12)
  assert.equal(h.streets.bestSeconds, 3.05)
  assert.deepEqual(JSON.parse(h.prefs.getItem('vw.street-records.v1')).ghost, delivery)
  assert.deepEqual(spotRecords(h.prefs).get(plaza).best, best)
  assert.equal(h.book.get(marina).best, undefined)
})

test('a one-frame hop as the chain expires cannot pay the combo and lose the landing', () => {
  for (const feet of [0, 1]) {
    const h = rig(plaza)
    jump(h)
    let s = plaza.mark + 12
    for (let i = 0; i < 30 && h.stunts.state.grace > 0.11; i++) h.drive(s += 2)
    h.drive(s += 2, { feet })
    h.drive(s += 2, { feet })
    h.drive(s + 2)
    assert.equal(h.stunts.state.phase, 'banked')
    assert.equal(h.roam.current.message, '')
    measured(h.book.get(plaza).best?.score, 12)
  }
})

test('off-course air, manual bank, a crash before payout and cancellation cannot bank a jump', () => {
  for (const reason of ['elsewhere', 'manual', 'impact', 'cancel', 'reset', 'rewind']) {
    const h = rig(plaza)
    jump(h, reason === 'elsewhere' ? -30 : 0)
    if (reason === 'manual') h.stunts.bank()
    if (reason === 'impact') h.drive(plaza.mark + 14, { impacts: [80] })
    if (reason === 'cancel') h.roam.cancel()
    if (reason === 'reset') h.roam.reset()
    if (reason === 'rewind') h.drive(plaza.mark + 14, { interrupted: true })
    h.through(plaza.mark + 16, plaza.mark + 86)
    assert.ok(!h.book.get(plaza).best, reason)
  }
})

test('drift must start inside the spot and finish on the street before the chain banks', () => {
  for (const spot of [palace, park]) for (const early of [true, false]) {
    const h = rig(spot), start = early ? 16 : spot.mark - 14
    h.through(2, start - 1)
    h.through(start, start + 18, { drift: true })
    h.through(start + 20, start + 94)
    if (early) assert.equal(h.book.get(spot).best, undefined)
    else measured(h.book.get(spot).best.score, 20)
  }
})

test('a short flick cannot claim a longer drift in the same combo', () => {
  const h = rig(park)
  h.through(2, 68)
  h.through(70, 76, { drift: true })
  h.through(78, 92)
  assert.equal(h.roam.current.phase, 'bank')
  h.through(94, 126, { drift: true })
  h.through(128, 194)
  const { score, ghost } = h.book.get(park).best
  measured(score, 34)
  assert.deepEqual(ghost.path.slice(-3, -1), [0, 2].map(i => Math.round(h.at(130)[i])))
})

test('a clean landing freezes its trace while the driver chains props past the block or the clock', () => {
  for (const distance of [1, 3.4]) {
    const h = rig(plaza)
    jump(h)
    const end = plaza.mark + 12
    for (let i = 1; i <= 320; i++) {
      h.drive(end + i * distance, { speed: distance * 100 })
      if (i % 16 === 0) h.stunts.smash('Post smash', 140)
    }
    assert.equal(h.roam.current?.phase, 'bank')
    assert.ok(!h.book.get(plaza).best)
    for (let i = 321; i <= 353; i++) h.drive(end + i * distance)
    const { score, ghost } = h.book.get(plaza).best
    measured(score, 12)
    assert.ok(ghost.seconds < 4)
    assert.deepEqual(ghost.path.slice(-3, -1), [0, 2].map(i => Math.round(h.at(end)[i])))
    assert.equal(h.roam.current?.phase, 'result')
  }
})

test('a hard crash before the trap invalidates even a run with no combo, only big crashes make news', () => {
  for (const cause of ['traffic', 'wall']) for (const speed of [65, 115]) {
    const h = rig(ocean)
    h.through(2, 76)
    if (cause === 'traffic') h.stunts.spotter.crash(speed)
    else h.contact([{ a: h.car.id, b: 0, speed, flags: 1, took: [speed, 0] }])
    h.through(78, 180)
    assert.equal(h.roam.current.message, 'Wipeout')
    assert.ok(!h.book.get(ocean).best)
    assert.equal(h.state.calls.length, Number(speed >= 100))
  }
})

test('speed traps read the grounded crossing speed, reject bypasses and leave each faster replay paired with its score', () => {
  for (const spot of [pier, ocean]) for (const miss of ['side', 'above', 'air', 'jumped', 'valid']) {
    const h = rig(spot)
    h.through(2, spot.mark - 1, { speed: 330 })
    const kmh = spot === pier ? 102.6 : 97.2 // cross halfway or two thirds through the last sample
    h.drive(spot.mark + (miss === 'jumped' ? 65 : 1), { speed: 240, feet: miss === 'air' ? 0 : 4,
      t: miss === 'side' ? 10 : 0, y: miss === 'above' ? 140 : 108 })
    const best = h.book.get(spot).best
    if (miss !== 'valid') { assert.equal(best, undefined, miss); continue }
    measured(best.score, kmh)
    assert.ok(validGhost(best.ghost))
    const other = rig(spot, h.prefs)
    other.through(2, spot.mark + 2, { speed: 140 })
    assert.deepEqual(other.book.get(spot).best, best)
    assert.equal(other.roam.current.pb, false)
  }
})

test('a predicted crossing cannot score a trap or move its replay past a stop short of the line', () => {
  const h = rig(pier)
  h.through(2, 124)
  h.state.drawn = h.at(129)
  h.drive(126, { speed: 360 })
  h.roam.frame(0.04, false)
  h.drive(126.5, { speed: 0 })
  assert.equal(h.roam.current.phase, 'running')
  assert.equal(h.book.get(pier).best, undefined)
  h.state.drawn = h.at(132)
  h.drive(127.5, { speed: 120 })
  const best = h.book.get(pier).best
  measured(best.score, 21.6)
  assert.deepEqual(best.ghost.path.slice(-3, -1), [Math.round(h.at(127)[0]), Math.round(h.at(127)[2])])
})

test('traps use the wheel contact nearest the line and require support on both sides of an exact tie', () => {
  for (const [before, after, end, scored] of [
    [0, 4, 130, false], [4, 0, 130, true], [4, 0, 127.25, false],
    [0, 4, 128, false], [4, 0, 128, false], [2, 2, 128, true],
  ]) {
    const h = rig(pier)
    h.through(2, 124)
    h.drive(126, { feet: before })
    h.drive(end, { feet: after })
    assert.equal(!!h.book.get(pier).best, scored, [before, after, end].join('/'))
  }
})

test('a below-target record shows both the new best and what to beat', () => {
  const h = rig(pier)
  h.through(2, 128, { speed: 180 })
  const best = h.book.get(pier).best
  assert.equal(best.score, 64.8)
  const d = h.roam.current
  assert.match(dareLine(d, best.score, 'kmh'), /^New best .*65.*Aim for 72/)
  assert.match(dareLine({ ...d, score: 71.9 }, 71.9, 'mph'), /^New best .*Just under /)
  assert.match(dareLine({ ...d, pb: false }, best.score, 'mph'), /^40 mph .*Aim for 45 mph/)
})

test('showing 72 km/h does not turn a near miss into a win or hide the next real best', () => {
  const h = rig(pier)
  h.through(2, 128, { speed: 71.96 / 0.36 })
  const short = h.book.get(pier).best
  assert.ok(short.score < pier.target)
  assert.match(dareLine(h.roam.current, short.score, 'kmh'), /New best .*Just under 72/)
  const next = rig(pier, h.prefs)
  next.through(2, 128, { speed: 200 })
  assert.equal(next.book.get(pier).best.score, 72)
  assert.equal(dareLine(next.roam.current, 72, 'kmh'), 'New best · 72 km/h')
})

test('a trap measures the line, closing the replay there even on the last frame of the clock', () => {
  for (const [start, end, wait, reason] of [
    [4.35, 4.75, 0.04, ''], [4.95, 4.35, 0.04, 'Missed the trap'], [4.35, 4.75, 0.06, 'Time up'],
  ]) {
    const h = rig(pier)
    // Cross both the 12 m start and the 127 m gate halfway through
    // a frame. 24.85 s + 0.05 + wait + 0.05 = 24.99 or 25.01 s.
    h.drive(11, { t: start, speed: 200 })
    for (let i = 0; i < 249; i++) h.drive(13 + 113 * i / 248, { t: start, speed: 200 })
    h.drive(126, { t: start, speed: 200, dt: 0.05 })
    h.drive(126, { t: start, speed: 200, dt: wait })
    h.drive(128, { t: end, speed: 240 })
    assert.equal(h.roam.current.message, reason)
    const best = h.book.get(pier).best
    if (reason) { assert.equal(best, undefined); continue }
    measured(best.score, 79.2)
    assert.equal(best.ghost.seconds, 24.99)
    const [x0,,z0] = h.at(12, start)
    assert.deepEqual(best.ghost.path.slice(0, 2), [Math.round(x0), Math.round(z0)])
    const [x,,z] = h.at(127, 4.55)
    assert.deepEqual(best.ghost.path.slice(-3, -1), [Math.round(x), Math.round(z)])
  }
})

test('the Pier trap scores the full gap between the two shoulders, including the outside lane', () => {
  for (const t of [-5.1, -8.5]) {
    const h = rig(pier)
    h.through(2, pier.mark - 8)
    h.through(pier.mark - 6, pier.mark + 2, { t, speed: 240 })
    if (t === -5.1) measured(h.book.get(pier).best?.score, 86.4)
    else assert.equal(h.book.get(pier).best, undefined)
  }
})

test('a near miss cannot quote identical rounded speeds as the result and the goal', () => {
  for (const unit of ['mph', 'kmh']) {
    const d = { spot: pier, score: 71.9, phase: 'result' }
    assert.match(dareLine(d, 72, unit), /^Just under /)
  }
})

test('on a small map a tied ghost leaves the projected player arrow clear, then peels away', () => {
  const h = rig(pier)
  h.through(2, pier.mark + 1)
  const next = rig(pier, h.prefs)
  next.through(2, 32)
  const drawn = []
  const ctx = new Proxy({
    fill() { drawn.push('fill') }, stroke() { drawn.push(this.strokeStyle) },
  }, { get: (o, key) => o[key] ?? (() => {}) })
  let offset = 0
  const map = { width: 120, height: 60, yaw: 0, northX: 60, northY: 6, label: s => drawn.push(s),
    project: x => [60 + (Math.abs(x - next.at(46)[0] / 10) > 0.1 ? offset : 0), 43] }
  next.roam.mapLayer(ctx, map)
  assert.ok(drawn.includes('#ffd25a') && !drawn.includes('fill') && !drawn.includes('PB'), 'halo on a tie')
  next.through(34, 46)
  for (let i = 0; i < 15; i++) next.drive(46)
  offset = 26
  drawn.length = 0
  next.roam.mapLayer(ctx, map)
  assert.ok(drawn.includes('fill') && drawn.includes('PB'), 'full marker when the ghost pulls away')
})

test('Later survives opening the phone or changing cars until the driver leaves the block', () => {
  const h = rig(pier)
  h.roam.cancel()
  h.state.allowed = false
  h.drive(0)
  h.state.allowed = true
  h.drive(0)
  assert.ok(!h.roam.visible)
  h.alive.riding = { ...h.car, id: 6 }
  h.drive(0)
  assert.ok(!h.roam.visible)
  h.through(2, 74)
  for (let s = 72; s >= 0; s -= 2) h.drive(s)
  assert.equal(h.roam.current.phase, 'offer')
})

test('an ignored or backwards approach cannot start a clock, leaving the block makes the dare replayable', () => {
  const h = rig(ocean)
  h.roam.cancel()
  h.through(2, 52)
  assert.ok(!h.roam.visible)
  h.through(54, 76)
  for (let s = 76; s > 1; s -= 2) h.drive(s)
  assert.equal(h.roam.current.phase, 'offer')
  h.through(2, 24)
  assert.equal(h.roam.current.phase, 'running')
  h.drive(24, { dt: 0 })
  assert.equal(h.roam.current.phase, 'running')
  for (let i = 0; i < 260; i++) h.drive(24)
  assert.equal(h.roam.current.message, 'Time up')
  assert.ok(!h.book.get(ocean).best)
})

test('a late post strike gives no boost while settling or after cancelling the placement', async () => {
  const h = rig(plaza)
  const strike = { a: h.car.id, b: 0, flags: STRUCK_POST, speed: 130, took: [4, 0] }
  await h.roam.retry()
  h.drive(0)
  assert.equal(h.roam.current.phase, 'settling')
  h.contact([strike])
  h.roam.cancel()
  h.roam.contact(h.car, { struck: [strike], ploughed: [], broke: [] }, true)
  assert.deepEqual(h.state.awards, [])
  h.contact([strike])
  assert.equal(h.state.awards.length, 1, 'a new hit still counts')
})

test('a car that has gone to sleep on the line is ready, one whose solver has stopped is not', async () => {
  for (const asleep of [true, false]) {
    const h = rig(plaza)
    h.through(2, 32)
    await h.roam.retry()
    h.drive(34)
    h.drive(0) // on its way when the car was put there
    h.drive(0) // the one report in place that a slow page saw
    h.state.asleep = asleep
    for (let i = 0; i < 5; i++) h.roam.frame(0.1, false)
    assert.equal(h.roam.current.phase, asleep ? 'ready' : 'settling')
  }
})

test('an invitation can expire, an explicit line-up can wait for the driver', async () => {
  for (const linedUp of [true, false]) {
    const h = rig(pier)
    if (linedUp) await h.roam.retry()
    for (let i = 0; i < 350; i++) h.drive(0, { speed: 0 })
    if (!linedUp) { assert.equal(h.roam.visible, false); continue }
    assert.equal(h.roam.current?.phase, 'ready')
    h.through(2, 14)
    assert.equal(h.roam.current.phase, 'running')
  }
})

test('a single retry coalesces repeated keys, waits for fresh grounded reports and keeps the actual car', async () => {
  const h = rig(plaza)
  h.through(2, 32)
  await Promise.all(Array.from({ length: 60 }, () => h.roam.retry()))
  h.drive(34)
  assert.equal(h.state.placed, 1)
  for (let i = 0; i < 12; i++) { h.roam.retry(); h.roam.frame(0.1, false) }
  assert.equal(h.roam.current.phase, 'settling')
  for (let i = 0; i < 7; i++) h.drive(0, { feet: 0 })
  for (let i = 0; i < 4; i++) h.drive(0)
  assert.equal(h.roam.current.phase, 'settling')
  assert.equal(h.state.released, 0)
  h.drive(0)
  assert.equal(h.state.released, 1)
  assert.equal(h.roam.current.phase, 'ready')
  assert.equal(h.state.placed, 1)
  assert.equal(h.alive.riding, h.car)
  assert.deepEqual([h.car.state.boost, h.car.state.wear], [0.32, 0.2])
  h.through(2, 24)
  assert.equal(h.roam.current.phase, 'running')
})

test('a timed out mover cannot release or satisfy a newer retry at the same line', async () => {
  const h = rig(plaza)
  let resolve
  h.state.preparing = new Promise(r => { resolve = r })
  const old = h.roam.retry()
  for (let i = 0; i < 55; i++) h.drive(0)
  assert.equal(h.roam.current.message, 'Line unavailable')
  h.state.preparing = Promise.resolve(false)
  await h.roam.retry()
  resolve(true)
  await old
  h.drive(0)
  assert.equal(h.state.released, 1)
  assert.equal(h.state.placed, 0)
  assert.equal(h.roam.current.message, 'Line unavailable')
  h.state.preparing = null
  await h.roam.retry()
  h.drive(0)
  assert.equal(h.state.placed, 1)
  h.roam.reset()
  assert.equal(h.state.released, 2)
})

test('a late tile cannot move the car after cancel, job, rewind, dismount, change of car, wreck or wanted level', async () => {
  for (const reason of ['cancel', 'job', 'rewind', 'dismount', 'swap', 'wreck', 'wanted', 'timeout']) {
    const h = rig(pier)
    h.state.ready = false
    let resolve
    h.state.preparing = new Promise(r => { resolve = r })
    const retry = h.roam.retry()
    h.roam.retry()
    assert.equal(h.state.warms, 1)
    assert.equal(h.roam.current.phase, 'loading')
    if (reason === 'cancel') h.roam.cancel()
    if (reason === 'job') h.state.allowed = false
    if (reason === 'dismount') h.alive.riding = null
    if (reason === 'swap') h.alive.riding = { ...h.car, id: 111 }
    if (reason === 'wreck') h.car.state.wrecked = true
    if (reason === 'wanted') h.state.wanted = true
    if (reason === 'timeout') for (let i = 0; i < 55; i++) h.roam.frame(0.1, false)
    h.state.ready = true
    h.roam.frame(0.1, reason === 'rewind')
    resolve(true)
    await retry
    h.roam.frame(0.1, false)
    assert.equal(h.state.released, 1, reason)
    assert.equal(h.state.placed, 0, reason)
    assert.ok(!h.book.get(pier).best)
  }
})

test('a kerb car beside Great Highway leaves a usable start, but a vehicle or post in the lane blocks it', () => {
  const car = { size: [43, 15, 19], motor: { front: 0 } }
  const alive = { things: [car], where: () => null }
  const lane = { ...ocean, x: 43205.8, z: 70570, ax: 0.097, az: 0.995 }
  const x = Math.round(lane.x * 10), z = Math.round(lane.z * 10)
  // Actual kerb position from the Great Highway approach, in 10 cm cells.
  const parked = { x: 432025, y: 100, z: 705695, long: 46, wide: 20, heading: Math.atan2(lane.az, lane.ax) }
  const street = { people: [], snapshot: () => [parked] }
  const start = (solid = () => false) => clearStart(lane, car, alive, street,
    { ...land, world_kind: (a, y, b) => y < 100 || solid(a, y, b) })
  assert.deepEqual(start(), [x, 108, z])
  parked.x = x
  parked.z = z
  assert.notEqual(start()?.[2], z)
  parked.long = 400
  assert.equal(start(), null)
  parked.y += 80
  assert.equal(start()?.[2], z, 'cars on another level are clear')
  assert.equal(start(() => true), null)
  assert.notEqual(start((a, y, b) => a === x && b === z && y >= 104)?.[2], z)
  street.people = [{ at: [x, 100, z] }]
  assert.notEqual(start()?.[2], z)
  street.people = []
  alive.things.push({ ...car, alive: true })
  alive.where = other => other === car ? null : { at: [x, 100, z], front: [lane.ax, 0, lane.az] }
  assert.notEqual(start()?.[2], z)
})

test('retries skip an edited hole and a beam between the bumper and roof', () => {
  const car = { size: [43, 13, 19], motor: { front: 0 } }
  const line = { ...ocean, ax: 1, az: 0, x: 100, z: 100 }
  const start = kind => clearStart(line, car, { things: [], where: () => null }, null, { ...land, world_kind: kind })
  assert.deepEqual(start((x, y) => y < 100 && x < 970 ? 7 : 0), [930, 107, 1000])
  assert.deepEqual(start((x, y) => y < 100 || x === 1005 && y === 108 ? 7 : 0), [930, 107, 1000])
  assert.equal(start(() => 0), null)
  assert.equal(start((x, y) => y < 100 ? 5 : 0), null)
})

test('an occupied start, a failed placement and a late acknowledgement after cancellation never become a run', async () => {
  const h = rig(park)
  h.state.busy = true
  await h.roam.retry()
  h.drive(0)
  assert.equal(h.roam.current.message, 'Start blocked')
  h.state.busy = false
  await h.roam.retry()
  h.drive(0)
  for (let i = 0; i < 32; i++) h.roam.frame(0.1, false)
  assert.equal(h.roam.current.phase, 'result')
  await h.roam.retry()
  h.drive(0)
  h.roam.cancel()
  h.through(2, 46)
  assert.equal(h.roam.visible, false)
  assert.equal(h.state.placed, 2)
  assert.equal(h.state.released, 3)
  assert.ok(!h.book.get(park).best)
})

test('the whole scaffold disappears in one render column at each cut and trap', () => {
  for (const spot of [plaza, marina, pier, ocean]) {
    const { box } = rig(spot).state.edits.find(e => e.box[4] - e.box[1] >= 32)
    for (const axis of [0, 2]) assert.equal(Math.floor(box[axis] / 64), Math.floor((box[axis + 3] - 1) / 64),
      spot.name + ' spans separately rebuilt columns ' + box)
  }
})

test('the boards and scaffold feet clear the road probes and the full width of passing traffic', () => {
  // Signed metres from the approach line to SF's road centres and lanes
  // at each crossing. Include the outer lanes and both sides of the median.
  const lanes = [
    [pier, [-5.10, -1.80, -0.14, 1.52], [-4.73, -1.43, 0.24, 1.89]],
    [ocean, [-12.22, -10.57, -8.91, -1.33, 0.33, 1.97], [-11.96, -10.31, -8.66, -2.21, -0.56, 1.09]],
    [palace, [3.19, 4.83, 6.46]],
    [park, [-4.31]],
  ]
  for (const [spot, gate, shoulder] of lanes) for (const { words, box } of rig(spot).state.edits) {
    const tracks = box[4] - box[1] >= 32 ? shoulder : gate
    let gap = Infinity
    for (let i = 2; i < words.length; i += 7) {
      let left = Infinity, right = -Infinity
      for (const x of [words[i], words[i + 1]]) for (const z of [words[i + 4], words[i + 5]]) {
        const { t } = project(spot, x / 10, z / 10)
        left = Math.min(left, t); right = Math.max(right, t)
      }
      for (const lane of tracks) gap = Math.min(gap, Math.max(0, left - lane, lane - right))
    }
    assert.ok(gap >= 1.3, spot.name + ' leaves only ' + gap.toFixed(2) + ' m to passing traffic')
  }
})

test('painted wood never reads as a collapsed building to a traffic probe', () => {
  for (const spot of SPOTS) for (const { words } of rig(spot).state.edits) {
    for (let i = 8; i < words.length; i += 7) if (words[i] & 16) assert.equal(words[i] & 15, 10)
  }
})

test('the striped scaffold rail leaves the chase camera clear up to the deck', () => {
  const { data, base } = timberEdit(land, { x: 0, z: 0, ax: 1, az: 0 }, 'scaffold')
  let rail = false, deck = false
  for (let i = 0; i < data.length; i += 7) {
    if (data[i + 4] >= 15 || data[i + 5] <= -15) continue
    const y = data[i + 2] - base
    if (y < 12) rail = true
    else if (y >= 32) deck = true
    else assert.fail('cross brace in the centre at height ' + y)
  }
  assert.ok(rail && deck)
})

test('drift chevrons mark the start of the slide and the distance counts down to them', () => {
  for (const spot of [park, palace]) {
    const h = rig(spot)
    const entry = spot.mark - 48
    for (const edit of h.state.edits) {
      const [x0, , z0, x1, y1, z1] = edit.box
      const s = ((x0 + x1) / 20 - spot.x) * spot.ax + ((z0 + z1) / 20 - spot.z) * spot.az
      assert.ok(Math.abs(s - entry) < 0.5 && y1 - land.feet_at() >= 22, 'tall board at slide entry')
    }
    h.through(2, entry - 2)
    h.drive(entry - 1)
    assert.match(dareLine(h.roam.current, 0, 'mph'), /1 m ahead$/)
    h.drive(entry)
    assert.match(dareLine(h.roam.current, 0, 'mph'), /^Slide now/)
  }
})

function saw(h, kind, driver = h.car.id) {
  const s = h.spot, p = kind === 'barrier' ? along(s, s.mark, 5.8) : along(s, s.cut[kind])
  const { data } = timberEdit(land, { ...s, ...p }, kind)
  let nearest = Infinity, pos = 0
  for (let i = 0; i < data.length; i += 7) {
    const d = Math.hypot(data[i] - p.x * 10, data[i + 4] - p.z * 10)
    if (d < nearest) { nearest = d; pos = i }
  }
  return Int32Array.of(driver, data[pos], data[pos + 2], data[pos + 4], data[pos + 6])
}

test('the solver wire rejects a partial contact and the next step never replays old cuts', () => {
  const scratch = createToldScratch()
  const words = Uint32Array.of(19, 5, 29, 10, 12, -18, 625)
  assert.deepEqual([...readInto(words, scratch).ploughed[0]], [29, 10, 12, -18, 625])
  assert.equal(readInto(Uint32Array.of(19, 4, 29, 10, 12, 20), scratch).ploughed.length, 0)
  assert.equal(readInto(Uint32Array.of(19, 6, 29, 10, 12, 20, 625, 8), scratch).ploughed.length, 0)
})

test('only our physical board hits persist, one boost per object and no credit on a later visit', () => {
  for (const spot of [plaza, marina]) {
    const h = rig(spot)
    const right = saw(h, 'fence'), wrong = right.slice()
    wrong[4]++
    h.contact([], [saw(h, 'fence', 5), wrong])
    assert.equal(h.book.get(spot).gap, 0)
    h.contact([], [right, right])
    const gap = h.book.get(spot).gap
    assert.ok(gap > 0 && gap !== 511)
    assert.deepEqual(h.state.awards, [[h.car.id, 0.15]])
    assert.deepEqual(h.stunts.state.chain.map(c => c.kind), ['smash'])
    h.through(2, 18)
    h.contact([], [right])
    assert.equal(h.state.awards.length, 1)
    const other = rig(spot, h.prefs)
    assert.equal(other.book.get(spot).gap, gap)
    assert.ok(other.state.edits[1].words.length < h.state.edits[1].words.length)
    other.contact([], [right])
    assert.equal(other.state.awards.length, 0)
    assert.equal(other.state.calls.length, 0)
  }
})

test('an interrupted driver still physically breaks stamped wood without earning street bonuses', () => {
  for (const after of [false, true]) {
    const h = rig(marina), boards = saw(h, 'fence'), scaffold = saw(h, 'scaffold')
    h.state.allowed = false
    if (after) h.drive(1)
    const before = h.state.edits.length
    h.contact([], [saw(h, 'fence', 5)])
    assert.equal(h.state.edits.length, before)
    h.contact([], [boards, scaffold])
    assert.equal(h.state.edits.length, before + 2)
    assert.ok(spotRecords(h.prefs).get(marina).gap)
    assert.deepEqual([h.state.awards, h.state.calls, h.state.delays], [[], [], []])
    h.state.allowed = true
    h.drive(1)
    h.contact([], [boards, scaffold])
    assert.equal(h.state.awards.length, 0)
  }
})

test('a late fence cut belongs to the driver who stepped out, with no reward for either car', () => {
  for (const next of [null, { id: 3, alive: true }]) {
    const h = rig(plaza)
    h.alive.riding = next
    h.contact([], [saw(h, 'fence')])
    assert.ok(h.book.get(plaza).gap)
    assert.deepEqual(h.state.awards, [])
    assert.equal(h.stunts.state.score, 0)
  }
})

test('each trap has a breakable scaffold within reach of its pursuing traffic lane', () => {
  // Positions on the actual eastbound and southbound lanes in the shipped SF realm.
  for (const [spot, s, t] of [[pier, 78, 1.77], [ocean, 119, 2.74]]) {
    const h = rig(spot), unit = h.at(s, t)
    const beam = h.state.edits.find(e => e.box[4] - e.box[1] >= 32)
    assert.ok(beam, spot.name)
    const p = beam.words
    h.contact([], [Int32Array.of(h.car.id, p[2], p[4], p[6], p[8])])
    const [[x,,z,ax,az]] = h.state.delays
    const dx = x - unit[0], dz = z - unit[2], behind = dx * ax + dz * az
    assert.ok(behind > 0 && behind < 350 && Math.abs(dx * az - dz * ax) < 85)
    assert.deepEqual(h.state.awards, [[h.car.id, 0.3]])
  }
})

test('a wanted driver can burst the scaffold and chain a smash into flight without warping out of pursuit', () => {
  const h = rig(plaza)
  h.state.wanted = true
  h.roam.retry()
  jump(h)
  assert.equal(h.state.placed, 0)
  const beam = saw(h, 'scaffold')
  h.contact([], [beam, beam])
  assert.equal(h.state.delays.length, 1)
  assert.deepEqual(h.state.awards, [[h.car.id, 0.3]])
  assert.deepEqual(h.stunts.state.chain.map(c => c.kind), ['air', 'smash'])
  assert.equal(h.stunts.state.multiplier, 2)
  assert.deepEqual(h.state.delays[0].slice(3), [plaza.ax, plaza.az])
  h.contact([], [beam])
  assert.equal(h.state.delays.length, 1)
})

test('breakaway roadside props only return on a later lap and post bounces do not award twice', () => {
  const h = rig(pier), plank = saw(h, 'barrier')
  h.contact([], [plank])
  h.through(2, 20)
  h.contact([{ a: 29, b: 0, flags: STRUCK_POST | 5, speed: 55, took: [2, 0] }])
  h.contact([{ a: 29, b: 0, flags: 5, speed: 11, took: [11, 0] }])
  assert.deepEqual(h.state.awards.map(r => r[1]), [0.12, 0.15])
  for (let i = 0; i < 620; i++) h.drive(20)
  const edits = h.state.edits.length
  h.contact([], [plank])
  assert.equal(h.state.awards.length, 2)
  h.drive(420)
  h.drive(20)
  assert.equal(h.state.edits.length, edits + 1)
  h.contact([], [plank])
  assert.equal(h.state.awards.length, 3)
})

test('a real flight cues the closest free pedestrian and local FM, never a remote passenger or a road load', () => {
  const h = rig(plaza)
  const observer = { seed: 1, at: h.at(plaza.mark + 16) }
  const people = h.state.people = [observer, { seed: 2, at: h.at(90), inCar: true },
    { seed: 3, at: h.at(90), says: 'Busy' }, { seed: 4, at: h.at(25) }, { seed: 5, at: h.at(90), injured: true }]
  h.contact([{ a: 29, flags: STRUCK_ROAD_LOAD, speed: 160 }, { a: 1, b: 2, flags: 1, speed: 300 }])
  assert.equal(h.state.calls.length, 0)
  jump(h)
  for (const p of people) h.roam.speak(p)
  assert.deepEqual(people.map(p => p.says), ['Did you see that landing?', undefined, 'Busy', undefined, undefined])
  assert.equal(h.state.calls.length, 1)
  assert.equal(h.state.calls[0][1], plaza.name)
  const wreck = [{ a: 12, b: 29, speed: 150, flags: 3, took: [60, 110] }]
  h.contact(wreck)
  assert.equal(h.state.calls.length, 1)
  observer.says = undefined
  for (let i = 0; i < 85; i++) h.drive(91)
  h.contact(wreck)
  h.roam.speak(observer)
  assert.match(observer.says, /okay/)
  assert.equal(h.state.calls.length, 1)
  for (let i = 0; i < 105; i++) h.drive(91)
  h.state.fm = false
  h.contact(wreck)
  assert.equal(h.state.calls.length, 1)
  h.state.fm = true
  h.contact([], [], [29])
  assert.equal(h.state.calls.length, 2)
})

test('a bystander down the block can cheer the bank without having heard the landing', () => {
  const h = rig(plaza), observer = { seed: 72, at: h.at(150) }
  h.state.people = [observer]
  h.through(2, 34)
  h.contact([], [saw(h, 'fence')])
  h.through(36, 64)
  h.through(65, 83, { feet: 0, y: 122 })
  h.drive(85)
  h.roam.speak(observer)
  assert.equal(observer.says, undefined)
  assert.deepEqual(h.state.calls, [['All four wheels off the ground near Civic Center.', plaza.name]])
  h.through(87, 111)
  h.contact([], [saw(h, 'scaffold')])
  h.through(113, 171)
  h.roam.speak(observer)
  assert.equal(h.stunts.state.label, 'BANKED')
  assert.ok(h.stunts.state.score >= 1800)
  assert.equal(observer.says, 'Do that again!')
  assert.equal(h.state.calls.length, 1, 'the second event cannot interrupt the landing bulletin')
})

test('a destructive impact can eject the driver before the contact reaches the street', () => {
  const h = rig(pier)
  const observer = { seed: 101, at: h.at(7) }
  h.state.people = [observer]
  h.through(2, 15)
  h.car.alive = false
  h.alive.riding = null
  h.contact([], [], [h.car.id])
  h.roam.frame(0.05, false)
  h.roam.speak(observer)
  assert.equal(h.state.wipeout, pier.name, 'show the end of the dare after ejection')
  assert.equal(h.roam.visible, false)
  assert.match(observer.says, /okay/)
  assert.equal(h.state.calls.length, 1)
  assert.deepEqual(h.state.awards, [])
  observer.says = undefined
  for (let i = 0; i < 30; i++) h.roam.frame(0.1, false)
  h.roam.speak(observer)
  assert.equal(observer.says, undefined)
})

test('corrupt or remote replays and unknown landmarks cannot seed a best or open a cut', () => {
  const prefs = memory(), key = 'vw.free-roam.v1'
  const path = Array.from({ length: 6 }, (_, i) => [i * 30, 0, 0]).flat()
  for (const raw of ['{', 'x'.repeat(50001), JSON.stringify({ plaza: { gap: -1, best: { score: 20, ghost: { seconds: 1, path } } },
    unknown: { gap: 511 }, pier: { gap: 511, best: { score: 50000, ghost: { path: [] } } } })]) {
    prefs.setItem(key, raw)
    const book = spotRecords(prefs)
    for (const spot of SPOTS) assert.deepEqual(book.get(spot), { gap: 0 })
  }
})

test('simultaneous saves keep both openings and the better score paired with the matching ghost', () => {
  let raw = null
  const storage = { getItem: k => k === SAVE_KEY ? raw : null, setItem: (_, value) => { raw = value }, removeItem() {} }
  const open = () => openSave({ storage, now: () => 13, setTimer: () => 1, clearTimer() {} })
  const a = open(), b = open(), one = rig(pier, a.prefs), two = rig(pier, b.prefs)
  one.book.open(plaza, 4)
  two.book.open(plaza, 16)
  one.through(2, 130, { speed: 300 })
  two.through(2, 130, { speed: 180, t: 1 })
  const best = one.book.get(pier).best
  a.flush()
  b.flush()
  const loaded = spotRecords(open().prefs)
  assert.equal(loaded.get(plaza).gap, 20)
  assert.equal(loaded.get(pier).best.score, 108)
  assert.deepEqual(loaded.get(pier).best, best)
})

function fenceClock() {
  let ms = 0
  return {
    now: () => ms,
    sleep: dt => { ms += dt },
  }
}

test('fence readiness probe waits for delayed outer boards on reload and entry where immediate checks fail', async () => {
  // Reload race seen on Marina: tile streams in at 500 ms with [132, 0, 138].
  const reloadClock = fenceClock()
  const reloadSample = () => (reloadClock.now() < 500 ? [0, 0, 0] : [132, 0, 138])
  assert.throws(() => checkFenceBoards(reloadSample(), 'open', 'marina reload'), /outer fence sections missing.*\[0, 0, 0\]/)
  await assert.rejects(
    () => waitForFence(reloadSample, { middle: 'open', timeoutMs: 0, label: 'marina reload', ...reloadClock }),
    /outer fence sections not ready.*\[0, 0, 0\]/,
  )
  const reloadReady = await waitForFence(reloadSample, {
    middle: 'open',
    timeoutMs: 2000,
    pollMs: 100,
    label: 'marina reload',
    ...reloadClock,
  })
  assert.deepEqual(reloadReady, { counts: [132, 0, 138], samples: 6, elapsedMs: 500 })

  // Early entry before the fence tile lands, plus a partial outer sample before both sides appear.
  const entryClock = fenceClock()
  const entrySample = () => (entryClock.now() < 200 ? [0, 0, 0] : entryClock.now() < 400 ? [132, 0, 0] : [132, 120, 138])
  assert.throws(() => checkFenceBoards(entrySample(), 'intact', 'marina entry'), /outer fence sections missing.*\[0, 0, 0\]/)
  const entryReady = await waitForFence(entrySample, {
    middle: 'intact',
    timeoutMs: 2000,
    pollMs: 100,
    label: 'marina entry',
    ...entryClock,
  })
  assert.deepEqual(entryReady, { counts: [132, 120, 138], samples: 5, elapsedMs: 400 })
})

test('fence readiness probe rejects permanently absent outer boards with actual counts at timeout', async () => {
  for (const [counts, pattern] of [
    [[0, 0, 0], /outer fence sections not ready after 500 ms \(6 samples, counts \[0, 0, 0\]\)/],
    [[132, 0, 0], /outer fence sections not ready after 500 ms \(6 samples, counts \[132, 0, 0\]\)/],
  ]) {
    const clock = fenceClock()
    let calls = 0
    await assert.rejects(
      () => waitForFence(() => { calls++; return counts }, {
        middle: 'open',
        timeoutMs: 500,
        pollMs: 100,
        label: 'marina reload',
        ...clock,
      }),
      pattern,
    )
    assert.equal(calls, 6)
    assert.equal(clock.now(), 500)
  }
})

test('fence readiness probe rejects a filled-in middle gap on reload and a missing middle on entry immediately once outer boards load', async () => {
  const reloadClock = fenceClock()
  let reloadCalls = 0
  await assert.rejects(
    () => waitForFence(() => { reloadCalls++; return reloadClock.now() < 200 ? [0, 0, 0] : [132, 120, 138] }, {
      middle: 'open',
      timeoutMs: 2000,
      pollMs: 100,
      label: 'marina reload',
      ...reloadClock,
    }),
    /only the broken sections stay open.*\[132, 120, 138\]/,
  )
  assert.equal(reloadCalls, 3)
  assert.equal(reloadClock.now(), 200)

  const entryClock = fenceClock()
  let entryCalls = 0
  await assert.rejects(
    () => waitForFence(() => { entryCalls++; return [132, 0, 138] }, {
      middle: 'intact',
      timeoutMs: 2000,
      pollMs: 100,
      label: 'marina entry',
      ...entryClock,
    }),
    /striped timber is present in the world.*\[132, 0, 138\]/,
  )
  assert.equal(entryCalls, 1)
  assert.equal(entryClock.now(), 0)
})

// Who sits where in a car (#2447): the seats a car has and what they are called (rules/car-seats.mjs), what the world
// lets a page take (rules/things.mjs), and what the door lets a connection ask (door.mjs `seatConflict`). No browser.
//
//   node --test test/car-seats.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { createCarRadio } from '../page/sound/car-radio.ts'
import { canBoard, radioOf, recordSeats, SEAT_SPEED, SEATS, seatOf, seatsOf, sideOf } from '../rules/car-seats.mjs'
import { KEPT } from '../rules/kept.mjs'
import { things } from '../rules/things.mjs'
import { seatConflict } from '../door.mjs'

const fleet = readdirSync(new URL('../page/valet/', import.meta.url)).filter((f) => f.endsWith('.json')).map((f) => {
  const j = JSON.parse(readFileSync(new URL(`../page/valet/${f}`, import.meta.url), 'utf8')), o = j.thing ?? j
  return { id: f.slice(0, -5), scheme: 'drive', size: o.size, seats: o.seats, motor: o.motor ?? { front: 0 } }
}).filter((c) => c.size)
const names = (of) => seatsOf(of).map((s) => s.seat)
const car = (id) => fleet.find((c) => c.id === id)

test('a car has the seats its own data says, by name', () => {
  assert.deepEqual(names(car('valor_duelist')), ['driver', 'front'])
  assert.deepEqual(names(car('pious')), SEATS)
  assert.deepEqual(names(car('kart')), ['driver'], 'a kart has one')
  // A saloon's record has its front pair alone: whoever makes the car writes the rear one, where the model has the doors for it.
  const saloon = { ...car('saloon'), seats: recordSeats(car('saloon'), true) }
  assert.deepEqual(names(saloon), SEATS)
  assert.equal(recordSeats(car('valor_duelist'), false).length, 2)
  assert.ok(fleet.length > 15)
})

test('nobody sits in anybody, outside the car or through its roof', () => {
  for (const c of [...fleet.filter((c) => c.size[0] < 60), { ...car('saloon'), id: 'saloon with a rear pair', seats: recordSeats(car('saloon'), true) }, { id: 'no seats told', scheme: 'drive', size: [46, 16, 20], motor: { front: 0 } }]) {
    const all = seatsOf(c)
    for (const [i, s] of all.entries()) {
      for (let a = 0; a < 3; a += 2) assert.ok(s.at[a] > 1 && s.at[a] < c.size[a] - 1, `${c.id} ${s.seat} is in the car (${s.at})`)
      // (Folded into a car a person is a metre high at most: people.ts fits them to the cabin.)
      assert.ok(s.at[1] <= c.size[1] * 0.75, `${c.id} ${s.seat} is under the roof (${s.at[1]} of ${c.size[1]})`)
      for (const o of all.slice(i + 1)) assert.ok(Math.hypot(s.at[0] - o.at[0], s.at[2] - o.at[2]) >= 4, `${c.id}: ${s.seat} and ${o.seat} are apart`)
    }
  }
})

test('the driver is on the left and their company where the names say, whichever way the car lies in its cells', () => {
  const seats = [[20, 3, 5], [20, 3, 14], [10, 3, 5], [10, 3, 14]], size = [44, 16, 19]
  const turns = [[0, seats, size], [1, seats.map(([x, y, z]) => [44 - x, y, 19 - z]), size], [2, seats.map(([x, y, z]) => [19 - z, y, x]), [19, 16, 44]], [3, seats.map(([x, y, z]) => [z, y, 44 - x]), [19, 16, 44]]]
  for (const [front, s, z] of turns) assert.deepEqual(seatsOf({ scheme: 'drive', size: z, seats: s, motor: { front } }).map((o) => [o.seat, o.n]), [['driver', 0], ['front', 1], ['rearLeft', 2], ['rearRight', 3]], `front ${front}`)
  assert.deepEqual(SEATS.map(sideOf), [-1, 1, -1, 1])
  // A car that says nothing of its seats has what its size has room for; something that is no car has a driver alone.
  assert.deepEqual(names({ scheme: 'drive', size: [46, 16, 20], motor: { front: 0 } }), SEATS)
  assert.deepEqual(names({ scheme: 'hover', size: [46, 16, 20], motor: { front: 0 } }), ['driver'])
  assert.deepEqual(names({}), ['driver'])
})

/** A world with one car in it, and whoever is asked for near it. */
function world(controls = KEPT.car(0)) {
  const alive = new Map(), folk = new Map(), events = [], told = []
  const rules = things({
    alive, folk, drive: () => {}, tell: (p) => told.push(p.by), happen: (ev, e) => events.push({ ev, ...e }), stand: () => 0, changed: () => {},
    bring: () => true, take: () => {}, place: () => {}, hear: () => {}, retune: () => {},
  })
  const c = { scheme: controls.scheme, seats: controls.seats, size: controls.size, motor: controls.motor }
  alive.set('coupe', { body: 1, name: 'coupe', controls: c, pose: { at: [100, 10, 100], rot: [0, 0, 0, 1] }, speed: 0 })
  const come = (by, at = [100, 0, 118]) => { const p = { by, name: by, at, yaw: 0 }; folk.set(by, p); return p }
  return { rules, alive, folk, events, told, come }
}

test('the world gives each seat to whoever asks first, and the wheel by the rules it always had', () => {
  const { rules, come } = world()
  for (const who of ['ada', 'bram', 'cleo']) come(who)
  assert.equal(rules.rides('ada', 'coupe', true, 1), '')
  assert.equal(rules.passenger('ada'), undefined, 'who drives is told as they were before')
  assert.match(rules.rides('bram', 'coupe', true, 1), /no seat left/, 'nobody takes the wheel from a driver')
  assert.match(rules.rides('bram', 'coupe', true, 1, 'driver'), /no seat left/)
  assert.equal(rules.rides('bram', 'coupe', true, 1, 'front'), '')
  assert.equal(rules.passenger('bram'), 'front')
  assert.match(rules.rides('cleo', 'coupe', true, 1, 'front'), /someone has that seat/)
  assert.match(rules.rides('cleo', 'coupe', true, 1, 'rearLeft'), /no seat of that name/)
  assert.equal(rules.seatOf('cleo'), null)
  assert.equal(rules.steers('ada', 'coupe'), true)
  assert.equal(rules.steers('bram', 'coupe'), false, 'a passenger steers nothing')
})

test('everyone sits in their own seat, and keeps it as the car turns', () => {
  const { rules, alive, folk, come } = world()
  come('ada'); come('bram')
  rules.rides('ada', 'coupe', true, 1); rules.rides('bram', 'coupe', true, 1, 'front')
  rules.carry(2)
  const { size, seats } = KEPT.car(0)
  for (const [who, n] of [['ada', 0], ['bram', 1]]) for (const a of [0, 1, 2]) assert.ok(Math.abs(folk.get(who).at[a] - (alive.get('coupe').pose.at[a] + seats[n][a] - size[a] / 2)) < 1e-9, `${who} ${a}`)
  // Half round, each is on the other side of where the car is.
  alive.get('coupe').pose.rot = [0, 1, 0, 0]
  rules.carry(3)
  assert.ok(folk.get('ada').at[2] > 100 && folk.get('bram').at[2] < 100)
  assert.equal(folk.get('bram').move.name, 'sit')
})

test('a passenger seat is taken from close by and from a car that is nearly still', () => {
  const { rules, alive, come } = world()
  come('ada'); come('bram', [100, 0, 260])
  rules.rides('ada', 'coupe', true, 1)
  assert.match(rules.rides('bram', 'coupe', true, 1, 'front'), /too far/)
  come('bram', [100, 90, 110])
  assert.match(rules.rides('bram', 'coupe', true, 1, 'front'), /too far/, 'nor from a roof over it')
  come('bram', [NaN, 0, 100])
  assert.match(rules.rides('bram', 'coupe', true, 1, 'front'), /too far/, 'nor from nowhere')
  come('bram')
  alive.get('coupe').speed = SEAT_SPEED * 2
  assert.match(rules.rides('bram', 'coupe', true, 1, 'front'), /too fast/)
  alive.get('coupe').speed = 2
  assert.equal(rules.rides('bram', 'coupe', true, 1, 'front'), '')
  assert.equal(canBoard({ size: [42, 14, 18] }, { at: [0, 0, 0] }, -200, [0, 0, 12]), 'too fast for a seat to be taken')
})

test('when the driver gets out the passenger stays, and may slide over to the wheel at any speed', () => {
  const { rules, alive, folk, events, come } = world()
  come('ada'); come('bram')
  rules.rides('ada', 'coupe', true, 1); rules.rides('bram', 'coupe', true, 1, 'front')
  assert.match(rules.rides('bram', 'coupe', true, 1, 'driver'), /no seat left/)
  assert.equal(rules.passenger('bram'), 'front', 'refused the wheel, they keep their seat')
  rules.rides('ada', 'coupe', false, 2)
  assert.equal(rules.seatOf('ada'), null)
  assert.equal(rules.seatOf('bram'), 'coupe')
  alive.get('coupe').speed = 150
  events.length = 0
  assert.equal(rules.rides('bram', 'coupe', true, 3, 'driver'), '')
  assert.equal(rules.passenger('bram'), undefined)
  assert.equal(rules.steers('bram', 'coupe'), true)
  assert.deepEqual(events, [], 'they never left the car')
  rules.carry(4)
  assert.ok(folk.get('bram').at[2] < 100, 'they sit at the wheel now')
  alive.get('coupe').speed = 0
  come('cleo')
  assert.equal(rules.rides('cleo', 'coupe', true, 5, 'front'), '', 'and the seat they had is free')
})

test('leaving, going, and the end of the car each free the seat', () => {
  const { rules, alive, folk, come } = world()
  come('ada'); come('bram'); come('cleo')
  rules.rides('bram', 'coupe', true, 1, 'front')
  rules.rides('bram', 'coupe', false, 1)
  assert.equal(rules.rides('cleo', 'coupe', true, 1, 'front'), '')
  folk.delete('cleo')
  rules.carry(2)
  assert.equal(rules.rides('bram', 'coupe', true, 2, 'front'), '', 'a page that is gone keeps no seat')
  rules.rides('ada', 'coupe', true, 2)
  alive.delete('coupe')
  rules.carry(3)
  assert.equal(rules.seatOf('ada'), null)
  assert.equal(rules.seatOf('bram'), null)
  assert.match(rules.rides('bram', 'coupe', true, 3, 'front'), /no living thing/)
})

test('what is no seat is refused, whatever it is', () => {
  const { rules, come } = world()
  come('ada')
  for (const seat of ['boot', '', '__proto__', 'constructor', 3, null, {}, ['front']]) assert.notEqual(rules.rides('ada', 'coupe', true, 1, seat), '', String(seat))
  assert.equal(rules.seatOf('ada'), null)
  assert.notEqual(rules.rides('nobody', 'coupe', true, 1, 'front'), '')
  const kart = world(KEPT.kart(0))
  kart.come('ada'); kart.come('bram')
  assert.match(kart.rules.rides('ada', 'coupe', true, 1, 'front'), /no seat of that name/)
  assert.equal(kart.rules.rides('ada', 'coupe', true, 1), '')
  assert.match(kart.rules.rides('bram', 'coupe', true, 1), /no seat left/)
})

test("a rule's own people keep the places it gives them", () => {
  const { rules, folk, come } = world()
  come('ada'); folk.set('taxi/rider', { by: 'taxi/rider', rule: 'taxi', short: 'rider', name: 'rider', at: [0, 0, 0], yaw: 0 })
  rules.rides('ada', 'coupe', true, 1)
  rules.seat({ id: 'taxi' }, { id: 'rider', on: 'coupe' }, 1, assert.fail)
  come('bram')
  assert.match(rules.rides('bram', 'coupe', true, 1, 'front'), /someone has that seat/)
})

test('after a silence only the current driver can steer, even while the old connection is up', () => {
  const { rules, come } = world()
  come('ada'); come('bram')
  rules.rides('bram', 'coupe', true, 1)
  assert.equal(rules.steers('ada', 'coupe'), false)
  assert.equal(rules.steers('bram', 'coupe'), true)
  const ada = { riding: 'coupe', last: Date.now() - 6000 }, bram = { riding: 'coupe', sits: 'front' }
  assert.equal(seatConflict(bram, { id: 'coupe', on: true }, [ada, bram]), null)
  assert.ok(seatConflict(ada, { id: 'coupe' }, [ada, bram]))
  ada.last = Date.now() - 3000
  assert.match(seatConflict(bram, { id: 'coupe', on: true }, [ada, bram]), /claimed/)
})

test('the door keeps a seat to one connection, and steering to the one at the wheel', () => {
  const ada = { riding: 'coupe', sits: 'driver' }, bram = { riding: 'coupe', sits: 'front' }, cleo = {}
  assert.equal(seatConflict(cleo, { id: 'coupe', on: true, seat: 'front' }, [ada, cleo]), null)
  assert.match(seatConflict(cleo, { id: 'coupe', on: true, seat: 'front' }, [ada, bram, cleo]), /claimed/)
  assert.match(seatConflict(cleo, { id: 'coupe', on: true }, [ada, bram, cleo]), /claimed/)
  assert.match(seatConflict(cleo, { id: 'coupe', on: true, seat: 'front' }, [{ boarding: 'coupe', boards: 'front' }]), /claimed/, 'nor one that is being asked for')
  assert.match(seatConflict(bram, { id: 'coupe' }, [ada, bram]), /not at the wheel/)
  assert.equal(seatConflict(ada, { id: 'coupe' }, [ada, bram]), null)
  assert.equal(seatConflict(bram, { id: 'coupe', on: false }, [ada, bram]), null)
  assert.match(seatConflict(bram, { id: 'coupe', on: true }, [ada, bram]), /claimed/)
  assert.equal(seatConflict(bram, { id: 'coupe', on: true }, [bram]), null, 'the wheel is free: they may move over')
  assert.match(seatConflict(bram, { id: 'cart', on: true, seat: 'front' }, [bram]), /leave your seat/)
  assert.match(seatConflict(cleo, { id: 'coupe' }, [bram]), /not on that/)
  // One a rule sat in it has the wheel as before, until they say they are in another seat.
  assert.match(seatConflict(cleo, { id: 'coupe', on: true }, [{ seat: 'coupe' }]), /claimed/)
  assert.equal(seatConflict(cleo, { id: 'coupe', on: true, seat: 'front' }, [{ seat: 'coupe' }]), null)
})

test('everyone in a car hears the one radio, from the same moment, and has their own again outside', () => {
  const { rules, come } = world(), clock = { t: 1000 }
  come('ada'); come('bram')
  rules.rides('ada', 'coupe', true, 1); rules.rides('bram', 'coupe', true, 1, 'front')
  const set = (on) => ({ on, calls: [], playing() { return this.on }, follow(s) { this.calls.push(s) } })
  const hers = set({ station: 'baydrive', track: 2, sec: 40 }), his = set({ station: 'off', track: 0, sec: 0 })
  const said = []
  const link = (by) => ({ clock: () => clock.t, radio: (id, radio) => { const r = radioOf(JSON.parse(JSON.stringify(radio))); said.push([by, r]); rules.tunes(by, id, r) } })
  const ada = createCarRadio(link('ada'), () => hers), bram = createCarRadio(link('bram'), () => his)
  const withAda = () => [{ by: 'bram', name: 'Bram', seat: 'front' }], withBram = () => [{ by: 'ada', name: 'Ada', seat: 'driver', radio: rules.radio('ada') }]
  const run = (s, sec = 0) => { for (let i = 0; i < s; i++) { clock.t++; hers.on.sec += sec; ada.frame('coupe', true, withAda, 1); bram.frame('coupe', false, withBram, 1) } }
  ada.frame('coupe', true, () => [], 1)
  assert.equal(said.length, 0, 'alone in the car, nothing is said')
  run(10, 1)
  assert.equal(said.length, 1, 'said once while it plays on')
  assert.equal(his.calls.length, 1)
  assert.equal(his.calls[0].station, 'baydrive'); assert.equal(his.calls[0].track, 2)
  assert.ok(Math.abs(his.calls[0].sec - 41) < 0.1, `from where hers is (${his.calls[0].sec})`)
  hers.on = { station: 'off', track: 0, sec: 0 }
  run(5)
  assert.equal(said.length, 2, 'a set that is off says so once')
  assert.equal(his.calls[1].station, 'off')
  // A passenger's page may not tune the car, and moving over leaves nothing of the last driver's behind.
  rules.tunes('bram', 'coupe', { station: 'baydrive', track: 1, from: 0 })
  assert.equal(rules.radio('bram'), undefined)
  bram.stop()
  assert.equal(his.calls.at(-1), null)
  rules.rides('ada', 'coupe', false, 2)
  assert.equal(rules.radio('ada'), undefined)
  for (const bad of [null, 3, 'off', {}, { station: 'x'.repeat(25), track: 0, from: 0 }, { station: '<b>', track: 0, from: 0 }, { station: 'off', track: -1, from: 0 }, { station: 'off', track: 0, from: Infinity }, { station: 'off', track: 1.5, from: 0 }]) assert.equal(radioOf(bad), null)
})

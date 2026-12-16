import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareReplacement, fleetInventory } from './fleet-factory.mjs'

test('distinct targets include non-Valet transit, hidden cars and starter placeholders', () => {
  const records = { bus: { kind: 'bus' }, rove: { heroMesh: {} }, patrol: { heroMesh: {} }, saloon: {}, furia: {} }
  const rows = fleetInventory(records, { saloon: 'Marconi 3', scooter: 'Delivery Scooter', kart: 'Kart', coupe: 'Coupe' },
    [{ id: 'marconi_3' }, { id: 'caliber_hawk' }, { id: 'toro_furia_60' }],
    { valor_duelist: { body: 'patrol' }, saloon: { body: 'saloon' } })
  const cars = Object.fromEntries(rows.map(r => [r.target, r]))
  assert.equal(rows.length, 10)
  assert.equal(cars.marconi_3.source, 'saloon')
  assert.equal(cars.marconi_3.valet, true)
  assert.equal(cars.marconi_3.catalog, true)
  assert.equal(cars.caliber_hawk.source, 'patrol')
  assert.equal(cars.valor_duelist.starterBody, 'patrol')
  assert.equal(cars.valor_duelist.format, 'missing')
  assert.equal(cars.toro_furia_classic.source, 'furia')
  assert.equal(cars.toro_furia_60.format, 'missing')
  assert.equal(cars.kensho_rove.hidden, true)
  assert.equal(cars.bus.format, 'cells')
  for (const id of ['kart', 'scooter', 'coupe']) assert.equal(cars[id].format, 'procedural')
})

test('a single device pack, missing wheel or stale Valet entry cannot count as a paired build', () => {
  const rows = fleetInventory({
    one: { husk: { desktop: {}, wheel: {} } },
    two: { husk: { desktop: {}, phone: {} } },
    three: { husk: { desktop: {}, phone: {}, wheel: {} } },
  }, { absent: 'Absent' }, [], [])
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.target, r.format])), {
    one: 'incomplete', two: 'incomplete', three: 'HSK1', absent: 'missing',
  })
})

test('a new release ID alongside its previous body requires reconciliation', () => {
  assert.throws(() => fleetInventory({ patrol: {}, caliber_hawk: {} }), /Multiple release bodies/)
})

function drivingRecord() {
  const feet = [10, 38].flatMap(x => [2, 18].map(z => ({ at: [x, 3, z], steers: x === 38, drives: true })))
  return { kind: 'car', controls: 'drive', seats: [[26, 7, 6], [26, 7, 16]], motor: { front: 0, grip: 1.52, power: 108, feet } }
}

test('a two-seat rear-drive body loses the robotaxi role and handling even with both packs present', () => {
  const live = drivingRecord(), draft = drivingRecord()
  live.kind = 'robotaxi'
  live.seats.push([16, 7, 6], [16, 7, 16])
  live.motor.heavy = 0.1
  draft.motor.grip = 1.38
  draft.motor.power = 112
  for (const foot of draft.motor.feet) foot.drives = !foot.steers
  draft.husk = { desktop: {}, phone: {}, wheel: {} }
  assert.deepEqual(compareReplacement({ paymo: live }, 'paymo', draft),
    ['kind', 'seats', 'frontAxle', 'motor.grip', 'motor.power', 'motor.heavy'])
})

test('a replacement may move its anchors and change its wheels but may not swap driven axles', () => {
  const live = drivingRecord(), draft = drivingRecord()
  for (const foot of live.motor.feet) foot.drives = !foot.steers
  draft.seats[0][1] += 1
  draft.motor.wheels = { wheelId: 'hawk' }
  for (const foot of draft.motor.feet.reverse()) {
    foot.at[0] += 0.1
    foot.drives = !foot.steers
  }
  assert.deepEqual(compareReplacement({ patrol: live }, 'caliber_hawk', draft), [])
  for (const foot of draft.motor.feet) foot.drives = foot.steers
  assert.deepEqual(compareReplacement({ patrol: live }, 'caliber_hawk', draft), ['frontAxle', 'rearAxle'])
})

test('a borrowed starter, a transit body and a malformed core cannot pass as a driving replacement', () => {
  const records = { patrol: drivingRecord(), trolley: { kind: 'trolley' } }
  const candidate = drivingRecord()
  assert.throws(() => compareReplacement(records, 'valor_duelist', candidate), /No pinned replacement/)
  assert.throws(() => compareReplacement(records, 'trolley', candidate), /four-wheel/)
  delete candidate.motor.feet[0].steers
  assert.throws(() => compareReplacement(records, 'caliber_hawk', candidate), /Invalid seat or wheel anchors/)
})

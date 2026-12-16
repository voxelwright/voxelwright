import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareReplacement, fleetInventory } from './fleet-factory.mjs'

test('distinct targets include non-Valet transit, and the police car is not the Caliber Hawk', () => {
  const records = { bus: { kind: 'bus' }, rove: { heroMesh: {} }, patrol: { heroMesh: {} }, caliber_hawk: {}, saloon: {}, furia: {} }
  const rows = fleetInventory(records, { saloon: 'Marconi 3', kart: 'Kart' },
    [{ id: 'marconi_3' }, { id: 'caliber_hawk' }, { id: 'toro_furia_60' }])
  const cars = Object.fromEntries(rows.map(r => [r.target, r]))
  assert.equal(rows.length, 8)
  assert.equal(cars.marconi_3.source, 'saloon')
  assert.equal(cars.marconi_3.valet, true)
  assert.equal(cars.marconi_3.catalog, true)
  assert.equal(cars.patrol.source, 'patrol')
  assert.equal(cars.caliber_hawk.source, 'caliber_hawk')
  assert.equal(cars.toro_furia_classic.source, 'furia')
  assert.equal(cars.toro_furia_60.format, 'missing')
  assert.equal(cars.bus.format, 'cells')
  assert.equal(cars.kart.format, 'missing')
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
  assert.throws(() => fleetInventory({ rove: {}, kensho_rove: {} }), /Multiple release bodies/)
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
  assert.deepEqual(compareReplacement({ rove: live }, 'kensho_rove', draft), [])
  for (const foot of draft.motor.feet) foot.drives = foot.steers
  assert.deepEqual(compareReplacement({ rove: live }, 'kensho_rove', draft), ['frontAxle', 'rearAxle'])
})

test('a borrowed starter, a transit body and a malformed core cannot pass as a driving replacement', () => {
  const records = { rove: drivingRecord(), trolley: { kind: 'trolley' } }
  const candidate = drivingRecord()
  assert.throws(() => compareReplacement(records, 'valor_duelist', candidate), /No pinned replacement/)
  assert.throws(() => compareReplacement(records, 'trolley', candidate), /four-wheel/)
  delete candidate.motor.feet[0].steers
  assert.throws(() => compareReplacement(records, 'kensho_rove', candidate), /Invalid seat or wheel anchors/)
})

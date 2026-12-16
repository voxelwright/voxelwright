import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fleetInventory } from './fleet-factory.mjs'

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

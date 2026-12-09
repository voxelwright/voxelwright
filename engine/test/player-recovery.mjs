// Targeted landing and prompt regressions for the solo recovery path (#1089).
import { deepEqual, equal, ok } from 'node:assert/strict'
import { test } from 'node:test'
import { place } from '../page/bay.ts'
import { findLanding, hospitalNear, landingAt, nearestPlace, ON_FOOT_LANDING, shoreNear, stuckDetector, tipped } from '../page/player-recovery.ts'
import { SF_POLICE_STATIONS } from '../page/sf-police-stations.ts'

const flat = {
  loaded: () => true,
  ground: () => 10,
  feet: () => 11,
  kind: (_x, y) => y <= 10 ? 7 : 0,
  occupied: () => false,
}

test('combat respawn chooses the nearest hospital in world metres', () => {
  const sites = [
    { kind: 'hospital', x: 52110, z: 65720, name: 'East' },
    { kind: 'landmark', x: 52000, z: 65700, name: 'Nearby landmark' },
    { kind: 'hospital', x: 52040, z: 65720, name: 'West' },
  ]
  equal(hospitalNear(sites, { x: 520000, z: 657000 })?.name, 'West')
  equal(hospitalNear(sites, { x: 521080, z: 657200 })?.name, 'East')
})

test('arrest respawn chooses different stations across the city', () => {
  const stations = SF_POLICE_STATIONS.map(([name, lat, lon]) => ({ ...place(lat, lon), name }))
  equal(stations.length, 10)
  ok(stations.every((s) => s.frame === '10n4250'))
  equal(nearestPlace(stations, place(37.7987, -122.4097), () => true)?.name, 'Central Station')
  equal(nearestPlace(stations, place(37.7428, -122.482), () => true)?.name, 'Taraval Station')
})

test('shore search uses the coastline in world space and returns dry land', () => {
  const raster = Uint8Array.from([
    160, 0, 0, 0, 0, 0,
    1, 7, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 2, 8, 0, 0,
  ])
  const map = { raster, rw: 3, rh: 4, x0: 52000, z0: 65000, spanX: 90, spanZ: 40 }
  deepEqual(shoreNear(map, { x: 520270, z: 650400 }), { x: 520450, z: 650350 })
  equal(shoreNear({ ...map, raster: new Uint8Array(raster.length) }, { x: 0, z: 0 }), null)
})

test('dry ground must be loaded and both empty and supported over the full footprint', () => {
  const tryAt = (overrides) => landingAt({ ...flat, ...overrides }, 0, 0, ON_FOOT_LANDING, true)
  deepEqual(tryAt({}), { x: 0, y: 11, z: 0 })
  equal(tryAt({ loaded: () => false }), null)
  equal(tryAt({ ground: () => -4, feet: () => -3 }), null)
  equal(tryAt({ kind: () => 5 }), null)
  equal(tryAt({ kind: (x) => x === 4 ? 0 : 7 }), null)
  equal(tryAt({ feet: () => 45 }), null)
  equal(tryAt({ feet: (x) => x === 4 ? 20 : 11 }), null)
  equal(tryAt({ occupied: () => true }), null)
})

test('Unstuck chooses the closest supported placement that fits the car', () => {
  const body = { radius: 30, height: 25, rise: 5 }
  const ground = { ...flat, occupied: (x, _y, z, radius) => Math.abs(x) < radius || z !== 0 }
  deepEqual(findLanding(ground, { x: 0, z: 0 }, { x: 0, z: 0 }, body, true, body.radius), { x: -30, y: 11, z: 0 })
  equal(findLanding({ ...ground, loaded: () => false }, { x: 0, z: 0 }, { x: 0, z: 0 }, body, true), null)
})

test('a jam needs sustained blocked input and leaves time to use the prompt', () => {
  const jam = stuckDetector()
  for (let i = 0; i < 60; i++) equal(jam.tick(0.1, 1, 0, 0, 0, false, false), false)
  for (let i = 0; i < 24; i++) equal(jam.tick(0.1, 1, 0, 0, 0, true, false), false)
  equal(jam.tick(0.1, 1, 0, 0, 0, true, false), true)
  equal(jam.tick(0.1, 1, 0, 0, 0, false, false), true)
  equal(jam.tick(0.1, 1, 15, 0, 0, false, false), false)
  for (let i = 0; i < 60; i++) equal(jam.tick(0.1, 1, 15 + i * 4, 0, 0, true, false), false)
})

test('geometry overlap can show Unstuck without input and vehicle swaps clear the prompt', () => {
  const jam = stuckDetector()
  equal(jam.tick(0.5, 1, 1, 2, 0, false, true), false)
  equal(jam.tick(0.5, 1, 1, 2, 0, false, true), true)
  equal(jam.tick(0.1, 2, 1, 2, 0, true, false), false)
  jam.reset()
  equal(jam.tick(0.1, 2, 1, 2, 0, false, false), false)
})

test('the flip cue recognizes either side and the roof at arbitrary yaw', () => {
  equal(tipped([0, 0, 0, 1]), false)
  equal(tipped([0, 1, 0, 0]), false)
  equal(tipped([1, 0, 0, 0]), true)
  equal(tipped([0.5, 0.5, 0.5, 0.5]), true)
  equal(tipped([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]), true)
})

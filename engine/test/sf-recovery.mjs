// Checks recovery landings against the shipped map and actual SF collision geometry.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { place } from '../page/bay.ts'
import { Route, START_M } from '../page/intro/chase.ts'
import { parseMap } from '../page/nav-data.ts'
import { facilityNear, findLanding, ON_FOOT_LANDING, shoreNear } from '../page/player-recovery.ts'
import { POLICE_STATIONS } from '../sf/map.mjs'
import { arg, here } from './kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')))
const release = join(dist, 'sf', dirname(pointer.manifest))
const level = JSON.parse(readFileSync(join(release, 'manifest.json'))).levels[0]
const { instance: { exports: core } } = await WebAssembly.instantiate(readFileSync(join(here, 'page/core.wasm')))
const give = (file, load) => {
  const bytes = readFileSync(file)
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  assert.ok(load() >= 0, `core rejected ${file}`)
}
core.bay_begin()
for (const h of JSON.parse(readFileSync(join(dist, 'bay/heroes.json')))) {
  if (h.only === 'night') continue
  const at = place(...h.at), toward = place(...h.toward)
  core.bay_hero(h.sort, at.x, at.z, Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6))
}
for (const [file, load] of [['marks-squares.bin', core.bay_marks], ['kerbs.bin', core.bay_kerbs], ['bridges.bin', core.bay_bridges]]) {
  give(join(dist, 'bay', file), load)
}
const held = new Set()
const ground = {
  loaded(x, z, radius) {
    for (let tz = Math.floor((z - radius) / level.size); tz <= Math.floor((z + radius) / level.size); tz++) {
      for (let tx = Math.floor((x - radius) / level.size); tx <= Math.floor((x + radius) / level.size); tx++) {
        const key = `${tx}_${tz}`, tile = level.tiles[key]
        if (tile && !held.has(key)) { give(join(release, tile.path), core.bay_load); held.add(key) }
      }
    }
    return true
  },
  ground: core.ground_at, feet: core.feet_at, under: core.world_under, kind: core.world_kind,
  occupied(x, y, z, radius, height) {
    const width = radius * 2 + 1
    const ptr = core.world_solid_box(x - radius, y + 1, z - radius, 1, width, height, width)
    assert.ok(ptr)
    return new Uint8Array(core.memory.buffer, ptr, width * height * width).includes(1)
  },
}
const map = parseMap(Uint8Array.from(readFileSync(join(dist, 'bay/map.bin'))).buffer)
assert.ok(map)
const start = place(37.7987, -122.4097)
const hospital = facilityNear(map.places, 'hospital', start)
assert.ok(hospital)
// The stations travel in the map like any other place. A map built before they were added, or one that clipped some away, fails here.
const stations = map.places.filter((p) => p.kind === 'police')
assert.equal(stations.length, POLICE_STATIONS.length, `the built map holds ${stations.length} of ${POLICE_STATIONS.length} police stations; rebuild it with sf/build.mjs`)
const nearest = facilityNear(map.places, 'police', start)
assert.equal(nearest?.name, 'Central Station')
const station = { x: nearest.x * 10, z: nearest.z * 10 }
const water = place(37.8040, -122.3964)
const coast = shoreNear(map, water)
assert.ok(coast)
for (const [label, center, from] of [
  ['hospital', { x: hospital.x * 10, z: hospital.z * 10 }, null],
  ['police station', station, null],
  ['Bay shore', coast, water],
]) {
  const landing = findLanding(ground, center, from ?? center, ON_FOOT_LANDING, true)
  assert.ok(landing && landing.y > 0, `no dry street-level landing at ${label}`)
  console.log(`ok   ${label} has clear ground ${Math.round(Math.hypot(landing.x - center.x, landing.z - center.z)) / 10} m from its map point`)
}
const { x, z, layer } = new Route().spot(START_M * 10)
ground.loaded(x, z, 50)
const deck = core.bay_bridge_y(Math.round(x), Math.round(z), layer)
assert.ok(deck > core.ground_at(Math.round(x), Math.round(z)) + 18)
const car = { radius: 34, height: 28, rise: 5 }
const elevated = findLanding(ground, { x, z }, { x, z }, car, true, car.radius, deck)
assert.ok(elevated && Math.abs(elevated.y - deck) < 15, 'the car should recover on the bridge deck')
console.log('ok   the Bay Bridge can clear a car on the same deck')
console.log('sf-recovery: 4 checks passed')

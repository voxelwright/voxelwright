// Checks recovery landings against the shipped map and actual SF collision geometry.
import { rulesFile } from '../../../engine/sf/place-rules.mjs'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { place } from '../../../engine/page/bay.ts'
import { Route, START_M } from '../places/sf/intro/chase.ts'
import { FREE_ROAM } from '../places/sf/north-beach-course.ts'
import { snapToRoad } from '../../../engine/page/gps.ts'
import { parseMap } from '../../../engine/page/nav-data.ts'
import { CAM_MIN_BACK, CLEAR_AHEAD, cameraSightline, clearAhead, facilityNear, findLanding, findOpenLanding, ON_FOOT_LANDING, openHeading, openLandingSearch, opensOnto, playerClear, shoreNear, streetFrontage } from '../../../engine/page/player-recovery.ts'
import { POLICE_STATIONS } from '../../../engine/sf/map.mjs'
import { arg, here } from '../../../engine/test/kit.mjs'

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
for (const [file, load] of [['landmarks.bin', core.world_landmark_load], ['tunnels.bin', core.world_tunnel_load], [rulesFile(pointer), core.world_rules_load]]) {
  if (load && existsSync(join(dist, 'bay', file))) give(join(dist, 'bay', file), load)
}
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
ground.street = (x, z, reach) => {
  const road = snapToRoad(map, x / 10, z / 10, reach / 10, true)
  return road && { x: road.x * 10, z: road.z * 10 }
}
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
// Arrival headings. Recovery used to keep the heading the player had before, which at the hospital and the
// station is a blank wall and at the shore is the water. A player arrives facing open ground, or the check fails.
const TURNS = 16
const embarcadero = place(37.8000, -122.3930)
const bank = shoreNear(map, embarcadero)
assert.ok(bank)
const arrivals = [
  ['hospital', { x: hospital.x * 10, z: hospital.z * 10 }, null, ON_FOOT_LANDING],
  ['police station', station, null, ON_FOOT_LANDING],
  ['Bay shore on foot', coast, water, ON_FOOT_LANDING],
  ['Bay shore in a car', bank, embarcadero, { radius: 34, height: 28, rise: 5 }],
]
for (const [label, center, from, body] of arrivals) {
  const plain = findLanding(ground, center, from ?? center, body, true)
  const land = findOpenLanding(ground, center, from ?? center, body, true)
  assert.ok(land, `no landing at ${label}`)
  console.log(`info ${label}: the nearest landing ${opensOnto(ground, plain, body, true) ? 'opens' : 'does not open'} onto ${CLEAR_AHEAD / 10} m of clear ground`)
  assert.ok(opensOnto(ground, land, body, true), `${label}: no landing within reach opens onto ${CLEAR_AHEAD / 10} m of clear ground`)
  const ahead = (yaw) => clearAhead(ground, land, yaw, body, true)
  const turns = Array.from({ length: TURNS }, (_, i) => (i / TURNS) * Math.PI * 2)
  const open = turns.filter((yaw) => ahead(yaw) >= CLEAR_AHEAD)
  const walled = turns.filter((yaw) => ahead(yaw) < CLEAR_AHEAD)
  console.log(`info ${label}: ${open.length}/${TURNS} headings are open for ${CLEAR_AHEAD / 10} m`)
  // The check can fail here: a heading that has not been chosen can face a wall or the water.
  assert.ok(walled.length > 0, `${label}: every heading is open, so this check could not catch a wall`)
  assert.ok(open.length > 0, `${label}: no heading has ${CLEAR_AHEAD / 10} m of open ground`)
  // A car put back on the shore with the heading it had in the water points at the water, and the check sees that.
  if (from) {
    const toWater = Math.atan2(from.x - land.x, -(from.z - land.z))
    assert.ok(ahead(toWater) < CLEAR_AHEAD, `${label}: facing the water should not count as open ground`)
    const away = openHeading(ground, land, toWater, body, true)
    assert.ok(Math.cos(away - toWater) < 0.5, `${label}: still faces toward the water`)
  }
  // Whatever heading the player had, the one recovery picks leaves open ground ahead.
  for (const before of [...walled, ...turns.slice(0, 4)]) {
    const yaw = openHeading(ground, land, before, body, true)
    assert.ok(ahead(yaw) >= CLEAR_AHEAD, `${label}: facing ${Math.round(yaw * 180 / Math.PI)} degrees leaves ${ahead(yaw) / 10} m, not ${CLEAR_AHEAD / 10} m`)
  }
  console.log(`ok   ${label} arrives facing ${CLEAR_AHEAD / 10} m of open ground from every start heading`)
}
// Walking out (#1821). SF General's map point is in a courtyard 24 m by 32 m with the building all round it. It has
// 8 m of open ground, so a death there left the player shut in. This walker shares no code with the one recovery uses:
// it spreads over 30 cm steps with a body 50 cm wide that climbs half a metre, so a landing it cannot leave is sealed.
const WALK_OUT = 1000
const walks = (from) => {
  const key = (x, z) => x * 2_000_000 + z, seen = new Set([key(from.x, from.z)])
  // Furthest from the start first, so open ground is settled quickly and only a sealed place is walked in full.
  const rings = [[from]]
  let furthest = 0
  for (let ring = 0; ring >= 0;) {
    const p = rings[ring]?.pop()
    if (!p) { ring--; continue }
    for (const [dx, dz] of [[3, 0], [-3, 0], [0, 3], [0, -3]]) {
      const x = p.x + dx, z = p.z + dz
      if (seen.has(key(x, z))) continue
      ground.loaded(x, z, 4)
      const y = core.feet_at(x, z)
      if (Math.abs(y - p.y) > 5 || y < 1 || ground.occupied(x, y + 5, z, 2, 12)) continue
      seen.add(key(x, z))
      const away = Math.hypot(x - from.x, z - from.z), at = Math.floor(away / 3)
      furthest = Math.max(furthest, away)
      if (furthest >= WALK_OUT) return furthest;
      (rings[at] ??= []).push({ x, y, z })
      ring = Math.max(ring, at)
    }
  }
  return furthest
}
const general = map.places.find((p) => p.kind === 'hospital' && p.name.includes('SF General'))
assert.ok(general)
const pin = { x: Math.round(general.x * 10), z: Math.round(general.z * 10) }
ground.loaded(pin.x, pin.z, 1500)
const pinned = { ...pin, y: ground.feet(pin.x, pin.z) }
assert.ok(opensOnto(ground, pinned, ON_FOOT_LANDING, true) && walks(pinned) < 300, 'the hospital courtyard is no longer sealed, so this check needs another site')
for (const p of map.places.filter((p) => p.kind === 'hospital' || p.kind === 'police')) {
  const center = { x: Math.round(p.x * 10), z: Math.round(p.z * 10) }
  const land = findOpenLanding(ground, center, center, ON_FOOT_LANDING, true, 0, { frontage: true })
  assert.ok(land, `no landing at ${p.name}`)
  const out = walks(land)
  assert.ok(out >= WALK_OUT, `${p.name}: the player can only walk ${Math.round(out) / 10} m from the landing at ${land.x}, ${land.z}`)
  assert.ok(playerClear(ground, land), `${p.name}: landing at ${land.x}, ${land.z} lacks horizontal player clearance`)
  assert.notEqual(streetFrontage(ground, land), 'none', `${p.name}: landing at ${land.x}, ${land.z} is not open street frontage`)
  for (let i = 0; i < TURNS; i++) {
    const yaw = openHeading(ground, land, (i / TURNS) * Math.PI * 2, ON_FOOT_LANDING, true)
    const sight = cameraSightline(ground, land, yaw)
    assert.ok(sight.clear && sight.back >= CAM_MIN_BACK, `${p.name}: yaw ${Math.round(yaw * 180 / Math.PI)} leaves only ${sight.back / 10} m camera clearance (corridorOk=${sight.corridorOk})`)
  }
}
// Clay St death recovery (#2590): resolves to Chinese Hospital on open Jackson St sidewalk frontage, not the narrow back garden strip.
const clayDeath = { x: 519846, z: 668923 }
const clayHospital = facilityNear(map.places, 'hospital', clayDeath)
assert.equal(clayHospital?.name, 'Chinese Hospital')
const chCenter = { x: Math.round(clayHospital.x * 10), z: Math.round(clayHospital.z * 10) }
const chLand = findOpenLanding(ground, chCenter, chCenter, ON_FOOT_LANDING, true, 0, { frontage: true })
assert.ok(chLand && chLand.way === 'open' && streetFrontage(ground, chLand) === 'sidewalk', 'Clay St death lands on Chinese Hospital sidewalk frontage')
assert.ok(playerClear(ground, chLand), 'Chinese Hospital landing has horizontal player clearance')
assert.ok(chLand.z < chCenter.z, `Chinese Hospital landing (${chLand.x}, ${chLand.z}) should be on the open Jackson St frontage north of the pin, not the back garden strip`)
console.log(`ok   Clay St death recovers at Chinese Hospital sidewalk frontage (${chLand.x}, ${chLand.y}, ${chLand.z}) with >= ${CAM_MIN_BACK / 10} m camera sightline`)
console.log(`ok   every hospital and police station lands on open frontage with >= ${CAM_MIN_BACK / 10} m camera sightline and can walk ${WALK_OUT / 10} m away`)
// Where the report ended, inside that courtyard. Unstuck must get out in one go.
const shut = { x: 524622, z: 711433 }
for (const [label, body] of [['on foot', ON_FOOT_LANDING], ['in a car', { radius: 34, height: 28, rise: 5 }]]) {
  const land = findOpenLanding(ground, shut, shut, body, true, Math.max(10, body.radius))
  assert.ok(land && walks(land) >= WALK_OUT, `Unstuck ${label} stays in the hospital courtyard`)
}
console.log('ok   Unstuck gets out of the hospital courtyard, on foot and in a car')
// The same place with only the nearest 15 m loaded: the walls are out of sight, and that must not pass for a way out.
const cold = { ...ground, loaded: (x, z, radius) => Math.hypot(x - pin.x, z - pin.z) + radius < 150 && ground.loaded(x, z, radius) }
assert.equal(findOpenLanding(cold, pin, pin, ON_FOOT_LANDING, true)?.way, 'unknown')
console.log('ok   the courtyard with its surroundings still loading is not taken for a way out')
// A tile that never came, at the beach and by the hospital: the walk looks at everything else first. The reads are
// counted, not timed, so a busy machine cannot fail this; a read costs about a microsecond.
const beach = place(37.7596, -122.5107)
for (const [label, at, reach] of [['Ocean Beach', { x: Math.round(beach.x), z: Math.round(beach.z) }, 850], ['SF General', pin, 650]]) {
  ground.loaded(at.x, at.z, 1000)
  for (const body of [ON_FOOT_LANDING, { radius: 34, height: 28, rise: 5 }]) {
    let reads = 0, before = 0, most = 0, longest = 0, step
    const count = (read) => (...a) => { reads++; return read(...a) }
    const partial = { ...ground, feet: count(ground.feet), kind: count(ground.kind), under: count(ground.under), loaded: (x, z, r) => Math.max(Math.abs(x - at.x), Math.abs(z - at.z)) + r <= reach }
    const search = openLandingSearch(partial, at, at, body, true), began = performance.now()
    do {
      const t = performance.now()
      step = search.next()
      longest = Math.max(longest, performance.now() - t)
      most = Math.max(most, reads - before)
      before = reads
    } while (!step.done)
    assert.ok(step.value, `no landing at ${label} with a tile missing`)
    assert.ok(most < 12_000, `${label}: ${most} reads without a pause`)
    console.log(`info ${label} partly loaded, radius ${body.radius}: ${step.value.way}, ${Math.round(performance.now() - began)} ms in all, ${longest.toFixed(1)} ms and ${most} reads at a time`)
  }
}
console.log('ok   a search with a tile missing pauses every few milliseconds')
const { x, z, layer } = new Route().spot(START_M * 10)
ground.loaded(x, z, 50)
const deck = core.bay_bridge_y(Math.round(x), Math.round(z), layer)
assert.ok(deck > core.ground_at(Math.round(x), Math.round(z)) + 18)
const car = { radius: 34, height: 28, rise: 5 }
const elevated = findLanding(ground, { x, z }, { x, z }, car, true, car.radius, deck)
assert.ok(elevated && Math.abs(elevated.y - deck) < 15, 'the car should recover on the bridge deck')
console.log('ok   the Bay Bridge can clear a car on the same deck')
// A delivery address is not necessarily in the district advertised at the end of the intro.
const street = { x: Math.round(FREE_ROAM.x * 10), z: Math.round(FREE_ROAM.z * 10) }
assert.equal(facilityNear(map.places, 'hood', street)?.name, 'North Beach', 'the district shown to the driver after installing Valet')
ground.loaded(street.x, street.z, CLEAR_AHEAD + car.radius)
const y = ground.feet(street.x, street.z)
assert.ok(y > 0 && clearAhead(ground, { ...street, y }, FREE_ROAM.yaw, car, true) >= CLEAR_AHEAD)
console.log('ok   the starter faces open road in North Beach')
console.log('sf-recovery: 14 checks passed')

// Targeted landing and prompt regressions for the solo recovery path (#1089).
import { deepEqual, equal, ok } from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { PlayerHealth, PLAYER_MAX_HEALTH, playerImpactSpeed } from '../page/player-health.ts'
import { OUTCOME_HOLD_SECONDS } from '../page/police.ts'
import { emptyFrame } from '../page/feature-registry.ts'
import { derivePoliceHud } from '../page/police-ui.ts'
import { SF_POLICE_STATIONS } from '../page/sf-police-stations.ts'

// A small, resident Bay tile enables water detection without the streaming server.
globalThis.location = new URL('http://localhost/?bay=1_1')
const { ON, place } = await import('../page/bay.ts')
const { createRecovery } = await import('../page/main/recovery.ts')
const { policeFeature } = await import('../page/features/police.ts')
const { jumpSpeedOf } = await import('../page/person.ts')
const { findLanding, hospitalNear, landingAt, nearestPlace, ON_FOOT_LANDING, shoreNear, stuckDetector, tipped } = await import('../page/player-recovery.ts')
delete globalThis.location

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

test('a gap under one wheel invalidates a landing with solid corners', () => {
  const car = { radius: 30, height: 25, rise: 5, wheels: [{ x: 14, z: 8 }, { x: -14, z: -8 }] }
  const ground = { ...flat, kind: (x, y, z) => x === 14 && z === 8 ? 0 : flat.kind(x, y, z) }
  equal(landingAt(ground, 0, 0, car, true), null)
  equal(landingAt(ground, 0, 0, { ...car, wheels: [{ x: 14.6, z: 8.3 }] }, true), null)
  deepEqual(landingAt(flat, 0, 0, car, true), { x: 0, y: 11, z: 0 })
})

test('a clear landing at the current level wins over a closer lower deck', () => {
  const ground = { ...flat, under: (x) => x >= 60 ? 31 : 21, kind: () => 7 }
  const start = { x: 0, z: 0 }
  const land = findLanding(ground, start, start, ON_FOOT_LANDING, true, 10, 31)
  equal(land?.y, 31)
  ok(land.x >= 60)
})

test('Unstuck can stay on the bridge deck above water', () => {
  const bridge = {
    ...flat,
    ground: () => -30,
    feet: () => -29,
    under: (x) => (Math.abs(x) < 80 ? 180 : -29),
    kind: (_x, y) => (y === 179 ? 7 : 0),
  }
  const body = { radius: 28, height: 25, rise: 5 }
  equal(findLanding(bridge, { x: 0, z: 0 }, { x: 0, z: 0 }, body, true, 10), null)
  deepEqual(findLanding(bridge, { x: 0, z: 0 }, { x: 0, z: 0 }, body, true, 10, 182), { x: 0, y: 180, z: -15 })
  equal(landingAt(bridge, 0, 0, body, true, 140), null)
})

const central = place(37.798645, -122.409863)
const hospitalX = central.x + 600, hospitalZ = central.z - 20
function recoveryDocument() {
  const elements = new Map()
  globalThis.document = {
    createElement() {
      const classList = new Set()
      classList.remove = classList.delete
      return { classList, children: [], append(...children) { this.children.push(...children) }, setAttribute() {}, addEventListener() {} }
    },
    body: { append(el) { elements.set(el.id, el) } },
  }
  return elements
}

for (const hit of [
  { kind: 'police', amount: 7 },
  { kind: 'fall', speed: 230 },
  { kind: 'explosion', radius: 16, distance: 9 },
  { kind: 'collision', speed: playerImpactSpeed([
    { a: 7, b: 0, flags: 1, speed: 45 }, { a: 7, b: 3, flags: 3, speed: 280 },
    { a: 2, b: 9, flags: 3, speed: 470 },
  ], 7, 0) },
  { kind: 'weapon', speed: 430 },
  { kind: 'hazard', speed: 330 },
]) test(`${hit.kind} death reaches the hospital nearest the fatal hit and returns control`, { timeout: 4000 }, async () => {
  const elements = recoveryDocument()
  const policeDeath = hit.kind === 'police'
  let locked = false, relocations = 0, releaseControl
  const recovered = new Promise((resolve) => { releaseControl = resolve })
  const deaths = []
  const health = new PlayerHealth((death) => { deaths.push(death); controller.onDeath(death) },
    () => controller.busy || controller.facilityPending)
  const police = policeFeature
  const from = { x: hospitalX + 500, z: hospitalZ }
  const pose = { x: from.x / 10, y: 3, z: from.z / 10, yaw: 0, pitch: 0 }
  const player = { ...from, y: 11, yaw: 0, speed: 0, driving: false, vehicleKey: null, indoors: false }
  const hospitals = [
    { kind: 'hospital', name: 'Near Hospital', x: hospitalX / 10, z: hospitalZ / 10 },
    { kind: 'hospital', name: 'Far Hospital', x: hospitalX / 10 + 140, z: hospitalZ / 10 },
  ]
  let walking = true, down = 3
  const notices = []
  const controller = createRecovery({
    core: { ground_at: flat.ground, feet_at: flat.feet, world_kind: flat.kind },
    inner: () => ({}),
    controls: {
      push(mode) {
        equal(mode.neutralMovement, true)
        equal(locked, false)
        locked = true
        return () => { locked = false }
      },
      always: () => () => {},
    },
    me: {
      get on() { return walking },
      get feet() { return walking ? { at: [pose.x * 10, 11, pose.z * 10], yaw: 0 } : null },
      walk(on) { walking = on },
      down(seconds) { down = seconds },
    },
    alive: { riding: null }, pose, home: from,
    hud: { notice: (text) => notices.push(text) },
    map: () => ({ places: hospitals }), ensureMap: async () => true,
    available: () => true, racing: () => false, promptAllowed: () => true,
    outcomePending: () => police.phase === 'wasted',
    occupied: () => false, prepare: async () => () => {},
    jumpEye: (to) => Object.assign(pose, to),
    onRelocate: () => { relocations++ },
    onFacilityRecovered() { health.restore(); releaseControl() },
    onPoliceDeath: (at) => police.onPlayerDeath(at),
  })
  const frame = emptyFrame()
  police.init({
    body: health, street: () => null, groundAt: flat.ground, hasLos: () => false,
    player: () => player, suspended: () => false, civiliansNear: () => 0,
    recovering: () => controller.busy || controller.facilityPending,
  })
  try {
    police.setWanted(3)
    while (health.health > 0) ok(health.damage(hit, from))
    deepEqual(deaths, [{ cause: hit.kind, from }])
    equal(health.health, 0)
    equal(derivePoliceHud(police.snapshot()).banner, policeDeath ? 'wasted' : 'none')
    const atFarHospital = { x: hospitals[1].x * 10, z: hospitalZ }
    equal(health.damage({ kind: 'explosion', radius: 50, distance: 0 }, atFarHospital), false)
    pose.x = hospitals[1].x
    if (policeDeath) {
      controller.frame(0.02)
      equal(locked, false)
    }
    for (let t = 0; t <= OUTCOME_HOLD_SECONDS; t += 0.1) police.onTick(0.1, frame)
    controller.frame(0.02)
    equal(locked, true)
    equal(elements.get('recovery-fade').children[0].textContent, policeDeath ? '' : 'Recovering…')
    equal(health.damage({ kind: 'fall', speed: 500 }, atFarHospital), false)
    await recovered
    equal(locked, false)
    equal(controller.busy, false)
    equal(controller.facilityPending, false)
    equal(health.health, PLAYER_MAX_HEALTH)
    equal(walking, true)
    equal(down, 0)
    equal(relocations, 1)
    equal(deaths.length, 1)
    equal(pose.x, hospitals[0].x)
    equal(pose.z, hospitals[0].z)
    equal(police.stars, policeDeath ? 0 : 3)
    equal(derivePoliceHud(police.snapshot()).showStars, !policeDeath)
    deepEqual(notices, ['Recovered at Near Hospital.'])
  } finally {
    police.destroy()
    controller.reset()
    delete globalThis.document
  }
})

test('damage is ignored during living recovery, and ordinary movement stays harmless', () => {
  let blocked = true
  const body = new PlayerHealth(() => { throw new Error('unexpected death') }, () => blocked)
  const at = { x: 0, z: 0 }
  equal(body.damage({ kind: 'fall', speed: 230 }, at), false)
  blocked = false
  equal(body.damage({ kind: 'fall', speed: 40 }, at), false)
  const jumpSpeed = jumpSpeedOf({ jump: 300 })
  equal(body.damage({ kind: 'fall', speed: jumpSpeed + 2, jumpSpeed }, at), false)
  equal(body.damage({ kind: 'explosion', radius: 16, distance: 51 }, at), false)
  equal(body.damage({ kind: 'collision', speed: 140 }, at), true)
  const after = body.health
  equal(body.damage({ kind: 'collision', speed: 140 }, at), false)
  equal(body.health, after)
  body.step(0.36)
  equal(body.damage({ kind: 'collision', speed: 140 }, at), true)
})

for (const [outcome, x, z, message, loading] of [
  ['busted', central.x, central.z, 'Released at Central Station.'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'map'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'terrain'],
  ['busted', central.x, central.z, 'Released at Central Station.', 'page tiles'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'page tiles'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'blocked'],
]) test(`${outcome} ${loading === 'blocked' ? 'reselects a landing that became occupied while staging' : loading ? `waits for the ${loading} without blocking play` : 'waits for an active world and exits the car at the destination'}`, { timeout: 4000 }, async (t) => {
  const elements = recoveryDocument()
  const lateMap = loading === 'map', lateGround = loading === 'terrain', lateTiles = loading === 'page tiles'
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  const vehicle = { alive: true }
  const pose = { x: central.x / 10 + 100, y: 3, z: central.z / 10, yaw: 0, pitch: 0 }
  const original = { ...pose }, calls = [], notes = []
  let relocated
  const arrived = new Promise((resolve) => { relocated = resolve })
  const hospitals = [
    { kind: 'hospital', name: 'Test Hospital', x: hospitalX / 10, z: hospitalZ / 10 },
    { kind: 'hospital', name: 'Other Hospital', x: hospitalX / 10 + 1000, z: hospitalZ / 10 },
  ]
  let available = false, racing = false, mapReady = !lateMap, mapRequests = 0
  const rideAt = [original.x * 10, 23, original.z * 10]
  let finishMap
  const mapLoad = new Promise((resolve) => { finishMap = resolve })
  let startGround, finishGround
  const groundStarted = new Promise((resolve) => { startGround = resolve })
  const groundLoad = new Promise((resolve) => { finishGround = resolve })
  const tileSearches = []
  let tilesLoaded = false
  const tiles = lateTiles ? {
    holds: () => tilesLoaded,
    async need(_core, lowX, lowZ, highX, highZ, _cell, timeout, mode) {
      tileSearches.push([(lowX + highX - 1) / 2, (lowZ + highZ - 1) / 2, timeout, mode])
      if (tileSearches.length === 1) {
        startGround()
        return groundLoad
      }
      tilesLoaded = true
      return true
    },
  } : undefined
  const staged = []
  let releasedFirst = false
  const controller = createRecovery({
    core: { ground_at: flat.ground, feet_at: flat.feet, world_kind: flat.kind, world_solid: () => 0 },
    inner: () => ({}),
    controls: { push: () => () => {}, always: () => () => {} },
    me: { on: false, feet: null, walk(on) { calls.push(['walk', on, pose.x, pose.z]) }, down() {} },
    alive: {
      riding: vehicle,
      where: () => ({ at: rideAt, front: [1, 0, 0], rot: [0, 0, 0, 1] }),
      mount(thing, opts) { calls.push(['mount', thing, opts]); this.riding = thing },
    },
    pose, home: { x: original.x * 10, z: original.z * 10 },
    hud: { notice: (message) => notes.push(message) },
    map: () => mapReady ? { places: hospitals } : null,
    ensureMap: () => { mapRequests++; return mapLoad },
    available: () => available, racing: () => racing, promptAllowed: () => true, outcomePending: () => false,
    occupied: (x, _y, z) => loading === 'blocked' && staged[0]?.[0] === x && staged[0]?.[1] === z,
    async prepare(x, z) {
      staged.push([x, z])
      if (lateGround && staged.length === 1) {
        startGround()
        return groundLoad
      }
      if (loading === 'blocked' && staged.length === 1) return () => { releasedFirst = true }
      return () => {}
    },
    jumpEye: (to) => Object.assign(pose, to), onRelocate: relocated,
  }, tiles)
  try {
    controller.release(outcome, { x: rideAt[0], z: rideAt[2] })
    controller.frame(0.02)
    equal(controller.busy, false)
    deepEqual(calls, [])
    available = true
    controller.frame(0.02)
    if (lateMap) {
      controller.frame(0.02)
      equal(mapRequests, 1)
      equal(controller.busy, false)
      equal(controller.canRecover(), true)
      equal(controller.facilityPending, true)
      controller.release('busted', { x: central.x, z: central.z })
      deepEqual(calls, [])
      rideAt[0] += 10000
      mapReady = true
      finishMap(true)
      racing = true
      controller.frame(0.02)
      equal(controller.busy, false)
      equal(controller.facilityPending, true)
      deepEqual(calls, [])
      racing = false
      controller.frame(0.02)
    }
    ok(elements.get('recovery-fade').classList.has('covered'))
    if (lateGround || lateTiles) {
      await groundStarted
      deepEqual(calls, [])
      if (lateTiles) deepEqual(staged, [])
      finishGround(lateTiles ? false : null)
      await setImmediate()
      equal(controller.canRecover(), true)
      equal(controller.facilityPending, true)
      equal(elements.get('recovery-fade').classList.has('covered'), false)
      deepEqual(calls, [])
      if (outcome === 'busted') {
        const mission = place(37.762681, -122.421970)
        rideAt[0] = mission.x
        rideAt[2] = mission.z
      } else rideAt[0] += 10000
      now += 2100
      controller.frame(0.02)
    }
    await arrived
    if (lateTiles) deepEqual(tileSearches, [[x, z, 2500, 'staged'], [x, z, 2500, 'staged']])
    const [lx, lz] = staged.at(-1)
    if (loading === 'blocked') {
      equal(staged.length, 2)
      equal(releasedFirst, true)
      deepEqual(staged[0], [x, z])
      ok(Math.hypot(lx - x, lz - z) > 0 && Math.hypot(lx - x, lz - z) <= 30)
    } else deepEqual([lx, lz], [x, z])
    deepEqual(calls.slice(-2), [
      ['walk', true, lx / 10, lz / 10],
      ['mount', null, { keepEyePosition: true }],
    ])
    deepEqual(notes, lateMap ? ['Finding the nearest hospital…', message] : [message])
  } finally {
    controller.reset()
    delete globalThis.document
  }
})

for (const driving of [false, true]) test(driving ? 'a narrow shore can recover the driver on foot without a map' :
  'falling into the Bay triggers a shore move while recovery prompts are hidden', { timeout: 4000 }, async () => {
  equal(ON, true)
  const elements = recoveryDocument()
  const ground = (x) => x > 900 || (x > 0 && (!driving || x < 27)) ? 10 : -30
  const notes = []
  const vehicle = { alive: true, controls: 'drive', size: [20, 15, 45], motor: { front: 0, feet: [] } }
  const alive = {
    riding: driving ? vehicle : null,
    where: () => ({ at: [0, -4, 0], rot: [0, 0, 0, 1], front: [0, 0, -1] }),
    mount(thing) { this.riding = thing },
  }
  let mapRequests = 0
  const pose = { x: 0, y: -0.4, z: 0, yaw: 0, pitch: 0 }
  let relocated
  const arrived = new Promise((resolve) => { relocated = resolve })
  const controller = createRecovery({
    core: { ground_at: ground, feet_at: (x) => ground(x) + 1, world_kind: (x, y) => y <= ground(x) ? 7 : 0 },
    inner: () => ({}),
    controls: { push: () => () => {}, always: () => () => {} },
    me: { on: true, feet: { at: [0, -4, 0], yaw: 0 }, walk() {}, down() {} },
    alive,
    pose, home: { x: 1000, z: 0 },
    hud: { notice: (message) => notes.push(message) },
    map: () => null, ensureMap: async () => { mapRequests++; return false },
    available: () => true, racing: () => false, promptAllowed: () => false, outcomePending: () => false,
    occupied: (_x, _y, z, _radius, ignore) => driving && Math.abs(z) < 5 && ignore !== vehicle,
    prepare: async () => () => {},
    jumpEye: (to) => Object.assign(pose, to), onRelocate: relocated,
  })
  try {
    for (let frame = 0; frame < 3; frame++) controller.frame(0.1)
    equal(elements.get('recovery-prompt').hidden, true)
    ok(elements.get('recovery-fade').classList.has('covered'))
    await arrived
    ok(pose.x > 0 && pose.x < 10)
    if (driving) ok(Math.abs(pose.z) >= 0.5, 'the car left in the water still blocks the closest foot landing')
    equal(mapRequests, 0)
    equal(alive.riding, null)
    deepEqual(notes, ['Back on dry ground.'])
  } finally {
    controller.reset()
    delete globalThis.document
  }
})

test('manual Unstuck leaves the player in place when only the distant home can fit', { timeout: 4000 }, async () => {
  recoveryDocument()
  const ground = (x) => x >= 900 ? 10 : -30
  let reported
  const notice = new Promise((resolve) => { reported = resolve })
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const controller = createRecovery({
    core: { ground_at: ground, feet_at: (x) => ground(x) + 1, world_kind: () => 7 },
    inner: () => ({}),
    controls: { push: () => () => {}, always: () => () => {} },
    me: { on: false, feet: null },
    alive: { riding: null },
    pose, home: { x: 1000, z: 0 }, hud: { notice: reported },
    available: () => true, racing: () => false, outcomePending: () => false,
    occupied: () => false,
    prepare: () => { throw new Error('no distant landing should be prepared') },
    jumpEye: (to) => Object.assign(pose, to),
  })
  try {
    equal(controller.unstuck(), true)
    equal(await notice, 'No clear ground nearby.')
    equal(pose.x, 0)
  } finally {
    controller.reset()
    delete globalThis.document
  }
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

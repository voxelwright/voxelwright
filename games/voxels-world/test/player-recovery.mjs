// Targeted landing and prompt regressions for the solo recovery path (#1089).
import { deepEqual, equal, ok } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { PlayerHealth, PLAYER_MAX_HEALTH, playerImpactSpeed } from '../../../kits/combat/player-health.ts'
import { emptyFrame } from '../../../engine/page/feature-registry.ts'
import { derivePoliceHud } from '../src/police-ui.ts'
import { POLICE_STATIONS } from '../../../engine/sf/map.ts'

// A small, resident Bay tile enables water detection without the streaming server.
globalThis.location = new URL('http://localhost/?bay=1_1')
const { ON, place } = await import('../../../engine/page/bay.ts')
const { createRecovery, RECOVERY_EDGES, recoveryMove } = await import('../places/sf/main/recovery.ts')
const { actions } = await import('../../../engine/page/actions.ts')
const { policeFeature } = await import('../places/sf/features/police.ts')
const { jumpSpeedOf } = await import('../../../engine/page/person.ts')
const { CAM_MIN_BACK, CLEAR_AHEAD, cameraSightline, clearAhead, facilityNear, findLanding, findOpenLanding, landingAt, nearestPlace, ON_FOOT_LANDING, openHeading, openLandingSearch, opensOnto, playerClear, shoreNear, streetFrontage, stuckDetector, tipped, waterEntry } = await import('../../../engine/page/player-recovery.ts')
const { clearWay, standsBy } = await import('../../../engine/page/eye.ts')
const { splash } = await import('../places/sf/main/water-splash.ts')
const { environmentSound, ENVIRONMENT_SFX } = await import('../../../engine/page/sound/environment.ts')
delete globalThis.location

const flat = {
  loaded: () => true,
  ground: () => 10,
  feet: () => 11,
  kind: (_x, y) => y <= 10 ? 7 : 0,
  occupied: () => false,
}

// Flat ground at 1.1 m with a wall of solid cells at z <= wallZ (so the player looks at it facing -z), and water at x >= waterX.
const room = ({ wallZ = -Infinity, waterX = Infinity } = {}) => ({
  ...flat,
  feet: (x) => x >= waterX ? 0 : 11,
  kind: (x, y, z) => z <= wallZ ? 7 : x >= waterX ? (y <= 0 ? 5 : 0) : y <= 10 ? 7 : 0,
})

test('a body facing a wall turns to face open ground, and one already facing open ground with clear camera sightline keeps its heading', () => {
  const land = { x: 0, y: 11, z: 0 }, wall = room({ wallZ: -55 }), closeBehind = room({ wallZ: -20 })
  ok(clearAhead(wall, land, 0, ON_FOOT_LANDING, false) < CLEAR_AHEAD, 'yaw 0 faces -z, into the wall')
  ok(clearAhead(wall, land, Math.PI, ON_FOOT_LANDING, false) >= CLEAR_AHEAD, 'yaw pi faces +z, away from it')
  for (const before of [0, 0.4, -0.4]) ok(clearAhead(wall, land, openHeading(wall, land, before, ON_FOOT_LANDING, false), ON_FOOT_LANDING, false) >= CLEAR_AHEAD)
  equal(openHeading(wall, land, Math.PI, ON_FOOT_LANDING, false), Math.PI)
  equal(openHeading(flat, land, 1.234, ON_FOOT_LANDING, false), 1.234)
  // A wall only 2.0 m behind blocks the follow camera (< 2.0 m clearWay), so arrival turns to keep the camera unobstructed.
  ok(!cameraSightline(closeBehind, land, Math.PI).clear)
  const turned = openHeading(closeBehind, land, Math.PI, ON_FOOT_LANDING, false)
  ok(clearAhead(closeBehind, land, turned, ON_FOOT_LANDING, false) >= CLEAR_AHEAD)
  ok(cameraSightline(closeBehind, land, turned).full)
})

test('a one-cell wall, and a corridor narrower than the body, do not count as open ground', () => {
  const land = { x: 0, y: 11, z: 0 }
  // A wall one cell thick at z = -22, between where a coarse ray would sample.
  const thin = { ...flat, kind: (_x, y, z) => y <= 10 ? 7 : z === -22 ? 7 : 0 }
  equal(clearAhead(thin, land, 0, ON_FOOT_LANDING, false), 21)
  // A slab hanging between the heights a coarse probe would check: feet at 11, solid from 19 to 26.
  const slab = { ...flat, kind: (_x, y, z) => y <= 10 ? 7 : z === -22 && y >= 19 && y <= 26 ? 7 : 0 }
  equal(clearAhead(slab, land, 0, ON_FOOT_LANDING, false), 21)
  // Walls at |x| >= 3 from 1.5 m ahead leave a 5-cell gap, which the 8-cell footprint cannot pass.
  const gap = { ...flat, kind: (x, y, z) => y <= 10 ? 7 : Math.abs(x) >= 3 && z <= -15 ? 7 : 0 }
  ok(clearAhead(gap, land, 0, ON_FOOT_LANDING, false) < CLEAR_AHEAD)
  // A post two cells off the middle, inside the route but outside the landing footprint's edge rays.
  const post = { ...flat, kind: (x, y, z) => y <= 10 ? 7 : x === 2 && z === -22 && y >= 12 && y <= 30 ? 7 : 0 }
  equal(clearAhead(post, land, 0, ON_FOOT_LANDING, false), 21)
  // A corridor as wide as the body stays open.
  const wide = { ...flat, kind: (x, y, z) => y <= 10 ? 7 : Math.abs(x) >= 6 && z <= -15 ? 7 : 0 }
  equal(clearAhead(wide, land, 0, ON_FOOT_LANDING, false), CLEAR_AHEAD)
})

test('a landing that opens onto clear ground always has a heading that arrival finds', () => {
  const land = { x: 0, y: 11, z: 0 }
  // A corridor along yaw 0 that is closed at an angle: only the grid heading straight along it is clear.
  const corridor = { ...flat, kind: (x, y, z) => y <= 10 ? 7 : Math.abs(x) > 5 && Math.abs(z) > 10 ? 7 : 0 }
  ok(opensOnto(corridor, land, ON_FOOT_LANDING, false))
  for (const before of [Math.PI / 16, 0.3, 1, 2.5, -2]) {
    ok(clearAhead(corridor, land, openHeading(corridor, land, before, ON_FOOT_LANDING, false), ON_FOOT_LANDING, false) >= CLEAR_AHEAD, `from ${before}`)
  }
})

test('a car put back on a shore does not face the water it came out of', () => {
  const car = { radius: 34, height: 28, rise: 5 }, bank = room({ waterX: 40 }), land = { x: 0, y: 11, z: 0 }
  const intoWater = Math.PI / 2
  ok(clearAhead(bank, land, intoWater, car, true) < CLEAR_AHEAD, 'water ahead is not open ground')
  const yaw = openHeading(bank, land, intoWater, car, true)
  ok(clearAhead(bank, land, yaw, car, true) >= CLEAR_AHEAD)
  ok(Math.sin(yaw) < 0.5, 'the new heading does not point at the water')
})

test('a landing in a walled pocket loses to one that opens onto clear ground', () => {
  // A pocket 2.4 m wide and 2.5 m deep, walled on every side. Beyond its walls the street is open.
  const pocket = (x, z) => (Math.abs(x) > 12 && z <= 10 && z >= -30) || z < -30 || (z > -5 && z <= 0 && Math.abs(x) <= 12)
  const alley = { ...flat, kind: (x, y, z) => y <= 10 ? 7 : pocket(x, z) ? 7 : 0 }
  const inside = { x: 0, y: 11, z: -20 }
  ok(!opensOnto(alley, inside, ON_FOOT_LANDING, false), 'the pocket is a dead end in every direction')
  const land = findOpenLanding(alley, inside, inside, ON_FOOT_LANDING, false)
  ok(land && opensOnto(alley, land, ON_FOOT_LANDING, false), 'the search moved on to a landing with room')
})

// A courtyard 24 m by 32 m with a wall all round, as at the hospital in #1821. Asphalt streets run along x = 400 and beyond.
const courtyard = ({ gap = 0, yard = 7 } = {}) => {
  const wall = (x, z) => Math.max(Math.abs(x) - 120, Math.abs(z) - 160) >= 0 && Math.max(Math.abs(x) - 150, Math.abs(z) - 190) < 0 && !(x > 0 && Math.abs(z) < gap)
  return {
    ...flat,
    kind: (x, y, z) => y <= 10 ? (x >= 400 ? 6 : Math.abs(x) < 120 && Math.abs(z) < 160 ? yard : 7) : wall(x, z) ? 7 : 0,
    occupied: (x, _y, z, radius) => { for (let dx = -radius; dx <= radius; dx += radius) for (let dz = -radius; dz <= radius; dz += radius) if (wall(x + dx, z + dz)) return true; return false },
    street: (x, _z, reach) => Math.abs(x - 430) <= reach ? { x: 430, z: _z } : null,
  }
}
const inYard = (land) => Math.abs(land.x) < 120 && Math.abs(land.z) < 160
const pin = { x: 0, z: 0 }

test('a courtyard with 8 m of open ground and no way out is not a place to arrive (#1821)', () => {
  const closed = courtyard()
  ok(opensOnto(closed, { ...pin, y: 11 }, ON_FOOT_LANDING, false), 'the courtyard passes the clear-ground rule, so only the walk can refuse it')
  for (const [label, ground] of [['a map', closed], ['no map', { ...closed, street: undefined }], ['an asphalt yard', courtyard({ yard: 6 })]]) {
    const land = findOpenLanding(ground, pin, pin, ON_FOOT_LANDING, false)
    ok(land && !inYard(land), `with ${label} the player lands in the courtyard`)
    equal(land.way, 'open')
  }
  // A gate wide enough to walk through makes the same courtyard a good place to be.
  const gated = findOpenLanding(courtyard({ gap: 8 }), pin, pin, ON_FOOT_LANDING, false)
  deepEqual([gated.x, gated.z, gated.way], [0, 0, 'open'])
})

test('Unstuck from inside a courtyard gets out of it, on foot and in a car', () => {
  const from = { x: -33, z: -19 }
  for (const body of [ON_FOOT_LANDING, { radius: 34, height: 28, rise: 5 }]) {
    const land = findOpenLanding(courtyard(), from, from, body, false, Math.max(10, body.radius))
    ok(land && !inYard(land), `radius ${body.radius} stays in the courtyard`)
  }
})

// A hospital block (pin at 0,0) with a narrow back garden strip + 1 m wall slot closer to the pin (z = 165) than the
// open front concrete sidewalk (z <= -175) and asphalt street (z <= -210), reproducing Chinese Hospital (#2590).
const hospitalBlock = () => {
  const wall = (x, z) => {
    // Hospital main footprint: x in [-180, 180], z in [-160, 160], except a 1 m slot x in [-5, 5], z in [110, 160].
    if (x >= -180 && x <= 180 && z >= -160 && z <= 160) return !(Math.abs(x) <= 5 && z >= 110)
    // Neighbouring walls framing the narrow 3 m back garden strip (x in [-24, 6], z in [160, 260]).
    if (z > 160 && z <= 260 && (x < -24 || x > 6) && Math.abs(x) <= 180) return true
    return false
  }
  const surface = (x, z) => {
    if (z <= -210 || z > 270) return 6 // open asphalt street front and far back
    if (z > 160 && z <= 270 && x >= -24 && x <= 6) return 3 // narrow grass garden strip behind hospital
    return 7 // concrete sidewalk
  }
  return {
    ...flat,
    kind: (x, y, z) => y <= 10 ? surface(x, z) : wall(x, z) ? 7 : 0,
    occupied: (x, _y, z, radius) => {
      for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) if (wall(x + dx, z + dz)) return true
      return false
    },
    street: (x, z, reach) => {
      const front = { x, z: -260 }, back = { x, z: 300 }
      const dFront = Math.abs(z - front.z), dBack = Math.abs(z - back.z)
      const pick = dFront <= dBack ? front : back
      return Math.abs(z - pick.z) <= reach ? pick : null
    },
  }
}

test('hospital death skips a narrow back garden strip and lands on open street frontage with >= 2 m follow-camera clearance (#2590)', { timeout: 4000 }, async () => {
  recoveryDocument()
  const block = hospitalBlock()
  const stands = standsBy(block.kind)
  // Direct search with street frontage must reject the closer back garden strip / 1 m wall slot and pick the front sidewalk.
  const direct = findOpenLanding(block, pin, pin, ON_FOOT_LANDING, false, 0, { frontage: true })
  ok(direct && direct.z <= -160, `frontage search landed at (${direct?.x}, ${direct?.z}) instead of open front sidewalk`)
  equal(streetFrontage(block, direct), 'sidewalk')
  ok(playerClear(block, direct))
  // Even facing South down the garden strip, the 1 m wall slot behind it fails cameraSightline (wedged between walls).
  ok(!cameraSightline(block, { x: 0, y: 11, z: 165 }, Math.PI).corridorOk)
  // Every start yaw on the front sidewalk resolves to >= 8 m ahead and >= 2 m unobstructed camera sightline behind.
  for (let i = 0; i < 16; i++) {
    const yaw = openHeading(block, direct, (i / 16) * Math.PI * 2, ON_FOOT_LANDING, false)
    ok(clearAhead(block, direct, yaw, ON_FOOT_LANDING, false) >= CLEAR_AHEAD)
    const sight = cameraSightline(block, direct, yaw)
    ok(sight.clear && sight.back >= CAM_MIN_BACK, `start ${i}: back=${sight.back}, corridorOk=${sight.corridorOk}`)
  }
  // End-to-end death recovery (`wasted`) places the player on the open front sidewalk with clear follow-camera sightline.
  const hx = hospitalX, hz = hospitalZ
  const pose = { x: (hx + 200) / 10, y: 3, z: (hz + 400) / 10, yaw: 0, pitch: 0 }
  let relocated
  const arrived = new Promise((resolve) => { relocated = resolve })
  const controller = createRecovery({
    core: {
      ground_at: flat.ground,
      feet_at: flat.feet,
      world_kind: (x, y, z) => block.kind(x - hx, y, z - hz),
      world_solid: (x, y, z) => Number(block.kind(x - hx, y, z - hz) !== 0),
    },
    inner: () => ({}),
    controls: { push: () => () => {}, always: () => () => {} },
    me: { on: true, feet: { at: [pose.x * 10, 11, pose.z * 10], yaw: 0 }, walk() {}, down() {} },
    alive: { riding: null },
    pose, home: { x: hx, z: hz - 240 }, hud: { notice() {} },
    map: () => ({
      places: [{ kind: 'hospital', name: 'Chinese Hospital', x: hx / 10, z: hz / 10 }],
    }),
    ensureMap: async () => true,
    available: () => true, racing: () => false, promptAllowed: () => false, outcomePending: () => false,
    occupied: () => false, prepare: async () => () => {},
    jumpEye: (to) => Object.assign(pose, to), onRelocate: relocated,
  }, { holds: () => true, need: async () => true })
  try {
    controller.release('wasted', { x: hx + 200, z: hz + 400 })
    controller.frame(0.02)
    await arrived
    const lx = Math.round(pose.x * 10) - hx, lz = Math.round(pose.z * 10) - hz
    // Must land on the open front sidewalk (z <= -160, concrete), never in the narrow back garden strip (z > 160, grass).
    ok(lz <= -160, `landed in back garden strip instead of front sidewalk: local (${lx}, ${lz})`)
    equal(block.kind(lx, 10, lz) & 15, 7, 'hospital respawn lands on concrete sidewalk')
    // Horizontal player clearance >= 1.2 m in every direction.
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a)
      for (let d = 4; d <= 12; d += 2) {
        ok(!stands(lx + ca * d, 21, lz + sa * d) && !stands(lx + ca * d, 28, lz + sa * d), `wall within ${d / 10} m of player`)
      }
    }
    // Unobstructed follow-camera sightline >= 2.0 m behind player (straight + desk offset) and never wedged between walls.
    const yaw = pose.yaw, look = [Math.sin(yaw), 0, -Math.cos(yaw)], right = [Math.cos(yaw), 0, Math.sin(yaw)]
    const head = [lx, 11 + 16.5, lz]
    const offDesk = [-look[0] * 46 + right[0] * 6, 2, -look[2] * 46 + right[2] * 6]
    const offStraight = [-look[0] * 46, 2, -look[2] * 46]
    const deskM = clearWay(stands, head, offDesk) * Math.hypot(...offDesk) / 10
    const straightM = clearWay(stands, head, offStraight) * Math.hypot(...offStraight) / 10
    ok(deskM >= 2 && straightM >= 2, `follow camera blocked behind player: desk=${deskM.toFixed(2)} m, straight=${straightM.toFixed(2)} m`)
  } finally {
    controller.reset()
    delete globalThis.document
  }
})

test('a search that cannot see a way out reads few body volumes, so a car does not freeze the page', () => {
  // A car's body volume takes about 60 ms to read in the city, and this disc holds thousands of landings.
  let reads = 0
  const yard = courtyard(), car = { radius: 34, height: 28, rise: 5 }
  const cold = { ...yard, loaded: (x, z, radius) => Math.hypot(x, z) + radius < 550, street: () => null, occupied: (...box) => { reads++; return yard.occupied(...box) } }
  const land = findOpenLanding(cold, { x: 250, z: 0 }, { x: 250, z: 0 }, car, false)
  equal(land?.way, 'unknown')
  ok(reads < 100, `${reads} body volumes read`)
})

test('ground that has not loaded is neither a way out nor a wall', () => {
  // Nothing past 10 m has loaded, so the courtyard's wall cannot be seen.
  const cold = { ...courtyard(), loaded: (x, z, radius) => Math.hypot(x, z) + radius < 100 }
  equal(findOpenLanding(cold, pin, pin, ON_FOOT_LANDING, false)?.way, 'unknown')
  // Where every landing is sealed someone still arrives, and the answer says so.
  const island = { ...courtyard(), feet: (x, z) => inYard({ x, z }) ? 11 : NaN }
  deepEqual(findOpenLanding(island, pin, pin, ON_FOOT_LANDING, false), { x: 0, y: 11, z: 0, way: 'sealed' })
})

/** A world by its floor heights: `floor(x, z)` is a height in cells, or null where a wall stands. */
const terrain = (floor, more = {}) => {
  const counts = { reads: 0, loadedAsks: 0 }
  const g = {
    counts, loaded: () => true,
    ground: (x, z) => (floor(x, z) ?? 11) - 1,
    feet: (x, z) => { counts.reads++; return floor(x, z) ?? 100 },
    kind: (x, y, z) => { counts.reads++; const f = floor(x, z); return y < (f ?? 100) ? more.paved?.(x, z) ? 6 : 7 : 0 },
    occupied: (x, _y, z, radius) => { counts.reads++; for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) if (floor(x + dx, z + dz) === null) return true; return false },
    ...more.ground,
  }
  return g
}
const car = { radius: 34, height: 28, rise: 5 }

test('leaving the searched area takes loaded ground a body can stand on just past its edge', () => {
  // A yard 40 m wide near the edge of the disc, its far wall one cell past the edge of the walk.
  const yard = (x, z) => x > 500 && x < 901 && Math.abs(z) < 100 ? 11 : Math.max(x - 910, 490 - x, Math.abs(z) - 110) < 0 ? null : NaN
  const ask = (ground) => findOpenLanding(ground, pin, { x: 510, z: 0 }, ON_FOOT_LANDING, false)
  equal(ask(terrain(yard)).way, 'sealed')
  // The same yard with that wall still to load.
  const reach = 900, asked = []
  const inReach = (x, z, r) => Math.max(Math.abs(x), Math.abs(z)) + r <= reach
  const cold = terrain(yard, { ground: { loaded: inReach } })
  equal(ask({ ...cold, feet: (x, z) => { if (!inReach(x, z, 0)) asked.push([x, z]); return cold.feet(x, z) } }).way, 'unknown')
  deepEqual(asked, [], 'nothing is read where no ground has loaded')
  // Open country runs on past the edge.
  equal(ask(terrain(() => 11)).way, 'open')
})

test('a yard beside a street, under a viaduct or over a tunnel is not on the street', () => {
  const walled = (x, z) => Math.max(Math.abs(x), Math.abs(z)) < 100 ? 11 : Math.max(Math.abs(x), Math.abs(z)) < 110 ? null : 11
  const paved = () => true, road = (at) => ({ street: (x, z, reach) => Math.abs(x - at) <= reach ? { x: at, z } : null })
  const inside = (land) => Math.abs(land.x) < 100 && Math.abs(land.z) < 100
  // The street's middle is 2.5 m past the wall, and 4 m from the yard's edge.
  const beside = findOpenLanding(terrain(walled, { paved, ground: road(135) }), pin, pin, ON_FOOT_LANDING, false)
  deepEqual([inside(beside), beside.way], [false, 'open'])
  // The map's line crosses the yard itself, on a deck 6 m up or in a tunnel 8 m down.
  const deck = (x, y, z, depth) => { for (let h = y; h > y - depth; h--) if (h < (walled(x, z) ?? 100) || (Math.abs(x) < 40 && h >= 70 && h < 75)) return h + 1; return -(2 ** 31) }
  for (const [label, more] of [['deck', { under: deck }], ['tunnel', { tunnel: () => -70 }]]) {
    const land = findOpenLanding(terrain(walled, { paved, ground: { ...road(0), ...more } }), pin, pin, ON_FOOT_LANDING, false)
    deepEqual([label, inside(land), land.way], [label, false, 'open'])
  }
  // A street that does cross the place is one.
  const street = findOpenLanding(terrain(walled, { paved, ground: road(0) }), pin, pin, ON_FOOT_LANDING, false)
  deepEqual([street.x, street.z, street.way], [0, 0, 'open'])
})

test('a pit a body can drop into but not climb out of stays sealed, whichever side is judged first', () => {
  const block = (x, z) => x > -150 && x < 90 && Math.abs(z) < 140
  // The way down: the middle falls evenly, and both sides meet it 30 cm higher at the bottom.
  const middle = [20, 18, 16, 14, 12, 10, 10, 10], sides = [20, 18, 16, 14, 14, 13, 12, 10]
  const floor = (x, z) => {
    if (x >= -130 && x < -7 && Math.abs(z) < 60) return 10
    if (x >= -7 && x <= 0 && Math.abs(z - 5) <= 4) return (z === 5 ? middle : sides)[-x]
    if (x > 0 && x < 60 && Math.abs(z) < 30) return 20
    // Out of the room above by a door, then along a passage, so that nothing near the pit has 8 m of clear ground.
    if (x >= 60 && x < 66 && z > -28 && z < -14) return 20
    if (x >= 66 && x < 80 && z > -140 && z < -10) return 20
    return block(x, z) ? null : 20
  }
  // The street is on the far side of the pit, so a walk from the room goes down there before it finds the passage.
  const ground = terrain(floor, { paved: (x) => x < -300, ground: { street: (x, z, reach) => Math.abs(x + 350) <= reach ? { x: -350, z } : null } }), room = { x: 15, z: 0 }
  const land = findOpenLanding(ground, room, room, ON_FOOT_LANDING, false)
  equal(land.way, 'open')
  ok(floor(land.x, land.z) === 20, `landed in the pit at ${land.x}, ${land.z}`)
  const alone = terrain((x, z) => x > 0 || !block(x, z) ? NaN : floor(x, z))
  equal(findOpenLanding(alone, { x: -60, z: 0 }, { x: -60, z: 0 }, ON_FOOT_LANDING, false).way, 'sealed')
})

test('a search stops for breath often, however much ground it has to look at (#1821)', () => {
  const big = (x, z) => Math.max(Math.abs(x), Math.abs(z)) < 800 ? 11 : null
  const loaded = (x, z, r) => Math.max(Math.abs(x), Math.abs(z)) + r <= 850
  const cases = [
    ['a tile still to come', () => terrain(() => 11, { ground: { loaded } }), 'unknown'],
    ['160 m walled in', () => terrain(big), 'sealed'],
    ['no room for the body', () => terrain(() => 11, { ground: { occupied: () => true } }), undefined],
  ]
  for (const [label, make, way] of cases) for (const body of [ON_FOOT_LANDING, car]) {
    const ground = make(), search = openLandingSearch(ground, pin, pin, body, false)
    let most = 0, steps = 0, before = 0, step
    do {
      step = search.next()
      most = Math.max(most, ground.counts.reads - before)
      before = ground.counts.reads
      steps++
    } while (!step.done)
    equal(step.value?.way, way, label)
    ok(most < 25_000, `${label}, radius ${body.radius}: ${most} reads without a pause`)
    // Every column's floor and headroom are read once, however many landings share the ground.
    ok(before < 1900 ** 2 * 17, `${label}, radius ${body.radius}: ${before} reads in all`)
    ok(steps > 100)
  }
})

test('combat respawn chooses the nearest hospital in world metres', () => {
  const sites = [
    { kind: 'hospital', x: 52110, z: 65720, name: 'East' },
    { kind: 'landmark', x: 52000, z: 65700, name: 'Nearby landmark' },
    { kind: 'hospital', x: 52040, z: 65720, name: 'West' },
  ]
  equal(facilityNear(sites, 'hospital', { x: 520000, z: 657000 })?.name, 'West')
  equal(facilityNear(sites, 'hospital', { x: 521080, z: 657200 })?.name, 'East')
})

test('arrest respawn chooses different stations across the city', () => {
  const stations = POLICE_STATIONS.map(([name, lat, lon]) => ({ ...place(lat, lon), name }))
  equal(stations.length, 10)
  ok(stations.every((s) => s.frame === '10n4250'))
  equal(nearestPlace(stations, place(37.7987, -122.4097), () => true)?.name, 'Central Station')
  equal(nearestPlace(stations, place(37.7428, -122.482), () => true)?.name, 'Taraval Station')
})

test('an arrest and a death pick their destination the same way, by the kind of place', () => {
  const sites = [
    { kind: 'hospital', x: 100, z: 100, name: 'Clinic' },
    { kind: 'police', x: 200, z: 100, name: 'Precinct' },
    { kind: 'police', x: 900, z: 100, name: 'Far Precinct' },
  ]
  equal(facilityNear(sites, 'police', { x: 1000, z: 1000 })?.name, 'Precinct')
  equal(facilityNear(sites, 'hospital', { x: 2000, z: 1000 })?.name, 'Clinic')
  equal(facilityNear(sites.slice(0, 1), 'police', { x: 0, z: 0 }), null)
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
const mission = place(37.762681, -122.421970)
const hospitalX = central.x + 600, hospitalZ = central.z - 20
function recoveryDocument() {
  const elements = new Map()
  globalThis.document = {
    createElement() {
      const classList = new Set()
      classList.remove = classList.delete
      return { classList, children: [], append(...children) { this.children.push(...children) }, setAttribute() {}, addEventListener() {}, removeEventListener() {}, remove() { this.removed = true } }
    },
    body: { append(...children) { for (const el of children) elements.set(el.id, el) } },
  }
  return elements
}

for (const hit of [
  { kind: 'police', amount: 7 },
  { kind: 'fall', speed: 230 },
  { kind: 'explosion', radius: 16, distance: 9 },
  { kind: 'collision', speed: playerImpactSpeed([
    { a: 7, b: 0, flags: 1, speed: 45, took: [45, 0] }, { a: 7, b: 3, flags: 3, speed: 280, took: [280, 280] },
    { a: 2, b: 9, flags: 3, speed: 470, took: [470, 470] },
  ], 7, 0) },
  { kind: 'weapon', speed: 430 },
  { kind: 'hazard', speed: 330 },
]) test(`${hit.kind} death reaches the hospital nearest the fatal hit and returns control`, { timeout: 4000 }, async () => {
  const elements = recoveryDocument()
  let locked = false, relocations = 0, releaseControl
  const moves = []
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
    outcomePending: () => police.phase === 'busted',
    occupied: () => false, prepare: async () => () => {},
    jumpEye: (to) => Object.assign(pose, to),
    onRelocate: () => { relocations++ },
    onMoved: (move) => moves.push(move),
    onFacilityRecovered() { health.restore(); releaseControl() },
    onPlayerDeath: () => police.onPlayerDeath(),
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
    const banner = elements.get('recovery-wasted')
    equal(banner.textContent, 'WASTED')
    equal(banner.hidden, false)
    equal(police.stars, 0)
    equal(derivePoliceHud(police.snapshot()).showStars, false)
    const atFarHospital = { x: hospitals[1].x * 10, z: hospitalZ }
    equal(health.damage({ kind: 'explosion', radius: 50, distance: 0 }, atFarHospital), false)
    pose.x = hospitals[1].x
    for (let i = 0; i < 30; i++) police.onTick(0.1, frame)
    controller.frame(0.02)
    equal(locked, true)
    equal(banner.hidden, false)
    equal(health.damage({ kind: 'fall', speed: 500 }, atFarHospital), false)
    await recovered
    equal(locked, false)
    equal(controller.busy, false)
    equal(controller.facilityPending, false)
    equal(health.health, PLAYER_MAX_HEALTH)
    equal(walking, true)
    equal(down, 0)
    equal(relocations, 1)
    // The move is told from where the player stood as it was made (the far hospital), not where the fatal hit was.
    equal(moves.length, 1)
    deepEqual({ kind: moves[0].kind, car: moves[0].car, from: moves[0].from.slice(0, 1), to: [moves[0].to[0], moves[0].to[2]] },
      { kind: 'wasted', car: false, from: [hospitals[1].x], to: [hospitals[0].x, hospitals[0].z] })
    equal(moves[0].distM, 140)
    deepEqual(moves[0], recoveryMove('wasted', [hospitals[1].x * 10, 11, hospitalZ], [hospitals[0].x * 10, moves[0].to[1] * 10, hospitals[0].z * 10], false))
    equal(deaths.length, 1)
    equal(pose.x, hospitals[0].x)
    equal(pose.z, hospitals[0].z)
    equal(banner.hidden, true)
    equal(police.stars, 0)
    equal(derivePoliceHud(police.snapshot()).showStars, false)
    deepEqual(notices, ['Recovered at Near Hospital.'])
  } finally {
    police.destroy()
    controller.reset()
    delete globalThis.document
  }
})

test('a roll takes a fall of two storeys, some of a higher one and none of a deadly one', () => {
  const left = (hit) => { const body = new PlayerHealth(() => {}, () => false); body.damage({ kind: 'fall', ...hit }, { x: 0, z: 0 }); return body.health }
  equal(left({ speed: 110, rolls: true }), 100)
  ok(left({ speed: 110 }) < 85)
  let was = 0
  for (let speed = 60; speed < 220; speed += 5) {
    const spared = left({ speed, rolls: true }) - left({ speed })
    ok(spared >= 0, `a roll at ${speed} costs ${-spared} more than none`)
    if (speed > 115) ok(spared <= was, `at ${speed} a roll spares ${spared}, and ${was} of a slower fall`)
    was = spared
  }
  equal(left({ speed: 220, rolls: true }), 0)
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
  equal(body.damage({ kind: 'fall', speed: 110, rolls: true }, at), false)
  equal(body.damage({ kind: 'explosion', radius: 16, distance: 51 }, at), false)
  equal(body.damage({ kind: 'collision', speed: 140 }, at), true)
  const after = body.health
  equal(body.damage({ kind: 'collision', speed: 140 }, at), false)
  equal(body.health, after)
  body.step(0.36)
  equal(body.damage({ kind: 'collision', speed: 140 }, at), true)
})

test('car-ride collisions are buffered and capped so normal crashes never instant-kill (#1280)', () => {
  const deaths = []
  const body = new PlayerHealth((d) => deaths.push(d), () => false)
  const at = { x: 0, z: 0 }
  // Ordinary driving bump (~36 mph / 160 cells/s) does zero occupant HP damage.
  equal(body.damage({ kind: 'collision', speed: 160, inVehicle: true }, at), false)
  equal(body.health, PLAYER_MAX_HEALTH)
  // Hard 60 mph crash (268 cells/s — previously 100 HP instant death) deals mild damped damage.
  equal(body.damage({ kind: 'collision', speed: 268, inVehicle: true }, at), true)
  ok(body.health >= 85 && body.health < PLAYER_MAX_HEALTH, `60 mph car crash left ${body.health} HP`)
  equal(deaths.length, 0)
  // Multi-contact vehicle crash cooldown (0.85 s) blocks secondary tumble contacts at 0.5 s.
  body.step(0.5)
  equal(body.damage({ kind: 'collision', speed: 500, inVehicle: true }, at), false)
  // Even a 120+ mph extreme wall hit after cooldown is capped at <= 28 HP (never a one-hit kill from full HP).
  body.restore()
  equal(body.damage({ kind: 'collision', speed: 550, inVehicle: true }, at), true)
  equal(body.health, PLAYER_MAX_HEALTH - 28)
  equal(deaths.length, 0)
  // On-foot high-speed collision (inVehicle omitted/false) still kills at 260+ cells/s (~58 mph).
  body.restore()
  equal(body.damage({ kind: 'collision', speed: 265, inVehicle: false }, at), true)
  equal(body.health, 0)
  equal(deaths.length, 1)
})

// A callback that drops the flag still type-checks, so read the wiring itself.
test('every collision producer says whether the player was seated, and tier2 passes it on (#1280)', () => {
  const source = (file) => readFileSync(new URL(`../../../engine/page/${file}`, import.meta.url), 'utf8')
  const calls = [...source('../../kits/open-world/street/traffic-reactive.ts').matchAll(/o\.onPlayerCollision\?\.\((.*)\)$/gm)].map((m) => m[1])
  deepEqual(calls.map((args) => args.split(', ').at(-1)), ['true', 'true', 'true', 'false'])
  // Each handler's own blow: the first `playerHealth.damage` after its name, in whatever it is wrapped.
  const wired = source('../../games/voxels-world/places/sf/main/tier2.ts').split(/on(?:Player)?Collision: \(speed, at, inVehicle(?:, driven)?\) =>/).slice(1)
    .map((body) => body.match(/playerHealth\.damage\(.*/)?.[0] ?? 'no blow')
  equal(wired.length, 2)
  for (const line of wired) ok(line.includes("{ kind: 'collision', speed, inVehicle }"), line)
})

for (const [outcome, x, z, message, loading] of [
  ['busted', central.x, central.z, 'Released at Central Station.'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'map'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'terrain'],
  ['busted', central.x, central.z, 'Released at Central Station.', 'page tiles'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'page tiles'],
  ['wasted', hospitalX, hospitalZ, 'Recovered at Test Hospital.', 'blocked'],
]) test(`${outcome} ${loading === 'blocked' ? 'reselects a landing that became occupied while staging' : loading ? `waits for the ${loading} without blocking play` : 'waits for an active world and exits the car at the destination'}`, { timeout: 8000 }, async (t) => {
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
    { kind: 'police', name: 'Central Station', x: central.x / 10, z: central.z / 10 },
    { kind: 'police', name: 'Mission Station', x: mission.x / 10, z: mission.z / 10 },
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
    const before = lateMap ? ['Finding the nearest hospital…'] : []
    deepEqual(notes, before, 'where they are is not said behind the black screen (#3323)')
    while (controller.busy) await new Promise((resolve) => setTimeout(resolve, 20))
    await setImmediate()
    equal(elements.get('recovery-fade').classList.has('covered'), false)
    deepEqual(notes, [...before, message])
  } finally {
    controller.reset()
    delete globalThis.document
  }
})

for (const arrives of [true, false]) test(arrives ? 'a death waits for the tiles that show its landing is sealed, then lands outside (#1821)' :
  'a death takes the best landing it can see when a tile never comes', { timeout: 4000 }, async (t) => {
  recoveryDocument()
  let now = performance.now(), asks = 0, relocated
  t.mock.method(performance, 'now', () => now)
  const arrived = new Promise((resolve) => { relocated = resolve })
  const yard = courtyard(), hx = hospitalX, hz = hospitalZ, pose = { x: 0, y: 3, z: 0, yaw: 0, pitch: 0 }
  const box = (x0, z0, x1, z1) => Math.max(Math.abs(x0 - hx), Math.abs(x1 - hx), Math.abs(z0 - hz), Math.abs(z1 - hz))
  const controller = createRecovery({
    core: { ground_at: () => 10, feet_at: () => 11, world_kind: (x, y, z) => yard.kind(x - hx, y, z - hz), world_solid: (x, y, z) => Number(yard.kind(x - hx, y, z - hz) !== 0) },
    inner: () => ({}), controls: { push: () => () => {}, always: () => () => {} },
    me: { on: false, feet: null, walk() {}, down() {} }, alive: { riding: null }, pose, home: pin,
    hud: { notice() {} }, map: () => ({ places: [{ kind: 'hospital', name: 'Test Hospital', x: hx / 10, z: hz / 10 }] }), ensureMap: async () => true,
    available: () => true, racing: () => false, promptAllowed: () => false, outcomePending: () => false,
    occupied: () => false, prepare: async () => () => {}, jumpEye: (to) => Object.assign(pose, to), onRelocate: relocated,
  }, {
    // The tile under the hospital is in. The one past its courtyard comes on the second ask, or never.
    holds: (_core, ...b) => box(...b) < 100 || (arrives && asks >= 2),
    async need() { asks++; return false },
  })
  try {
    controller.release('wasted', pin)
    let landed = false
    void arrived.then(() => { landed = true })
    for (let i = 0; i < 12 && !landed; i++) {
      controller.frame(0.02)
      await new Promise((resolve) => setTimeout(resolve, 200))
      now += 2100
    }
    await arrived
    equal(asks, arrives ? 2 : 3)
    equal(inYard({ x: pose.x * 10 - hx, z: pose.z * 10 - hz }), !arrives)
  } finally {
    controller.reset()
    delete globalThis.document
  }
})

test('the page keeps running while a death looks for a landing, and the tiles it waited for stay until it lands (#1821)', { timeout: 20_000 }, async () => {
  recoveryDocument()
  const hx = hospitalX, hz = hospitalZ, pose = { x: 0, y: 3, z: 0, yaw: 0, pitch: 0 }, trace = []
  let asks = 0, turns = 0, relocated
  const pinned = new Set(), arrived = new Promise((resolve) => { relocated = resolve })
  const controller = createRecovery({
    core: { ground_at: () => 10, feet_at: () => 11, world_kind: (_x, y) => y <= 10 ? 7 : 0, world_solid: (_x, y) => Number(y <= 10) },
    inner: () => ({}), controls: { push: () => () => {}, always: () => () => {} },
    me: { on: false, feet: null, walk() {}, down() {} }, alive: { riding: null }, pose, home: pin,
    hud: { notice() {} }, map: () => ({ places: [{ kind: 'hospital', name: 'Test Hospital', x: hx / 10, z: hz / 10 }] }), ensureMap: async () => true,
    available: () => true, racing: () => false, promptAllowed: () => false, outcomePending: () => false,
    occupied: () => false, prepare: async () => { ok(pinned.size, 'staging starts with the tiles still held'); return () => {} }, jumpEye: (to) => Object.assign(pose, to), onRelocate: relocated,
    onTransition: (from, to) => trace.push([to, turns, pinned.size]),
  }, {
    // The tiles 70 m out come on the second ask. Until then the walk looks at everything inside them.
    holds: (_core, x0, z0, x1, z1) => asks >= 2 || Math.max(hx - x0, x1 - hx, hz - z0, z1 - hz) < 700,
    async need(_core, _x0, _z0, _x1, _z1, _cell, _within, _mode, pins) { const tile = { ask: ++asks }; pinned.add(tile); pins.push(tile) },
    unpin(pins) { for (const tile of pins.splice(0)) pinned.delete(tile) },
  })
  let running = true
  const spin = () => { turns++; if (running) globalThis.setImmediate(spin) }
  try {
    spin()
    controller.release('wasted', pin)
    let landed = false
    void arrived.then(() => { landed = true })
    while (!landed) { controller.frame(0.02); await nap(20) }
    const at = (name) => trace.filter(([to]) => to === name)
    const searched = at('cooldown')[0][1] - at('searching')[0][1]
    ok(searched > 5, `the page got ${searched} turns while the search ran`)
    equal(at('cooldown')[0][2], 1, 'the tiles that came stay through the pause before the next try')
    equal(asks, 2)
    await nap(3000)
    equal(controller.state, 'idle')
    equal(pinned.size, 0, 'and go once the player has landed')
  } finally {
    running = false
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
  // A driver is seen from a camera behind the car, and has no feet.
  const pose = driving ? { x: 0, y: 2.6, z: 7, yaw: 0, pitch: 0 } : { x: 0, y: -0.4, z: 0, yaw: 0, pitch: 0 }
  const moves = []
  let relocated
  const arrived = new Promise((resolve) => { relocated = resolve })
  const controller = createRecovery({
    core: { ground_at: ground, feet_at: (x) => ground(x) + 1, world_kind: (x, y) => y <= ground(x) ? 7 : 0 },
    inner: () => ({}),
    controls: { push: () => () => {}, always: () => () => {} },
    me: { on: !driving, feet: driving ? null : { at: [0, -4, 0], yaw: 0 }, walk() {}, down() {} },
    alive,
    pose, home: { x: 1000, z: 0 }, onMoved: (move) => moves.push(move),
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
    // Told from where the player was, in the car or on foot, never from the camera (#1924).
    deepEqual(moves.map((move) => [move.kind, move.car, move.from]), [['shore', false, [0, -0.4, 0]]])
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

test('a driver rocking a jammed car forward and back is offered Unstuck, and keeps the offer (#1972)', () => {
  // The opening, played by keyboard: 1.4 s of W, 1.4 s of S, the pedal through nothing for a tenth of a second between.
  const jam = stuckDetector(), seen = []
  for (let i = 0; i < 1200; i++) seen.push(jam.tick(0.05, 1, i % 60 < 30 ? 0 : 1, 0, 0, i % 30 >= 2, false))
  ok(seen.findIndex(Boolean) * 0.05 <= 3.5, `first offered after ${(seen.findIndex(Boolean) * 0.05).toFixed(1)} s`)
  ok(seen.slice(70).every(Boolean), 'and it stays while the car is still held')
  // Letting go for longer is giving up: the next push starts again.
  const rest = stuckDetector()
  for (let i = 0; i < 40; i++) rest.tick(0.05, 1, 0, 0, 0, true, false)
  for (let i = 0; i < 20; i++) rest.tick(0.05, 1, 0, 0, 0, false, false)
  for (let i = 0; i < 40; i++) equal(rest.tick(0.05, 1, 0, 0, 0, true, false), false)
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

// ── The recovery state machine (#1210): one test per transition, and a reset from every state. ──

const seen = new Set()
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return Object.assign(promise, { resolve }) }
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const station = { kind: 'police', name: 'Test Station', x: central.x / 10 + 50, z: central.z / 10 }
const clinic = { kind: 'hospital', name: 'Test Clinic', x: central.x / 10 - 50, z: central.z / 10 }
const home = { x: central.x, z: central.z }
const there = { x: central.x, z: central.z }

/** A flat world with every gate in the test's hands. Wall time is mocked, so a cooldown is crossed by advancing `clock.now`. */
function rig(t, { map = { places: [station, clinic] }, tilesLoaded = true, dry = true } = {}) {
  const elements = recoveryDocument()
  const clock = { now: performance.now() }
  t.mock.method(performance, 'now', () => clock.now)
  t.mock.method(console, 'warn', () => {})
  const g = {
    available: true, map, tilesLoaded, dry, needGate: null, prepareGate: null, prepareFails: false, blockStaged: false, relocateThrows: false, jumpThrows: false, recovered: 0,
    held: 0, groundHeld: 0, groundReleased: 0, notes: [], trace: [], mapRequests: 0, jumps: 0, staged: [],
  }
  const entered = new Map()
  const pose = { x: central.x / 10, y: 3, z: central.z / 10, yaw: 0, pitch: 0 }
  const controller = createRecovery({
    core: {
      ground_at: () => g.dry ? 10 : -30, feet_at: () => g.dry ? 11 : -29,
      world_kind: (_x, y) => y <= (g.dry ? 10 : -30) ? 7 : 0, world_solid: () => 0,
    },
    inner: () => ({}),
    controls: { push: () => { g.held++; return () => { g.held-- } }, always: () => () => {} },
    me: { on: false, feet: null, walk() {}, down() {} },
    alive: { riding: null },
    pose, home,
    hud: { notice: (message) => { g.notes.push(message); g.onNote?.() } },
    map: () => g.map,
    ensureMap: async () => { g.mapRequests++; return false },
    available: () => g.available, racing: () => false, promptAllowed: () => true, outcomePending: () => false,
    occupied: (x, _y, z) => {
      if (g.dropOnProbe) { g.dropOnProbe = false; g.available = false }
      return g.blockStaged && g.staged.some(([sx, sz]) => sx === x && sz === z)
    },
    async prepare(x, z) {
      await g.prepareGate
      if (g.prepareFails) return null
      g.staged.push([x, z])
      g.groundHeld++
      return () => { g.groundReleased++ }
    },
    jumpEye: (to) => { if (g.jumpThrows) throw new Error('the world refused the placement'); g.jumps++; Object.assign(pose, to) },
    onRelocate: () => { if (g.relocateThrows) throw new Error('a listener failed') },
    onFacilityRecovered: () => { g.recovered++ },
    onTransition(from, to) {
      g.trace.push(`${from}>${to}`)
      seen.add(`${from}>${to}`)
      entered.get(to)?.resolve()
    },
  }, {
    holds: () => g.tilesLoaded,
    async need() { await g.needGate; g.tilesLoaded = true; return true },
  })
  /** Resolves once the machine enters a state. Ask before the move: it may already have moved on. */
  const enter = (name, fresh = false) => { if (fresh || !entered.has(name)) entered.set(name, deferred()); return entered.get(name) }
  return { g, clock, controller, elements, enter, pose,
    covered: () => elements.get('recovery-fade').classList.has('covered') }
}

/** Starts an arrest (or death) the way a frame does and holds it at `where` with the gates it needs. */
async function startAt(r, where, kind = 'busted') {
  if (where === 'searching') { r.g.tilesLoaded = false; r.g.needGate = deferred() }
  if (where === 'staging') r.g.prepareGate = deferred()
  r.controller.release(kind, there)
  r.controller.frame(0.02)
  if (where === 'fading') return
  await r.enter(where)
  await setImmediate()
}

test('an Unstuck request moves idle through fading, searching, staging and placing and back to idle', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  equal(r.controller.state, 'idle')
  const placing = r.enter('placing')
  r.controller.unstuck()
  equal(r.controller.state, 'fading')
  ok(r.covered(), 'the screen fades as the move starts')
  equal(r.g.held, 1, 'movement input is held for the whole move')
  equal(r.controller.busy, true)
  await placing
  deepEqual(r.g.trace, ['idle>fading', 'fading>searching', 'searching>staging', 'staging>placing'])
  equal(r.g.groundHeld, 1)
  equal(r.g.groundReleased, 0, 'the staged ground stays pinned until the placement is done')
  await nap(200)
  deepEqual(r.g.trace.at(-1), 'placing>idle')
  equal(r.controller.state, 'idle')
  equal(r.covered(), false)
  equal(r.g.held, 0)
  equal(r.g.groundReleased, 1)
  equal(r.g.jumps, 1)
  deepEqual(r.g.notes, ['Moved to clear ground.'])
})

for (const [kind, says] of [['busted', 'Released at Test Station.'], ['wasted', 'Recovered at Test Clinic.']]) {
  test(`the line after a ${kind} move is said once the picture is back, not behind the black screen (#3323)`, { timeout: 8000 }, async (t) => {
    const r = rig(t)
    const black = []
    r.g.onNote = () => { black.push(r.covered()) }
    const placing = r.enter('placing'), idle = r.enter('idle')
    await startAt(r, 'fading', kind)
    await placing
    equal(r.g.jumps, 1, 'the player is already there')
    deepEqual(r.g.notes, [], 'nothing is said while the screen is black')
    await idle
    await setImmediate()
    deepEqual(r.g.notes, [says])
    deepEqual(black, [false])
  })
}

test('a reset, or a reset and a second death, leaves no old line to come up later (#3323)', { timeout: 12_000 }, async (t) => {
  const r = rig(t)
  const placing = r.enter('placing')
  await startAt(r, 'fading', 'wasted')
  await placing
  r.controller.reset()
  const again = r.enter('placing', true), idle = r.enter('idle', true)
  await startAt(r, 'fading', 'busted')
  await again
  deepEqual(r.g.notes, [])
  await idle
  await nap(3000)
  deepEqual(r.g.notes, ['Released at Test Station.'], 'only where the second move put them')
})

test('Unstuck says so at once, before the screen is clear (#3323)', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  const placing = r.enter('placing')
  r.controller.unstuck()
  await placing
  ok(r.covered())
  deepEqual(r.g.notes, ['Moved to clear ground.'])
  r.controller.reset()
})

test('an arrest with no map waits for it, then fades once the map names a police station', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null })
  r.controller.release('busted', there)
  equal(r.controller.state, 'waitingForMap')
  deepEqual(r.g.notes, ['Finding the nearest police station…'])
  equal(r.controller.canRecover(), true, 'play stays free while the map loads')
  r.controller.frame(0.02)
  equal(r.g.mapRequests, 1)
  r.controller.frame(0.02)
  equal(r.g.mapRequests, 1, 'the loader is not asked again before its retry delay')
  equal(r.controller.busy, false)
  r.g.map = { places: [station] }
  const placing = r.enter('placing')
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  await placing
  deepEqual(r.g.trace.slice(0, 3), ['idle>waitingForMap', 'waitingForMap>fading', 'fading>searching'])
  await nap(200)
  deepEqual(r.g.notes, ['Finding the nearest police station…', 'Released at Test Station.'])
  equal(r.controller.facilityPending, false)
  equal(r.controller.state, 'idle')
})

test('a death with no map says it is finding a hospital', (t) => {
  const r = rig(t, { map: null })
  r.controller.release('wasted', there)
  deepEqual(r.g.notes, ['Finding the nearest hospital…'])
  r.controller.dispose()
})

test('Unstuck during the map wait runs, then the wait resumes without announcing itself twice', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null })
  r.controller.release('wasted', there)
  equal(r.controller.canRecover(), true)
  r.controller.unstuck()
  equal(r.controller.state, 'fading')
  await nap(300)
  equal(r.controller.state, 'waitingForMap')
  equal(r.controller.facilityPending, true, 'the owed arrest or death survives the Unstuck move')
  deepEqual(r.g.notes, ['Finding the nearest hospital…', 'Moved to clear ground.'])
  deepEqual(r.g.trace, ['idle>waitingForMap', 'waitingForMap>fading', 'fading>searching', 'searching>staging', 'staging>placing', 'placing>waitingForMap'])
  r.controller.dispose()
})

test('searching finds no landing: it says so, rests in cooldown, and returns to idle after the delay', { timeout: 4000 }, async (t) => {
  const r = rig(t, { dry: false })
  r.controller.unstuck()
  await r.enter('cooldown')
  equal(r.controller.state, 'cooldown')
  deepEqual(r.g.trace, ['idle>fading', 'fading>searching', 'searching>cooldown'])
  deepEqual(r.g.notes, ['No clear ground nearby.'])
  equal(r.covered(), false)
  equal(r.g.held, 0)
  equal(r.controller.canRecover(), true, 'Unstuck stays available during a cooldown')
  r.clock.now += 1900
  r.controller.frame(0.02)
  equal(r.controller.state, 'cooldown')
  r.clock.now += 200
  r.controller.frame(0.02)
  equal(r.controller.state, 'idle')
})

test('a manual Unstuck during a cooldown starts a new move', { timeout: 4000 }, async (t) => {
  const r = rig(t, { dry: false })
  r.controller.unstuck()
  await r.enter('cooldown')
  r.g.dry = true
  const idle = r.enter('idle')
  equal(r.controller.unstuck(), true)
  equal(r.controller.state, 'fading')
  await idle
  ok(r.g.trace.includes('cooldown>fading'))
  equal(r.g.notes.at(-1), 'Moved to clear ground.')
})

test('an arrest that comes in during a cooldown does not wait it out', { timeout: 4000 }, async (t) => {
  const r = rig(t, { dry: false })
  r.controller.unstuck()
  await r.enter('cooldown')
  r.controller.release('busted', there)
  equal(r.controller.state, 'idle')
  r.g.dry = true
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  await r.enter('idle', true)
  await setImmediate()
  equal(r.g.notes.at(-1), 'Released at Test Station.')
})

test('staging that cannot load its ground rests in cooldown and keeps an arrest owed', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.prepareFails = true
  await startAt(r, 'staging')
  r.g.prepareGate.resolve()
  await r.enter('cooldown')
  equal(r.controller.facilityPending, true)
  equal(r.g.notes.length, 0, 'an arrest retries quietly')
  equal(r.g.groundHeld, 0)
  r.clock.now += 2100
  r.g.prepareFails = false
  r.g.prepareGate = null
  const placing = r.enter('placing')
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  await placing
  await nap(200)
  equal(r.g.notes.at(-1), 'Released at Test Station.')
  deepEqual(r.g.trace.filter((s) => s.startsWith('cooldown')), ['cooldown>idle'])
})

test('a landing taken while its ground loads sends staging back to searching once, then gives up', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.blockStaged = true
  r.controller.unstuck()
  await r.enter('cooldown')
  deepEqual(r.g.trace, ['idle>fading', 'fading>searching', 'searching>staging', 'staging>searching', 'searching>staging', 'staging>cooldown'])
  deepEqual(r.g.notes, ['The landing became blocked. Try Unstuck again.'])
  equal(r.g.groundReleased, r.g.groundHeld, 'each blocked landing releases its ground')
  equal(r.g.held, 0)
})

test('a landing taken once is replaced by the next clear spot', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.blockStaged = true
  // Only the first staged landing is taken. The second prepare frees the rest.
  const push = r.g.staged.push.bind(r.g.staged)
  r.g.staged.push = (spot) => { if (r.g.staged.length) r.g.blockStaged = false; return push(spot) }
  const placing = r.enter('placing')
  r.controller.unstuck()
  await placing
  deepEqual(r.g.trace.slice(0, 5), ['idle>fading', 'fading>searching', 'searching>staging', 'staging>searching', 'searching>staging'])
  equal(r.g.groundReleased, 1, 'the taken landing released its ground')
  await nap(200)
  equal(r.controller.state, 'idle')
})

test('a placement that fails rests in cooldown and releases what it held', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.jumpThrows = true
  r.controller.unstuck()
  await r.enter('cooldown')
  deepEqual(r.g.trace.slice(-2), ['staging>placing', 'placing>cooldown'])
  deepEqual(r.g.notes, ['Recovery could not finish. Try Unstuck again.'])
  equal(r.g.groundReleased, r.g.groundHeld)
  equal(r.g.held, 0)
})

test('a relocation hook that throws after the player is placed does not replay the move', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.relocateThrows = true
  const idle = r.enter('idle')
  r.controller.release('busted', there)
  r.controller.frame(0.02)
  await idle
  equal(r.g.jumps, 1, 'the player was placed once')
  equal(r.g.recovered, 1, 'recovery still completes')
  deepEqual(r.g.notes, ['Released at Test Station.'])
  equal(r.controller.facilityPending, false)
  ok(!r.g.trace.includes('placing>cooldown'))
})

test('a manual Unstuck during an arrest retry keeps the retry time', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.prepareFails = true
  await startAt(r, 'staging')
  r.g.prepareGate.resolve()
  await r.enter('cooldown')
  r.g.prepareFails = false
  r.g.prepareGate = null
  const idle = r.enter('idle', true)
  equal(r.controller.canRecover(), true)
  r.controller.unstuck()
  await idle
  equal(r.controller.state, 'idle')
  equal(r.controller.facilityPending, true)
  r.controller.frame(0.02)
  equal(r.controller.state, 'idle', 'the owed arrest does not start before its retry time')
  equal(r.controller.canRecover(), true, 'Unstuck stays available until then')
  r.clock.now += 2100
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  r.controller.dispose()
})

test('an arrest or death does not wait for a map that never loads', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null })
  r.controller.release('busted', there)
  equal(r.controller.state, 'waitingForMap')
  r.controller.frame(0.02)
  r.clock.now += 11_000
  r.controller.frame(0.02)
  equal(r.controller.state, 'waitingForMap', 'it keeps asking for a while')
  r.clock.now += 2000
  const idle = r.enter('idle', true)
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  await idle
  deepEqual(r.g.notes, ['Finding the nearest police station…', 'The city map did not load. Moved to clear ground.'])
  equal(r.g.jumps, 1)
  equal(r.g.recovered, 1)
  equal(r.controller.facilityPending, false)
  // The next arrest waits for the map again.
  r.controller.release('wasted', there)
  equal(r.controller.state, 'waitingForMap')
  r.controller.dispose()
})

// What is owed has its own clock. An Unstuck or a cooldown in between must not move it.

test('a failed Unstuck during an arrest retry does not delay the arrest', { timeout: 4000 }, async (t) => {
  const r = rig(t)
  r.g.prepareFails = true
  await startAt(r, 'staging')
  r.g.prepareGate.resolve()
  await r.enter('cooldown')
  r.g.prepareFails = false
  r.g.prepareGate = null
  r.clock.now += 1500
  r.g.dry = false
  const cooldown = r.enter('cooldown', true)
  equal(r.controller.unstuck(), true)
  await cooldown
  // Past the arrest's retry time, still inside the cooldown of the failed Unstuck.
  r.clock.now += 600
  r.g.dry = true
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  r.controller.dispose()
})

test('a failed Unstuck during the map wait keeps Unstuck available and does not announce the wait again', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null, dry: false })
  r.controller.release('wasted', there)
  const cooldown = r.enter('cooldown')
  r.controller.unstuck()
  await cooldown
  equal(r.controller.canRecover(), true, 'only the map is missing')
  r.clock.now += 2100
  r.controller.frame(0.02)
  equal(r.controller.state, 'waitingForMap')
  deepEqual(r.g.notes, ['Finding the nearest hospital…', 'No clear ground nearby.'])
  r.controller.dispose()
})

test('a map that arrives during a cooldown starts the owed death at once', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null, dry: false })
  r.controller.release('wasted', there)
  const cooldown = r.enter('cooldown')
  r.controller.unstuck()
  await cooldown
  r.g.map = { places: [clinic] }
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  r.controller.dispose()
})

test('once the map wait is given up, a failed move retries after the cooldown without waiting again', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null })
  r.controller.release('busted', there)
  r.controller.frame(0.02)
  r.clock.now += 12_100
  r.g.prepareFails = true
  const cooldown = r.enter('cooldown')
  r.controller.frame(0.02)
  await cooldown
  r.g.prepareFails = false
  r.clock.now += 2100
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  deepEqual(r.g.notes, ['Finding the nearest police station…'])
  r.controller.dispose()
})

test('an Unstuck during the map wait does not restart its time limit', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null })
  r.controller.release('wasted', there)
  r.controller.frame(0.02)
  r.clock.now += 10_000
  const back = r.enter('waitingForMap', true)
  r.controller.unstuck()
  await back
  r.clock.now += 2500
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  r.controller.dispose()
})

for (const paused of [11_000, 12_100]) test(`a ${paused / 1000} s pause before the map was ever asked for does not count against its time limit`, (t) => {
  const r = rig(t, { map: null })
  r.controller.release('wasted', there)
  r.controller.frame(0)
  r.clock.now += paused
  r.controller.frame(0.02)
  equal(r.g.mapRequests, 1)
  r.clock.now += 11_000
  r.controller.frame(0.02)
  equal(r.controller.state, 'waitingForMap', 'the map gets the whole limit from the first request')
  r.clock.now += 1100
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  r.controller.dispose()
})

test('the rest between map requests does not count against the time limit of the next wait', { timeout: 4000 }, async (t) => {
  const r = rig(t, { map: null })
  r.controller.release('busted', there)
  r.controller.frame(0.02)
  await setImmediate()
  // The map loads, that arrest finishes, and a death comes while the loader is still resting.
  r.g.map = { places: [station, clinic] }
  const idle = r.enter('idle', true)
  r.controller.frame(0.02)
  await idle
  r.g.map = null
  r.controller.release('wasted', there)
  r.controller.frame(0.02)
  equal(r.g.mapRequests, 1, 'not asked again yet')
  r.clock.now += 2600
  r.controller.frame(0.02)
  equal(r.g.mapRequests, 2)
  r.clock.now += 11_000
  r.controller.frame(0.02)
  equal(r.controller.state, 'waitingForMap', 'the map gets the whole limit from the request')
  r.clock.now += 1100
  r.controller.frame(0.02)
  equal(r.controller.state, 'fading')
  r.controller.dispose()
})

// A busy state that loses the world ends in one of three places. An arrest goes back in line (cooldown). An Unstuck
// ends in idle, or back in the map wait when a death was already waiting there. A move in progress ignores new arrests and deaths.
for (const where of ['fading', 'searching', 'staging']) for (const [how, leave] of [['an arrest', 'cooldown'], ['an Unstuck', 'idle'], ['an Unstuck during the map wait', 'waitingForMap']]) {
  test(`${where} loses the world during ${how} and ends in ${leave}`, { timeout: 4000 }, async (t) => {
    const r = rig(t, { map: how === 'an Unstuck during the map wait' ? null : { places: [station, clinic] } })
    if (how === 'an arrest') await startAt(r, where)
    else {
      if (how !== 'an Unstuck') r.controller.release('wasted', there)
      if (where === 'staging') r.g.prepareGate = deferred()
      if (where === 'searching') r.g.dropOnProbe = true
      r.controller.unstuck()
      if (where === 'staging') { await r.enter('staging'); await setImmediate() }
    }
    if (where !== 'searching' || how === 'an arrest') equal(r.controller.state, where)
    const ended = r.enter(leave, true)
    // A move under way refuses a second arrest.
    r.controller.release('busted', there)
    if (where !== 'searching' || how === 'an arrest') r.g.available = false
    r.g.needGate?.resolve()
    r.g.prepareGate?.resolve()
    await ended
    await setImmediate()
    equal(r.controller.state, leave)
    equal(r.g.trace.at(-1), `${where}>${leave}`)
    equal(r.covered(), false)
    equal(r.g.held, 0)
    equal(r.g.groundReleased, r.g.groundHeld, 'ground staged before the world went away is released')
    equal(r.g.jumps, 0)
    equal(r.controller.facilityPending, leave !== 'idle', 'an interrupted arrest or a waiting death stays owed; nothing else does')
    r.controller.dispose()
  })
}

for (const where of ['idle', 'waitingForMap', 'fading', 'searching', 'staging', 'placing', 'cooldown']) {
  test(`reset from ${where} returns to idle, drops what is owed and releases what is held`, { timeout: 4000 }, async (t) => {
    const r = rig(t, { map: where === 'waitingForMap' ? null : { places: [station, clinic] }, dry: where !== 'cooldown' })
    if (where === 'idle') r.controller.release('busted', there), r.controller.release('wasted', there), r.controller.reset()
    else if (where === 'waitingForMap') r.controller.release('busted', there)
    else if (where === 'cooldown') { r.controller.unstuck(); await r.enter('cooldown') }
    else if (where === 'placing') { const placing = r.enter('placing'); r.controller.unstuck(); await placing }
    else await startAt(r, where)
    if (where !== 'idle') equal(r.controller.state, where)
    r.controller.release('busted', there)
    const jumps = r.g.jumps
    r.controller.reset()
    equal(r.controller.state, 'idle')
    equal(r.controller.facilityPending, false)
    equal(r.controller.busy, false)
    equal(r.covered(), false)
    equal(r.elements.get('recovery-prompt').hidden, true)
    equal(r.g.held, 0)
    equal(r.g.groundReleased, r.g.groundHeld)
    // Work that was in flight when the reset came must not finish the move or leave ground pinned.
    r.g.needGate?.resolve()
    r.g.prepareGate?.resolve()
    await nap(250)
    equal(r.controller.state, 'idle')
    equal(r.g.jumps, jumps, 'a reset move never relocates the player afterward')
    equal(r.g.groundReleased, r.g.groundHeld, 'ground that finished staging after the reset is released at once')
    equal(r.g.held, 0)
    if (where === 'staging') equal(r.g.groundHeld, 1, 'the late staging was exercised')
  })
}

test('dispose stops recovery and removes its listener, key binding and page nodes', { timeout: 4000 }, async (t) => {
  const elements = recoveryDocument()
  const bound = [], unbound = []
  const clicks = { added: 0, removed: 0 }
  const original = globalThis.document.createElement
  globalThis.document.createElement = (...args) => {
    const el = original(...args)
    el.addEventListener = () => { clicks.added++ }
    el.removeEventListener = () => { clicks.removed++ }
    return el
  }
  const home = { x: 0, z: 0 }
  const controller = createRecovery({
    core: { ground_at: () => 10, feet_at: () => 11, world_kind: () => 7, world_solid: () => 0 },
    inner: () => ({}),
    controls: { push: () => () => {}, always: (code) => { bound.push(code); return () => { unbound.push(code) } } },
    me: { on: false, feet: null }, alive: { riding: null },
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, home, hud: { notice() {} },
    map: () => null, ensureMap: async () => false,
    available: () => true, racing: () => false, promptAllowed: () => true, outcomePending: () => false,
    occupied: () => false, prepare: async () => () => {}, jumpEye() {}, onRelocate() {},
  }, { holds: () => true, need: async () => true })
  const first = actions.codeOf('unstuck')
  deepEqual(bound, [first])
  actions.rebind('unstuck', 'KeyJ')
  try {
    deepEqual(bound, [first, 'KeyJ'], 'a rebind moves the key binding while the controller lives')
    controller.dispose()
    deepEqual(unbound, [first, 'KeyJ'])
    actions.rebind('unstuck', 'KeyK')
    deepEqual(bound, [first, 'KeyJ'], 'after dispose a rebind no longer reaches the controller')
    equal(clicks.removed, 1)
    ok(elements.get('recovery-fade').removed)
    ok(elements.get('recovery-prompt').removed)
    equal(controller.state, 'idle')
  } finally {
    actions.reset('unstuck')
    delete globalThis.document
  }
})

test('every move between states the machine allows was taken, and nothing else', () => {
  const allowed = new Set(Object.entries(RECOVERY_EDGES).flatMap(([from, tos]) => tos.map((to) => `${from}>${to}`)))
  deepEqual([...allowed].filter((edge) => !seen.has(edge)), [], 'an allowed transition no test takes')
  deepEqual([...seen].filter((edge) => !allowed.has(edge)), [])
})

test('a recovery move is told to the flight recorder as recovery_move, in metres, however far (#1924)', () => {
  // A 654 m jump across the ground, as a trace saw with nothing to say what it was.
  deepEqual(recoveryMove('shore', [500000, 120, 678000], [506540, 31, 678000], true),
    { kind: 'shore', from: [50000, 12, 67800], to: [50654, 3.1, 67800], distM: 654, car: true })
  equal(recoveryMove('unstuck', [0, 0, 0], [300, 0, 400], false).distM, 50)
  // The game sends each one on, as it is, to the recorder.
  const wiring = readFileSync(new URL('../places/sf/main/tier2-recovery.ts', import.meta.url), 'utf8')
  ok(/onMoved: \(move\) => worldUi\.telemetry\?\.event\('recovery_move', \{ \.\.\.move \}\)/.test(wiring), 'tier2-recovery tells recovery_move')
})

// ── A car going into the Bay (#2362) ──
/** Runs a path through the crossing test at 60 frames a second and returns the strength of every splash. */
function splashes(path, seconds, place = (y) => y < 5 ? 'bay' : 'above', dt = 1 / 60) {
  const entry = waterEntry(), told = []
  for (let t = 0; t < seconds; t += dt) {
    const [x, y, z] = path(t), strength = entry.tick(dt, 1, x, y, z, place(y, x))
    if (strength) told.push(strength)
  }
  return told
}
/** Off a 3 m quay after a second of road, at `along` cells a second, then slowed by the water. */
const offQuay = (along) => (t) => {
  const fall = Math.max(0, t - 1), y = 37 - 49 * fall ** 2
  return [along * t, y > 5 ? y : 5 - Math.min(20, (fall - 0.8) * 25), 0]
}

test('a car going into the Bay splashes once, harder the faster it goes in', () => {
  const fast = splashes(offQuay(250), 4), slow = splashes(offQuay(10), 4)
  const ramp = splashes((t) => [25 * t, 30 - 6 * t, 0], 6)
  deepEqual([fast.length, slow.length, ramp.length], [1, 1, 1])
  ok(fast[0] > slow[0] + 0.2 && slow[0] > ramp[0], `${fast[0]} > ${slow[0]} > ${ramp[0]}`)
  ok(fast[0] <= 1 && ramp[0] > 0)
  for (const dt of [1 / 30, 1 / 120]) {
    const other = splashes(offQuay(250), 4, undefined, dt)
    equal(other.length, 1)
    ok(Math.abs(other[0] - fast[0]) < 0.1, `the frame rate changes the strength from ${fast[0]} to ${other[0]}`)
  }
})

test('bobbing, a spawn in water, a ford, a tunnel and a relocation do not splash', () => {
  const bob = (t) => [0, 5 + 4 * Math.sin(t * 5), 0]
  deepEqual(splashes(bob, 6), [], 'a spawn at the waterline')
  equal(splashes((t) => t < 2 ? offQuay(100)(t) : [200, bob(t)[1], 0], 8).length, 1, 'bobbing after an entry adds nothing')
  deepEqual(splashes(() => [0, -10, 0], 2), [], 'a spawn under water')
  const dip = (t) => [200 * t, 30 - 15 * t, 0]
  deepEqual(splashes(dip, 3, (y) => y < 5 ? 'shallow' : 'above'), [], 'a ford or puddle')
  deepEqual(splashes(dip, 3, (y) => y < 5 ? 'covered' : 'above'), [], 'a road tunnel below sea level')
  deepEqual(splashes(dip, 3, (y, x) => y >= 5 ? 'above' : x > 450 ? 'bay' : 'covered'), [], 'the tunnel floor gives way to a column beside it')
  deepEqual(splashes((t) => t < 1 ? [0, 30, 0] : [9000, -10, 0], 2), [], 'a car put down in the water')
})

test('the game tells one splash as the car goes in, and the fade waits for it', { timeout: 4000 }, async () => {
  const elements = recoveryDocument()
  const vehicle = { id: 4, alive: true, controls: 'drive', size: [20, 15, 45], motor: { front: 0, feet: [] } }
  const told = []
  let t = 0, racing = false
  const controller = createRecovery({
    core: { ground_at: () => -60, feet_at: () => -59, world_kind: () => 0 }, inner: () => ({}),
    controls: { push: () => () => {}, always: () => () => {} }, me: { on: false, feet: null },
    alive: { riding: vehicle, where: () => ({ at: offQuay(150)(t), rot: [0, 0, 0, 1], front: [0, 0, -1] }) },
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, home: { x: 0, z: 0 }, hud: { notice() {} },
    map: () => null, ensureMap: async () => false, available: () => true, racing: () => racing, promptAllowed: () => false,
    outcomePending: () => false, occupied: () => false, prepare: async () => null, jumpEye() {}, onRelocate() {},
    onWaterEntry: (at, strength) => told.push([t, at[1], strength]),
  }, { holds: () => true, need: async () => true })
  try {
    const covered = () => elements.get('recovery-fade').classList.has('covered')
    let coveredAt = 0
    for (; t < 3 && !coveredAt; t += 1 / 60) { controller.frame(1 / 60); if (covered()) coveredAt = t }
    equal(told.length, 1)
    ok(told[0][1] < 5 && told[0][2] > 0.4)
    ok(coveredAt - told[0][0] >= 0.55 && coveredAt - told[0][0] < 0.8, `the fade began ${coveredAt - told[0][0]} s after the splash`)
    // A race has no shore recovery, and its cars splash all the same.
    controller.reset()
    racing = true
    for (t = 0; t < 3; t += 1 / 60) controller.frame(1 / 60)
    equal(told.length, 2)
    equal(covered(), false)
  } finally {
    controller.reset()
    delete globalThis.document
  }
})

test('a splash makes spray, a ring where there is one, and a recorded sound, all by its strength', () => {
  const run = (strength, ring = true) => {
    const got = { drops: 0, mist: 0, ring: 0, sound: 0 }
    splash({
      debris: { burst: (_at, _radius, count) => { got.drops += count } },
      smoke: { steam: (_at, amount) => { got.mist += amount } },
      wakes: ring ? { addBlastRing: (_x, _y, _z, radius) => { got.ring = radius } } : null,
      environment: { carSplash: (_at, force) => { got.sound = force } },
    }, [10, 3, 20], strength)
    return got
  }
  const hard = run(1), soft = run(0.2), phone = run(1, false)
  for (const part of ['drops', 'mist', 'ring', 'sound']) ok(hard[part] > soft[part] && soft[part] > 0, part)
  ok(phone.drops > 0 && phone.sound > 0 && phone.ring === 0)
  ok(hard.drops <= 200 && hard.mist <= 32, 'the spray stays cheap')

  // The recording of a splash, or the shorter one that is always warm. Never the synth.
  for (const missing of [false, true]) {
    const played = []
    const env = environmentSound({ play: (patch, how) => { played.push([patch, how]); return !(missing && patch === ENVIRONMENT_SFX.splash) } }, { riding: () => true })
    env.carSplash([10, 0, 20], 0.8)
    equal(played.length, missing ? 2 : 1)
    equal(played[0][0], ENVIRONMENT_SFX.splash)
    ok(played.every(([, how]) => how.sampleOnly && how.force > 0.5))
  }
  const ai = readFileSync(new URL('../../../engine/page/sound/ai.ts', import.meta.url), 'utf8')
  ok(/CORE_WARMUP[^\]]*'world_splash'/.test(ai), 'the splash is loaded before the first one is due')
})

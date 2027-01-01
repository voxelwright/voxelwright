// Free-roam Police & Wanted System deterministic test suite:
//   - Non-omniscient witnessing (0 witnesses = 0 stars, civilian delay, immediate police witness)
//   - 5-star escalation, chases, cruiser routing & wrecking
//   - Disembarked foot officers & SWAT shootouts, LOS gating, vehicle armor, player counter-play, death & health regen
//   - Busted arrest timer & escape by speed
//   - All wanted-clearing paths: evade + cooldown, indoor hiding, unseen vehicle swap, garage respray, Fixer bribe, surrender
//   - Pure HUD derivation & minimap layer drawing + policeFeature suspension/reset lifecycle
import assert from 'node:assert/strict'

const {
  PoliceSystem,
  POLICE_SEED_BASE,
  isPoliceSeed,
  CRUISERS_FOR_STARS,
  EVADE_SECONDS,
  COOLDOWN_SECONDS,
  WITNESS_CALL_DELAY_S,
  BUST_SECONDS,
  OUTCOME_HOLD_SECONDS,
  FIXER_DIAL_SECONDS,
  FIXER_COOLDOWN_SECONDS,
  SIGHT_RANGE_CELLS,
  SWAP_VEHICLE_SIGHT_MULT,
} = await import('../src/police.ts')

const { PlayerHealth, PLAYER_MAX_HEALTH, HEALTH_REGEN_DELAY_S } = await import('../../../kits/combat/player-health.ts')
const testBody = () => new PlayerHealth(() => {}, () => false)

const { derivePoliceHud, drawPoliceMapLayer } = await import('../src/police-ui.ts')
const { RACE_MAP_COLORS } = await import('../../../engine/page/racing/race-minimap.ts')
const { policeFeature } = await import('../places/sf/features/police.ts')
const { emptyFrame } = await import('../../../engine/page/feature-registry.ts')

let passed = 0
const ok = (name, fn) => {
  fn()
  passed++
  console.log(`ok ${passed} ${name}`)
}

function makeHarness({ los = true, spawnAtOffset = [220, 0] } = {}) {
  let nextId = 100
  let losOpen = los
  const cruisers = new Map()
  const sirenLog = []
  const guided = []

  const adapter = {
    groundAt: () => 100,
    hasLos: () => losOpen,
    spawnCruiser(nearX, nearZ, headingRad) {
      const id = nextId++
      const c = { id, x: spawnAtOffset ? spawnAtOffset[0] : nearX, y: 100, z: spawnAtOffset ? spawnAtOffset[1] : nearZ, heading: headingRad, speed: 120, siren: true }
      cruisers.set(id, c)
      return { id, x: c.x, y: c.y, z: c.z, heading: c.heading }
    },
    whereCruiser(id, out) {
      const c = cruisers.get(id)
      if (!c) return false
      out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.speed
      return true
    },
    guideCruiser(id, toX, toZ, speedCells) {
      const c = cruisers.get(id)
      if (c) c.speed = speedCells ?? 90
      guided.push({ id, toX, toZ, speedCells })
    },
    setCruiserSiren(id, on) {
      const c = cruisers.get(id)
      if (c) c.siren = on
      sirenLog.push({ id, on })
    },
    removeCruiser(id) {
      cruisers.delete(id)
    },
  }

  const deaths = []
  const body = new PlayerHealth((death) => { deaths.push(death); sys.onPlayerDeath() }, () => sys.phase === 'busted')
  const sys = new PoliceSystem(adapter, body, 1337)
  const player = { x: 0, y: 100, z: 0, yaw: 0, speed: 0, driving: false, vehicleKey: null, indoors: false }
  const stepSec = (seconds, dt = 0.1) => {
    const steps = Math.round(seconds / dt)
    for (let i = 0; i < steps; i++) { sys.step(dt, player); body.step(dt) }
  }

  return {
    sys, body, deaths,
    player,
    cruisers,
    sirenLog,
    guided,
    setLos(v) { losOpen = v },
    stepSec,
  }
}

ok('a scaffold delays only units following in its lane and pursuit resumes after debris clears', () => {
  const h = makeHarness({ spawnAtOffset: [-200, 0] })
  h.player.driving = true
  h.player.speed = 150
  h.sys.setWantedLevel(2, [0, 100, 0])
  h.stepSec(4)
  const [behind, beside, ahead] = h.sys.cruisers
  assert.ok(behind && beside)
  h.cruisers.get(beside.id).z = 120
  if (ahead) h.cruisers.get(ahead.id).x = 160
  h.stepSec(0.5)
  assert.equal(h.sys.breakPursuit(0, 200, 0, 1, 0), 0, 'a different level stays clear')
  const count = h.sys.breakPursuit(0, 100, 0, 1, 0)
  assert.equal(count, h.sys.cruisers.length - (ahead ? 2 : 1))
  h.stepSec(3.99, 0.01)
  assert.equal(h.cruisers.get(behind.id).speed, 0)
  assert.equal(behind.seesPlayer, false)
  assert.ok(beside.seesPlayer && h.cruisers.get(beside.id).speed > 0)
  if (ahead) assert.ok(ahead.seesPlayer)
  assert.equal(h.sys.stars, 2)
  h.stepSec(0.02, 0.01)
  assert.ok(behind.seesPlayer && h.cruisers.get(behind.id).speed > 0)
})

ok('zero omniscience: unseen crime with 0 witnesses triggers no wanted level', () => {
  const h = makeHarness()
  const reported = h.sys.reportCrime({ kind: 'assault_civilian', at: [0, 100, 0], policeWitness: false, civilianWitnesses: 0 })
  assert.equal(reported, false)
  h.stepSec(5)
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')
})

ok('civilian witness triggers delayed call-in before escalating wanted stars', () => {
  const h = makeHarness()
  const reported = h.sys.reportCrime({ kind: 'assault_civilian', at: [0, 100, 0], policeWitness: false, civilianWitnesses: 1 })
  assert.equal(reported, true)
  const ev0 = h.sys.drainEvents()
  assert.ok(ev0.some((e) => e.type === 'witness_calling'))
  // Before witness delay finishes: still 0 stars.
  h.stepSec(WITNESS_CALL_DELAY_S * 0.5)
  assert.equal(h.sys.stars, 0)
  // After witness delay finishes: escalates to 1 star.
  h.stepSec(WITNESS_CALL_DELAY_S)
  assert.equal(h.sys.stars, 1)
  assert.equal(h.sys.phase, 'wanted')
})

ok('star escalation scales cruisers & triggers lethal force on police assault and SWAT at 4-5 stars', () => {
  const h = makeHarness({ spawnAtOffset: [500, 0] })
  h.sys.reportCrime({ kind: 'assault_police', at: [0, 100, 0], policeWitness: true })
  assert.ok(h.sys.stars >= 2)
  assert.equal(h.sys.lethalForce, true)
  h.stepSec(6)
  assert.equal(h.sys.cruisers.length, CRUISERS_FOR_STARS[h.sys.stars])

  // Escalate to 5 stars.
  h.sys.setWantedLevel(5, [0, 100, 0])
  h.stepSec(8)
  assert.equal(h.sys.stars, 5)
  assert.equal(h.sys.cruisers.length, CRUISERS_FOR_STARS[5])
  assert.ok(h.guided.some((g) => g.speedCells !== null && g.speedCells >= 300))
})

ok('disembarked officers engage in LOS shootouts, never shoot through walls, and drop when shot by player', () => {
  // Spawn cruisers close enough to disembark officers on foot.
  const h = makeHarness({ los: true, spawnAtOffset: [220, 0] })
  h.sys.setWantedLevel(2, [0, 100, 0])
  h.stepSec(1.5)
  assert.ok(h.sys.officers.length >= 1, 'officers should disembark from stopped cruiser')
  const firstOfficer = h.sys.officers[0]
  assert.ok(isPoliceSeed(firstOfficer.seed))
  assert.ok(firstOfficer.seed >= POLICE_SEED_BASE)
  assert.ok(h.sys.folk().length >= 1)

  // With LOS blocked, officers fire ZERO shots.
  h.sys.drainEvents()
  h.setLos(false)
  h.stepSec(3.0)
  const blockedShots = h.sys.drainEvents().filter((e) => e.type === 'officer_shot')
  assert.equal(blockedShots.length, 0, 'officers must not shoot through walls without LOS')

  // Restore LOS: officers fire shots and damage the player.
  h.setLos(true)
  h.sys.setWantedLevel(4, [0, 100, 0])
  let shots = 0
  for (let i = 0; i < 50 && (shots < 2 || h.body.health === PLAYER_MAX_HEALTH); i++) {
    h.stepSec(0.1)
    shots += h.sys.drainEvents().filter((event) => event.type === 'officer_shot').length
  }
  assert.ok(shots >= 2, `expected officer gunfire with LOS, got ${shots}`)
  assert.ok(h.body.health > 0 && h.body.health < PLAYER_MAX_HEALTH, 'the player is wounded and can return fire')

  // Player shoots and KOs an officer -> officer goes down and stops firing.
  const hitOk = h.sys.onOfficerHit(firstOfficer.seed, 100, true)
  assert.equal(hitOk, true)
  assert.equal(firstOfficer.state, 'down')
  assert.equal(h.sys.officersDown, 1)
})

ok('vehicle armor reduces gunfire damage and a lethal officer shot clears the pursuit', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [200, 0] })
  h.player.driving = true
  h.player.speed = 10
  h.player.vehicleKey = 'car-1:red'
  h.sys.setWantedLevel(4, [0, 100, 0])
  h.stepSec(4)
  const vehShots = h.sys.drainEvents().filter((e) => e.type === 'officer_shot' && e.shot.hitPlayer)
  if (vehShots.length > 0) {
    assert.ok(vehShots.every((e) => e.shot.inVehicle && e.shot.damage <= 5), 'vehicle armor should cap small-arms hit damage')
  }

  // Put the player on foot and let SWAT fire drop health to zero.
  h.player.driving = false
  h.player.speed = 0
  let clearedOnDeath = false
  for (let i = 0; i < 400 && h.body.health > 0; i++) {
    h.sys.step(0.1, h.player)
    const events = h.sys.drainEvents()
    if (events.some((e) => e.type === 'cleared' && e.reason === 'wasted')) clearedOnDeath = true
  }
  assert.ok(clearedOnDeath)
  assert.deepEqual(h.deaths, [{ cause: 'police', from: { x: 0, z: 0 } }])
  assert.equal(h.body.health, 0, 'police clearing cannot restore the body before it reaches the hospital')
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')
})

ok('health regenerates passively after combat cooldown', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [200, 0] })
  h.sys.setWantedLevel(3, [0, 100, 0])
  for (let i = 0; i < 80 && h.body.health === PLAYER_MAX_HEALTH; i++) h.sys.step(0.1, h.player)
  assert.ok(h.body.health < PLAYER_MAX_HEALTH)
  const hurt = h.body.health
  // Clear wanted so no more shots arrive, wait past regen delay.
  h.sys.onGarageRespray()
  h.stepSec(HEALTH_REGEN_DELAY_S + 4)
  assert.ok(h.body.health > hurt, 'health should regenerate after out-of-combat delay')
})

ok('Busted arrest triggers when slow near a seeing cop for BUST_SECONDS, and releases clean', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [80, 0] })
  h.sys.setWantedLevel(1, [0, 100, 0])
  h.player.speed = 0
  h.stepSec(BUST_SECONDS + 0.5)
  assert.equal(h.sys.phase, 'busted')
  const from = { x: h.player.x, z: h.player.z }
  h.player.z += 1000
  h.stepSec(OUTCOME_HOLD_SECONDS + 0.3)
  const evs = h.sys.drainEvents()
  assert.deepEqual(evs.find((e) => e.type === 'busted_release')?.from, from)
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')
})

ok('Way 1 to clear: break LOS -> evading -> searching -> escaped; regaining LOS restarts chase', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [500, 0] })
  h.sys.setWantedLevel(1, [0, 100, 0])
  h.stepSec(0.5)
  assert.equal(h.sys.phase, 'wanted')

  // Break LOS -> evading -> searching.
  h.setLos(false)
  h.stepSec(0.2)
  assert.equal(h.sys.phase, 'evading')
  h.stepSec(EVADE_SECONDS[1] + 0.5)
  assert.equal(h.sys.phase, 'searching')

  // Regain LOS mid-search -> snaps back to wanted with stars intact.
  h.setLos(true)
  h.stepSec(0.2)
  assert.equal(h.sys.phase, 'wanted')
  assert.equal(h.sys.stars, 1)

  // Break LOS and wait out full evade + search cooldown -> cleared!
  h.setLos(false)
  h.stepSec(EVADE_SECONDS[1] + COOLDOWN_SECONDS[1] + 1)
  const evs = h.sys.drainEvents()
  assert.ok(evs.some((e) => e.type === 'cleared' && e.reason === 'escaped'))
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')
  assert.ok(h.sirenLog.some((s) => s.on === false), 'cruiser sirens should turn off when escaped')
})

ok('Way 2 to clear: Garage Respray (Pay-n-Spray) instantly clears wanted level', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [500, 0] })
  h.sys.setWantedLevel(4, [0, 100, 0])
  h.stepSec(1)
  assert.equal(h.sys.stars, 4)
  const cleared = h.sys.onGarageRespray()
  assert.equal(cleared, true)
  const evs = h.sys.drainEvents()
  assert.ok(evs.some((e) => e.type === 'cleared' && e.reason === 'respray'))
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')
})

ok('Way 3 to clear: switching vehicles unseen shrinks recognition range and accelerates cooldown', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [700, 0] })
  h.player.driving = true
  h.player.vehicleKey = 'car-A:red'
  h.sys.setWantedLevel(2, [0, 100, 0])
  h.stepSec(0.4)
  assert.equal(h.sys.phase, 'wanted')

  // Break LOS and swap to a fresh car.
  h.setLos(false)
  h.stepSec(0.3)
  h.player.vehicleKey = 'car-B:blue'
  h.stepSec(0.2)
  assert.equal(h.sys.vehicleSwappedUnseen, true)
  const evs = h.sys.drainEvents()
  assert.ok(evs.some((e) => e.type === 'vehicle_swapped_unseen'))

  // Cruiser at distance between reduced sight (60%) and full sight should NOT recognize the swapped car!
  const midDist = SIGHT_RANGE_CELLS[2] * (SWAP_VEHICLE_SIGHT_MULT + 0.15)
  for (const c of h.cruisers.values()) { c.x = midDist; c.z = 0 }
  h.setLos(true)
  h.stepSec(0.2)
  assert.notEqual(h.sys.phase, 'wanted', 'swapped car beyond shrunk sight radius should remain unrecognized')

  // Full escape should take far less than raw COOLDOWN_SECONDS[2].
  h.stepSec(EVADE_SECONDS[2] + COOLDOWN_SECONDS[2] * 0.5)
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')
})

// #2061: a pursuit takes its memory of the car with it when it ends. STEP is a binary fraction, so a second pursuit
// counts exactly the same steps as a first one.
const STEP = 1 / 16
const swaps = (events) => events.filter((e) => e.type === 'vehicle_swapped_unseen').length

/** Somebody on the pavement reports the theft. `seenFor`: how long the police then see the player before losing them. */
function stealCar(h, vehicleKey, seenFor = 0) {
  Object.assign(h.player, { x: 0, z: 0, driving: true, speed: 150, indoors: false, vehicleKey })
  h.setLos(seenFor > 0)
  h.sys.losPhaseCursor = 0 // the same sight: the 5 Hz spread of sight checks over the units starts in the same place
  h.sys.drainEvents()
  h.sys.reportCrime({ kind: 'carjack', at: [0, 100, 0], policeWitness: false, civilianWitnesses: 1 })
  const log = []
  let steps = 0
  let wantedAt = -1
  for (; steps < 120 / STEP; steps++) {
    h.stepSec(STEP, STEP)
    if (wantedAt < 0 && h.sys.stars > 0) wantedAt = steps
    if (wantedAt >= 0 && (steps - wantedAt) * STEP >= seenFor) h.setLos(false)
    for (const e of h.sys.drainEvents()) log.push({ step: steps, ...e })
    if (wantedAt >= 0 && h.sys.phase === 'clear') break
  }
  assert.equal(h.sys.phase, 'clear', 'the pursuit has to end')
  return { log, seconds: (steps - wantedAt) * STEP }
}

/** One pursuit in which the police see the player in car A, ended by `end`, then a quiet spell. */
function afterPursuit(end) {
  const h = makeHarness({ los: true, spawnAtOffset: [700, 0] })
  if (end) {
    Object.assign(h.player, { driving: true, speed: 150, vehicleKey: 'car-A:red' })
    h.sys.setWantedLevel(1, [0, 100, 0])
    h.stepSec(1, STEP)
    assert.equal(h.sys.phase, 'wanted')
    assert.equal(h.sys.seen, true, 'the police saw car A')
    end(h)
    assert.equal(h.sys.phase, 'clear')
  }
  Object.assign(h.player, { driving: false, speed: 0, vehicleKey: null })
  h.stepSec(60, STEP)
  return h
}

const PURSUIT_ENDS = {
  busted(h) {
    h.sys.surrender(h.player)
    assert.equal(h.sys.phase, 'busted')
    h.stepSec(OUTCOME_HOLD_SECONDS + 0.5, STEP)
  },
  wasted(h) { h.sys.onPlayerDeath() },
  escaped(h) { h.setLos(false); h.stepSec(EVADE_SECONDS[1] + COOLDOWN_SECONDS[1] + 1, STEP) },
  fixer(h) { assert.equal(h.sys.callFixer().ok, true); h.stepSec(FIXER_DIAL_SECONDS + 0.5, STEP) },
  respray(h) { assert.equal(h.sys.onGarageRespray(), true) },
}

for (const [reason, end] of Object.entries(PURSUIT_ENDS)) {
  ok(`a theft after a pursuit that ended "${reason}" runs exactly like the first theft of the session (#2061)`, () => {
    for (const seenFor of [0, 2]) {
      const first = stealCar(afterPursuit(null), 'car-B:blue', seenFor)
      const h = afterPursuit(end)
      assert.ok(h.sys.drainEvents().some((e) => e.type === 'cleared' && e.reason === reason))
      const again = stealCar(h, 'car-B:blue', seenFor)
      const label = `${seenFor ? 'seen in the new car' : 'never seen in the new car'}: first ${first.seconds} s, again ${again.seconds} s`
      assert.equal(swaps(first.log), 0, label)
      assert.equal(swaps(again.log), 0, `no credit for a swap in this pursuit, ${label}`)
      assert.equal(again.seconds, first.seconds, label)
      assert.deepEqual(again.log, first.log, label)
    }
  })
}

ok('a pursuit that has only a witness report has no car to swap from until the police see one', () => {
  const h = makeHarness({ los: false, spawnAtOffset: [700, 0] })
  Object.assign(h.player, { driving: true, speed: 150, vehicleKey: 'car-A:red' })
  h.sys.reportCrime({ kind: 'carjack', at: [0, 100, 0], policeWitness: false, civilianWitnesses: 1 })
  h.stepSec(WITNESS_CALL_DELAY_S + 1, STEP)
  assert.equal(h.sys.phase, 'evading')
  h.player.vehicleKey = 'car-B:blue'
  h.stepSec(1, STEP)
  assert.equal(h.sys.vehicleSwappedUnseen, false, 'they never saw car A, so leaving it earns nothing')
  // Once they have seen car B, leaving that one unseen counts.
  h.setLos(true)
  h.stepSec(1, STEP)
  assert.equal(h.sys.phase, 'wanted')
  h.setLos(false)
  h.stepSec(0.5, STEP)
  h.player.vehicleKey = 'car-C:green'
  h.stepSec(0.5, STEP)
  assert.equal(h.sys.vehicleSwappedUnseen, true)
  assert.equal(swaps(h.sys.drainEvents()), 1)
})

ok('within one pursuit an unseen swap counts once, a seen swap never, and being seen again takes the credit back', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [500, 0] })
  Object.assign(h.player, { driving: true, speed: 150, vehicleKey: 'car-A:red' })
  h.sys.setWantedLevel(2, [0, 100, 0])
  h.stepSec(1, STEP)
  // In full view: the police simply follow the new car, also after they lose sight of it.
  h.player.vehicleKey = 'car-B:blue'
  h.stepSec(1, STEP)
  h.setLos(false)
  h.stepSec(1, STEP)
  assert.equal(h.sys.phase, 'evading')
  assert.equal(h.sys.vehicleSwappedUnseen, false)
  assert.equal(swaps(h.sys.drainEvents()), 0, 'a swap in view is no swap')
  // Out of view: on foot is not a swap yet, the next car is, once.
  Object.assign(h.player, { driving: false, speed: 30, vehicleKey: null })
  h.stepSec(0.5, STEP)
  assert.equal(h.sys.vehicleSwappedUnseen, false)
  Object.assign(h.player, { driving: true, speed: 150, vehicleKey: 'car-C:green' })
  h.stepSec(2, STEP)
  assert.equal(h.sys.vehicleSwappedUnseen, true)
  h.player.vehicleKey = 'car-D:white'
  h.stepSec(1, STEP)
  assert.equal(swaps(h.sys.drainEvents()), 1, 'one credit, however many cars')
  // Seen again in car D: the chase is on and the credit is gone; losing them in the same car earns nothing.
  h.setLos(true)
  h.stepSec(1, STEP)
  assert.equal(h.sys.phase, 'wanted')
  assert.equal(h.sys.vehicleSwappedUnseen, false)
  h.setLos(false)
  h.stepSec(1, STEP)
  assert.equal(h.sys.phase, 'evading')
  assert.equal(h.sys.vehicleSwappedUnseen, false)
  assert.equal(swaps(h.sys.drainEvents()), 0)
})

ok('Way 4 to clear: Fixer phone call clears 1-4 stars, enforces cooldown, refuses at 5 stars', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [500, 0] })
  h.sys.setWantedLevel(5, [0, 100, 0])
  const at5 = h.sys.callFixer()
  assert.equal(at5.ok, false)

  h.sys.setWantedLevel(3, [0, 100, 0])
  const call1 = h.sys.callFixer()
  assert.equal(call1.ok, true)
  assert.equal(h.sys.snapshot().fixerDialing, true)
  h.stepSec(FIXER_DIAL_SECONDS + 0.2)
  assert.equal(h.sys.stars, 0)
  assert.equal(h.sys.phase, 'clear')

  // Immediate second call is blocked by cooldown.
  h.sys.setWantedLevel(2, [0, 100, 0])
  const call2 = h.sys.callFixer()
  assert.equal(call2.ok, false)

  // After cooldown expires, Fixer is ready again.
  h.stepSec(FIXER_COOLDOWN_SECONDS + 1)
  assert.equal(h.sys.snapshot().fixerReady, true)
})

ok('HUD view derivation shows health always while active and maps wanted and arrest states cleanly', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [400, 0] })
  const clearHud = derivePoliceHud(h.sys.snapshot())
  assert.equal(clearHud.visible, true)
  assert.equal(clearHud.showStars, false)
  assert.equal(clearHud.showHealth, true)
  assert.equal(clearHud.healthPct, 100)

  h.sys.setWantedLevel(3, [0, 100, 0])
  h.stepSec(0.3)
  const hotHud = derivePoliceHud(h.sys.snapshot())
  assert.equal(hotHud.visible, true)
  assert.equal(hotHud.showStars, true)
  assert.equal(hotHud.showHealth, true)
  assert.equal(hotHud.stars, 3)
  assert.equal(hotHud.statusLabel, 'WANTED')

  h.sys.surrender(h.player)
  const bustedHud = derivePoliceHud(h.sys.snapshot())
  assert.equal(bustedHud.showStars, false)
  assert.equal(bustedHud.showHealth, false)
  assert.equal(bustedHud.banner, 'busted')
  assert.equal(bustedHud.bannerTitle, 'BUSTED')
})

ok('minimap layer draws blue dots for all police units, with FOV cones only when wanted', () => {
  const h = makeHarness({ los: true, spawnAtOffset: [200, 0] })
  h.sys.setWantedLevel(2, [0, 100, 0])
  h.stepSec(1.5)
  h.setLos(false)
  h.stepSec(EVADE_SECONDS[2] + 0.5)
  assert.equal(h.sys.phase, 'searching')

  const noop = () => {}
  const fills = []
  const arcs = []
  const ctx = {
    save: noop, restore: noop, clip: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop,
    arc: (x, y, r, s, e) => arcs.push({ x, y, r, s, e }),
    fill: function () { fills.push({ style: this.fillStyle, alpha: this.globalAlpha }) },
    stroke: noop,
    translate: noop, rotate: noop, setLineDash: noop,
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'round', lineJoin: 'round', globalAlpha: 1,
  }
  const map = { project: (x, z) => [80 + x, 50 + z], pxPerMetre: 1.5, bounds: null }
  const drawn = drawPoliceMapLayer(ctx, map, h.sys.mapSnapshot())
  assert.ok(drawn.cruisers >= 1)
  assert.ok(drawn.officers >= 1)
  assert.ok(drawn.cones >= 2)
  assert.equal(drawn.searchRing, true)
  // Every opaque unit dot fill (excluding the translucent rgba search ring) must be solid copBlue.
  const solidDotFills = fills.filter((f) => f.alpha === 1 && !String(f.style).startsWith('rgba('))
  assert.equal(solidDotFills.length, drawn.cruisers + drawn.officers)
  assert.ok(solidDotFills.every((f) => f.style === RACE_MAP_COLORS.copBlue), 'all police unit dots must be blue')
  // Full circles drawn for dots (2*PI) as well as partial arcs for cones.
  const fullCircles = arcs.filter((a) => Math.abs(a.e - a.s - Math.PI * 2) < 1e-6)
  assert.ok(fullCircles.length >= (drawn.cruisers + drawn.officers) * 2, 'cruisers and officers should draw circular blue dots')
})

ok('ambient street police cruisers act as police (witness, pursue, sirens, minimap blue dots without cones when clear)', () => {
  const streetPool = new Map([
    [501, { id: 501, x: 180, y: 100, z: 0, heading: 0, speed: 60, siren: false }],
    [502, { id: 502, x: -240, y: 100, z: 40, heading: Math.PI, speed: 55, siren: false }],
  ])
  const sirenCalls = []
  const guided = []
  const adapter = {
    groundAt: () => 100,
    hasLos: () => true,
    spawnCruiser: () => null,
    streetCruisers: () => [...streetPool.values()].map((c) => ({ id: c.id, x: c.x, y: c.y, z: c.z, heading: c.heading, speed: c.speed })),
    whereCruiser(id, out) {
      const c = streetPool.get(id)
      if (!c) return false
      out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.speed
      return true
    },
    guideCruiser(id, toX, toZ, speedCells) {
      const c = streetPool.get(id)
      if (c) c.speed = speedCells ?? 60
      guided.push({ id, toX, toZ, speedCells })
    },
    setCruiserSiren(id, on) {
      const c = streetPool.get(id)
      if (c) c.siren = on
      sirenCalls.push({ id, on })
    },
    removeCruiser(id) {
      streetPool.delete(id)
    },
  }
  const sys = new PoliceSystem(adapter, testBody(), 4242)
  const player = { x: 0, y: 100, z: 0, yaw: 0, speed: 0, driving: false, vehicleKey: null, indoors: false }

  // 1. While clear: ambient street cruisers are tracked as patrolling and drawn as blue dots with ZERO FOV cones.
  sys.step(0.1, player)
  assert.equal(sys.phase, 'clear')
  assert.equal(sys.cruisers.length, 2)
  assert.ok(sys.cruisers.every((c) => c.state === 'patrolling'))
  assert.equal(sys.snapshot().cruisers, 0, 'patrolling cruisers are not counted as active pursuit dispatch')

  const noop = () => {}
  const clearFills = []
  const makeCtx = (fillsOut) => ({
    save: noop, restore: noop, clip: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arc: noop,
    fill: function () { fillsOut.push({ style: this.fillStyle, alpha: this.globalAlpha }) },
    stroke: noop, translate: noop, rotate: noop, setLineDash: noop,
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'round', lineJoin: 'round', globalAlpha: 1,
  })
  const map = { project: (x, z) => [80 + x, 50 + z], pxPerMetre: 1.5, bounds: null }
  const clearDrawn = drawPoliceMapLayer(makeCtx(clearFills), map, sys.mapSnapshot())
  assert.equal(clearDrawn.cruisers, 2, 'all patrolling police cruisers must appear on minimap')
  assert.equal(clearDrawn.cones, 0, 'FOV cones must NOT be drawn when not wanted')
  assert.ok(clearFills.filter((f) => f.alpha === 1).every((f) => f.style === RACE_MAP_COLORS.copBlue))

  // 2. Crime with 0 civilians nearby is IMMEDIATELY witnessed by the patrolling street interceptor!
  const reported = sys.reportCrime({ kind: 'assault_civilian', at: [0, 100, 0], policeWitness: false, civilianWitnesses: 0 })
  assert.equal(reported, true, 'nearby patrolling street cruiser must witness the crime immediately')
  assert.equal(sys.stars, 1)
  assert.equal(sys.phase, 'wanted')

  // 3. On step while wanted: ALL ambient street cruisers activate sirens, pursue/deploy, and show FOV cones on minimap.
  sys.step(0.1, player)
  assert.ok(streetPool.get(501).siren === true && streetPool.get(502).siren === true, 'all street interceptors must activate sirens when wanted')
  assert.ok(sys.cruisers.every((c) => c.state === 'pursuing' || c.state === 'stopped'), 'all street interceptors must engage pursuit')
  assert.ok(guided.some((g) => g.id === 501) && guided.some((g) => g.id === 502), 'all street interceptors must be routed/guided')

  const wantedFills = []
  const wantedDrawn = drawPoliceMapLayer(makeCtx(wantedFills), map, sys.mapSnapshot())
  assert.equal(wantedDrawn.cruisers, 2)
  assert.ok(wantedDrawn.cones >= 2, 'FOV cones must appear when wanted')

  // 4. Clearing wanted returns both cruisers to calm patrol (sirens off, blue dots remain, 0 FOV cones).
  sys.onGarageRespray()
  sys.step(0.1, player)
  assert.equal(sys.phase, 'clear')
  assert.equal(streetPool.get(501).siren, false)
  assert.equal(streetPool.get(502).siren, false)
  const afterClearDrawn = drawPoliceMapLayer(makeCtx([]), map, sys.mapSnapshot())
  assert.equal(afterClearDrawn.cruisers, 2, 'stood-down cruisers still on the street remain visible as blue dots')
  assert.equal(afterClearDrawn.cones, 0, 'FOV cones disappear immediately when wanted clears')

  // 5. Heavy crash/weapon hit on an untracked street cruiser still registers as cruiser_wrecked (2★+).
  sys.onCruiserHit(999, 'crash', [0, 100, 0])
  assert.ok(sys.stars >= 2)
  assert.equal(sys.cruisersWrecked, 1)
})

ok('policeFeature lifecycle suspends cleanly during races/shared worlds and resets cleanly', () => {
  let suspended = false
  let sirenLast = null
  const cars = new Map([
    [90, { id: 90, kind: 'traffic', x: 150, y: 0, z: 0, heading: 0, v: 40, emergency: 'police' }],
  ])
  let cid = 1
  const street = {
    spawnEmergency: ({ at }) => {
      const id = cid++
      cars.set(id, { id, kind: 'traffic', x: at[0], y: 0, z: at[1], heading: 0, v: 0, emergency: 'police' })
      return { id, kind: 'police', x: at[0], y: 0, z: at[1], heading: 0, road: 'r1', sirenActive: true }
    },
    where: (id, out) => {
      const c = cars.get(id)
      if (!c) return false
      out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.v
      return true
    },
    pace: () => true,
    setSiren: () => true,
    remove: (id) => cars.delete(id),
    snapshot: () => [...cars.values()],
    macro: { ready: false, load: async () => 'ready', route: () => true, clear: () => {}, router: null, stats: () => ({}) },
  }
  const frame = emptyFrame()
  policeFeature.init({
    body: testBody(),
    street: () => street,
    groundAt: () => 0,
    hasLos: () => true,
    player: () => ({ x: 0, y: 0, z: 0, yaw: 0, speed: 0, driving: false, vehicleKey: null, indoors: false }),
    suspended: () => suspended,
    civiliansNear: () => 2,
    onSiren: (s) => { sirenLast = s },
  }, { frame, perf: { tier: 'desktop', mode: 'performance', profile: null } })

  // Even while clear, mapLayer renders patrolling street police units as blue dots without FOV cones.
  policeFeature.onTick(0.1, frame)
  const clearArcs = []
  const noop = () => {}
  const mapCtx = {
    save: noop, restore: noop, clip: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arc: (x, y, r, s, e) => clearArcs.push({ x, y, r, s, e }),
    fill: noop, stroke: noop, translate: noop, rotate: noop, setLineDash: noop,
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'round', lineJoin: 'round', globalAlpha: 1,
  }
  policeFeature.mapLayer(mapCtx, { project: (x, z) => [80 + x, 50 + z], pxPerMetre: 1.5, bounds: null })
  assert.ok(clearArcs.length >= 2, 'policeFeature.mapLayer must draw patrolling street police dots when clear')
  assert.ok(clearArcs.every((a) => Math.abs(a.e - a.s - Math.PI * 2) < 1e-6), 'no partial-arc FOV cones when clear')

  policeFeature.setWanted(2)
  assert.equal(policeFeature.stars, 2)
  policeFeature.onTick(0.1, frame)
  assert.ok(policeFeature.active)

  // Suspending (e.g. starting a Quick Race or shared world) clears active chase & silences siren.
  suspended = true
  policeFeature.onTick(0.1, frame)
  assert.equal(policeFeature.stars, 0)
  assert.equal(policeFeature.active, false)
  assert.equal(sirenLast, null)

  policeFeature.destroy()
})

ok('reinforcement cruisers spawn behind or flanking player camera heading, and policeFeature passes hidden:true', () => {
  const spawnCalls = []
  const cars = new Map()
  let nextId = 700
  const street = {
    spawnEmergency: (opts) => {
      spawnCalls.push(opts)
      const id = nextId++
      const c = { id, kind: 'traffic', x: opts.at[0], y: 0, z: opts.at[1], heading: 0, v: 60, emergency: 'police' }
      cars.set(id, c)
      return { id, kind: 'police', x: c.x, y: 0, z: c.z, heading: 0, road: 'r1', sirenActive: true }
    },
    where: (id, out) => {
      const c = cars.get(id)
      if (!c) return false
      out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.v
      return true
    },
    pace: () => true,
    setSiren: () => true,
    remove: (id) => cars.delete(id),
    snapshot: () => [...cars.values()],
    policeCars: () => [...cars.values()],
    macro: { ready: false, load: async () => 'ready', route: () => true, clear: () => {}, router: null, stats: () => ({}) },
  }
  const frame = emptyFrame()
  // Player looking east (+X, yaw = Math.PI / 2) at origin.
  const playerPose = { x: 0, y: 0, z: 0, yaw: Math.PI / 2, speed: 0, driving: false, vehicleKey: null, indoors: false }
  policeFeature.init({
    body: testBody(),
    street: () => street,
    groundAt: () => 0,
    hasLos: () => true,
    player: () => playerPose,
    suspended: () => false,
    civiliansNear: () => 3,
  }, { frame, perf: { tier: 'desktop', mode: 'performance', profile: null } })

  policeFeature.setWanted(5)
  for (let i = 0; i < 80; i++) policeFeature.onTick(0.1, frame)

  assert.ok(spawnCalls.length >= 4, `expected >= 4 cruiser spawn calls at 5 stars, got ${spawnCalls.length}`)
  for (const call of spawnCalls) {
    assert.equal(call.hidden, true, 'policeFeature must pass hidden: true to spawnEmergency')
    // Player looks toward +X: (sin(yaw), -cos(yaw)) = (1, 0). Rear/flank dot product must be <= 0.
    const fwdDot = call.at[0] * Math.sin(playerPose.yaw) + call.at[1] * (-Math.cos(playerPose.yaw))
    assert.ok(fwdDot <= 0, `police spawn at (${call.at[0].toFixed(0)}, ${call.at[1].toFixed(0)}) must not be ahead of player camera (fwdDot=${fwdDot.toFixed(1)})`)
  }
  policeFeature.destroy()
})

ok('police LOS raycasts are staggered at ~5 Hz across units instead of checking every unit every frame', () => {
  let losCalls = 0
  let nextId = 800
  const cruisers = new Map()
  const adapter = {
    groundAt: () => 100,
    hasLos: () => { losCalls++; return true },
    spawnCruiser(nearX, nearZ, headingRad) {
      const id = nextId++
      const c = { id, x: 180, y: 100, z: 0, heading: headingRad, speed: 0 }
      cruisers.set(id, c)
      return { id, x: c.x, y: c.y, z: c.z, heading: c.heading }
    },
    whereCruiser(id, out) {
      const c = cruisers.get(id)
      if (!c) return false
      out[0] = c.x; out[1] = c.y; out[2] = c.z; out[3] = c.heading; out[4] = c.speed
      return true
    },
    guideCruiser() {},
    setCruiserSiren() {},
    removeCruiser(id) { cruisers.delete(id) },
  }
  const sys = new PoliceSystem(adapter, testBody(), 999)
  const player = { x: 0, y: 100, z: 0, yaw: 0, speed: 20, driving: true, vehicleKey: 'armored:black', indoors: false }
  sys.setWantedLevel(5, [0, 100, 0])
  // Step with coarse 0.1 s ticks until all 6 cruisers + 8 officers are active (vehicle armor + speed prevents Wasted/Busted).
  for (let i = 0; i < 80; i++) sys.step(0.1, player)
  assert.ok(sys.cruisers.length >= 6 && sys.officers.length >= 6, `expected full 5-star force (cruisers=${sys.cruisers.length}, officers=${sys.officers.length})`)

  losCalls = 0
  let maxCallsPerFrame = 0
  const frames = 24 // 0.4 s at 60 Hz
  for (let i = 0; i < frames; i++) {
    const before = losCalls
    sys.step(1 / 60, player)
    const delta = losCalls - before
    if (delta > maxCallsPerFrame) maxCallsPerFrame = delta
  }
  const totalUnits = sys.cruisers.length + sys.officers.length
  assert.ok(maxCallsPerFrame <= 3, `expected at most 3 LOS checks per 60 Hz frame, got ${maxCallsPerFrame}`)
  assert.ok(losCalls < totalUnits * frames * 0.35, `expected staggered 5 Hz LOS calls (${losCalls}) << unthrottled (${totalUnits * frames})`)
})

console.log(`police: ${passed} checks passed`)

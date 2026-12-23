// A parked car's first window shot reads as glass, once (#2266): see the last block.
// One rifle round on a car is resolved once (#2266): through the real `createCombatTools` and the SF host's
// `createCombatVehicleHits`, a windscreen round on a live street car (a hit carrying both `car` and `bodyId`)
// and on a live non-street car is one glass hit and zero body dents; a round on body steel is one dent.
import assert from 'node:assert/strict'
import test from 'node:test'
import { VehicleDeformation } from '../../../engine/page/crash-field.ts'
import { traceFirearmImpact } from '../../../engine/page/ray-hit.ts'
import { SCULPTED_PANE_ID } from '../../../engine/page/sculpted-car-decode.ts'
import { VALOR_DUELIST_MANIFEST, sculptedCarFit } from '../../../engine/page/sculpted-car-manifest.ts'
import { createLivingDamage } from '../../../kits/vehicles/living/damage.ts'
import { createCombatTools } from '../../../kits/combat/combat-tools.ts'
import { createCombatVehicleHits } from '../places/sf/main/combat-vehicle-hits.ts'

const car = { id: 77, controls: 'drive', alive: true }
let glassHits = 0
let dents = 0
let onGlass = true
const streetHits = []
const alive = {
  things: [car],
  hitGlass: () => {
    if (!onGlass) return null
    glassHits++
    return { paneId: 1, glassType: 'laminated', shattered: false, crackWebCount: glassHits, hitWorld: [0, 12, 0], normalWorld: [1, 0, 0] }
  },
  hit: () => { dents++ },
}
// The street's own landing rule for a struck live car (street-shot.ts), so the round's owner is checked end to end.
const { streetShotLander, parkedGlassAt } = await import('../../../kits/open-world/street/street-shot.ts')
const streetLife = {
  snapshot: () => [],
  hitCar: (id, at, dir, weapon, normal, shot) => {
    streetHits.push({ id, shot })
    streetShotLander(alive, weapon, at, normal, dir, 38, 2400, shot)(car)
    return true
  },
}
const deps = {
  alive, moving: new Map(), mover: { postMessage() {} }, far: null,
  getStreetLife: () => streetLife, getPoliceFeat: () => null,
  isResetInProgress: () => false, blockIfShielded: () => false, wakeBodies() {},
  nowMs: () => 0, markShot() {}, triggerHitmarker() {},
}
const hits = createCombatVehicleHits(deps)
let target = null
const tools = await createCombatTools(null, 'rgba16float', {
  firearmRaycast: () => target,
  probeVehicleTire: hits.probeVehicleTire,
  probeVehicleGlass: hits.probeVehicleGlass,
  // As combat-spells.ts wires it.
  ballisticsFire: (_cal, from, dir, hit, shot) => { if (hit) hits.hitVehicleBody(hit, dir, 'rifle', from, shot); return 0 },
}, { spreadEnabled: false })
tools.select('ak47')
const fire = (hit) => {
  target = hit
  tools.fireRifle([-40, 12, 0], [1, 0, 0])
  tools.update(1.5, [-40, 12, 0], [1, 0, 0])
}
const screen = { pos: [0, 12, 0], normal: [-1, 0, 0], dist: 40, material: 11, mirror: true }

fire({ ...screen, bodyId: car.id, car: { id: 5, kind: 'traffic', living: true } })
assert.equal(glassHits, 1, `live street car: one glass hit for one windscreen round (got ${glassHits})`)
assert.equal(dents, 0, `live street car: no body dent for that round (got ${dents})`)
assert.equal(streetHits[0]?.shot?.glass, 'hit', 'the street hears the round was already applied on glass')

fire({ ...screen, bodyId: car.id })
assert.equal(glassHits, 2, 'live car off the street: one more glass hit')
assert.equal(dents, 0, 'live car off the street: still no body dent')

// A car nobody at this page can hurt, by the server's word (#2447), however it looks: no dent, no window and no tyre.
car.spared = true; fire({ ...screen, bodyId: car.id }); onGlass = false; fire({ ...screen, bodyId: car.id }); onGlass = true
assert.deepEqual([glassHits, dents], [2, 0], 'nothing of it is hit')
car.spared = false; car.ghost = 1; fire({ ...screen, bodyId: car.id }); car.ghost = 0
assert.equal(glassHits, 3, 'and one that only looks like a ghost still is'); glassHits = 2

onGlass = false
fire({ ...screen, bodyId: car.id, car: { id: 5, kind: 'traffic', living: true }, material: 12, mirror: false, hard: true })
assert.equal(dents, 1, 'a round on body steel dents once')
assert.equal(glassHits, 2, 'and is not tested on glass a second time')
tools.destroy()

const y = 1.17 * sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
const size = [47, 14, 20]
const body = { pos: [0, 7, 0], rot: [0, 0, 0, 1], born: { size, com: [23.5, 7, 10] } }
const moving = new Map([[car.id, body]])
async function fireAtStreetCar(host, from, aim) {
  const probes = createCombatVehicleHits({ ...deps, moving, ...host })
  const world = { worldKind: () => 0, moving, streetCarOfBody: () => ({ id: 5, kind: 'traffic' }) }
  const rifle = await createCombatTools(null, 'rgba16float', {
    firearmRaycast: (o, d, reach) => traceFirearmImpact(o, d, reach, world, []),
    probeVehicleTire: probes.probeVehicleTire,
    probeVehicleGlass: probes.probeVehicleGlass,
    ballisticsFire: (_cal, origin, dir, hit, shot) => {
      // As in combat-spells, shared play skips local ballistics entirely.
      if (!host.far && hit) probes.hitVehicleBody(hit, dir, 'rifle', origin, shot)
      return 0
    },
  }, { spreadEnabled: false })
  rifle.select('ak47')
  rifle.fireRifle(from, aim)
  rifle.destroy()
}

await test('a multiplayer rifle shot sends one rear pane request before local ballistics', async () => {
  const asks = []
  const far = { ask: async (request) => { asks.push(request); return true } }
  const shared = { ...car, ref: 'shared-car', modelId: 'valor_duelist', size, motor: { front: 0 } }
  const damage = createLivingDamage({
    o: { world: far, piece: (id) => moving.get(id) }, looks: new Map(), reducedMotion: { matches: false },
    dents: new VehicleDeformation(), dentId: (thing) => thing.id, placeOf: () => [0, 0, 0],
  })
  await fireAtStreetCar({ far, alive: { things: [shared], hitGlass: damage.applyBulletGlass } }, [-300, y, 0], [1, 0, 0])
  assert.deepEqual(asks, [{ thing: { id: shared.ref, bulletGlass: SCULPTED_PANE_ID.BACKLIGHT } }])
  assert.equal(shared.shatteredPaneMask, 1 << SCULPTED_PANE_ID.BACKLIGHT)
})

await test('a puncture on a live street car consumes the round before the street can test glass', async () => {
  const asks = []
  car.motor = { front: 0, feet: [{ at: [10, 3, 18], reach: 5 }] }
  onGlass = true // Any second probe would also break a pane.
  const before = { glassHits, dents }
  await fireAtStreetCar({ mover: { postMessage: (ask) => asks.push(ask) } }, [-13.5, 0.65, 70], [0, 0, -1])
  assert.deepEqual(asks, [{ punctureTire: { id: car.id, wheel: 0 } }])
  assert.deepEqual({ glassHits, dents }, before)
  assert.equal(streetHits.at(-1).shot.tire, 'hit')
})

// A parked car has no body (no bodyId) until a shot wakes it, so its first window shot used to be given the steel
// effect (sparks, metal) and only then, on the wake, break the pane. Shot from behind at authored y = 1.17 m, the
// first round is one glass hit: the glass effect and sound, no steel spark, one pane test applied (on the wake).
{
  const parkedCar = { x: 0, y: 0, z: 0, heading: 0, pitch: 0, roll: 0, model: { id: 'valor_duelist', size: [47, 14, 20], front: 0 } }
  let applied = 0
  let wakeDents = 0
  const pAlive = {
    things: [],
    hitGlass: (_thing, at, n, o, d) => {
      const g = parkedGlassAt?.(parkedCar, at, n, o, d) ?? null
      if (g) applied++
      return g
    },
    hit: () => { wakeDents++ },
  }
  const sparks = []
  const impacts = []
  const pStreet = {
    snapshot: () => [],
    ...(parkedGlassAt ? { glassAt: (_id, at, n, o, d) => parkedGlassAt(parkedCar, at, n, o, d) } : {}),
    // The wake runs later, from the street, with the round's own origin (street-shot.ts).
    hitCar: (_id, at, dir, weapon, normal, shot) => {
      streetShotLander(pAlive, weapon, at, normal, dir, 38, 2400, shot)({ id: 9, alive: true })
      return true
    },
  }
  const pHits = createCombatVehicleHits({
    alive: pAlive, moving: new Map(), mover: { postMessage() {} }, far: null,
    getStreetLife: () => pStreet, getPoliceFeat: () => null,
    isResetInProgress: () => false, blockIfShielded: () => false, wakeBodies() {},
    nowMs: () => 0, markShot() {}, triggerHitmarker() {},
  })
  // The street's outer box, entered from behind: ~10 cells short of the rear pane.
  const boxHit = { pos: [-23.5, y, 0], normal: [-1, 0, 0], dist: 276, hard: true, material: 12, car: { id: 5, kind: 'parked', living: false } }
  const pTools = await createCombatTools(null, 'rgba16float', {
    firearmRaycast: () => boxHit,
    emitSparks: (...a) => { sparks.push(a) },
    combatAudio: { bulletImpact: (mat) => { impacts.push(mat) } },
    probeVehicleTire: pHits.probeVehicleTire,
    probeVehicleGlass: pHits.probeVehicleGlass,
    ballisticsFire: (_cal, from, dir, hit, shot) => { if (hit) pHits.hitVehicleBody(hit, dir, 'rifle', from, shot); return 0 },
  }, { spreadEnabled: false })
  pTools.select('ak47')
  pTools.fireRifle([-300, y, 0], [1, 0, 0])
  pTools.update(1.5, [-300, y, 0], [1, 0, 0])
  assert.deepEqual(impacts, ['glass'], `parked car, first rear-window shot: exactly one glass impact sound (got ${JSON.stringify(impacts)})`)
  assert.equal(sparks.length, 0, `parked car, first rear-window shot: no steel spark (got ${sparks.length})`)
  assert.equal(applied, 1, `parked car, first rear-window shot: one glass hit, applied on the wake (got ${applied})`)
  assert.equal(wakeDents, 0, 'parked car, first rear-window shot: no body dent')
  pTools.destroy()
}

// A parked car's first window shot reads as glass, once (#2266): see the last block.
// One rifle round on a car is resolved once (#2266): through the real `createCombatTools` and the SF host's
// `createCombatVehicleHits`, a windscreen round on a live street car (a hit carrying both `car` and `bodyId`)
// and on a live non-street car is one glass hit and zero body dents; a round on body steel is one dent.
import assert from 'node:assert/strict'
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
const hits = createCombatVehicleHits({
  alive, moving: new Map(), mover: { postMessage() {} }, far: null,
  getStreetLife: () => streetLife, getPoliceFeat: () => null,
  isResetInProgress: () => false, blockIfShielded: () => false, wakeBodies() {},
  nowMs: () => 0, markShot() {}, triggerHitmarker() {},
})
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

onGlass = false
fire({ ...screen, bodyId: car.id, car: { id: 5, kind: 'traffic', living: true }, material: 12, mirror: false, hard: true })
assert.equal(dents, 1, 'a round on body steel dents once')
assert.equal(glassHits, 2, 'and is not tested on glass a second time')
tools.destroy()

// A parked car has no body (no bodyId) until a shot wakes it, so its first window shot used to be given the steel
// effect (sparks, metal) and only then, on the wake, break the pane. Shot from behind at authored y = 1.17 m, the
// first round is one glass hit: the glass effect and sound, no steel spark, one pane test applied (on the wake).
{
  const { VALOR_DUELIST_MANIFEST, sculptedCarFit } = await import('../../../engine/page/sculpted-car-manifest.ts')
  const y = 1.17 * sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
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
console.log('combat-vehicle-hits ok')

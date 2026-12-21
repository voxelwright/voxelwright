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
const { streetShotLander } = await import('../../../kits/open-world/street/street-shot.ts')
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
console.log('combat-vehicle-hits ok')

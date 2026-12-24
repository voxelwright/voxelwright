// A crash must show on the car, and on the back of it, which is what the chase camera looks at (#2590).
//
// The path is the page's own: `VehicleDeformation.recordImpact` takes the blow the core reports, `buildCrashField` (real
// core.wasm) makes the dent, and `createRigDamage` + `fillSculptedRig` pose the panels a frame draws. What is read is
// how far a point of the car stands from where it stood before the blow, in centimetres, against bounds a person would
// set: a sprung boot lid stands a few centimetres proud, a kerb tap leaves nothing, a repaired car is as new.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { buildCrashField, sampleCrashGrid, showCrashGrid, VehicleDeformation } from '../page/crash-field.ts'
import { useFineCore } from '../page/fine-core.ts'
import { SCULPTED_BONE, SCULPTED_BONE_COUNT } from '../page/sculpted-car-decode.ts'
import { KENSHO_PIOUS_MANIFEST, VALOR_DUELIST_MANIFEST } from '../page/sculpted-car-manifest.ts'
import { fillSculptedRig, SCULPTED_POSE_WORDS } from '../page/sculpted-car-rig.ts'
import { createRigDamage } from '../page/sculpted-car-runtime/damage.ts'
import { sculptedCrashRestBox } from '../page/vehicle-damage-map.ts'

const { instance } = await WebAssembly.instantiate(await readFile(new URL('../page/core.wasm', import.meta.url)), {})
useFineCore(instance.exports)
const ok = (msg) => console.log(`  ok   ${msg}`)
const KMH = 1 / 0.36 // cells a second

/** Every bone there, hinges where the panel code puts them for a car of this size. */
const rig = Array.from({ length: SCULPTED_BONE_COUNT }, (_, i) => ({ index: i, name: `Bone_${i}`, pivot: [0, 0, 0], axis: [0, 1, 0], openRadians: 0, present: true }))
const frame = { dtSec: 0, simTimeSec: 0, number: 1 }

function car(manifest, key) {
  const size = [Math.round(manifest.lengthMm / 100), 14, 20], rest = sculptedCrashRestBox(size, undefined, manifest.id)
  const hits = new VehicleDeformation(), damage = createRigDamage(frame), slot = { panelSprings: new Map() }
  const piece = { id: key, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], size, com: size.map((v) => v / 2) } }
  const pose = { key, id: key, model: manifest.id, pos: [0, 0, 0], rot: [0, 0, 0, 1], size, off: [0, 0, 0], com: size.map((v) => v / 2), turn: 0, hide: [piece], lampMask: undefined, partMask: undefined }
  const words = () => {
    const out = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(out, 0, pose, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', damage.populateRigDamage(slot, pose, 0, undefined, false))
    return out
  }
  const whole = words(), half = manifest.authoredLengthMeters / 2
  const perM = Math.hypot(whole[0], whole[1], whole[2])
  const at = (m, bone, p) => [0, 1, 2].map((r) => m[bone * 16 + r] * p[0] + m[bone * 16 + 4 + r] * p[1] + m[bone * 16 + 8 + r] * p[2] + m[bone * 16 + 12 + r])
  return {
    /** A blow at a place on the car's box (0..1 each way), closing at `kmh` along `into`. */
    hit(where, into, kmh) {
      piece.deform = hits.recordImpact(key, { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / rest.per, born: { com: [0, 0, 0], size: rest.size }, front: 0 },
        where.map((v, a) => v * rest.size[a] / rest.per), into.map((v) => -v), kmh * KMH, 40_000)
    },
    repair() { hits.repairVehicle(key) },
    /** How far a point of a panel stands from where it stood whole: centimetres, [along, up, across]. */
    moved(bone, p) { const a = at(words(), bone, p), b = at(whole, bone, p); return a.map((v, i) => (v - b[i]) / perM * 100) },
    /** How far the skin itself went in at a place on the box: centimetres. */
    dent(where) {
      const s = piece.deform; if (!s?.impactCount) return 0
      const got = sampleCrashGrid(showCrashGrid(s, buildCrashField(s, false)), where.map((v, a) => v * rest.size[a]))
      return Math.hypot(got[0], got[1], got[2]) / rest.per * 10
    },
    lid: (side) => [-half * 0.96, 0.8, side * 0.6], bonnet: [half * 0.92, 0.7, 0], rearCorner: (side) => [-half * 0.98, 0.35, side * 0.8], doorEdge: (side) => [-half * 0.1, 0.6, side * 0.85], half,
  }
}
const NOSE = [1, 0.4, 0.5], TAIL = [0, 0.4, 0.5], IN_FRONT = [-1, 0, 0], IN_REAR = [1, 0, 0]
const { PANEL_TAILGATE: LID, PANEL_HOOD: HOOD, PANEL_REAR_BUMPER: REAR } = SCULPTED_BONE
const up = (v) => v[1]

for (const [i, manifest] of [VALOR_DUELIST_MANIFEST, KENSHO_PIOUS_MANIFEST].entries()) {
  const name = manifest.id
  {
    const c = car(manifest, 10 + i)
    c.hit(NOSE, IN_FRONT, 55)
    const lid = [up(c.moved(LID, c.lid(-1))), up(c.moved(LID, c.lid(1)))], hood = up(c.moved(HOOD, c.bonnet))
    assert.ok(Math.max(...lid) >= 4 && Math.max(...lid) <= 35, `${name}: nose into a wall at 55 km/h, the boot lid's edge stands 4 to 35 cm proud, seen from behind: ${lid.map((v) => v.toFixed(1))} cm`)
    assert.ok(Math.abs(lid[0] - lid[1]) >= 1, `${name}: the sprung lid sits crooked by a centimetre or more: ${lid.map((v) => v.toFixed(1))} cm`)
    assert.ok(hood >= 5 && hood <= 60, `${name}: the bonnet's front edge is up 5 to 60 cm: ${hood.toFixed(1)}`)
    assert.ok(c.dent(NOSE) >= 10, `${name}: the nose is pushed in 10 cm or more: ${c.dent(NOSE).toFixed(1)}`)
  }
  {
    const c = car(manifest, 20 + i)
    c.hit(TAIL, IN_REAR, 40)
    const once = up(c.moved(LID, c.lid(1))), droop = Math.min(up(c.moved(REAR, c.rearCorner(-1))), up(c.moved(REAR, c.rearCorner(1)))), dent = c.dent(TAIL)
    assert.ok(once >= 4, `${name}: backed into a wall at 40 km/h, the boot lid is up 4 cm or more: ${once.toFixed(1)}`)
    assert.ok(droop <= -2, `${name}: a corner of the rear bumper hangs 2 cm or more: ${droop.toFixed(1)}`)
    assert.ok(dent >= 8, `${name}: the tail is pushed in 8 cm or more: ${dent.toFixed(1)}`)
    c.hit(TAIL, IN_REAR, 40)
    assert.ok(up(c.moved(LID, c.lid(1))) >= once + 1 && c.dent(TAIL) >= dent + 3, `${name}: a second blow adds to the first (lid ${once.toFixed(1)} to ${up(c.moved(LID, c.lid(1))).toFixed(1)} cm, tail ${dent.toFixed(1)} to ${c.dent(TAIL).toFixed(1)} cm)`)
    c.repair()
    for (const [bone, p] of [[LID, c.lid(1)], [REAR, c.rearCorner(1)], [HOOD, c.bonnet]]) assert.ok(Math.hypot(...c.moved(bone, p)) < 0.01, `${name}: a repaired car's panels are back in line`)
  }
  {
    const c = car(manifest, 30 + i)
    c.hit(TAIL, IN_REAR, 12)
    assert.ok(Math.hypot(...c.moved(LID, c.lid(1))) < 1 && Math.hypot(...c.moved(REAR, c.rearCorner(1))) < 1, `${name}: a 12 km/h touch hangs nothing off`)
  }
  for (const [struck, other, z, way] of [[SCULPTED_BONE.DOOR_FR, SCULPTED_BONE.DOOR_FL, 1, -1], [SCULPTED_BONE.DOOR_FL, SCULPTED_BONE.DOOR_FR, 0, 1]]) {
    const c = car(manifest, 40 + i * 2 + z), which = z ? 'right' : 'left', out = (bone, side) => c.moved(bone, c.doorEdge(side))[2] * side
    c.hit([0.5, 0.4, z], [0, 0, way], 55)
    const side = z ? 1 : -1, open = out(struck, side), still = Math.hypot(...c.moved(other, c.doorEdge(-side)))
    assert.ok(open >= 1.5 && open <= 40, `${name}: struck on the ${which} door at 55 km/h, its free edge stands 1.5 to 40 cm out: ${open.toFixed(1)}`)
    assert.ok(still < 0.01, `${name}: the door on the other side has not moved: ${still.toFixed(2)} cm`)
    assert.ok(Math.hypot(...c.moved(LID, c.lid(1))) < 1 && Math.hypot(...c.moved(HOOD, c.bonnet)) < 1, `${name}: a blow on the door leaves the lids alone`)
  }
  {
    // Two players may be told of the same blows in another order, and must see the same car.
    const NOSE_FIRST = [[NOSE, IN_FRONT, 75], [TAIL, IN_REAR, 45]], THREE = [[NOSE, IN_FRONT, 80], [TAIL, IN_REAR, 30], [TAIL, IN_REAR, 25]]
    for (const blows of [NOSE_FIRST, THREE]) {
      const [told, backwards] = [blows, [...blows].reverse()].map((list) => {
        const c = car(manifest, 60 + i)
        for (const b of list) c.hit(...b)
        return [c.moved(HOOD, c.bonnet), c.moved(LID, c.lid(1)), c.moved(REAR, c.rearCorner(1))].flat()
      })
      const off = Math.max(...told.map((v, a) => Math.abs(v - backwards[a])))
      assert.ok(off < 0.1, `${name}: the same blows backwards leave every panel within a millimetre of the same place: ${off.toFixed(2)} cm`)
    }
  }
  ok(`${name}: a crash shows from behind, on the side it struck, more each time, and is gone after a repair`)
}
console.log('crash-visible ok')

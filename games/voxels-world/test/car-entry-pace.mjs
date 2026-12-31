// How long getting into a car keeps the player from driving (#2590), and whether it still reads as a person doing it.
//
// Seconds from the key to the wheel, from where people press it: standing beside the car or running at it, on the
// driver's side and on the far one. The bounds are what a player feels, not what the code does today. The same runs are
// drawn on the player's rig, so that quick is not had by sliding shoes, a jump, or takes played faster than people move.
//
//   node games/voxels-world/test/car-entry-pace.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ENTER_REACH } from '../../../engine/page/hud-enter.ts'
import { computeCarEntryAnchors, createCarEntryController, rotateQuat } from '../../../engine/page/car-entry.ts'
import { parseCharacterPack } from '../../../engine/page/character-format.ts'
import { createAnimInstance, stepCharacterAnim } from '../../../kits/characters/character-anim.ts'
import { borrowClips } from '../../../kits/characters/character-borrow.ts'
import { limbRigFor } from '../../../kits/characters/character-ik.ts'

const FPS = 60, GROUND = 40
/** A run on foot (cells a second), as the walker's motor has it. */
const RUN = 45
const pack = (name) => { const raw = readFileSync(new URL(`../../../engine/sf/characters/${name}.chr`, import.meta.url)); return parseCharacterPack(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)) }
const DOORS = JSON.parse(readFileSync(new URL('./driver-doors.json', import.meta.url)))
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

function parked(name) {
  const { size, cabin, door } = DOORS[name], spec = { size, front: 0, kind: 'car', door, seats: [cabin.seat], cabin: { ...cabin, enclosed: true, floorY: cabin.seat[1] } }
  const at = [100, GROUND, 200], rot = [0, 0, 0, 1], state = { door: 0, most: 0, mounts: 0, doors: {} }
  return {
    id: name, spec, state,
    sample: () => ({ alive: true, center: [at[0], at[1] + size[1] / 2, at[2]], rot, speed: 0,
      placeLocal: (l) => { const o = rotateQuat(rot, [l[0] - size[0] / 2, l[1], l[2] - size[2] / 2]); return [at[0] + o[0], at[1] + o[1], at[2] + o[2]] } }),
    hasOccupant: () => false,
    setDoorAngle: (rad, d) => { state.doors[d] = rad; state.door = Math.max(...Object.values(state.doors)); state.most = Math.max(state.most, rad) },
    completeMount: () => { state.mounts++; return 'mounted' },
  }
}

/** Where they press the key, from the car's middle: along its nose, out to its left (the driver's side) from its flank, and
 * whether they come running with forward held. `most`: seconds until they have the wheel. About 2 by their own door and 2.6
 * over the far seat, and the time it takes to run there where they start further off. */
const STARTS = {
  'standing by the driver’s door': { along: -2, out: 12, most: 2 },
  'standing off the rear wheel, driver’s side': { along: -16, out: 14, most: 2.25 },
  'running up from behind, driver’s side': { along: -34, out: 12, runs: true, most: 2.5 },
  'running at the driver’s door': { along: -4, out: ENTER_REACH, runs: true, most: 2.1 },
  'standing by the far door': { along: -2, out: -12, far: true, most: 2.7 },
  'running at the far door': { along: -4, out: -ENTER_REACH, runs: true, far: true, most: 2.8 },
}

const asset = borrowClips(pack('player-one'), [pack('style-c')]), rig = limbRigFor(asset)

function getIn(name, { along, out, runs, far: over }) {
  const car = parked(name), { size } = car.spec, ctrl = createCarEntryController(), sample = car.sample()
  const at = [sample.center[0] + along, GROUND, sample.center[2] - Math.sign(out) * (size[2] / 2 + Math.abs(out))]
  const door = sample.placeLocal(computeCarEntryAnchors(car.spec, 'driver', over ? 'right' : 'left').doorStandLocal)
  const yaw = Math.atan2(door[0] - at[0], -(door[2] - at[2])), inst = createAnimInstance(asset), anchor = [93, 11, 175]
  const world = (n) => { const w = inst.worldMats, m = inst.model, o = n * 16; return [0, 1, 2].map((k) => anchor[k] + m[k + 12] + m[k] * w[o + 12] + m[k + 4] * w[o + 13] + m[k + 8] * w[o + 14]) }
  let time = 0
  const draw = (p) => { stepCharacterAnim(inst, { seed: 1, own: true, ...p }, anchor, time += 1 / FPS); return { hips: world(rig.hips), head: world(rig.head), toes: [world(rig.toeL), world(rig.toeR)] } }
  // On their way there, or stood there a second.
  const speed = runs ? RUN : 0, way = [Math.sin(yaw), -Math.cos(yaw)]
  for (let i = 60; i > 0; i--) draw({ at: [at[0] - way[0] * speed * i / FPS, GROUND, at[2] - way[1] * speed * i / FPS], yaw, walking: runs ? 1 : 0, running: runs ? 1 : 0, pace: speed })
  assert.ok(ctrl.start(car, at, yaw, { side: over ? 'right' : 'left' }, speed), `${name}: they set out`)
  const rows = []
  let mounted = null, sat = null, was = null
  for (let f = 0; f < 8 * FPS && (ctrl.active || ctrl.settling); f++) {
    const phase = ctrl.phase
    // (A runner keeps the key down all the way.)
    const said = ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND, moveMagnitude: runs ? 1 : 0, onward: runs })
    assert.equal(said.aborted, null, `${name}: broken off: ${said.aborted}`)
    if (said.completed) mounted = (f + 1) / FPS
    const p = ctrl.pose ?? ctrl.settling
    if (!p) { sat = (f + 1) / FPS; break }
    const now = draw(p)
    rows.push({ phase, driving: mounted !== null, now, was })
    was = now
  }
  return { rows, mounted, sat, car }
}

let failed = 0
for (const [start, how] of Object.entries(STARTS)) {
  const told = []
  for (const name of Object.keys(DOORS)) {
    const { rows, mounted, sat, car } = getIn(name, how), phases = {}
    let slid = 0, head = 0, hips = 0, shoe = 0
    for (const r of rows) {
      if (!r.driving) phases[r.phase] = (phases[r.phase] ?? 0) + 1 / FPS
      if (!r.was) continue
      head = Math.max(head, far(r.now.head, r.was.head) * FPS)
      hips = Math.max(hips, far(r.now.hips, r.was.hips) * FPS)
      // At the door one shoe stands while the other steps: how far the stiller one goes, frame by frame.
      if (r.phase !== 'open') continue
      shoe = Math.max(shoe, ...r.now.toes.map((v, k) => far(v, r.was.toes[k]) * FPS))
      slid += Math.min(...r.now.toes.map((v, k) => Math.hypot(v[0] - r.was.toes[k][0], v[2] - r.was.toes[k][2])))
    }
    assert.deepEqual([car.state.mounts, car.state.door], [1, 0], `${name}: the wheel once, and the door shut`)
    told.push({ mounted, phases, slid, head, hips, shoe, tail: sat - mounted })
  }
  const worst = told.reduce((a, b) => (b.mounted > a.mounted ? b : a)), most = (k) => Math.max(...told.map((t) => t[k]))
  const m = { slid: most('slid') * 10, head: most('head') / 10, hips: most('hips') / 10, shoe: most('shoe') / 10, tail: most('tail') }
  // A runner's hips go at 4.5 m/s, and the head goes round the door's edge and under the roof a little faster than that.
  // Three steps at the door leave a shoe rolling by 1 m or so altogether (it was 1.06 m when this took twice as long).
  // The foot in the air as they arrive comes down as fast as a runner's swings, about 10 m/s, for a frame or two.
  const good = worst.mounted <= how.most && m.tail < 0.35 && m.slid < 125 && m.head < 8.5 && m.hips < 5.5 && m.shoe < 12.5
  if (!good) failed++
  console.log(`  ${good ? 'ok  ' : 'FAIL'} ${start}: ${worst.mounted.toFixed(2)} s to the wheel of at most ${how.most} (${Object.entries(worst.phases).map(([p, t]) => `${p} ${t.toFixed(2)}`).join(', ')}), the door shut ${m.tail.toFixed(2)} s later; shoes ${m.slid.toFixed(0)} cm and ${m.shoe.toFixed(1)} m/s, head ${m.head.toFixed(1)} m/s, hips ${m.hips.toFixed(1)} m/s`)
}
console.log(failed ? `\ncar-entry-pace: ${failed} of ${Object.keys(STARTS).length} failed` : `\ncar-entry-pace: ${Object.keys(STARTS).length} checks passed over ${Object.keys(DOORS).length} cars`)
process.exit(failed ? 1 : 0)

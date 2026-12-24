// Every way into a car and out of it (#2447), without a page: which door somebody on foot is sent to, the right-hand side
// as the mirror of the left, the climb over to the wheel, the seats with a door of their own, and another player's body
// taken through all of it. The left-hand door by itself is `car-entry.mjs`; the drawn game is `engine/test/car-doors.mjs`.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { computeCarEntryAnchors, createCarEntryController, doorOpenRad, seatsWithDoors } from '../../../engine/page/car-entry.ts'
import { CLIMB_SECONDS, climbFeet, climbHips } from '../../../engine/page/car-climb.ts'
import { carDoorsTold, carWayTold } from '../../../engine/page/car-told.ts'
import { drawnEntering, enterCar, leaveCar } from '../../../engine/page/car-seat-actor.ts'
import { DOWN, OUT } from '../../../engine/page/act.ts'
import { actions } from '../../../engine/page/actions.ts'
import { traceFirearmImpact } from '../../../engine/page/ray-hit.ts'
import { getSculptedCarManifest } from '../../../engine/page/sculpted-car-manifest.ts'
import { sculptedDriverCabin, sculptedSeatPlaces, sculptedSteeringGripLocal } from '../../../engine/page/sculpted-car-rig.ts'
import { friendsHit, shootable } from '../places/sf/main/friends-hit.ts'
import { createCarEntryRuntime } from '../places/sf/main/car-entry-runtime.ts'
import { createAnimInstance, stepCharacterAnim } from '../../../kits/characters/character-anim.ts'
import { borrowClips, MIRRORED_CLIPS } from '../../../kits/characters/character-borrow.ts'
import { detectRightHandBasis, parseCharacterPack } from '../../../engine/page/character-format.ts'
import { limbRigFor } from '../../../kits/characters/character-ik.ts'

const CHAR_DIR = new URL('../../../engine/sf/characters/', import.meta.url).pathname
const DOORS = JSON.parse(readFileSync(new URL('./driver-doors.json', import.meta.url)))
let passed = 0
const ok = (msg) => { passed++; console.log(`  ok  ${msg}`) }
const loadPack = (name) => {
  const raw = readFileSync(join(CHAR_DIR, readdirSync(CHAR_DIR).find((f) => f.startsWith(name) && f.endsWith('.chr'))))
  return parseCharacterPack(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength))
}
const donor = loadPack('style-c')
const cast = ['style-c', 'resident-01-tech-founder', 'resident-04-fi', 'npc-s05-street-chef', 'resident-11-no'].map((n) => borrowClips(loadPack(n), [donor]))
/** Those whose own cabin and wheel are known (the rest are no longer in the street). */
const CARS = Object.keys(DOORS).filter((name) => getSculptedCarManifest(name))
const FPS = 60, GROUND = 40
const distance = (a, b) => Math.hypot(...a.map((v, k) => v - b[k]))

/** A shipped car as the game describes it: its own cabin, seats and wheel where its manifest has them, and rear doors where asked (the front panel, shorter, further back). */
const shipped = (name, rear = false) => {
  const { size, cabin, door } = DOORS[name], [x, y, z] = cabin.seat, manifest = getSculptedCarManifest(name)
  const back = (side) => ({ ...door, length: door.length * 0.85, outer: [door.outer[0] - door.length * 0.15, door.outer[1], door.outer[2]], hinge: [door.hinge[0] - door.length - 0.4, door.hinge[1], side < 0 ? door.hinge[2] : size[2] - door.hinge[2]] })
  return {
    size, front: 0, kind: 'car', door, cabin: { ...cabin, enclosed: true, floorY: y },
    ...(rear ? { doors: { rearLeft: back(-1), rearRight: back(1) } } : {}),
    wheel: { left: [x + 5, y + 6.2, z - 1.7], right: [x + 5, y + 6.2, z + 1.7] },
    ...(manifest ? {
      cabin: sculptedDriverCabin(size, { seat: [0, 0, 0], enclosed: true, floorY: 0, ceilY: 0, halfW: 0 }, manifest),
      places: sculptedSeatPlaces(size, manifest), wheel: sculptedSteeringGripLocal(size, 0, manifest) ?? undefined,
    } : {}),
  }
}
function target(spec, over = {}) {
  const doors = {}, state = { doors, most: {}, mounts: 0, wakes: 0, occupied: false, speed: 0, ...over }
  const at = [100, GROUND, 200]
  return {
    id: 'car', spec, state,
    sample: () => ({
      alive: true, center: [at[0], at[1] + spec.size[1] / 2, at[2]], rot: [0, 0, 0, 1], speed: state.speed,
      placeLocal: (l) => [at[0] + l[0] - spec.size[0] / 2, at[1] + l[1], at[2] + l[2] - spec.size[2] / 2],
    }),
    hasOccupant: () => state.occupied,
    ejectOccupant: () => { state.occupied = false; return true },
    setDoorAngle: (rad, door) => { doors[door] = rad; state.most[door] = Math.max(state.most[door] ?? 0, rad) },
    ensureAwake: () => { state.wakes++ },
    completeMount: () => { state.mounts++; return 'mounted' },
  }
}
function actor(asset) {
  const inst = createAnimInstance(asset, null), rig = limbRigFor(asset), anchor = [100, GROUND, 200]
  const left = detectRightHandBasis(asset.nodes, { ...asset.bones, rightHand: rig.armL[2] }, asset.bounds).basis
  const world = (node, basis) => {
    const w = inst.worldMats, m = inst.model, o = node * 16, v = [w[o + 12], w[o + 13], w[o + 14]]
    if (basis) {
      const dir = [0, 1, 2].map((k) => -w[o + k] * basis[3] - w[o + 4 + k] * basis[4] - w[o + 8 + k] * basis[5])
      const by = asset.rightHandPalmOffset / Math.hypot(...dir)
      for (let k = 0; k < 3; k++) v[k] += dir[k] * by
    }
    return [0, 1, 2].map((k) => anchor[k] + m[k + 12] + m[k] * v[0] + m[k + 4] * v[1] + m[k + 8] * v[2])
  }
  let time = 0
  return { rig, world, crown: () => rig.crown * Math.hypot(...inst.model.slice(4, 7)), palm: (hand) => hand === 'right' ? world(rig.armR[2], asset.rightHandBasis) : world(rig.armL[2], left),
    pose: (p) => stepCharacterAnim(inst, { seed: 1, ...p }, anchor, time += 1 / FPS) }
}
/** How they are drawn: on their way, or in the seat already and still settling into it (#2590). */
const drawn = (ctrl) => ctrl.pose ?? ctrl.settling
const beside = (car, side, seat = 'driver') => car.sample().placeLocal(computeCarEntryAnchors(car.spec, seat, side).doorStandLocal)

console.log('1. Which door')
{
  const spec = shipped('hoshi_wrt'), car = target(spec), [cx, , cz] = car.sample().center, long = spec.size[0] / 2, wide = spec.size[2] / 2
  const at = (x, z) => [cx + x, GROUND, cz + z], ask = (feet, opts = {}, of = car) => createCarEntryController(opts).sideFor(of, feet)
  assert.deepEqual([at(0, -wide - 8), at(0, wide + 8), at(-long + 2, wide + 2), at(long + 10, 0), at(-long - 10, 3), at(-long - 10, wide + 4)].map((p) => ask(p)),
    ['left', 'right', 'right', 'left', 'left', 'right'], 'by where they stand; from the nose or the tail the wheel’s own door, until they are over on the right')
  const near = (p, r) => (x, y, z) => Math.hypot(x - p[0], z - p[2]) < r
  assert.equal(ask(at(0, wide + 8), { solidAt: near(beside(car, 'right'), 1.5) }), 'left', 'a wall against the right door')
  assert.equal(ask(at(0, wide + 8), { carAt: near(beside(car, 'right'), 2) }), 'left', 'a car against the right door')
  assert.equal(ask(at(0, -wide - 8), { solidAt: near(beside(car, 'left'), 1.5) }), 'right', 'a wall against the left door')
  assert.equal(ask(at(0, wide + 8), { solidAt: () => true }), 'right', 'nothing is free: where they stand')
  assert.equal(ask(at(0, wide + 8), {}, target(spec, { occupied: true })), 'left', 'a driver is pulled out by their own door')
  for (const kind of ['bus', 'scooter', 'trolley']) assert.equal(ask(at(0, wide + 8), {}, target({ ...spec, kind })), 'left', `${kind}: one way in`)
  // A car close alongside leaves room for the feet but not for the door.
  const door = spec.door, tip = car.sample().placeLocal([door.hinge[0], 0, spec.size[2] - door.hinge[2] + door.length * Math.sin(doorOpenRad(door))])
  assert.equal(ask(at(0, wide + 8), { carAt: (x, y, z) => z > tip[2] - 0.3 }), 'left', 'the right door would open into the next car')
  ok('the side they stand on, the other when a wall or a car is against it, the left where there is a driver or one door')

  assert.deepEqual(seatsWithDoors(spec), ['driver', 'front'], 'a car with two doors has no seat behind to get into')
  assert.deepEqual(seatsWithDoors(shipped('saloon', true)), ['driver', 'front', 'rearLeft', 'rearRight'])
  const two = createCarEntryController()
  assert.equal(two.start(car, beside(car, 'right', 'front'), 0, { seat: 'rearRight' }), false)
  assert.equal(two.start(car, beside(car, 'right', 'front'), 0, { seat: 'front', seated: () => 'mounted' }), true)
  ok('the back seats belong to cars with back doors')
}

console.log('\n2. The right-hand side is the left in a mirror')
{
  const other = (n) => n.replace(/Left|Right|left|right/g, (s) => ({ Left: 'Right', Right: 'Left', left: 'right', right: 'left' })[s])
  for (const asset of cast) {
    for (const [right, left] of Object.entries(MIRRORED_CLIPS)) {
      assert.notEqual(asset.clipAliases[right], undefined, `${asset.name} has no ${right}`)
      assert.ok(Math.abs(asset.clips[asset.clipAliases[right]].duration - asset.clips[asset.clipAliases[left]].duration) < 0.05)
    }
  }
  // The rig the takes were made on is alike on both sides; the others were rigged by measure, and a knee is up to 4 cm off its other.
  const worst = { made: 0, borrowed: 0 }, at = {}
  for (const name of ['toro_furia_60', 'saloon', 'suv']) for (const asset of cast) {
    const joints = [...asset.jointNodes].filter((n) => /hips|spine|neck|head|arm|hand$|leg|foot/i.test(asset.nodes[n].name) && !/HeadTop|_End/i.test(asset.nodes[n].name))
    const run = (side) => {
      const car = target({ ...shipped(name), places: undefined }), ctrl = createCarEntryController(), a = actor(asset), frames = []
      // (Into the seat beside the wheel: whoever goes on to the wheel from there is faster at the door too.)
      assert.ok(ctrl.start(car, beside(car, side), side === 'left' ? Math.PI : 0, { seat: side === 'left' ? 'driver' : 'front', side, seated: () => 'mounted' }))
      for (let f = 0; f < FPS * 5 && drawn(ctrl); f++) {
        ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND })
        if (ctrl.phase === 'climb' || !drawn(ctrl)) break
        a.pose(drawn(ctrl))
        frames.push({ u: drawn(ctrl).carEntry.phase === 'enter' ? ctrl.phaseTime / ctrl.phaseDuration : 0, door: car.state.doors[side === 'left' ? 'frontLeft' : 'frontRight'] ?? 0, at: new Map(joints.map((n) => [asset.nodes[n].name, a.world(n)])) })
      }
      return frames
    }
    const left = run('left'), right = run('right')
    assert.ok(Math.abs(left.length - right.length) <= 1 && left.length > 90, `${name}: ${left.length} and ${right.length} frames`)
    for (let f = 0; f < Math.min(left.length, right.length); f++) {
      assert.ok(Math.abs(left[f].door - right[f].door) < 1e-6)
      if (left[f].u > 0.72) break // From here one settles at a wheel and the other in a seat with none.
      for (const [bone, l] of left[f].at) {
        const r = right[f].at.get(other(bone)), off = Math.hypot(l[0] - r[0], l[1] - r[1], (l[2] - 200) + (r[2] - 200))
        const kind = asset === cast[0] ? 'made' : 'borrowed'
        if (off > worst[kind]) { worst[kind] = off; at[kind] = `${name}, ${asset.name}, ${bone}, frame ${f}` }
      }
    }
  }
  if (process.argv.includes('--say')) console.log('     ', at)
  for (const [kind, most] of [['made', 2.5], ['borrowed', 9]]) assert.ok(worst[kind] * 10 < most, `a joint is ${(worst[kind] * 10).toFixed(1)} cm from where the mirror has it: ${at[kind]}`)
  ok(`three cars, ${cast.length} rigs: from the first reach to the seat every joint is within ${(worst.made * 10).toFixed(1)} cm of the mirror image, ${(worst.borrowed * 10).toFixed(1)} cm on a rig that is not alike on both sides`)
}

console.log('\n3. Over to the wheel')
{
  assert.ok(climbFeet(0.45).left[0] > 0.9 && climbFeet(0.45).right[0] === 0, 'one foot at a time')
  assert.ok(climbHips(0) === 0 && climbHips(1) === 1)
  let time = 0, wheel = 0, reach = 0, fast = 0, seam = 0, roof = Infinity, said = {}
  for (const name of CARS) for (const asset of cast) {
    const spec = shipped(name), car = target(spec), ctrl = createCarEntryController(), a = actor(asset), sample = car.sample()
    assert.ok(ctrl.start(car, beside(car, 'right'), 0, { side: 'right' }))
    const legs = [a.rig.legL[2], a.rig.legR[2]], watched = [a.rig.hips, a.rig.head, ...legs, a.rig.armL[2], a.rig.armR[2]]
    let frames = 0, was = null, mostFast = 0, climbed = -1, sat = 0, least = Infinity, off = {}, last = {}
    const wheelSeat = sample.placeLocal(computeCarEntryAnchors(spec).seatLocal), besideIt = sample.placeLocal(computeCarEntryAnchors(spec, 'driver', 'right').seatLocal)
    for (; drawn(ctrl) && frames < FPS * 6; frames++) {
      if (ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND }).completed) wheel = Math.max(wheel, (frames + 1) / FPS)
      if (!drawn(ctrl)) break
      a.pose(drawn(ctrl))
      const { phase, climb, grip } = drawn(ctrl).carEntry
      if (grip?.weight > 0.99) assert.equal(grip.hand, 'right', 'the hand nearer the hinge')
      const now = watched.map((n) => a.world(n))
      if (was && phase === 'climb') {
        const step = Math.max(...now.map((p, k) => distance(p, was[k]))) * FPS
        if (step > mostFast) { mostFast = step; said.fast = `${name}, ${asset.name} at ${climb.u.toFixed(2)}, joint ${now.map((p, k) => distance(p, was[k]) * FPS).indexOf(step)}` }
      }
      was = now
      if (phase !== 'climb') continue
      assert.ok(climb.u >= climbed); climbed = climb.u
      assert.ok(Object.values(car.state.doors).every((r) => r === 0), 'the door is shut behind them first')
      // The crown of the head under the lining (the roof is as high all the way across as over the seat).
      const crown = now[1][1] + a.crown(), under = sample.placeLocal([0, spec.cabin.ceilY, 0])[1] - crown
      if (least === Infinity) sat = under
      least = Math.min(least, under)
      // (A tall hat goes through a low roof as its owner sits there; the climb makes it no worse.)
      const over = under - Math.min(0, sat)
      if (over < roof) { roof = over; said.roof = `${name}, ${asset.name} at ${climb.u.toFixed(2)}` }
      for (const hand of ['left', 'right']) if (climb[hand]?.weight > 0.99) {
        const gap = distance(a.palm(hand), climb[hand].at)
        off[hand] = Math.max(off[hand] ?? 0, gap)
        last[hand] = gap
        if (gap > reach) { reach = gap; said.reach = `${name}, ${asset.name}, ${hand} at ${climb.u.toFixed(2)}` }
      }
      if (climb.u > 0.999) assert.ok(distance(drawn(ctrl).at, wheelSeat) < 0.05, 'they end on the driver’s seat')
    }
    assert.equal(car.state.mounts, 1, `${name}: the wheel is taken once`)
    assert.ok(distance(wheelSeat, besideIt) > 4.8, `${name}: two seats`)
    fast = Math.max(fast, mostFast); time = Math.max(time, frames / FPS)
    // Short arms do not reach every wheel, driving or climbing.
    for (const hand of ['left', 'right']) assert.ok(off[hand] < Math.max(0.6, last[hand] + 0.6), `${name}, ${asset.name}: the ${hand} palm is ${(off[hand] * 10).toFixed(1)} cm off, ${(last[hand] * 10).toFixed(1)} once they drive`)
    if (process.argv.includes('--say')) console.log(`      ${name}, ${asset.name}: crown ${(sat * 10).toFixed(1)} under sitting, ${(least * 10).toFixed(1)} least; palms ${JSON.stringify(off, (k, v) => typeof v === 'number' ? +(v * 10).toFixed(1) : v)}; ${(mostFast / 10).toFixed(1)} m/s`)
    // Into the ordinary driving pose without a jump.
    const p = { at: wheelSeat, yaw: 0, frame: [0, -Math.SQRT1_2, 0, Math.SQRT1_2], inCar: true, cabinHeight: computeCarEntryAnchors(spec).cabinHeight, cabinHalfW: spec.cabin.halfW,
      carry: { left: sample.placeLocal(spec.wheel.left), right: sample.placeLocal(spec.wheel.right), weight: 1 } }
    a.pose(p)
    const jump = Math.max(...watched.map((n, k) => distance(a.world(n), was[k])))
    if (jump > seam) { seam = jump; said.seam = `${name}, ${asset.name}` }
  }
  if (process.argv.includes('--say')) console.log('      ' + JSON.stringify(said))
  console.log(`      ${wheel.toFixed(2)} s from the door to the wheel and ${time.toFixed(2)} until they sit, palms at most ${(reach * 10).toFixed(1)} cm off, fastest joint ${(fast / 10).toFixed(2)} m/s, crown at least ${(roof * 10).toFixed(1)} cm under the lining, ${(seam * 10).toFixed(1)} cm at the change to driving`)
  // (Of the 2.6 s from the key the way to the door is some 0.4, `car-entry-pace.mjs`.)
  assert.ok(wheel < 2.3 && time < 2.6, `${wheel} and ${time} s`)
  assert.ok(seam < 1, `the change to driving moves a joint ${(seam * 10).toFixed(1)} cm: ${said.seam}`)
  assert.ok(roof > -0.2, `the head is ${(-roof * 10).toFixed(1)} cm through the roof: ${said.roof}`)
  // (The foot that swings over. A runner's goes at 9.)
  assert.ok(fast < 70, `a joint moves at ${(fast / 10).toFixed(1)} m/s: ${said.fast}`)
  ok(`${CARS.length} cars, ${cast.length} rigs: over, under the roof, hands on the wheel`)
}

{
  // In a hurry: seconds from the door to the wheel with the key pressed `from` seconds in, and nothing skipped.
  const run = (side, from, press) => {
    const car = target(shipped('saloon')), ctrl = createCarEntryController(), phases = []
    ctrl.start(car, beside(car, side), 0, { side })
    let f = 0
    for (; f < FPS * 6 && ctrl.active; f++) {
      if (phases.at(-1) !== ctrl.phase) phases.push(ctrl.phase)
      ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND, ...(f >= from * FPS ? press : {}) })
    }
    assert.equal(car.state.mounts, 1)
    return { s: f / FPS, phases: phases.join(' ') }
  }
  const key = { hurryPressed: true }, push = { moveMagnitude: 1 }, calm = run('left', 9, {}), over = run('right', 9, {})
  assert.ok(calm.s < 1.6, `the left door takes ${calm.s} s`)
  assert.deepEqual([calm.phases, over.phases], ['open enter', 'open enter climb'])
  assert.ok(run('left', 0.1, key).s < 1.3 && run('right', 0.1, key).s < 1.8, 'the enter key again hurries from the door on')
  assert.ok(run('left', 0.95, push).s < calm.s - 0.1 && run('right', 0.95, push).s < over.s - 0.25, 'so does a movement key, once they are past turning back')
  assert.equal(run('right', 0.1, key).phases, over.phases)
  ok(`${calm.s.toFixed(1)} s by the left door, ${over.s.toFixed(1)} s by the right, ${run('right', 0.1, key).s.toFixed(1)} s in a hurry`)
}

console.log('\n4. Out by the side that is free')
{
  const spec = shipped('saloon', true)
  const leave = (opts, way) => {
    const car = target(spec), ctrl = createCarEntryController(opts), phases = []
    if (!ctrl.startExit(car, () => GROUND, way)) return null
    const side = ctrl.way.side
    let out = false
    for (let f = 0; f < FPS * 6 && ctrl.active; f++) {
      if (phases.at(-1) !== ctrl.phase) phases.push(ctrl.phase)
      out ||= ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND }).completed
    }
    return { side, phases: phases.join(' '), out, doors: car.state.most, shut: Object.values(car.state.doors).every((r) => r === 0) }
  }
  const car = target(spec), near = (p, r) => (x, y, z) => Math.hypot(x - p[0], z - p[2]) < r
  const left = beside(car, 'left'), right = beside(car, 'right')
  assert.deepEqual({ ...leave({}), doors: undefined }, { side: 'left', phases: 'exit close', out: true, shut: true, doors: undefined })
  for (const opts of [{ solidAt: near(left, 1.5) }, { carAt: near(left, 2) }]) {
    const by = leave(opts)
    assert.deepEqual({ ...by, doors: Object.keys(by.doors) }, { side: 'right', phases: 'climb exit close', out: true, shut: true, doors: ['frontRight'] })
  }
  assert.equal(leave({ carAt: () => true }).side, 'left', 'cars on both sides: their own door, as before')
  assert.equal(leave({ solidAt: (...p) => near(left, 1.5)(...p) || near(right, 1.5)(...p) }), null, 'walls on both sides: the ordinary way')
  ok('their own door, over the other seat when a wall or a car is against it, and the ordinary dismount with walls on both')
  for (const [seat, side, door] of [['front', 'right', 'frontRight'], ['rearLeft', 'left', 'rearLeft'], ['rearRight', 'right', 'rearRight']]) {
    const by = leave({}, { seat })
    assert.deepEqual([by.side, by.phases, Object.keys(by.doors)], [side, 'exit close', [door]], seat)
    assert.equal(leave({ solidAt: near(beside(car, side, seat), 1.5) }, { seat }), null, `${seat}: a wall against it`)
  }
  ok('a passenger by their own door')
}

console.log('\n5. Somebody else’s body')
{
  const spec = shipped('saloon', true), groundAt = () => GROUND
  let gap = 0
  for (const [seat, side] of [['driver', 'left'], ['driver', 'right'], ['front', 'right'], ['rearLeft', 'left'], ['rearRight', 'right']]) {
    const car = target(spec, { occupied: true }), a = actor(cast[1])
    let seated = 0, out = 0, frames = 0
    const into = enterCar(car, beside(car, side, seat), 0, { seat, side, groundAt }, () => { seated++ })
    assert.ok(into, seat)
    assert.deepEqual([into.seat, into.side], [seat, side])
    for (let p; (p = into.step(1 / 30)) && frames < 200; frames++) {
      a.pose(drawnEntering(p))
      assert.deepEqual([p.carEntry.seat, p.carEntry.side], [seat, side])
      const { grip } = p.carEntry
      if (grip?.weight > 0.99 && frames > 20) gap = Math.max(gap, distance(a.palm(grip.hand), grip.at))
    }
    assert.equal(seated, 1, `${seat} ${side}: seated once`)
    assert.deepEqual([car.state.mounts, car.state.wakes, car.state.occupied], [0, 0, true], 'only drawn: the car, its wheel and its driver are not touched')
    for (let i = 0; i < 40; i++) assert.equal(into.step(1 / 30), null)
    const from = leaveCar(car, { seat, side, groundAt }, () => { out++ })
    for (let p, n = 0; (p = from.step(1 / 30)) && n < 200; n++) a.pose(drawnEntering(p))
    assert.equal(out, 1, `${seat} ${side}: out once`)
    assert.ok(Object.values(car.state.doors).every((r) => r === 0), 'and shut behind them')
  }
  // The gap here is mostly the short rear panel's grip on a small body.
  assert.ok(gap < 1, `the hand is ${(gap * 10).toFixed(1)} cm off the door`)
  const car = target(spec), feet = beside(car, 'right', 'rearRight'), late = enterCar(car, feet, 0, { seat: 'rearRight', groundAt, since: 1 }, () => {}), whole = enterCar(target(spec), feet, 0, { seat: 'rearRight', groundAt }, () => {})
  for (let i = 0; i < 20; i++) whole.step(0.05)
  assert.ok(distance(late.step(0).at, whole.step(0).at) < 0.05 && late.phase === whole.phase, 'told of a second late, they are a second in')
  late.cancel()
  assert.equal(late.step(0.1), null)
  assert.ok(enterCar(target(shipped('hoshi_wrt')), feet, 0, { seat: 'rearLeft', groundAt }, () => {}) === null)
  ok(`five ways in and out, palm within ${(gap * 10).toFixed(1)} cm of the door, late starts and break-offs`)
}
{
  // A step taken before the seat gives up, as it does on the left; over the seats it is too late.
  const car = target(shipped('saloon')), ctrl = createCarEntryController(), go = () => ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND, freshMovePress: true })
  assert.ok(ctrl.start(car, beside(car, 'right'), 0, { side: 'right' }))
  for (let i = 0; i < 40; i++) ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND })
  assert.equal(go().aborted, 'move_override')
  for (let i = 0; i < 60; i++) ctrl.step({ dt: 1 / FPS })
  assert.ok(car.state.most.frontRight > 0.3 && car.state.doors.frontRight === 0, 'the door shuts by itself')
  assert.ok(ctrl.start(car, beside(car, 'right'), 0, { side: 'right' }))
  while (ctrl.phase !== 'climb') ctrl.step({ dt: 1 / FPS, groundAt: () => GROUND })
  assert.equal(go().active, true)
  assert.equal(ctrl.step({ dt: 1 / FPS, playerDown: true }).aborted, 'player_down')
  assert.equal(ctrl.active, false)
  ok(`a movement key breaks it off at the door; the climb takes ${CLIMB_SECONDS} s and only a fall ends it`)
}

console.log('\n6. On another page, by ten tellings a second')
{
  const DT = 1 / FPS, groundAt = () => GROUND, seatAt = (car, seat, side) => car.sample().placeLocal(computeCarEntryAnchors(car.spec, seat, side).seatLocal)
  /** One page plays somebody through a door, another hears of it `late` seconds after. What the second draws, a frame at a time. */
  const watched = (seat, side, out, { late = 0.12, says = true, hurry = false, turnsBack = false } = {}) => {
    const mine = target(shipped('saloon', true)), theirs = target(shipped('saloon', true)), ctrl = createCarEntryController(), door = beside(mine, side, seat), from = [door[0] - 12, GROUND, door[2] + (side === 'right' ? 12 : -12)]
    const sat = seatAt(mine, seat, seat === 'driver' ? 'left' : side), doors = carDoorsTold((id) => (id === 'saloon-1' ? theirs : null), groundAt), sent = [], rows = []
    let told = { act: undefined, riding: out ? 'saloon-1' : undefined, at: out ? sat : from }, over = false, began = 0, person = { at: told.at, yaw: 0, seed: 1 }
    for (let f = 0; f < FPS * 8; f++) {
      const t = f * DT
      if (f === 30) assert.ok(out ? ctrl.startExit(mine, groundAt, { seat, side }) : ctrl.start(mine, from, 0, { seat, side, seated: () => 'mounted' }))
      if (f >= 30 && ctrl.active) { began += DT; ctrl.step({ dt: DT, groundAt, hurryPressed: hurry, freshMovePress: turnsBack && ctrl.phase === 'open' && ctrl.doorAngle > 0.3 }) }
      over = f > 30 && !ctrl.active
      // The world frees a seat as they begin to get out. It gives a passenger's before they set out, and the wheel once they are at it.
      const has = out ? f < 30 : !turnsBack && over || seat !== 'driver' && f >= 24 && !(turnsBack && over)
      // (The first telling of it is a tenth of a second into it, as most are.)
      if (f % 6 === 5) sent.push({ t: t + late, act: says && f >= 30 && ctrl.active ? { c: carWayTold('saloon-1', seat, side, out, began) } : undefined, riding: has ? 'saloon-1' : undefined, at: has ? sat : out ? door : from })
      while (sent.length && sent[0].t <= t) told = sent.shift()
      person.at = told.at; person.yaw = 0; person.inCar = !!told.riding; person.passenger = false; person.frame = undefined; person.move = undefined
      const on = doors.wear('ada', person, told.act, told.at, told.riding, DT)
      rows.push({ on, at: [...person.at], phase: person.carEntry?.phase, inCar: person.inCar, door: Math.max(0, ...Object.values(theirs.state.doors)) })
    }
    return { rows, theirs, sat, door, from, most: theirs.state.most, jump: Math.max(...rows.slice(1).map((r, i) => distance(r.at, rows[i].at))), when: rows.slice(1).map((r, i) => [i, +distance(r.at, rows[i].at).toFixed(1), rows[i].phase, r.phase, r.on]).filter((r) => r[1] > 2), end: rows.at(-1) }
  }
  let most = 0
  for (const [seat, side, name] of [['driver', 'left', 'frontLeft'], ['driver', 'right', 'frontRight'], ['front', 'right', 'frontRight'], ['rearLeft', 'left', 'rearLeft'], ['rearRight', 'right', 'rearRight']]) for (const out of [false, true]) {
    const w = watched(seat, side, out), what = `${seat} by the ${side}, ${out ? 'out' : 'in'}`
    assert.deepEqual(Object.keys(w.most), [name], `${what}: that door and no other`)
    assert.ok(w.most[name] > 0.9 && w.end.door === 0, `${what}: it opens and shuts`)
    assert.ok(!w.end.on && w.end.inCar === !out && distance(w.end.at, out ? w.door : w.sat) < 0.01, `${what}: and they are where the world has them`)
    // (Catching up with a run of 4.5 m/s they go twice as fast.)
    assert.ok(w.jump < 1.5, `${what}: they jump ${(w.jump * 10).toFixed(0)} cm: ${JSON.stringify(w.when)}`)
    most = Math.max(most, w.jump)
  }
  ok(`five doors, in and out: each opens and shuts, nobody moves more than ${(most * 10).toFixed(0)} cm from one frame to the next`)
  const quick = watched('driver', 'right', false, { hurry: true }), back = watched('front', 'right', false, { turnsBack: true }), old = watched('front', 'right', false, { says: false })
  assert.ok(quick.jump < 3 && quick.end.inCar && !quick.end.on, 'in a hurry')
  assert.ok(back.end.door === 0 && !back.end.inCar && !back.end.on && distance(back.end.at, back.from) < 0.01, 'they turned back at the door, which shuts')
  assert.ok(old.end.inCar && Object.keys(old.most).length === 0, 'a page from before this: in the seat, as before')
  ok('somebody in a hurry, one who turns back at the door, and a page that says nothing of doors')

  // Whoever let go of a door may be at another car's by the next telling, or gone: the first door shuts all the same.
  const shuts = (then) => {
    const cars = { a: target(shipped('saloon', true)), b: target(shipped('saloon', true)) }, doors = carDoorsTold((id) => cars[id] ?? null, groundAt)
    const person = { at: beside(cars.a, 'right', 'front'), yaw: 0, seed: 1 }, at = person.at
    let began = 0, open = 0
    const frame = (thing) => { began += DT; doors.step(DT); doors.wear('ada', person, thing ? { c: carWayTold(thing, 'front', 'right', false, began) } : undefined, at, undefined, DT) }
    while (!((cars.a.state.doors.frontRight ?? 0) > 0.6)) { frame('a'); assert.ok(began < 8) }
    open = cars.a.state.doors.frontRight
    began = 0
    if (then === 'gone') doors.gone('ada')
    for (let f = 0; f < FPS * 1.5; f++) if (then === 'gone') doors.step(DT); else frame('b')
    assert.equal(cars.a.state.doors.frontRight, 0, `${then}: the door stood ${open.toFixed(2)} rad open and is ${cars.a.state.doors.frontRight.toFixed(2)}`)
  }
  shuts('another car'); shuts('gone')
  ok('a door let go of on the way to another car, or by one who leaves the city, shuts')

  // Shot down on the way: from the first telling of it they lie where the world has them, whatever they were about, and climb nowhere.
  // (Getting out is shown as getting in, backwards; `c`: the telling still says which door as well.)
  const falls = (seat, side, out, phase, c) => {
    const car = target(shipped('saloon', true)), doors = carDoorsTold(() => car, groundAt), stand = beside(car, side, seat), sat = seatAt(car, seat, seat === 'driver' ? 'left' : side)
    const person = {}, riding = out || seat !== 'driver' ? 'saloon-1' : undefined
    const frame = (act, at, rides) => { Object.assign(person, { at, yaw: 0, seed: 1 }); doors.step(DT); return doors.wear('ada', person, act, at, rides, DT) }
    if (out) for (let f = 0; f < 10; f++) frame(undefined, sat, riding)
    let t = 0
    while (t < 0.3 || (person.carEntry?.phase ?? 'approach') !== phase) { t += DT; assert.ok(t < 8, `${seat} by the ${side}: never at ${phase}`); assert.equal(frame({ c: carWayTold('saloon-1', seat, side, out, t) }, out ? stand : [stand[0] - 12, GROUND, stand[2]], out ? undefined : riding), true, `${seat} by the ${side}, ${out ? 'out' : 'in'}: over at ${t.toFixed(1)} s, before ${phase}`) }
    const lies = [stand[0] - 3, GROUND, stand[2]]
    for (let f = 0; f < FPS * 2; f++) {
      assert.equal(frame({ f: DOWN | OUT, ...(c && f < 12 ? { c: carWayTold('saloon-1', seat, side, out, t + f * DT) } : {}) }, lies, undefined), false, `${phase}, ${f} frames on: still climbing`)
      assert.deepEqual([person.at, person.carEntry], [lies, undefined], `${phase}, ${f} frames on`)
    }
    assert.ok(Math.max(0, ...Object.values(car.state.doors)) === 0, `${phase}: the door is let go of, and shuts`)
  }
  let fell = 0
  for (const [seat, side, out, phases] of [['driver', 'left', false, ['approach', 'open', 'enter']], ['driver', 'right', false, ['climb']], ['front', 'right', false, ['approach', 'open', 'enter']], ['front', 'right', true, ['enter', 'open']]]) for (const phase of phases) for (const c of [false, true]) { falls(seat, side, out, phase, c); fell++ }
  ok(`somebody shot down on the way in or out lies there at once: ${fell} ways of it`)

  // A passenger has the seat before they are at its door. Until they are in, a shot meets them where they are drawn, and is said to be at them there, as of now; then in the car.
  {
    globalThis.document ??= { querySelector: () => null }; globalThis.location ??= { search: '' }; globalThis.addEventListener ??= () => {}
    const { presence } = await import('../../../engine/page/presence.ts')
    let clock = 1_800_000_000_000
    const far = { me: 'viewer', here() {}, say() {}, clock: () => clock / 1000 }, folk = { from: [] }, every = globalThis.setInterval, mono = performance.now, born = clock
    globalThis.setInterval = () => 0; performance.now = () => clock - born + 1000
    const others = presence(far, folk, { line: {}, heard() {} }, () => ({ at: [0, 0, 0], yaw: 0 }), new Set())
    globalThis.setInterval = every
    const car = target(shipped('saloon', true)), stand = beside(car, 'right', 'front'), from = [stand[0] - 20, GROUND, stand[2] + 40], seat = seatAt(car, 'front', 'right')
    others.cars = carDoorsTold(() => car, groundAt)
    const friends = friendsHit({ far, aimed: others.aimed, thing: (id) => (id === 5 ? 'saloon-1' : undefined), clear: () => true, mark() {}, now: () => clock }), count = {}
    let n = 0
    for (let f = 0; f < FPS * 7; f++, clock += 1000 / FPS) {
      const t = (f - FPS) / FPS
      if (f % 6 === 0) far.onhere({ by: 'bram', name: 'Bram', seat: false, yaw: 0, t: clock - 50, n: ++n, at: t >= 0 ? seat : from, ...(t >= 0 ? { riding: 'saloon-1', sits: 'front', move: { n: 1, name: 'drive', since: clock } } : {}), ...(t >= 0 && t < 3.2 ? { act: { c: carWayTold('saloon-1', 'front', 'right', false, t) } } : {}) })
      const [drawn] = folk.from[0](null, f * DT), [aim] = others.aimed(), phase = drawn.carEntry?.phase ?? (drawn.inCar ? 'sits' : 'walks')
      if (t < 0.2) continue
      count[phase] = (count[phase] ?? 0) + 1
      const eye = [drawn.at[0], GROUND + 13, drawn.at[2] + 300], down = [0, 0, -1], met = traceFirearmImpact(eye, down, 1000, { worldKind: () => 0 }, shootable([], [aim]))
      if (phase === 'walks' || phase === 'open') {
        assert.deepEqual([aim.at, aim.riding], [drawn.at, undefined], phase)
        assert.ok(met?.npcSeed === drawn.seed && friends.round(1, eye, down, met)?.[0] === 'bram', `${phase}: a round meets them`)
        assert.ok(clock - aim.seen <= 101, `${phase}: seen ${(clock - aim.seen).toFixed(0)} ms ago`)
      } else {
        assert.equal(aim.riding, 'saloon-1', phase)
        if (phase === 'sits') { assert.equal(met, null, 'in the car it is the car that is met'); assert.ok(distance(aim.at, seat) < 0.01); assert.equal(friends.round(1, [seat[0], seat[1] + 5, seat[2] + 60], down, { pos: [seat[0], seat[1] + 5, seat[2] + 8], bodyId: 5 })?.[0], 'bram') }
      }
    }
    performance.now = mono
    assert.ok(count.walks > 30 && count.open > 30 && count.enter > 30 && count.sits > 30, JSON.stringify(count))
    ok(`a passenger is shot at where they are drawn: walking to the door (${count.walks} frames), opening it (${count.open}), and in the car after`)
  }

  // A page can say it is getting out of any car: only the one they sat in, and only beside it, has a door that opens for them.
  const gets = ({ sat, far = 0, ago = 0.1 }) => {
    const car = target(shipped('saloon')), doors = carDoorsTold(() => car, groundAt), stand = beside(car, 'right', 'front'), at = [stand[0] + far, stand[1], stand[2]]
    const person = { at, yaw: 0, seed: 1 }
    for (let f = 0; f < 10; f++) doors.wear('ada', person, undefined, at, sat, DT)
    for (let t = 0; t < ago; t += DT) doors.wear('ada', person, undefined, at, undefined, DT)
    for (let f = 0; f < 90; f++) doors.wear('ada', person, { c: carWayTold('saloon-1', 'front', 'right', true, 0.1 + f * DT) }, at, undefined, DT)
    return car.state.most.frontRight ?? 0
  }
  assert.ok(gets({ sat: 'saloon-1' }) > 0.9, 'out of the car they sat in')
  assert.ok(gets({ sat: 'saloon-1', ago: 0.8 }) > 0.9, 'told of a little late')
  for (const [what, how] of [['they never sat in', { sat: undefined }], ['beside the one they sat in', { sat: 'saloon-2' }], ['a hundred metres off', { sat: 'saloon-1', far: 1000 }], ['they left long since', { sat: 'saloon-1', ago: 4 }]]) assert.equal(gets(how), 0, `nobody comes out of a car ${what}`)
  ok('only the car they sat in, and stand beside, lets them out')

  // Told of twenty seconds late, all of it is worked out in one frame: no more of it than the longest way in takes.
  let looked = 0
  const slow = target(shipped('saloon')), sample = slow.sample, counted = { ...slow, sample: () => { looked++; return sample() } }
  const steps = (since) => { looked = 0; enterCar(counted, [slow.sample().center[0] + 40, GROUND, slow.sample().center[2] + 60], 0, { seat: 'driver', side: 'right', groundAt, since }, () => {}); return looked }
  const one = steps(0.1), all = steps(20)
  assert.ok(all - one <= 90, `${all} looks at the car for a telling 20 s old, ${one} for one step`)
  ok(`a telling of any age costs ${all} looks at the car at the most`)
}

console.log('\n7. A passenger on their way to a seat that is kept for them')
{
  const DT = 1 / FPS
  /** The way in as the game runs it, beside a shared car. */
  const game = () => {
    const thing = { ref: 'saloon-1', alive: true, controls: 'drive', motor: { front: 0 } }, car = { ...target(shipped('saloon')), owner: thing }
    const feet = beside(car, 'right', 'front').map((v, k) => v + [-14, 0, 14][k]), pose = { x: feet[0] / 10, y: (GROUND + 16.5) / 10, z: feet[2] / 10, yaw: 0, pitch: 0 }
    const me = { on: true, feet: { at: feet, yaw: 0, speed: 0 }, isDown: false, carEntryPose: null, view: 'head', walk() {}, stood: null, standAt(at) { me.stood = [...at] } }
    const health = { health: 100 }, held = new Set(), log = []
    const input = { held: (code) => held.has(code), stick: [0, 0], turn: () => [0, 0], push: () => () => {}, onPointerEscape: () => () => {} }
    const run = createCarEntryRuntime({ getMe: () => me, getAlive: () => ({ riding: null, company: () => [] }), getStreetLife: () => ({ carAt: () => false, entryTargetForThing: () => car }), input, pose, playerHealth: health, kind: (_x, y) => (y < GROUND ? 1 : 0), groundUnder: () => GROUND })
    const take = () => run.takeSeat(thing, 'front', () => { log.push('sits'); return 'mounted' }, () => log.push('gives the seat back'))
    const frames = (s) => { let n = 0; for (; n < s * FPS && run.active; n++) run.frame(DT); for (let i = 0; i < 60; i++) run.frame(DT); return n / FPS }
    return { run, thing, car, me, health, held, log, take, frames }
  }
  const plain = game()
  assert.equal(plain.take(), true)
  const usual = plain.frames(9)
  assert.deepEqual(plain.log, ['sits'])

  const late = game()
  assert.equal(late.run.startForLiving(late.thing), true)
  assert.equal(late.take(), 'busy', 'the answer for a seat, with the way to the wheel begun')
  assert.equal(late.run.controller.way.seat, 'driver')
  const down = game()
  down.health.health = 0
  assert.equal(down.take(), 'busy', 'nor is one who is down sat in it')
  ok('a seat that comes in the middle of something else is refused, not sat in')

  for (const until of [0.5, 2]) {
    const lost = game()
    lost.take()
    for (let i = 0; i < until * FPS; i++) lost.run.frame(DT)
    assert.equal(lost.run.lostSeat('saloon-2'), false, 'another car\'s seat is nothing to them')
    assert.equal(lost.run.lostSeat('saloon-1'), true)
    lost.frames(4)
    assert.deepEqual(lost.log, [], 'they never sit, and give back nothing that is not theirs')
    assert.ok(!lost.run.active && lost.me.carEntryPose === null && !lost.car.state.doors.frontRight, 'on foot, the door shut')
    assert.equal(lost.run.lostSeat('saloon-1'), false)
  }
  ok('the seat lost on the way: they stop, stand outside, and the door shuts')

  // Nothing left, wherever that is on the way: the body lies where it was seen, and not up to 9.5 m off where they set out.
  const lay = {}
  for (const phase of ['approach', 'open', 'enter']) {
    const shot = game(), from = [...shot.me.feet.at]
    shot.take()
    let was = null
    for (let i = 0; i < 9 * FPS && (shot.run.controller.phase !== phase || (phase === 'approach' && i < FPS / 2)); i++) { shot.run.frame(DT); was = [...shot.me.carEntryPose.at] }
    assert.equal(shot.run.controller.phase, phase)
    shot.me.stood = null; shot.health.health = 0
    shot.run.frame(DT)
    const door = beside(shot.car, 'right', 'front'), at = shot.me.stood
    assert.ok(!shot.run.active && shot.me.carEntryPose === null && at, `${phase}: they are put somewhere`)
    if (phase === 'approach' || phase === 'open') assert.ok(distance(at, was) < 1.5, `${phase}: ${distance(at, was).toFixed(1)} cells from where they were seen`)
    else assert.ok(distance(at, door) < 8 && Math.abs(at[1] - GROUND) < 0.1, `${phase}: ${distance(at, door).toFixed(1)} cells from the door they went in by`)
    lay[phase] = distance(at, from)
  }
  assert.ok(lay.approach > 3 && lay.open > 15, JSON.stringify(lay))
  ok(`shot down on the way, they lie where they were seen: ${Object.entries(lay).map(([k, v]) => `${k} ${(v / 10).toFixed(1)} m`).join(', ')} from where they set out`)

  const code = actions.codeOf('vehicle'), pad = game()
  pad.held.add(code); pad.take()
  let quick = 0
  const goes = () => { pad.run.frame(DT); quick += DT }
  while (pad.run.controller.phase === 'approach') goes()
  const heldOn = game()
  heldOn.held.add(code); heldOn.take()
  assert.ok(Math.abs(heldOn.frames(9) - usual) < 0.02, 'the button that sent them, still held, is no hurry')
  pad.held.delete(code); goes(); pad.held.add(code)
  quick += pad.frames(9)
  assert.deepEqual(pad.log, ['sits'])
  assert.ok(quick < usual - 0.3, `${quick.toFixed(2)} s after ${usual.toFixed(2)}`)
  ok(`a pad's button again on the way is a hurry, as the key's is: ${quick.toFixed(1)} s for ${usual.toFixed(1)}`)
}
console.log(`\ncar ways in: ${passed} checks passed`)

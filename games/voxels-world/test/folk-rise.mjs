// Knocked down by a car, and up again (#1405), on a street with its walkers and a real core: they lie where the ragdoll
// lies, get up there once no car is in the way, and walk on from there. The street held their route meanwhile, where it
// used to walk it without them, and put them back metres further on.
//
//   node games/voxels-world/test/folk-rise.mjs
import assert from 'node:assert/strict'
import { runDrivewaySim, yawQuat } from '../../../kits/test/driveway.mjs'
import { read } from '../../../engine/page/told.ts'
import { strikePedestrians } from '../../../engine/page/vehicle-pedestrian.ts'
import { createWasmRagdollCallbacks, RagdollLiveController, raycastFolkBones, resolveShotImpact } from '../../../engine/page/ragdoll-live.ts'
import { BONE, RAGDOLL_MODE, poseToLimbTransforms } from '../../../engine/page/ragdoll-bridge.ts'
import { RISES, roomToStand } from '../../../kits/characters/character-rise.ts'
import { createAnimInstance, stepCharacterAnim } from '../../../kits/characters/character-anim.ts'
import { limbRigFor } from '../../../kits/characters/character-ik.ts'
import { player } from '../../../kits/test/motion/cast.mjs'
import { createFolkKnockback } from '../places/sf/main/combat-knockback.ts'
import { createFolkRise, gettingUp } from '../places/sf/main/folk-rise.ts'
import { POLICE_SEED_BASE } from '../src/police.ts'

let checks = 0
const ok = (what) => { checks++; console.log(`  ok  ${what}`) }
const DT = 1 / 60, V = 50 / 0.36
/** The pace of an easy walk (cells a second). */
const WALKS = 14
const far = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
/** Whether somebody drawn there has a car 42 by 20, along x at `x`, `z` or across it, over them: told by the car itself and not by the street. */
const inCar = (at, x, z, across = false) => Math.abs(at[0] - x) < (across ? 10 : 21) + 1 && Math.abs(at[2] - z) < (across ? 21 : 10) + 1

/** The game's own way of striking people (combat-knockback.ts), with nothing of the fight around it. */
const knocks = (limp, folkRise, live, limbs, police = null, folkSeen = new Map()) => createFolkKnockback({
  limp, folkRise, ragdolls: () => live, limbs, markShot() {}, emitGunshotShock() {},
  deps: {
    far: false, query: new URLSearchParams(), view: () => ({ eye: [0, 0, 0] }), folkSeen, shotFolkSeeds: new Set(),
    blockIfShielded: () => false, getPoliceFeat: () => police, getGroundTrails: () => null, groundUnder: () => 0, raycastFolkBones, resolveShotImpact, BONE, RAGDOLL_MODE,
  },
})

/** One walker run down at 50 km/h. `drives(t, hit)` is how fast the car goes `t` seconds after it struck them (NaN: the
 * frame's own), `parks(t)` whether it stands where they lay when it stopped, `again` strikes them once more as they get up,
 * `way` turns the blow (radians), from `slides` on the car goes sideways, `asks` is how often more the street is asked for its people in a frame, and with `crowd` false nothing but their route moves the walkers.
 * What was drawn of them, frame by frame. */
async function struck({ speed = V, drives = () => speed, parks = null, seconds = 9, again = null, occupied = true, way = 0, slides = Infinity, crowd = true, asks = 0 } = {}) {
  const cx = 700, cz = 4070, along = yawQuat(1, 0), sideways = yawQuat(0, 1), body = { size: [42, 16, 20], com: [21, 8, 10] }
  const limp = new Map(), live = new RagdollLiveController(), told = []
  let time = 0, rise, streetNow = null
  const others = []
  await runDrivewaySim({
    cx, cz, crowd, walks: [-6, -4, -2, 0, 2, 4, 6].map((k, i) => [100 + 2 * i, 101 + 2 * i, 0, 100, cx + k, cz - 240, cx + k, cz + 240]),
    makeCar: (fy) => ({ id: 44, alive: true, controls: 'drive', size: body.size, motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx - 460, fy + 8, cz], front: [1, 0, 0], com: body.com } }),
    more: (core) => {
      rise = createFolkRise({
        limp, ragdolls: () => live, now: () => time,
        ground: (x, _y, z) => core.feet_at(Math.round(x), Math.round(z)),
        clear: (at, lying) => roomToStand((x, y, z) => core.world_kind(x, y, z), at, lying),
        carAt: (...a) => streetNow?.carAt(...a) ?? false,
      })
      return { lying: (seed) => rise.lying(seed) }
    },
  }, async ({ core, car, fy, step, view, alive, street }) => {
    streetNow = street
    if (!occupied) { alive.riding = null; alive.left = car }
    const callbacks = createWasmRagdollCallbacks(core)
    const { knockByVehicle } = knocks(limp, rise, live, callbacks)
    const advance = () => {
      const words = core.bodies_advance(DT)
      live.ingestPoses(read(new Uint32Array(core.memory.buffer, core.bodies_words(), words)).poses, DT)
    }
    let list = []
    for (let f = 0; f < 60; f++) { advance(); list = step(DT) }
    const found = list.find((p) => p.lod === 1 && (p.walking ?? 0) > 0.5 && Math.abs(p.at[2] - cz) < 120)
    const seed = found.seed, meet = [found.at[0], found.at[2] - Math.cos(found.yaw) * found.pace * 0.3]
    let x = meet[0] - 21 - speed * 0.3, z = meet[1], hit = NaN, twice = false, v = speed, parked = null
    for (let f = 0; f < (seconds + 0.5) / DT; f++) {
      time = 100 + f * DT
      const t = time - hit
      if (!Number.isNaN(hit)) v = drives(t, v)
      const fromPos = [x, fy + 8, z]
      x += v * DT
      const lies = live.poseFor(seed)
      if (parks?.(t) && lies) { parked ??= [lies.pelvisPos[0], lies.pelvisPos[2]]; [x, z] = parked; v = 0; fromPos[0] = x; fromPos[2] = z }
      const across = t >= slides, rot = across ? sideways : along
      car._where.at = [x, fy + 8, z]; car._where.front = across ? [0, 0, 1] : [1, 0, 0]
      car.state.speed = across ? 0 : v; car.state.horizontalSpeed = Math.abs(v)
      view.eye = [meet[0] - 120, fy + 30, cz]
      strikePedestrians(body, { fromPos, toPos: car._where.at, fromRot: rot, toRot: rot }, DT, list, (p, impulse) => {
        if (p.seed !== seed) return
        if (Number.isNaN(hit)) hit = time
        const c = Math.cos(way), s = Math.sin(way)
        knockByVehicle(p, [impulse[0] * c - impulse[2] * s, impulse[1], impulse[0] * s + impulse[2] * c])
      })
      if (again !== null && !twice && rise.rises(seed) && t > again) { twice = true; knockByVehicle(list.find((q) => q.seed === seed), [900, 200, 0]) }
      await Promise.resolve(); await Promise.resolve()
      advance()
      rise.step()
      const were = new Map(list.map((q) => [q.seed, [...q.at]]))
      list = step(DT)
      for (let k = 0; k < asks; k++) list = step(0)
      for (const q of list) if (q.seed !== seed && were.has(q.seed) && q.walking > 0.5) others.push({ t: time - hit, pace: q.pace, goes: far(q.at, were.get(q.seed)) / DT, doing: q.activity, running: q.running })
      const p = list.find((q) => q.seed === seed), pose = live.poseFor(seed), up = rise.drawn(seed)
      assert.ok(p, 'the street keeps them while they are down')
      if (up) assert.ok(!pose, 'whoever is getting up has no ragdoll any more, for a blast to have them cover themselves')
      if (Number.isNaN(hit)) continue
      const state = up ? 'up' : limp.has(seed) ? 'down' : 'walks'
      // Where their hips are on the ground, as far as one can tell: the ragdoll's, then the rise's place.
      // Where the take that is drawn has its hips as it begins.
      const take = up?.on && RISES[up.on], c = Math.cos(up?.yaw ?? 0), sn = Math.sin(up?.yaw ?? 0)
      const begins = take ? [up.at[0] + c * take.hips[0] - sn * take.hips[1], 0, up.at[2] + sn * take.hips[0] + c * take.hips[1]] : null
      told.push({ t: time - hit, state, begins, drawn: state === 'down' ? null : up ? gettingUp({ ...p, at: [...p.at] }, up) : { ...p, at: [...p.at] }, at: state === 'down' ? [...pose?.pelvisPos ?? p.at] : up?.at ?? up?.feetPos ?? [...p.at], street: [...p.at], yaw: p.yaw, rise: up ? (up.at ?? up.feetPos) : null, walking: p.walking ?? 0, pace: p.pace ?? 0, pen: inCar(up?.at ?? up?.feetPos ?? p.at, x, z, across), car: [x, 0, z], seen: street.carAt(x, fy, z, 1), v })
    }
  })
  const first = (state, from = 0) => told.findIndex((s, i) => i >= from && s.state === state)
  return { told, others, first, at: (state, from) => told[first(state, from)] }
}

/** From the frame they were struck to walking again nobody jumps: not as the ragdoll lets go, nor as the rise does. */
function flows(r, what) {
  const { told } = r
  for (let i = 1; i < told.length; i++) {
    const a = told[i - 1], b = told[i], step = far(a.street, b.street)
    if (b.begins) {
      const lay = told.slice(0, i).findLast((s) => s.state === 'down').at
      if (!a.begins) assert.ok(far(lay, b.begins) < 1.5, `${what}: the rise begins ${far(lay, b.begins).toFixed(1)} cells from where they lay, at ${b.t.toFixed(2)} s`)
      else assert.ok(far(a.begins, b.begins) < WALKS * DT, `${what}: they shoot off at ${(far(a.begins, b.begins) / DT).toFixed(0)} cells a second as they get up`)
    }
    if (b.state === 'walks') assert.ok(step < 42 * DT + 0.35, `${what}: ${step.toFixed(2)} cells in a frame at ${b.t.toFixed(2)} s, ${a.state} to ${b.state}`)
    if (b.state === 'walks' && a.state === 'up') {
      assert.ok(far(b.street, a.rise) < 1 && Math.abs(b.street[1] - a.rise[1]) < 0.6, `${what}: the street has them ${far(b.street, a.rise).toFixed(2)} cells from where they stood up, ${Math.abs(b.street[1] - a.rise[1]).toFixed(2)} higher or lower`)
    }
  }
}

console.log('1. The car drives on')
for (const occupied of [true, false]) {
  const r = await struck({ occupied }), down = r.at('down'), up = r.at('up'), walks = r.at('walks', r.first('up')), who = occupied ? 'driven' : 'nobody in it'
  assert.ok(down && up && walks, `${who}: down, up and on their way (${[...new Set(r.told.map((s) => s.state))]})`)
  const lay = r.told[r.first('up') - 1]
  assert.ok(up.t > 1 && up.t < 8, `${who}: gets up at ${up.t.toFixed(1)} s`)
  assert.ok(walks.t - up.t > 1.2 && walks.t - up.t < 2, `${who}: the rise takes ${(walks.t - up.t).toFixed(2)} s`)
  assert.ok(far(lay.at, up.rise) < 8, `${who}: they get up ${far(lay.at, up.rise).toFixed(1)} cells from where they lie`)
  for (const s of r.told) if (s.state === 'down' && s.t > 0.1) assert.ok(far(s.street, s.at) < 4, `${who}: the street has them where they lie at ${s.t.toFixed(2)} s (${far(s.street, s.at).toFixed(1)} cells off)`)
  flows(r, who)
  const last = r.told.at(-1)
  assert.ok(last.walking > 0.5 && far(last.street, walks.street) > 3, `${who}: and walks on (${far(last.street, walks.street).toFixed(1)} cells)`)
  ok(`${who}: down ${far(down.at, lay.at).toFixed(0)} cells on, up at ${up.t.toFixed(1)} s where they lie, walking at ${walks.t.toFixed(1)} s with no jump`)
}

console.log('2. The car stops where they lie')
{
  // Over them for good, and for five seconds.
  for (const goes of [Infinity, 5]) {
    const r = await struck({ parks: (t) => t > 1.2 && t < goes, drives: (t) => t < 1.2 ? V : t < goes ? 0 : 60, seconds: 16 }), up = r.at('up'), who = goes === 5 ? 'it goes after 5 s' : 'it stays'
    const stood = r.told.filter((s) => s.t > 1.4 && s.t < Math.min(goes, 10))
    assert.ok(stood.every((s) => s.seen), `${who}: the street knows the car that stands there`)
    assert.ok(up, `${who}: gets up`)
    const clear = r.told.filter((s) => s.state !== 'down').every((s) => !s.pen)
    assert.ok(clear, `${who}: they stand up beside the car, not in it`)
    flows(r, who)
    const rose = r.told.filter((s) => s.begins)
    ok(`${who}: up at ${up.t.toFixed(1)} s, ${far(up.car, up.rise).toFixed(0)} cells from its middle, ${far(rose[0].begins, rose.at(-1).begins).toFixed(1)} of them as they got up`)
  }
}

console.log('3. A car comes to where they lie')
for (const v of [30, 60, 140]) {
  // Back along the way it went, over them, from when they would have got up.
  const r = await struck({ drives: (t) => t < 1.4 ? V : t < 1.6 ? 0 : -v, seconds: 14 }), up = r.at('up')
  assert.ok(up, `${v}: gets up`)
  const met = r.told.filter((s) => s.state !== 'down' && s.pen)
  assert.equal(met.length, 0, `${v} cells/s: the car went through them ${met.length} frames as they got up (at ${met[0]?.t.toFixed(2)} s)`)
  flows(r, `${v} cells/s`)
  ok(`at ${(v * 0.36).toFixed(0)} km/h: up at ${up.t.toFixed(1)} s, the car ${far(up.car, up.rise).toFixed(0)} cells off`)
}

for (const v of [60, 140]) {
  // Turned round sooner, and on its way back already when they would have got up. At speed it was no car to them, and they stood up into it.
  const r = await struck({ drives: (t) => t < 1 ? V : -v, seconds: 14 }), back = r.told.find((s) => s.t > 1 && s.car[0] < r.at('down').at[0] - 40)
  const again = r.told.filter((s, i) => s.state === 'down' && r.told[i - 1]?.state === 'up')
  assert.equal(again.length, 0, `${v} cells/s: they got up into it (at ${again[0]?.t.toFixed(2)} s)`)
  assert.ok(r.at('up').t > back.t - 0.5, `${v} cells/s: up at ${r.at('up').t.toFixed(1)} s, the car by at ${back.t.toFixed(1)}`)
  flows(r, `${v} cells/s, on its way back`)
  ok(`on its way back at ${(v * 0.36).toFixed(0)} km/h: up at ${r.at('up').t.toFixed(1)} s, once it is by`)
}

{
  // The same with the car broadside, sliding: it goes nowhere forwards. They stood up into that one.
  const v = 60, r = await struck({ drives: (t) => t < 1 ? V : -v, slides: 1, seconds: 14 }), met = r.told.filter((s) => s.state !== 'down' && s.pen)
  const again = r.told.filter((s, i) => s.state === 'down' && r.told[i - 1]?.state === 'up')
  assert.ok(r.told.some((s) => s.state === 'down' && s.pen), 'it slides over where they lie')
  assert.equal(again.length + met.length, 0, `sideways: they got up into it (at ${(again[0] ?? met[0])?.t.toFixed(2)} s)`)
  flows(r, 'sideways')
  ok(`sliding sideways at ${(v * 0.36).toFixed(0)} km/h: up at ${r.at('up').t.toFixed(1)} s, once it is by`)
}

console.log('4. Struck again while getting up')
{
  const r = await struck({ again: 0, seconds: 12 }), up = r.first('up'), down = r.first('down', up), twice = r.first('up', down), walks = r.first('walks', twice)
  assert.ok(up > 0 && down > up && twice > down && walks > twice, `down, up, down, up, on (${up}, ${down}, ${twice}, ${walks})`)
  assert.ok(far(r.told[down].at, r.told[down - 1].rise) < 8, `they fall from where they were getting up (${far(r.told[down].at, r.told[down - 1].rise).toFixed(1)} cells off: ${r.told.slice(down - 2, down + 3).map((s) => `${s.state} ${s.at.map((v) => v.toFixed(1))}`).join(' | ')})`)
  flows(r, 'struck again')
  ok('they go down from where they stood, and get up again')
}

console.log('5. Somebody left lying on a car')
{
  // A car 46 by 20 at the origin, 12 high, and somebody on its bonnet who does not move.
  let time = 0
  const pushes = [], limp = new Map([[7, { age: 0, ko: false, token: 1, at: [18, 14, 3] }]])
  const pose = poseToLimbTransforms({ id: 1, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: [18, 14, 3], missingLimbs: 0, bones: Array(13).fill([0.5, 0.5, -0.5, 0.5]) })
  const rise = createFolkRise({
    limp, now: () => time, ground: () => 0, clear: () => true,
    ragdolls: () => ({ poseFor: () => pose, isKnockedOut: () => false, release: () => { pushes.push('up') }, nudge: (_seed, push) => { pushes.push(push) } }),
    carAt: (x, _y, z, r) => Math.abs(x) < 23 + r && Math.abs(z) < 10 + r,
  })
  for (; time < 0.7; time += DT) rise.step()
  assert.equal(pushes.length, 0, 'they lie there a moment')
  for (; time < 1; time += DT) rise.step()
  assert.equal(pushes.length, 1)
  assert.ok(Math.abs(pushes[0][0]) < 2600 * 0.95 || pushes[0][0] > 0, 'off the nearest side')
  const [px, , pz] = pushes[0], out = Math.hypot(px, pz), reach = (d) => Math.abs(18 + px / out * d) >= 24 || Math.abs(3 + pz / out * d) >= 11
  assert.ok(reach(9), `the push is the short way off the car (${(px / out).toFixed(2)}, ${(pz / out).toFixed(2)})`)
  assert.ok(!pushes.includes('up'), 'nobody stands up on a car')
  ok('they roll off it by the short way, and do not stand up on it')
}

console.log('6. Somebody left leaning on a car')
{
  // The same car. Their hips are on the road before its nose, their chest and head on the bonnet.
  const lean = (hips, chest, head, carAt = (x, _y, z, r) => Math.abs(x) < 23 + r && Math.abs(z) < 10 + r) => {
    let time = 0
    const did = [], limp = new Map([[7, { age: 0, ko: false, token: 1, at: hips }]])
    const pose = poseToLimbTransforms({ id: 1, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: hips, missingLimbs: 0, bones: Array(13).fill([0.5, 0.5, -0.5, 0.5]) })
    pose.limbs[BONE.Chest].com = chest; pose.limbs[BONE.Head].com = head
    const rise = createFolkRise({
      limp, now: () => time, ground: () => 0, clear: () => true, carAt,
      ragdolls: () => ({ poseFor: () => pose, isKnockedOut: () => false, release: () => { did.push('up') }, nudge: (_seed, push) => { did.push(push) } }),
    })
    for (; time < 20 && did.at(-1) !== 'up'; time += DT) rise.step()
    return { did, time }
  }
  const on = lean([27, 4, 0], [23, 8, 0], [19, 10, 0]), [first] = on.did
  assert.ok(first !== 'up' && first[0] > 0 && Math.abs(first[2]) < first[0], `they slide off over its nose before they get up (${JSON.stringify(on.did.slice(0, 2))})`)
  assert.ok(on.did.at(-1) === 'up' && on.time < 12, 'and get up in the end if they cannot')
  const beside = lean([30, 2, 0], [35, 2, 0], [39, 2, 0])
  assert.deepEqual(beside.did, ['up'], 'lying before it, they just get up')
  ok('they slide off it first, and nobody is kept down by it')
}

console.log('7. A car stands too near for their feet')
{
  // Lying half under its flank, with no room to stand nearer than 8 cells off. They shot over the road in a third of a second as the ragdoll let go.
  let time = 0
  const hips = [0, 2, 6], did = [], limp = new Map([[7, { age: 0, ko: false, token: 1, at: hips }]])
  const pose = () => poseToLimbTransforms({ id: 1, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: [...hips], missingLimbs: 0, bones: Array(13).fill([0.5, 0.5, -0.5, 0.5]) })
  const rise = createFolkRise({
    limp, now: () => time, ground: () => 0, clear: () => true, carAt: (x, _y, z, r) => Math.abs(x) < 23 + r && Math.abs(z) < 10 + r,
    // (A push slides them as far as it would on a road.)
    ragdolls: () => ({ poseFor: pose, isKnockedOut: () => false, release: () => { did.push('up') }, nudge: (_seed, push) => { did.push(push); const v = Math.hypot(push[0], push[2]); hips[0] += push[0] / v * 5; hips[2] += push[2] / v * 5 } }),
  })
  for (; time < 20 && did.at(-1) !== 'up'; time += DT) rise.step()
  assert.ok(did.length > 1 && did.at(-1) === 'up' && did.slice(0, -1).every((push) => push[2] > 0), `they roll away from it, then get up (${JSON.stringify(did)})`)
  time += DT / 2
  const up = rise.drawn(7), at = rise.lying(7).at
  assert.ok(Math.hypot(up.at[0] - at[0], up.at[2] - at[2]) < 7, 'and have no more than a step to go as they do')
  ok('they roll clear of it first')
}

/** Somebody who lies as told, frame by frame, for `seconds`: what the controller does with them. */
const lain = (hips, { seconds = 12, ko = false, ground = () => 0, carAt = () => false, during = () => {}, falls = undefined, told = () => true } = {}) => {
  let time = 0
  const did = [], limp = new Map([[7, { age: 0, ko, token: 1, at: [...hips] }]])
  const pose = () => poseToLimbTransforms({ id: 1, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: [...hips], missingLimbs: 0, bones: Array(13).fill([0.5, 0.5, -0.5, 0.5]) })
  const rise = createFolkRise({
    limp, now: () => time, ground, clear: () => true, carAt, falls,
    ragdolls: () => ({ poseFor: () => (told() ? pose() : undefined), isKnockedOut: () => false, release: () => { did.push(['up', time]) }, nudge: (_seed, push) => { did.push([push, time]) } }),
  })
  for (; time < seconds; time += DT) { during(time, hips); rise.step() }
  return { did, rise, limp, time: () => time }
}

console.log('8. Who does not get up yet, or at all')
{
  const plain = lain([0, 2, 0]), [[, when]] = plain.did
  assert.deepEqual(plain.did.map((d) => d[0]), ['up'], 'somebody who lies on the road gets up once')
  // Shoved three cells by a car in the one frame they would have got up in, after a second and more of rest.
  const shoved = lain([0, 2, 0], { during: (t, hips) => { if (Math.abs(t - when) < DT / 2) hips[0] = 3 } })
  assert.ok(shoved.did[0][1] > when + 0.8, `shoved at ${when.toFixed(2)} s they lie still again first (up at ${shoved.did[0][1].toFixed(2)})`)
  const creeps = lain([0, 2, 0], { during: (_t, hips) => { hips[0] += 2.5 * DT } })
  assert.ok(creeps.did.length === 1 && Math.abs(creeps.did[0][1] - when) < 0.1, 'a slow creep down a hill keeps nobody down')
  ok('moved by a car they wait again, creeping they do not')
  // By their hands from a roof's edge, quite still, and then down on the road under it.
  const hangs = lain([0, 50, 0], { during: (t, hips) => { if (t > 6) hips[1] = 2 } })
  assert.ok(hangs.did.length === 1 && hangs.did[0][1] > 6.8, `nobody gets up on the road from a roof's edge over it (${JSON.stringify(hangs.did)})`)
  const fence = lain([0, 9, 0])
  assert.ok(typeof fence.did[0][0] !== 'string' && fence.did.at(-1)[0] === 'up' && fence.did.at(-1)[1] < 8, 'over a fence they slide off it, and are not left there')
  ok('who hangs from an edge waits for the ground')
  assert.deepEqual(lain([0, 2, 0], { ko: true }).did, [], 'nobody knocked out gets up, though a new ragdoll was made for them')
  // An officer whom a car killed, with the police's own count of who is down.
  const downs = new Set(), limp = new Map(), officer = POLICE_SEED_BASE + 1, live = { poseFor: () => undefined, isKnockedOut: () => false, forget() {}, release() {}, onHitOrBlast: async () => true }
  const police = { onOfficerHit: (seed, _damage, fatal) => { if (fatal) downs.add(seed); return true }, officerDown: (seed) => downs.has(seed), reportCrime: () => true }
  const { knockByVehicle } = knocks(limp, { rises: () => false, stop() {} }, live, {}, police)
  knockByVehicle({ seed: officer, at: [0, 0, 0], yaw: 0 }, [900, 100, 0])
  knockByVehicle({ seed: 7, at: [0, 0, 0], yaw: 0 }, [900, 100, 0])
  assert.deepEqual([limp.get(officer).ko, limp.get(7).ko], [true, false], 'an officer killed by a car stays down, and a walker need not')
  ok('who is knocked out or killed stays down')
  {
    // Knocked out for half a minute, with no body left in the world, and a blast too weak to fell anybody. The one made
    // for them stood there, was up again at once, and walked off.
    const made = [], out = new RagdollLiveController(), lies = new Map([[7, { age: 29.5, ko: true, token: 1, at: [0, 2, 0] }]])
    const there = new Set()
    const mover = { ragdollSpawn: () => (made.push(made.length + 1), there.add(made.length), made.length), ragdollHit: () => true, ragdollRemove: (id) => { there.delete(id) }, onSettled: (seed) => lies.delete(seed) }
    const bones = Array(13).fill([0.5, 0.5, -0.5, 0.5]), row = (id, mode) => ({ id, mode, pelvisPos: [0, 2, 0], missingLimbs: 0, bones })
    const { knock } = knocks(lies, { rises: () => false, stop() {} }, out, mover, null, new Map([[7, { seed: 7, at: [0, 0, 0], yaw: 0 }]]))
    const blast = async (power, mode) => { knock([20, 2, 0], 40, power); for (let k = 0; k < 8; k++) await Promise.resolve(); out.ingestPoses([row(made.length, mode)], DT) }
    await out.onHitOrBlast(7, [0, 0, 0], [900, 0, 0], BONE.Chest, mover, { ko: true })
    out.ingestPoses([row(1, RAGDOLL_MODE.FullRagdoll)], DT)
    for (const power of [4, 60]) {
      if (lies.has(7)) lies.get(7).age = 29.5
      await blast(power, RAGDOLL_MODE.Locomotion)
      assert.ok(lies.get(7)?.ko && out.isKnockedOut(7), `nobody knocked out walks off after a blast of ${power}`)
      if (power === 4) assert.equal(out.poseFor(7)?.mode, RAGDOLL_MODE.FullRagdoll, 'nor stands up in a weak one')
    }
    assert.equal(made.length, 2, 'a strong one throws them again')
    assert.deepEqual([...there], [2], 'and not with the old one still lying in the new')
    ok('who is knocked out stays so, however long they have lain there')
  }
  {
    // Thirteen officers run down in one moment: there is room for twelve, and the first must go before the world has even
    // said which body is theirs. It lay there unseen for half a minute, for a car to hit.
    const replies = [], bodies = new Set(), many = new RagdollLiveController(), limpNow = new Map(), fallen = new Set()
    const mover = { ragdollSpawn: () => new Promise((done) => replies.push(done)), ragdollHit: () => true, ragdollRemove: (id) => bodies.delete(id) }
    const law = { onOfficerHit: (seed) => { fallen.add(seed); return true }, officerDown: (seed) => fallen.has(seed), reportCrime: () => true }
    const { knockByVehicle } = knocks(limpNow, { rises: () => false, stop() {} }, many, mover, law)
    for (let k = 0; k < 13; k++) knockByVehicle({ seed: POLICE_SEED_BASE + k, at: [k * 10, 0, 0], yaw: 0 }, [900, 100, 0])
    for (const [k, done] of replies.entries()) { bodies.add(k + 1); done(k + 1) }
    for (let k = 0; k < 20; k++) await Promise.resolve()
    assert.equal(limpNow.size, 12)
    assert.equal(bodies.size, 12, 'nobody is left in the world whom nobody knows')
    ok('who makes room for another is gone from the world too')
  }
  {
    // The ground goes as they get up, and the core never tells of the fall. They stood there for 24 s, and nobody else could fall in their place.
    let gone = false, falls = 0
    const never = lain([0, 2, 0], { seconds: when + 4, ground: () => (gone ? -40 : 0), during: (t) => { gone = t > when + 0.3 }, falls: () => { falls++ }, told: () => !falls })
    assert.deepEqual([falls, never.limp.size, never.did.length], [1, 0, 2], 'they fall once, and are let go when nothing comes of it')
    assert.ok(never.did[1][1] - when < 1.5, `and not ${(never.did[1][1] - when).toFixed(1)} s later`)
    ok('who falls as they get up, and of whom the core never tells, is not left standing there')
  }
  // The world is reset, or its worker lost, in the middle of a rise: nobody is limp, and the frames stop asking.
  const reset = lain([0, 2, 0], { seconds: when + 0.5 })
  assert.ok(reset.rise.rises(7) && reset.rise.drawn(7) && reset.rise.lying(7))
  reset.limp.clear()
  assert.deepEqual([reset.rise.rises(7), reset.rise.drawn(7), reset.rise.lying(7)], [false, null, null], 'nobody goes on getting up after a reset')
  ok('a reset ends it')
}

const longest = Math.max(...Object.values(RISES).map((r) => r.seconds))
assert.ok(longest < 2)
console.log('9. Up, and on their way')
{
  // Drawn as the street tells it. They went sideways and backwards along their route with both shoes sliding, up to 172
  // degrees from the way they faced, and a shoe held through the turn jumped 12 cm as it was let go.
  const deg = (v) => (v * 180 / Math.PI).toFixed(0), rig = limbRigFor(player), most = { aside: 0, crawls: 0, slips: 0, steps: 0, jump: 0, pace: 0, turn: 0 }
  for (let k = 0; k < 8; k++) {
    const r = await struck({ way: k * Math.PI / 4, asks: k % 3 }), from = r.first('up'), leaves = r.first('walks', from), inst = createAnimInstance(player), drawn = []
    for (const s of r.told.slice(from, leaves + 90)) {
      stepCharacterAnim(inst, { ...s.drawn, time: 100 + s.t }, [700, 150, 4070], 100 + s.t)
      const m = inst.model, w = inst.worldMats
      const at = (n) => [0, 1, 2].map((i) => m[i] * w[n * 16 + 12] + m[4 + i] * w[n * 16 + 13] + m[8 + i] * w[n * 16 + 14] + m[12 + i])
      drawn.push({ ...s, faces: inst.facing, feet: [at(rig.legL[2]), at(rig.legR[2])] })
    }
    let turned = 0
    for (let i = leaves - from; i < drawn.length; i++) {
      const [z, a, b] = drawn.slice(i - 2, i + 1), goes = far(a.street, b.street) / DT, by = Math.atan2(b.street[0] - a.street[0], a.street[2] - b.street[2]) - b.faces
      // What their steps do not account for: how fast the shoes slip over the road. (Coming round at a crawl they may be half
      // a right angle off for a moment, and nobody sees it. In the first frame a wall they got up beside may move them.)
      if (i > leaves - from) most.slips = Math.max(most.slips, 2 * goes * Math.abs(Math.sin(by / 2)))
      else most.steps = Math.max(most.steps, goes * DT)
      if (i > leaves - from && goes > 2) { const k = goes > 7 ? 'aside' : 'crawls'; most[k] = Math.max(most[k], Math.abs(Math.atan2(Math.sin(by), Math.cos(by)))) }
      if (b.walking > 0.5 && i > leaves - from) most.pace = Math.max(most.pace, Math.abs(b.pace - goes))
      turned += Math.atan2(Math.sin(b.faces - a.faces), Math.cos(b.faces - a.faces))
      // (The two frames that hold that first one: along the road, seen from where they stand. How far they are moved is measured above.)
      const own = i <= leaves - from + 1 ? (d, f, k) => d.feet[f][k] - (k === 1 ? 0 : d.street[k]) : (d, f, k) => d.feet[f][k]
      for (const f of [0, 1]) most.jump = Math.max(most.jump, Math.hypot(...[0, 1, 2].map((k) => own(b, f, k) - 2 * own(a, f, k) + own(z, f, k))))
    }
    most.turn = Math.max(most.turn, Math.abs(turned))
    assert.ok(far(drawn.at(-1).street, r.told[leaves].street) > 6, `thrown ${k}: they get going (${far(drawn.at(-1).street, r.told[leaves].street).toFixed(1)} cells)`)
  }
  assert.ok(most.turn > 2, `some have to turn about (${deg(most.turn)} degrees)`)
  assert.ok(most.aside < 0.35, `they go the way they face (${deg(most.aside)} degrees off it)`)
  assert.ok(most.crawls < 1.05 && most.slips < 5, `coming round at a crawl too, near enough (${deg(most.crawls)} degrees off it, shoes slipping at ${most.slips.toFixed(1)} cells a second)`)
  assert.ok(most.steps < 0.6, `and set off from where they got up (${most.steps.toFixed(2)} cells away)`)
  assert.ok(most.jump < 0.6, `and no shoe jumps (${most.jump.toFixed(2)} cells in a frame)`)
  assert.ok(most.pace < 3, `with the steps that take them there (told ${most.pace.toFixed(1)} cells a second off)`)
  ok(`thrown eight ways they walk the way they face, slipping at ${most.slips.toFixed(1)} cells a second at the most, and come round to their route by up to ${deg(most.turn)}`)
}
{
  // The others on that street were never down. Passed or pushed aside they go faster than their route has them for a
  // moment, at its own steps, and nobody breaks into a run for it.
  const { others } = await struck(), strolls = others.filter((s) => s.doing !== 'fleeing'), quick = strolls.filter((s) => s.goes > 18)
  if (process.argv.includes('--rows')) for (const doing of new Set(others.map((s) => s.doing))) {
    const of = others.filter((s) => s.doing === doing), most = (k) => Math.max(...of.map((s) => s[k])).toFixed(1)
    console.log('  ', doing, of.length, 'steps, at most', most('goes'), 'cells/s, told', most('pace'), 'running', most('running'))
  }
  assert.ok(quick.length, 'some of the others hurry along for a moment')
  assert.ok(strolls.every((s) => s.running === 0), `nobody who was never down runs to catch up (told ${Math.max(...strolls.map((s) => s.pace)).toFixed(0)} cells a second)`)
  ok('the others keep to their own walk')
  // Nothing but their route moves them, and it goes its own way at once: so do they, and not backwards for three seconds.
  const r = await struck({ crowd: false, way: Math.PI }), from = r.first('walks', r.first('up')), later = r.told.slice(from + 30)
  const aside = later.map((s, i) => i && far(s.street, later[i - 1].street) / DT > 2 ? Math.abs(Math.atan2(Math.sin(s.yaw - Math.atan2(s.street[0] - later[i - 1].street[0], later[i - 1].street[2] - s.street[2])), Math.cos(s.yaw - Math.atan2(s.street[0] - later[i - 1].street[0], later[i - 1].street[2] - s.street[2])))) : 0)
  assert.ok(Math.max(...aside) < 0.5, `without a crowd in the core they face the way they go within half a second (${(Math.max(...aside) * 180 / Math.PI).toFixed(0)} degrees off)`)
  ok('without a crowd in the core they walk forwards too')
}
console.log('10. Past a car that stands in their way')
{
  // Left standing on their walk, its nose to them or its side. The street may be asked for its people more than once a frame.
  // Each time they chose their way again and turned by a frame's worth, and they walked on the spot two metres before it.
  // (A fence crosses that street seven metres to one side of 4070, and a court stands eleven to the other.)
  const cx = 700, cz = 4090, told = (p) => [p.seed, ...p.at, p.yaw, p.walking, p.pace, p.running, p.glance, p.activity].join(' ')
  let spot = 0, past = 0, people = 0
  for (const [name, front] of [['its nose', [0, 0, 1]], ['its side', [1, 0, 0]]]) {
    const seen = []
    for (const asks of [0, 1, 2]) await runDrivewaySim({
      cx, cz, walks: Array.from({ length: 13 }, (_, i) => 2 * i - 12).map((k, i) => [100 + 2 * i, 101 + 2 * i, 0, 100, cx + k, cz - 84, cx + k, cz + 84]),
      makeCar: (fy) => ({ id: 44, alive: true, controls: 'drive', size: [42, 16, 20], motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx, fy + 8, cz], front, com: [21, 8, 10] } }),
    }, async ({ step, view, fy, alive, car }) => {
      alive.riding = null; alive.left = car
      view.eye = [cx - 120, fy + 30, cz]
      const tracks = new Map()
      for (let f = 0; f < 20 / DT; f++) {
        const list = step(DT), now = list.map(told).join('\n')
        if (!asks) {
          seen.push(now)
          for (const p of list) if (p.lod === 1) { if (!tracks.has(p.seed)) tracks.set(p.seed, []); tracks.get(p.seed).push({ f, at: [...p.at], steps: p.walking > 0.5 ? p.pace * DT : 0 }) }
        } else assert.equal(now, seen[f], `${name}: asked ${asks + 1} times a frame the street is another after ${(f * DT).toFixed(2)} s`)
        for (let k = 0; k < asks; k++) assert.equal(step(0).map(told).join('\n'), now, `${name}: asked again at ${(f * DT).toFixed(2)} s it tells otherwise`)
      }
      for (const track of tracks.values()) {
        // Over any second: how far their steps would have taken them, and how far they got.
        let on = 0
        for (let i = 60; i < track.length; i++) {
          if (track[i].f - track[i - 60].f !== 60) continue
          const steps = track.slice(i - 59, i + 1).reduce((n, s) => n + s.steps, 0)
          if (steps > 8 && far(track[i].at, track[i - 60].at) < steps * 0.4) on += DT
        }
        spot = Math.max(spot, on); people++
        past += track.some((s) => s.at[2] < cz - 24) && track.some((s) => s.at[2] > cz + 24)
      }
    })
  }
  if (process.argv.includes('--rows')) console.log(`   ${people} people, ${past} past the car, on the spot for at most ${spot.toFixed(2)} s`)
  assert.ok(past >= 2, `some walk past it (${past} of ${people})`)
  ok('asked once a frame or three times, the street is the same')
  assert.ok(spot < 1, `nobody held up walks on the spot (${spot.toFixed(1)} s)`)
  ok(`${past} of ${people} walk past it, nobody on the spot for more than ${spot.toFixed(1)} s`)
}
console.log('11. Thrown across a car from their route')
{
  // Up again on the far side of the car from where their route is, whichever way it goes by then. They went to the car and
  // back by turns, seven or eight times in ten seconds, and slid to where their route had stopped as if they stood there.
  const cx = 700, cz = 4090
  let people = 0, back = 0, turns = 0, slid = 0, walked = 0
  for (const off of [0, 7, -7]) {
    const lying = new Map(), up = new Map(), tracks = new Map(), seen = new Set()
    await runDrivewaySim({
      cx, cz, walks: Array.from({ length: 13 }, (_, i) => 2 * i - 12).map((k, i) => [100 + 2 * i, 101 + 2 * i, 0, 100, cx + k, cz - 84, cx + k, cz + 84]),
      makeCar: (fy) => ({ id: 44, alive: true, controls: 'drive', size: [42, 16, 20], motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx, fy + 8, cz], front: [0, 0, 1], com: [21, 8, 10] } }),
      more: () => ({ lying: (seed) => lying.get(seed) ?? null }),
    }, async ({ step, view, fy, alive, car }) => {
      alive.riding = null; alive.left = car
      view.eye = [cx - 120, fy + 30, cz]
      for (let f = 0; f < 30 / DT; f++) {
        for (const p of step(DT)) {
          const side = p.at[2] - cz
          if (p.lod !== 1) continue
          if (!seen.has(p.seed) && Math.abs(side) > 25 && Math.abs(side) < 55) {
            seen.add(p.seed); up.set(p.seed, f + 180)
            lying.set(p.seed, { at: [cx + off, fy, cz - Math.sign(side) * 42], yaw: p.yaw })
          } else if (seen.has(p.seed) && !lying.has(p.seed)) {
            if (!tracks.has(p.seed)) tracks.set(p.seed, [])
            tracks.get(p.seed).push({ at: [...p.at], walks: p.walking > 0.5 })
          }
        }
        for (const [seed, at] of up) if (f === at) lying.delete(seed)
      }
    })
    for (const all of tracks.values()) {
      const track = all.slice(0, 600)
      if (track.length < 120) continue
      people++
      // About-faces within ten seconds, by how they went over a tenth of a second each time.
      let last = null, about = 0
      for (let i = 6; i < track.length; i += 6) {
        const way = [0, 2].map((k) => (track[i].at[k] - track[i - 6].at[k]) / (6 * DT)), v = Math.hypot(...way)
        if (v > 4) { if (track[i].walks) walked++; else slid++ }
        if (v < 5) continue
        if (last && way[0] * last[0] + way[1] * last[1] < -0.8 * v * Math.hypot(...last)) about++
        last = way
      }
      turns = Math.max(turns, about)
      if (about >= 3) back++
    }
  }
  if (process.argv.includes('--rows')) console.log(`   ${people} up again, ${back} to and fro (${turns} turns at most), ${slid} of ${slid + walked} tenths of a second slid standing`)
  assert.ok(people >= 12, `enough of them get up (${people})`)
  assert.equal(back, 0, `nobody goes to and fro (${back} of ${people}, ${turns} times about at most)`)
  ok(`${people} up again across the car from their route, about at most ${turns} times in ten seconds`)
  assert.ok(slid < 0.03 * walked, `they walk to where they go (${slid} of ${slid + walked} tenths of a second they slid standing)`)
  ok('and they walk there')
}
console.log(`folk-rise: ${checks} ok`)

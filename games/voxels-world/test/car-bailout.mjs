// Jumping out of a car at speed (#1405), the page's side: when the player goes and by which door, when they are let up,
// what a blow does to them, and that nothing is left over when the game ends it. (The core's side, the throw and the
// tumble, is `cargo test --lib jumps_out` and `cargo test --lib ragdoll`.)
//
//   node games/voxels-world/test/car-bailout.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createSimClock, setActiveSimClock } from '../../../engine/runtime/sim-clock.ts'
globalThis.matchMedia ??= () => ({ matches: false })
const clock = setActiveSimClock(createSimClock())
/** The world goes on by a frame, or by so many seconds. */
const tick = (s = 1 / 60) => { clock.step(s) }
const seconds = () => clock.nowMs() / 1000
const { createCarBailout, PLAYER_RAGDOLL, BAIL_LEAST_SPEED } = await import('../places/sf/main/car-bailout.ts')
const { createCarEntryRuntime } = await import('../places/sf/main/car-entry-runtime.ts')
const { computeCarEntryAnchors, doorOpenRad, rotateQuat } = await import('../../../engine/page/car-entry.ts')
const { PlayerHealth } = await import('../../../kits/combat/player-health.ts')
const { RAGDOLL_MODE, poseToLimbTransforms } = await import('../../../engine/page/ragdoll-bridge.ts')
const { placeRise, RISES, RISE_WALKS } = await import('../../../kits/characters/character-rise.ts')
let checks = 0
const ok = (what) => { checks++; console.log(`  ok  ${what}`) }
const flush = () => new Promise((r) => setTimeout(r, 0))

/** A car at `speed` cells/s along +x, and a core that answers with `answers` in turn (ids, 0 for no room). */
const jumper = (answers, { speed = 278, ground = () => 33, clear = undefined, carAt = undefined } = {}) => {
  const is = { asks: [], adopted: [], forgot: 0, removed: [], hurt: [], pose: null, at: [100, 48, 200], expected: [] }
  const thing = { id: 40, doorFL: 0, doorFR: 0 }
  const size = [46, 15, 20]
  const target = {
    id: 'living:40', powertrain: 'combustion',
    spec: { size, front: 0, seats: [[26, 3.1, 6.2]], cabin: { seat: [26, 3.1, 6.2], enclosed: true, floorY: 3.1, ceilY: 13.5, halfW: 3.4 }, kind: 'car' },
    sample: () => ({ alive: true, center: is.at, rot: [0, 0, 0, 1], speed, placeLocal: (l) => l.map((v, k) => is.at[k] + v - size[k] / 2) }),
  }
  const dolls = {
    adopt: (who, id) => { is.adopted.push([who, id]) },
    expect: (at) => { is.expected.push(at) },
    forget: () => { is.forgot++; is.pose = null },
    poseFor: () => is.pose,
  }
  const bail = createCarBailout({
    ragdolls: () => dolls, limbs: () => ({ ragdollRemove: (id) => is.removed.push(id) }), middleOf: () => is.at, ground, ...(clear ? { clear } : {}), ...(carAt ? { carAt } : {}),
    throwOut: async (b) => { is.asks.push(b); return answers.shift() ?? 0 },
    hurt: (hit) => is.hurt.push(hit),
  })
  /** Face down with the head along +x, or on the back. */
  const lie = (pelvisPos, { mode = RAGDOLL_MODE.FullRagdoll, back = false } = {}) => {
    is.pose = poseToLimbTransforms({ id: 7, mode, pelvisPos, missingLimbs: 0, bones: Array(13).fill(back ? [0.5, 0.5, -0.5, 0.5] : [-0.5, -0.5, -0.5, 0.5]) })
  }
  /** In the seat until they go or cannot. */
  const ready = async () => { let said = 'wait', frames = 0; for (; said === 'wait' && frames < 120; frames++) { tick(); said = bail.step(); await flush(); if (is.adopted.length && !is.pose) lie([...is.at]) } return { said, frames } }
  return { is, thing, target, bail, lie, ready }
}

{
  const { is, thing, target, bail, ready } = jumper([7])
  assert.equal(bail.start(thing, target), true)
  const { said, frames } = await ready()
  assert.equal(said, 'go'); assert.ok(frames / 60 < 0.25, `${frames} frames in the seat`)
  assert.deepEqual(is.adopted, [[PLAYER_RAGDOLL, 7]])
  const [{ car, off, push }] = is.asks
  assert.equal(car, 40)
  assert.ok(off[2] * push[2] > 0 && Math.abs(off[2]) > 10 && Math.abs(off[0]) < 20 && off[1] < 0, `from beside the seat, low down, and away from it (${off})`)
  assert.ok(Math.abs(push[0]) < 1e-9 && push[1] > 0, 'the push is sideways and up: the car’s own speed is added in the core, not here')
  assert.ok(Math.abs(thing.doorFL) > 0.5 && !thing.doorFR, 'by the driver’s door, which is open')
  ok(`out by the driver's door ${(frames / 60).toFixed(2)} s after the key`)
}
{
  // The core may answer before the door is wide open. It was shut from there: seen open 51 to 66 degrees, by the frame rate.
  const peaks = []
  for (const fps of [20, 60, 120]) for (const answers of [[7], [0, 7]]) {
    const { is, thing, target, bail, lie } = jumper(answers), by = answers.length > 1 ? 'doorFR' : 'doorFL'
    bail.start(thing, target)
    let most = 0, was = 0, said = 'wait', jump = 0, frames = 0
    for (; frames < 3 * fps; frames++) {
      tick(1 / fps)
      if (said === 'wait') { said = bail.step(); await flush(); if (is.adopted.length && !is.pose) lie([...is.at]); if (said === 'go') bail.out() }
      bail.frame(1 / fps)
      const now = Math.abs(thing[by])
      most = Math.max(most, now); jump = Math.max(jump, Math.abs(now - was) * fps); was = now
    }
    assert.equal(said, 'go')
    assert.ok(Math.abs(most - doorOpenRad(computeCarEntryAnchors(target.spec).door)) < 1e-6, `${fps} fps: wide open, not ${most.toFixed(3)} rad`)
    assert.deepEqual([thing.doorFL, thing.doorFR], [0, 0], `${fps} fps: shut behind them`)
    assert.ok(jump < 12, `${fps} fps: it swings, ${jump.toFixed(1)} rad/s at most`)
    peaks.push(most)
  }
  ok(`their door swings wide open, ${(peaks[0] * 180 / Math.PI).toFixed(0)} degrees, before the wind shuts it: at 20, 60 and 120 fps, by either door`)
}
{
  // The runtime reads the body once from the seat, then they go. That one look began their time out there at zero: it was
  // always "too long", and they started to get up in the air beside the car.
  const rises = (at) => at !== null && 'on' in at
  const { is, thing, target, bail, lie, ready } = jumper([7])
  bail.start(thing, target); await ready()
  assert.equal(rises(bail.pose(false)), false); bail.out()
  const began = seconds()
  let x = 100, up = null
  for (let v = 278; !up; v = Math.max(0, v - 100 / 60)) {
    tick(); x += v / 60; lie([x, 34, 200])
    const at = bail.pose(true)
    if (rises(at)) up = { at, v, after: seconds() - began }
    assert.ok(v > 0 || x < 1e4)
  }
  assert.ok(up.v < 20 && up.after > 2, `a player who wants to go gets up once they are slow (${up.v.toFixed(0)} cells/s, ${up.after.toFixed(1)} s)`)
  const air = jumper([7])
  air.bail.start(air.thing, air.target); await air.ready(); air.bail.pose(false); air.bail.out()
  for (let i = 0; i < 60; i++) { tick(); air.lie([100, 60, 200]); assert.equal(rises(air.bail.pose(true)), false, 'nobody gets up off the air') }
  const idle = jumper([7])
  idle.bail.start(idle.thing, idle.target); await idle.ready(); idle.bail.pose(false); idle.bail.out()
  for (let i = 0; i < 60 * 7; i++) { tick(); idle.lie([100 + i * 0.5, 34, 200]); assert.equal(rises(idle.bail.pose(false)), false) }
  for (let i = 0; i < 60 * 2; i++) { tick(); idle.lie([310 + i * 0.5, 34, 200]); idle.bail.pose(false) }
  assert.ok(rises(idle.bail.pose(false)) || idle.bail.pose(false) === null, 'and nobody is left to slide for ever')
  ok('they tumble until they are slow and on the ground, and only then get up')
}
{
  // Getting up is the page's to do. While it waited to be told that the ragdoll stood, a limb lost on the way, or the core
  // letting the ragdoll go, held the player on the ground for ever.
  for (const [what, then] of [
    ['the core lets the ragdoll go', (j) => { j.is.pose = null }],
    ['its last word stays', () => {}],
    ['it settles and starts to get up by itself', (j) => { j.lie([130, 36, 200], { mode: RAGDOLL_MODE.GetUp }) }],
  ]) {
    const j = jumper([7])
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    for (let i = 0; i < 30; i++) { tick(); j.lie([100 + i, 34, 200]); j.bail.pose(false) }
    then(j)
    let frames = 0
    while (j.bail.pose(false) && frames < 60 * 30) { tick(); frames++ }
    assert.ok(frames < 60 * 10, `${what}: they walk again (${(frames / 60).toFixed(1)} s)`)
    assert.deepEqual(j.is.removed, [7], `${what}: the ragdoll is taken out of the world`)
  }
  ok('whatever becomes of the ragdoll, they get up')
}
{
  // No room to stand within 13 cells of where they lie: they crawl out of there no faster than someone can, and stand in the
  // place that was looked at. Held to go, they were let go a frame short of it.
  for (const wants of [false, true]) {
    const lay = [100, 34, 200], near = (at) => Math.hypot(at[0] - lay[0], at[2] - lay[2]) < 13
    const j = jumper([7], { clear: (at, lying) => lying || !near(at) })
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    for (let i = 0; i < 60; i++) { tick(); j.lie([...lay]) ; if ('on' in j.bail.pose(false)) break }
    const want = placeRise(j.is.pose ?? poseToLimbTransforms({ id: 7, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: lay, missingLimbs: 0, bones: Array(13).fill([-0.5, -0.5, -0.5, 0.5]) }), () => 33, (at, lying) => lying || !near(at))
    const went = []
    for (let i = 0; i < 60 * 20; i++) { tick(); const at = j.bail.pose(wants || went.length > 0 && wants); if (!at) break; if ('on' in at) went.push(at.at) }
    const steps = went.slice(1).map((at, k) => Math.hypot(at[0] - went[k][0], at[2] - went[k][2]) * 60), last = went.at(-1)
    assert.ok(went.length > 60, `they get up (${went.length} frames)`)
    assert.ok(Math.max(...steps) < 14, `no faster than an easy walk (${Math.max(...steps).toFixed(0)} cells/s)`)
    assert.ok(Math.hypot(last[0] - want.at[0], last[2] - want.at[2]) < 1e-6 && !near(last), `and are let go where there is room (${Math.hypot(last[0] - want.at[0], last[2] - want.at[2]).toFixed(2)} cells from it)`)
  }
  ok('with no room where they lie they crawl out, and stand in the place that was looked at')
}
{
  // A street car that stopped over them, 46 by 20 cells, its nose past where they lie. They got up through its bonnet and
  // stood in it, and with W held could not walk off.
  for (const [back, nose] of [[false, 4], [true, 4], [false, 12], [true, 12], [false, -2], [true, -2]]) {
    const lay = [100, 34, 200], carAt = (x, _y, z, r) => Math.abs(x - (100 + nose - 23)) < 23 + r && Math.abs(z - 200) < 10 + r
    const j = jumper([7], { carAt })
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    for (let i = 0; i < 60; i++) { tick(); j.lie([...lay], { back }); if ('on' in j.bail.pose(false)) break }
    let last = null
    for (let i = 0; i < 60 * 12; i++) { tick(); const at = j.bail.pose(true); if (!at) break; if ('on' in at) last = at.at }
    assert.ok(last && !carAt(...last, 3.9), `nose ${nose} cells past them, ${back ? 'on their back' : 'face down'}: they stand clear of it (${last})`)
  }
  ok('a car that has stopped over them is crawled out from under, and they stand beside it')
}
{
  // Cars on every side of them, as far as they can crawl: they got up in the one over them. One that drives off lets them go.
  const lay = [100, 34, 200], down = async (carAt, ms) => {
    const j = jumper([7], { carAt })
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    for (let i = 0; i < 60; i++) { tick(); j.lie([...lay], { back: true }); j.bail.pose(false) }
    for (let i = 0; i < 60 * 40; i++) { tick(); const at = j.bail.pose(true); if (at && 'on' in at) return { after: i / 60, at }; ms?.(i / 60) }
    return null
  }
  // (But for the strip beside the door that they come out by.)
  const everywhere = (z) => Math.abs(Math.abs(z - 200) - 15) > 0.1
  let gone = false
  const boxed = await down((_x, _y, z) => !gone && everywhere(z), (s) => { gone = s > 3 })
  assert.ok(boxed.after > 3 && boxed.after < 3.2, `they stay down while there is nowhere to stand, and get up as there is (${boxed.after.toFixed(2)} s)`)
  const broken = await down((_x, _y, z) => everywhere(z))
  assert.ok(broken && broken.after < 13, 'nor do they lie there for ever')
  // Its nose comes over them 1.4 s from now, and off their back they can walk after 1.6 s.
  let off = 1.4 * 150
  const came = []
  await down((x, _y, z, r, s) => { const nose = 100 - 20 - off + 150 * s, tail = 100 - 66 - off; return x > tail - r && x < nose + r && Math.abs(z - 200) < 60 }, () => { off -= 150 / 60; came.push(off) })
  assert.ok(came.length > 60, `a car that will be there before they can walk off is let by first (${came.length} frames)`)
  ok('with a car wherever they could stand they stay down until there is room')
}
{
  // A street car against the driver's door, which the core knows nothing of: they were thrown out into it.
  const beside = jumper([7], { carAt: (_x, _y, z, r) => z - r < 190 })
  beside.bail.start(beside.thing, beside.target)
  assert.equal((await beside.ready()).said, 'go')
  assert.equal(beside.is.asks.length, 1, 'the core is not asked about the door that is blocked')
  assert.ok(beside.is.asks[0].push[2] > 0, 'they go by the other one')
  const out = [0, 1, 2].map((k) => beside.is.asks[0].off[k] + beside.is.at[k])
  assert.deepEqual(beside.is.expected.at(-1), out, 'and the street is told where, for their first step')
  const both = jumper([7], { carAt: (_x, _y, z) => Math.abs(z - 200) > 13 })
  both.bail.start(both.thing, both.target)
  assert.equal((await both.ready()).said, 'no')
  assert.deepEqual([both.is.asks.length, both.is.expected.at(-1)], [0, null], 'cars against both: nobody goes')
  ok('a street car against the door sends them out by the other')
}
{
  // The ragdoll's last pose is told once more from where the rise stands, so nothing but its frame of reference changes.
  for (const back of [false, true]) {
    const j = jumper([7])
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    for (let i = 0; i < 60; i++) { tick(); j.lie([100, 34, 200], { back }); j.bail.pose(false) }
    const last = j.bail.pose(true); tick(); j.lie([100, 34, 200], { back })
    const over = j.bail.pose(true); tick()
    const up = j.bail.pose(true), began = seconds()
    const [handed, next] = 'on' in over ? [last, over] : [over, up]
    assert.deepEqual(handed.limbs, last.limbs, 'the body lies as it lay')
    assert.deepEqual([handed.feetPos, handed.yaw], [[...next.at], next.yaw], 'in the frame the rise begins in')
    assert.equal(next.on, back ? 'supine' : 'prone')
    assert.ok(Math.hypot(next.at[0] - 100, next.at[2] - 200) < 12 && next.at[1] === 33, `they stand up where they lay (${next.at})`)
    let frames = 0
    for (; j.bail.pose(true); frames++) tick()
    assert.ok(Math.abs(seconds() - began - RISES[next.on].seconds * RISE_WALKS) < 0.06 && frames / 60 < 2, `up in ${(frames / 60).toFixed(2)} s`)
  }
  ok('face down or on their back they get up from where they lie, and can walk within two seconds')
}
{
  const { is, thing, target, bail, lie } = jumper([0, 7])
  bail.start(thing, target)
  let was = [0, 0], most = 0, said = 'wait'
  for (let frames = 0; said === 'wait' && frames < 120; frames++) {
    tick(); said = bail.step(); await flush()
    if (is.adopted.length && !is.pose) lie([...is.at])
    const now = [thing.doorFL, thing.doorFR]
    most = Math.max(most, ...now.map((v, k) => Math.abs(v - was[k]))); was = now
  }
  assert.equal(said, 'go')
  assert.ok(is.asks[0].push[2] * is.asks[1].push[2] < 0 && Math.abs(thing.doorFR) > 0.5 && thing.doorFL < 0.5, 'something against the driver’s door: the other one')
  assert.ok(most < 0.25, `the one swings to as the other opens, and neither from one frame to the next (${most.toFixed(2)} rad)`)
  bail.out()
  for (let i = 0; i < 90; i++) { tick(); bail.frame(1 / 60) }
  assert.deepEqual([thing.doorFL, thing.doorFR], [0, 0], 'and both are shut behind them')
  const none = jumper([0, 0])
  none.bail.start(none.thing, none.target)
  assert.equal((await none.ready()).said, 'no')
  for (let i = 0; i < 60; i++) { tick(); assert.equal(none.bail.step(), 'no') }
  assert.deepEqual([none.thing.doorFL, none.thing.doorFR, none.is.adopted.length], [0, 0, 0], 'no room on either side: nobody goes, and the door is pulled to')
  ok('a blocked door sends them out by the other, and two keep them in')
}
{
  // Ground that rises on the driver's side, by a kerb's height and by half a metre, and a wall there.
  const feet = async (rises) => {
    const j = jumper([7], { ground: (_x, _y, z) => z < 195 ? 40.5 + rises : 33 })
    j.bail.start(j.thing, j.target); await j.ready()
    return j.is.asks[0].off[1] + j.is.at[1]
  }
  const level = await feet(-7.5), kerb = await feet(2), bank = await feet(5), wall = await feet(20)
  assert.ok(kerb > 42.5 && kerb < 43.5 && bank > 45.5 && bank < 46.5, `they leave from on top of it (${level}, ${kerb}, ${bank})`)
  assert.equal(wall, level, 'and not from the top of a wall')
  ok('on a hill across the road they leave by the driver’s door too')
}
{
  // The game puts the car elsewhere, or takes them out, while the core still has the question.
  const { is, thing, target, bail } = jumper([7])
  bail.start(thing, target)
  for (let i = 0; i < 8; i++) { tick(); bail.step() }
  assert.equal(is.asks.length, 1); assert.ok(Math.abs(thing.doorFL) > 0.3)
  bail.stop(); await flush()
  assert.deepEqual([is.adopted.length, thing.doorFL, bail.leaving(thing), bail.tumbling], [0, 0, false, false], 'the late answer throws nobody out, and the door is shut')
  assert.deepEqual(is.removed, [7], 'and whom the core had thrown out already is taken back out of the world')
  assert.equal(bail.start(thing, target), true, 'and they can jump again')
  ok('a jump the game ends leaves nothing behind')
}
{
  for (const [what, opts] of [['a car at a walk', { speed: BAIL_LEAST_SPEED - 1 }]]) { const j = jumper([7], opts); assert.equal(j.bail.start(j.thing, j.target), false, what) }
  ok('nobody jumps out of a car that hardly moves')
}
{
  // One wall is one injury, however many frames it takes to stop them; a clean slide is none.
  const play = async (speeds, rate = 1) => {
    clock.setRate('wheel', rate)
    const j = jumper([7]), health = new PlayerHealth(() => {}, () => false)
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    let x = 100
    for (const v of speeds) { tick(); x += v * rate / 60; j.lie([x, 34, 200]); j.bail.pose(false) }
    clock.setRate('wheel', 1)
    for (const hit of j.is.hurt) health.damage(hit, { x, z: 200 })
    return { health: health.health, hits: j.is.hurt.length, worst: Math.max(0, ...j.is.hurt.map((h) => h.speed)) }
  }
  const slide = await play(Array.from({ length: 170 }, (_, i) => 278 - i * 1.6))
  assert.equal(slide.health, 100, `a slide costs ${100 - slide.health}`)
  const wall = await play([...Array(20).fill(278), ...Array(60).fill(0)])
  assert.ok(wall.health < 75 && wall.health >= 65, `a wall at 100 km/h costs ${(100 - wall.health).toFixed(0)}`)
  assert.ok(Math.abs(wall.worst - 278) < 30)
  // The weapon wheel slows the world to 0.15: the body falls slower, and it is still the same slide.
  const slowed = await play(Array.from({ length: 400 }, (_, i) => 278 - i * 0.24), 0.15)
  assert.equal(slowed.hits, 0, `a slide in slow motion is no blow (${slowed.hits}, ${slowed.worst.toFixed(0)} cells/s)`)
  const weak = new PlayerHealth(() => {}, () => false)
  for (let i = 0; i < 12; i++) weak.damage({ kind: 'bailout', speed: 400, had: 0 }, { x: 0, z: 0 })
  assert.ok(weak.health >= 1, 'the jump alone never kills')
  ok(`a clean slide from 100 km/h costs nothing, a wall ${(100 - wall.health).toFixed(0)} of 100, and the jump alone never kills`)
}
{
  const { is, thing, target, bail, lie, ready } = jumper([7])
  let felt = 0
  const crash = () => { const was = felt; bail.crashed(() => felt++); return felt - was }
  assert.equal(crash(), 1)
  bail.start(thing, target)
  assert.equal(crash(), 1, 'still in the seat')
  await ready()
  assert.equal(crash(), 0, 'the core has them out of the car before the page does: its crash is not theirs')
  bail.pose(false); bail.out()
  for (let i = 0; i < 60; i++) { tick(); lie([300, 34, 200]); bail.pose(false) }
  bail.pose(true); tick(); bail.pose(true)
  assert.equal(crash(), 1, 'and getting up they can be hurt again')
  for (let i = 0; i < 120; i++) bail.frame(1 / 60)
  assert.equal(thing.doorFL, 0, 'the wind has shut the door of the car they left')
  bail.stop()
  assert.deepEqual([bail.tumbling, is.removed], [false, [7]])
  ok('the car they left is nothing to them until they are getting up')
}
{
  // The car is struck between the asking and the answer: the answer says whose crash it was. Taken for granted as the empty
  // car's, it spared a driver who was never thrown out.
  const asking = async (answers) => {
    const j = jumper(answers), hits = []
    j.bail.start(j.thing, j.target)
    for (let i = 0; i < 60 && !j.is.asks.length; i++) { tick(); j.bail.step() }
    j.bail.crashed(() => hits.push('first')); j.bail.crashed(() => hits.push('second'))
    assert.deepEqual(hits, [], 'nobody knows yet')
    await flush()
    return hits
  }
  assert.deepEqual(await asking([7]), [], 'thrown out before it')
  assert.deepEqual(await asking([0, 0]), ['first', 'second'], 'still in the seat')
  ok('a crash while the core is asked is theirs only if it keeps them in the seat')
}
{
  // An answer that comes after the driver has given the jump up and begun to brake. It put a body on the road for somebody who still drove.
  const j = jumper([])
  let answer
  j.bail.stop()
  const { createCarBailout: make } = await import('../places/sf/main/car-bailout.ts')
  const removed = [], adopted = []
  const bail = make({
    ragdolls: () => ({ adopt: (...a) => adopted.push(a), expect() {}, forget() {}, poseFor: () => null }), limbs: () => ({ ragdollRemove: (id) => removed.push(id) }), middleOf: () => j.is.at, ground: () => 33,
    throwOut: () => new Promise((r) => { answer = r }), hurt() {},
  })
  bail.start(j.thing, j.target)
  let said = 'wait'
  for (let i = 0; i < 180 && said === 'wait'; i++) { tick(); said = bail.step() }
  assert.equal(said, 'no', 'they do not wait for ever')
  answer(7); await flush()
  assert.deepEqual([adopted, removed, bail.step()], [[], [7], 'no'])
  ok('an answer that comes too late throws nobody out and leaves nobody on the road')
}
{
  // Ten answers a second are too few for the ragdoll, which falls behind the page's clock, and the weapon wheel lets go of a
  // slowed world in the middle of it. Told by the page's clock, an even slide was then a blow.
  const j = jumper([7])
  j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
  let x = 100, at = 0
  for (let i = 0; i < 60; i++) {
    const rate = i < 30 ? 0.15 : 1, went = Math.min(rate / 15, 5 / 120)
    tick(rate / 15); at += went; x += 400 * went
    j.lie([x, 34, 200]); j.is.pose.toldAt = at
    j.bail.pose(false)
  }
  assert.deepEqual(j.is.hurt, [], `an even slide is no blow (${j.is.hurt.map((h) => h.speed.toFixed(0))})`)
  ok('a blow is read on the ragdoll’s own clock')
}
{
  // Under something they cannot stand up in, they come out from under it. They stood up through it.
  const lies = poseToLimbTransforms({ id: 7, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: [100, 2, 200], missingLimbs: 0, bones: Array(13).fill([-0.5, -0.5, -0.5, 0.5]) })
  const under = ([x, , z]) => Math.abs(x - 100) < 12 && Math.abs(z - 200) < 12
  const roof = (at, lying) => lying || !under(at)
  const out = placeRise(lies, () => 0, roof)
  assert.ok(!under(out.at) && Math.hypot(out.at[0] - 100, out.at[2] - 200) < 20, `they get up beside it (${out.at})`)
  const shut = placeRise(lies, () => 0, (at, lying) => (lying ? at[0] < 108 : !under(at)))
  assert.ok(shut.at[0] < 108, 'and not through a wall of it')
  ok('under a low roof they come out to get up')
}
{
  // The whole way through the page's runtime: the key, the jump, and then the game ending it from outside. Death, a ride to
  // the hospital and Unstuck all set the player down somewhere, and the tumble fetched them back to the road every frame.
  const jumped = async () => {
    const { is, thing, lie } = jumper([7])
    Object.assign(thing, { alive: true, size: [46, 15, 20], motor: { front: 0 }, seats: [[26, 3.1, 6.2]], cabin: { seat: [26, 3.1, 6.2], enclosed: true, floorY: 3.1, ceilY: 13.5, halfW: 3.4 }, controls: 'drive', state: { speed: 278, horizontalSpeed: 278 } })
    const alive = { riding: thing, where: () => ({ at: is.at, rot: [0, 0, 0, 1], com: [23, 5, 10] }), mount: (t) => { alive.riding = t } }
    const me = { on: true, feet: { at: [100, 33, 200] }, isDown: false, tumble: null, carEntryPose: null, view: 'behind', standOff: 30, stood: [], standAt(at) { me.stood.push([...at]); me.feet = { at: [...at] } }, walk() {} }
    const modes = { on: 0 }
    const input = { held: () => false, stick: [0, 0], turn: () => [0, 0], push: () => { modes.on++; return () => { modes.on-- } }, onPointerEscape: () => () => {} }
    const dolls = { adopt: (who, id) => is.adopted.push([who, id]), expect: () => {}, forget: () => { is.forgot++; is.pose = null }, poseFor: () => is.pose }
    const runtime = createCarEntryRuntime({
      getMe: () => me, getAlive: () => alive, getStreetLife: () => null, input, pose: { x: 10, y: 5, z: 20, yaw: Math.PI / 2, pitch: 0 }, playerHealth: { health: 100 },
      kind: (_x, y) => (y < 33 ? 1 : 0), groundUnder: () => 33,
      bailout: { ragdolls: () => dolls, limbs: () => ({ ragdollRemove: (id) => is.removed.push(id) }), middleOf: () => is.at, throwOut: async () => 7, hurt: (hit) => is.hurt.push(hit) },
    })
    let said = 'coast'
    for (let i = 0; i < 120 && said === 'coast'; i++) { tick(); said = runtime.exitWaits(thing, false); await flush(); if (is.adopted.length && !is.pose) lie([...is.at]) }
    assert.equal(said, false, 'the seat lets them go')
    runtime.crashed(() => assert.fail('they are out of it')); assert.equal(runtime.exitLiving(thing), true)
    for (let i = 0; i < 30; i++) { tick(); lie([100 + i, 34, 200]); assert.equal(runtime.frame(1 / 60), true) }
    assert.ok(me.tumble && runtime.active && alive.riding === null && modes.on === 1, 'out of the car and tumbling')
    return { is, me, runtime, modes }
  }
  const after = ({ is, me, runtime, modes }, what) => {
    me.stood.length = 0; me.feet = { at: [5000, 33, 5000] }
    for (let i = 0; i < 30; i++) { tick(); runtime.frame(1 / 60) }
    let felt = 0
    runtime.crashed(() => felt++)
    assert.deepEqual([me.stood.length, me.tumble, runtime.active, felt, modes.on], [0, null, false, 1, 0], `${what}: they stay where the game put them`)
    assert.deepEqual(is.removed, [7], `${what}: and no ragdoll is left on the road`)
  }
  const cancelled = await jumped(); assert.equal(cancelled.runtime.cancel(), true); after(cancelled, 'cancelled')
  const put = await jumped(); put.runtime.reset(); after(put, 'set down elsewhere')
  const stood = await jumped(); stood.me.tumble = null; after(stood, 'stood up by the walker itself')
  ok('a jump the game ends from outside lets go of them at once')
}
{
  // On a left-rolled street (~9.5 deg), anchoring at y = 0.5 shifted the spawn inward while the upper hull leaned outward,
  // overlapping the car's own hull and wrongly flipping exit to the right door (#1405).
  const normQuat = (q) => { const n = Math.hypot(...q); return q.map((v) => v / n) }
  const rolledLeft = normQuat([-0.064, -0.666, -0.051, 0.741])
  const rollQuat = (deg) => { const a = deg * Math.PI / 180; return [Math.sin(a / 2), 0, 0, Math.cos(a / 2)] }
  const hoshiSize = [47, 17, 22], hoshiCom = [23.416834, 7.33067, 10.994476], hoshiSeat = [[23.46, 6.51, 6.78]]
  const probeBail = async (rot, { answers = [7], size = hoshiSize, comLocal = hoshiCom, seats = hoshiSeat, worldCom = [1023.4, 2430, 4061], ground = () => 2400, throwOut = null } = {}) => {
    const asks = []
    const thing = { id: 1, doorFL: 0, doorFR: 0 }
    const target = {
      id: 'living:1', powertrain: 'combustion',
      spec: { size, front: 0, seats, kind: 'car' },
      sample: () => ({
        alive: true, center: worldCom, rot, speed: 150,
        placeLocal: (local) => {
          const off = rotateQuat(rot, [local[0] - comLocal[0], local[1] - comLocal[1], local[2] - comLocal[2]])
          return [worldCom[0] + off[0], worldCom[1] + off[1], worldCom[2] + off[2]]
        },
      }),
    }
    let pose = null
    const dolls = { adopt() { pose = poseToLimbTransforms({ id: 7, mode: RAGDOLL_MODE.FullRagdoll, pelvisPos: worldCom, missingLimbs: 0, bones: Array(13).fill([-0.5, -0.5, -0.5, 0.5]) }) }, expect() {}, forget() { pose = null }, poseFor: () => pose }
    const bail = createCarBailout({
      ragdolls: () => dolls, limbs: () => ({ ragdollRemove() {} }), middleOf: () => worldCom, ground,
      throwOut: async (b) => { const res = throwOut ? throwOut(b) : (answers.shift() ?? 0); asks.push({ b, res }); return res },
      hurt() {},
    })
    assert.equal(bail.start(thing, target), true)
    let said = 'wait'
    for (let i = 0; i < 60 && said === 'wait'; i++) { tick(); said = bail.step(); await flush() }
    bail.stop()
    return { said, asks, target, worldCom }
  }

  // Flat car: lateral offset from the car's centre line is unchanged (halfWide + OFF_FLANK = 11 + 5 = 16 cells).
  const flat = await probeBail([0, 0, 0, 1])
  assert.equal(flat.said, 'go')
  const flatAt = flat.target.sample().placeLocal([hoshiSize[0] / 2, 0.5, hoshiSize[2] / 2])
  const flatReach = flatAt[2] - (flat.worldCom[2] + flat.asks[0].b.off[2])
  assert.ok(Math.abs(flatReach - 16) < 1e-6, `flat car reach unchanged (${flatReach})`)

  // Opposite-side roll (rolled right ~10 deg, exiting left): leanOut is 0 so reach stays 16 cells from y = 0.5 anchor.
  const oppRoll = await probeBail(rollQuat(10))
  assert.equal(oppRoll.said, 'go')
  const oppRight = rotateQuat(rollQuat(10), [0, 0, 1]), oppFlat = Math.hypot(oppRight[0], oppRight[2])
  const oppAt = oppRoll.target.sample().placeLocal([hoshiSize[0] / 2, 0.5, hoshiSize[2] / 2])
  const oppReach = (oppRoll.worldCom[0] + oppRoll.asks[0].b.off[0] - oppAt[0]) * (-oppRight[0] / oppFlat) +
    (oppRoll.worldCom[2] + oppRoll.asks[0].b.off[2] - oppAt[2]) * (-oppRight[2] / oppFlat)
  assert.ok(Math.abs(oppReach - 16) < 1e-6, `opposite roll leaves reach at 16 (${oppReach})`)

  // Downhill-rolled street: spawned feet must clear the rolled upper flank edge by at least OFF_FLANK (5 cells).
  for (const [label, rot, side, answers] of [
    ['9.5 deg left roll, driver door', rolledLeft, -1, [7]],
    ['20 deg left roll, driver door', rollQuat(-20), -1, [7]],
    ['10 deg right roll, passenger door', rollQuat(10), 1, [0, 7]],
  ]) {
    const run = await probeBail(rot, { answers })
    assert.equal(run.said, 'go', label)
    const { b } = run.asks.at(-1)
    const right = rotateQuat(rot, [0, 0, 1]), rFlat = Math.hypot(right[0], right[2])
    const rx = right[0] / rFlat * side, rz = right[2] / rFlat * side
    const topOuter = run.target.sample().placeLocal([hoshiSize[0] / 2, hoshiSize[1], hoshiSize[2] / 2 + side * (hoshiSize[2] / 2)])
    const flankProj = (topOuter[0] - run.worldCom[0]) * rx + (topOuter[2] - run.worldCom[2]) * rz
    const bailProj = b.off[0] * rx + b.off[2] * rz
    assert.ok(bailProj - flankProj >= 4.99, `${label}: clearance ${(bailProj - flankProj).toFixed(2)} cells past rolled upper flank must be >= 5`)
  }

  // Real core.wasm check when built: rolled hoshi_wrt must spawn a bailing ragdoll (> 0) on the first driver-door ask.
  const coreWasm = new URL('../../../engine/page/core.wasm', import.meta.url)
  if (existsSync(coreWasm)) {
    const { openCore, createLab, loadCar, FLAT_STRIP, PAD_Y } = await import('../../../engine/test/lib/drive-lab.mjs')
    const car = loadCar('hoshi_wrt'), lab = createLab(openCore(coreWasm), FLAT_STRIP)
    const id = lab.spawn(car, [1000, PAD_Y + 20, 4050]), sp = lab.spec(id), comLocal = [sp.comX, sp.comY, sp.comZ]
    const worldCom = [1000 + comLocal[0], PAD_Y + 30, 4050 + comLocal[2]]
    const runCore = async (label, rot, { blockLeft = false } = {}) => {
      lab.core.bodies_set_pose(id, worldCom[0], worldCom[1], worldCom[2], rot[0], rot[1], rot[2], rot[3], 0, 0, 150, 0, 0, 0)
      let first = true
      const run = await probeBail(rot, {
        size: car.size, comLocal, worldCom, ground: () => PAD_Y,
        throwOut: (b) => {
          if (blockLeft && first) { first = false; return 0 }
          const rid = lab.core.ragdoll_bail(id, b.off[0], b.off[1], b.off[2], b.yaw, b.push[0], b.push[1], b.push[2])
          if (rid) lab.core.ragdoll_remove(rid)
          return rid
        },
      })
      assert.equal(run.said, 'go', `${label} (core.wasm): bailout succeeds`)
      const expectedAsks = blockLeft ? 2 : 1
      assert.equal(run.asks.length, expectedAsks, `${label} (core.wasm): expected ${expectedAsks} ask(s), got ${run.asks.length} (${run.asks.map((a) => a.res)})`)
      assert.ok(run.asks.at(-1).res > 0, `${label} (core.wasm): ragdoll_bail returned ${run.asks.at(-1).res}`)
    }
    await runCore('9.5 deg left roll', rolledLeft)
    await runCore('20 deg left roll', rollQuat(-20))
    await runCore('10 deg right roll, passenger door', rollQuat(10), { blockLeft: true })
    await runCore('flat car', [0, 0, 0, 1])
    ok('rolled car bailout clears the upper-body overhang on both doors (geometry + core.wasm)')
  } else {
    ok('rolled car bailout clears the upper-body overhang on both doors (geometry)')
  }
}
console.log(`car-bailout: ${checks} checks passed`)

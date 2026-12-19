// Jumping out of a car at speed (#1405), the page's side: when the player goes and by which door, when they are let up,
// what a blow does to them, and that nothing is left over when the game ends it. (The core's side, the throw and the
// tumble, is `cargo test --lib jumps_out` and `cargo test --lib ragdoll`.)
//
//   node games/voxels-world/test/car-bailout.mjs
import assert from 'node:assert/strict'
let ms = 60000
performance.now = () => ms
const { createCarBailout, PLAYER_RAGDOLL, BAIL_LEAST_SPEED } = await import('../places/sf/main/car-bailout.ts')
const { PlayerHealth } = await import('../../../kits/combat/player-health.ts')
const { RAGDOLL_MODE } = await import('../../../engine/page/ragdoll-bridge.ts')
let checks = 0
const ok = (what) => { checks++; console.log(`  ok  ${what}`) }
const flush = () => new Promise((r) => setTimeout(r, 0))

/** A car at `speed` cells/s along +x, and a core that answers with `answers` in turn (ids, 0 for no room). */
const jumper = (answers, { speed = 278 } = {}) => {
  const is = { asks: [], adopted: [], forgot: 0, up: [], hurt: [], pose: null, settled: null, at: [100, 48, 200] }
  const thing = { id: 40, doorFL: 0, doorFR: 0 }
  const size = [46, 15, 20]
  const target = {
    id: 'living:40', powertrain: 'combustion',
    spec: { size, front: 0, seats: [[26, 3.1, 6.2]], cabin: { seat: [26, 3.1, 6.2], enclosed: true, floorY: 3.1, ceilY: 13.5, halfW: 3.4 }, kind: 'car' },
    sample: () => ({ alive: true, center: is.at, rot: [0, 0, 0, 1], speed, placeLocal: (l) => l.map((v, k) => is.at[k] + v - size[k] / 2) }),
  }
  const dolls = {
    adopt: (who, id, mover) => { is.adopted.push([who, id]); is.settled = () => mover.onSettled(who, is.pose) },
    forget: () => { is.forgot++; is.pose = null },
    poseFor: () => is.pose,
    requestStandUp: async () => { is.up.push(ms); return true },
  }
  const bail = createCarBailout({
    ragdolls: () => dolls, limbs: () => ({}), middleOf: () => is.at,
    throwOut: async (b) => { is.asks.push(b); return answers.shift() ?? 0 },
    hurt: (hit) => is.hurt.push(hit),
  })
  const lie = (pelvisPos, mode = RAGDOLL_MODE.FullRagdoll) => { is.pose = { id: 7, mode, pelvisPos, feetPos: pelvisPos, yaw: 0, limbs: [] } }
  /** In the seat until they go or cannot. */
  const ready = async () => { let said = 'wait', frames = 0; for (; said === 'wait' && frames < 120; frames++) { ms += 1000 / 60; said = bail.step(); await flush(); if (is.adopted.length && !is.pose) lie([...is.at]) } return { said, frames } }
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
  // The runtime reads the body once from the seat, then they go. That one look began their time out there at zero: it was
  // always "too long", and they started to get up in the air beside the car.
  const { is, thing, target, bail, lie, ready } = jumper([7])
  bail.start(thing, target); await ready()
  bail.pose(false); bail.out()
  assert.equal(is.up.length, 0, 'asked to get up while still in the seat')
  const began = ms
  for (let x = 100, v = 278; v > 0; v -= 100 / 60) { ms += 1000 / 60; x += v / 60; lie([x, 34, 200]); bail.pose(true) ; if (v > 40) assert.equal(is.up.length, 0, `asked to get up at ${v.toFixed(0)} cells/s`) }
  assert.ok(is.up.length > 0, 'a player who wants to go is let up once they are slow')
  assert.ok((is.up[0] - began) / 1000 > 2)
  const idle = jumper([7])
  idle.bail.start(idle.thing, idle.target); await idle.ready(); idle.bail.pose(false); idle.bail.out()
  for (let i = 0; i < 60 * 7; i++) { ms += 1000 / 60; idle.lie([100 + i * 0.5, 34, 200]); idle.bail.pose(false) }
  assert.equal(idle.is.up.length, 0)
  for (let i = 0; i < 60 * 2; i++) { ms += 1000 / 60; idle.lie([310 + i * 0.5, 34, 200]); idle.bail.pose(false) }
  assert.ok(idle.is.up.length > 0, 'and nobody is left to slide for ever')
  ok('they tumble until they are slow, and only then get up')
}
{
  const { is, thing, target, bail, ready } = jumper([0, 7])
  bail.start(thing, target)
  assert.equal((await ready()).said, 'go')
  assert.ok(is.asks[0].push[2] * is.asks[1].push[2] < 0 && Math.abs(thing.doorFR) > 0.5 && thing.doorFL === 0, 'something against the driver’s door: the other one')
  const none = jumper([0, 0])
  none.bail.start(none.thing, none.target)
  assert.equal((await none.ready()).said, 'no')
  for (let i = 0; i < 60; i++) { ms += 1000 / 60; assert.equal(none.bail.step(), 'no') }
  assert.deepEqual([none.thing.doorFL, none.thing.doorFR, none.is.adopted.length], [0, 0, 0], 'no room on either side: nobody goes, and the door is pulled to')
  ok('a blocked door sends them out by the other, and two keep them in')
}
{
  // The game puts the car elsewhere, or takes them out, while the core still has the question.
  const { is, thing, target, bail } = jumper([7])
  bail.start(thing, target)
  for (let i = 0; i < 8; i++) { ms += 1000 / 60; bail.step() }
  assert.equal(is.asks.length, 1); assert.ok(Math.abs(thing.doorFL) > 0.3)
  bail.stop(); await flush()
  assert.deepEqual([is.adopted.length, thing.doorFL, bail.leaving(thing), bail.tumbling], [0, 0, false, false], 'the late answer throws nobody out, and the door is shut')
  assert.equal(bail.start(thing, target), true, 'and they can jump again')
  ok('a jump the game ends leaves nothing behind')
}
{
  for (const [what, opts] of [['a car at a walk', { speed: BAIL_LEAST_SPEED - 1 }]]) { const j = jumper([7], opts); assert.equal(j.bail.start(j.thing, j.target), false, what) }
  ok('nobody jumps out of a car that hardly moves')
}
{
  // One wall is one injury, however many frames it takes to stop them; a clean slide is none.
  const play = async (speeds) => {
    const j = jumper([7]), health = new PlayerHealth(() => {}, () => false)
    j.bail.start(j.thing, j.target); await j.ready(); j.bail.pose(false); j.bail.out()
    let x = 100
    for (const v of speeds) { ms += 1000 / 60; x += v / 60; j.lie([x, 34, 200]); j.bail.pose(false) }
    for (const hit of j.is.hurt) health.damage(hit, { x, z: 200 })
    return { health: health.health, hits: j.is.hurt.length, worst: Math.max(0, ...j.is.hurt.map((h) => h.speed)) }
  }
  const slide = await play(Array.from({ length: 170 }, (_, i) => 278 - i * 1.6))
  assert.equal(slide.health, 100, `a slide costs ${100 - slide.health}`)
  const wall = await play([...Array(20).fill(278), ...Array(60).fill(0)])
  assert.ok(wall.health < 75 && wall.health >= 65, `a wall at 100 km/h costs ${(100 - wall.health).toFixed(0)}`)
  assert.ok(Math.abs(wall.worst - 278) < 30)
  const weak = new PlayerHealth(() => {}, () => false)
  for (let i = 0; i < 12; i++) weak.damage({ kind: 'bailout', speed: 400, had: 0 }, { x: 0, z: 0 })
  assert.ok(weak.health >= 1, 'the jump alone never kills')
  ok(`a clean slide from 100 km/h costs nothing, a wall ${(100 - wall.health).toFixed(0)} of 100, and the jump alone never kills`)
}
{
  const { is, thing, target, bail, lie, ready } = jumper([7])
  bail.start(thing, target); await ready(); bail.pose(false); bail.out()
  ms += 2000; lie([300, 34, 200]); bail.pose(false)
  is.settled(); ms += 16
  assert.equal(bail.pose(false), null)
  assert.deepEqual(bail.stoodAt.pelvisPos, [300, 34, 200], 'where they stood up is where they are')
  for (let i = 0; i < 120; i++) bail.frame(1 / 60)
  assert.equal(thing.doorFL, 0, 'the wind has shut the door of the car they left')
  bail.stop()
  assert.equal(bail.tumbling, false)
  ok('up again, they are handed back where they stand')
}
console.log(`car-bailout: ${checks} checks passed`)

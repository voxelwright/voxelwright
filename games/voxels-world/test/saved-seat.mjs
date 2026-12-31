// The Saved Seat (#2378), with no page drawn: who stops in front of the free place sits down on it and keeps sitting; who
// only walks by, rides, or has just got up does not. That the figure gets onto the seat and off it is in
// `engine/test/emotes.mjs`; that the bench is there and one can walk up to it, in `sf-saved-seat.mjs`.
//
//   node games/voxels-world/test/saved-seat.mjs
import assert from 'node:assert/strict'
const { savedSeatFeature: seat, savedSeatAt, FREE } = await import('../places/sf/features/saved-seat.ts')
const { emptyFrame } = await import('../../../engine/page/feature-registry.ts')

const failures = []
const check = async (what, fn) => { try { await fn(); console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}: ${e.message}`) } }

const AT = [486515, 1814, 706690], DT = 1 / 60
const start = () => {
  const me = { on: true, feet: { at: [0, 0, 0] }, moveSpeed: 0, emoting: null, sat: [], sit(place, yaw) { this.sat.push([place, yaw]); this.emoting = { n: this.sat.length, name: 'sit' }; return true } }
  const it = { me, busy: false, armed: true, frame: emptyFrame() }
  seat.init({ at: AT, me, busy: () => it.busy, holster: () => { it.armed = false } })
  /** Cells north and east of the free place, for so long. */
  it.stand = (north, east, seconds, speed = 0) => {
    me.moveSpeed = speed
    if (speed) me.emoting = null
    me.feet.at = [AT[0] + FREE.east + east, AT[1] + FREE.floor, AT[2] - FREE.north - north]
    it.frame.eye[0] = me.feet.at[0]; it.frame.eye[1] = me.feet.at[1] + 17; it.frame.eye[2] = me.feet.at[2]
    // (As play-hud/hud.ts has it: a tool in hand ends whatever the body does of itself.)
    for (let t = 0; t < seconds; t += DT) { seat.onTick(DT, it.frame); if (it.armed) me.emoting = null }
    return me.sat.length
  }
  return it
}

await check('who stops in front of it sits down there, once', () => {
  const it = start()
  assert.equal(it.stand(8, 2, 0.4), 0, 'not before they have stopped')
  assert.equal(it.stand(8, 2, 20), 1)
  assert.deepEqual(it.me.sat[0], [[AT[0] + FREE.east, AT[1] + FREE.floor, AT[2] - FREE.north], 0])
  assert.equal(seat.taken, true)
})
await check('with a tool in hand too, which is put away and not before', () => {
  const it = start()
  it.stand(8, 2, 0.4)
  assert.equal(it.armed, true)
  it.stand(8, 2, 3)
  assert.equal(it.armed, false)
  assert.equal(it.me.emoting?.name, 'sit', 'still sitting')
})
await check('who walks by does not', () => {
  const it = start()
  for (let east = -30; east < 30; east++) it.stand(8, east, 0.08, 14)
  assert.equal(it.me.sat.length, 0)
})
await check('nor who stands behind the bench or at the wall', () => {
  const it = start()
  assert.equal(it.stand(-12, 0, 5) + it.stand(30, 0, 5), 0)
})
await check('who got up is left alone until they have been away', () => {
  const it = start()
  it.stand(8, 0, 2)
  it.stand(11, 0, 0.3, 14)
  assert.equal(seat.taken, false)
  assert.equal(it.stand(11, 0, 10), 1)
  it.stand(40, 0, 1, 14)
  assert.equal(it.stand(8, 0, 2), 2)
})
await check('nobody is sat down out of a car, a call or a scene, nor in the middle of a wave', () => {
  const it = start()
  it.busy = true
  assert.equal(it.stand(8, 0, 5), 0)
  it.busy = false
  it.armed = false
  it.me.emoting = { n: 9, name: 'wave' }
  assert.equal(it.stand(8, 0, 5), 0)
  it.me.emoting = null
  it.me.on = false
  assert.equal(it.stand(8, 0, 5), 0)
})
await check('a world without the bench has no seat to offer', async () => assert.equal(await savedSeatAt(), null))
seat.destroy()

console.log(failures.length ? `saved-seat: ${failures.length} FAILED` : 'saved-seat: ok')
process.exit(failures.length ? 1 : 0)

// Scenario regression checks for #412 (combat-tools, spells, eggs, build-tools),
// #414 (racket/court premultiplied colour, rocket trail muzzle segment, rocket cadence),
// and #397 (build-tools snapPlacement free-mode OBB extents & local-mode zero normal).
//
//   node kits/test/combat-spells-regressions.mjs
import assert from 'node:assert/strict'
import { EditUndoStack, snapPlacement, stampRuns } from '../../engine/page/build-tools.ts'
import { createCombatTools, PRIM_FLOATS, ROCKET_COOLDOWN } from '../combat/combat-tools.ts'
import { caster, LIBRARY } from '../../engine/page/spells.ts'

let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed++
  console.log(`  ok   ${msg}`)
}

const eye = [0, 20, 0]
const fwd = [0, 0, -1]

console.log('1. Grapple 9th rope calls jointsRemove and clear() drops cables & in-flight rockets (#412 items 1 & 2)')
{
  let nextJoint = 1
  const removed = []
  const blasts = []
  const raycast = (o, d, max) => ({
    pos: [o[0] + d[0] * Math.min(max, 1200), o[1] + d[1] * Math.min(max, 1200), o[2] + d[2] * Math.min(max, 1200)],
    normal: [0, 1, 0],
    dist: Math.min(max, 1200),
    bodyId: 0,
  })
  const tools = await createCombatTools(null, 'rgba16float', {
    raycast,
    jointsAddRope: () => nextJoint++,
    jointsRemove: (id) => { removed.push(id) },
    shockwaveBlast: (at) => { blasts.push(at); return 1 },
  })

  // Link 9 grapple cables (cap is 8) -> the oldest (id 1) must be removed from the solver.
  tools.select('grapple')
  for (let i = 0; i < 9; i++) {
    assert.equal(tools.grappleClick(eye, [0.05 * i, -0.5, -1]), 'anchored')
    assert.equal(tools.grappleClick(eye, [0.05 * i + 0.3, -0.5, -1]), 'linked')
  }
  ok(tools.state().grapple.cables === 8 && removed.length === 1 && removed[0] === 1, `9th grapple evicts oldest cable and calls jointsRemove(1) (removed=${JSON.stringify(removed)})`)

  // Fire a distant rocket (1200 cells / 650 cells/s ≈ 1.85 s flight), then Reset via clear().
  tools.select('rocket')
  tools.fireRocket(eye, fwd)
  tools.update(0.5, eye, fwd)
  assert.equal(tools.state().rocket.inFlight, 1)
  assert.equal(blasts.length, 0)

  tools.clear()
  ok(tools.state().grapple.cables === 0 && tools.state().rocket.inFlight === 0, 'clear() empties cables and in-flight rockets')

  // Advance well past original hitAt -> cleared rocket must NEVER detonate on the fresh world.
  for (let i = 0; i < 180; i++) tools.update(1 / 60, eye, fwd)
  ok(blasts.length === 0, 'cleared in-flight rocket does not detonate after Reset')

  // clear(true) also calls jointsRemove for every active cable.
  tools.select('grapple')
  assert.equal(tools.grappleClick(eye, [0, -0.5, -1]), 'anchored')
  assert.equal(tools.grappleClick(eye, [0.4, -0.5, -1]), 'linked')
  const beforeClearRemove = removed.length
  tools.clear(true)
  ok(removed.length === beforeClearRemove + 1, 'clear(true) removes live grapple joints via jointsRemove')
  tools.destroy()
}

console.log('2. Spells caster.clear() cancels in-flight fireballs on Reset (#412 item 2)')
{
  const strikes = []
  const lights = []
  const magic = caster({
    kind: () => 4,
    feet: () => 0,
    make() {},
    strike(at, radius) { strikes.push({ at, radius }) },
    light(at, radius) { lights.push({ at, radius }) },
    ball() {},
    flash() {},
  })
  const fireball = LIBRARY.find((s) => s.deeds.some((d) => d.do === 'fireball'))
  assert.ok(fireball, 'Great Fireball exists in LIBRARY')
  const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0] }
  assert.equal(magic.cast(fireball, { how: 'point', at: [0, 20, -800] }, view), null)
  magic.step(0.5)
  assert.equal(magic.flying, 1)
  assert.equal(strikes.length, 0)

  // Reset empties flights so the fireball never lands on the fresh world.
  magic.clear()
  for (let i = 0; i < 180; i++) magic.step(1 / 60)
  ok(magic.flying === 0 && strikes.length === 0 && lights.length === 0, 'caster.clear() cancels in-flight fireball so neither strike nor light runs after Reset')
}

console.log('3. Rocket trail shifts cleanly without keeping a muzzle segment (#414 box 25)')
{
  const tools = await createCombatTools(null, 'rgba16float', {
    raycast: () => null,
  })
  tools.select('rocket')
  tools.fireRocket([0, 20, 0], [0, 0, -1])
  // Fly 2.0 s (~1300 cells, >200 trail additions past the 48-point cap).
  for (let i = 0; i < 120; i++) tools.update(1 / 60, [0, 20, 0], [0, 0, -1])
  assert.equal(tools.state().rocket.inFlight, 1)
  const { data, count } = tools.drawList([0, 20, 0], [0, 0, -1])
  let maxSegLen = 0
  let smokeCount = 0
  for (let i = 0; i < count; i++) {
    const o = i * PRIM_FLOATS
    const alpha = data[o + 11]
    const core = data[o + 12]
    // Smoke trail capsules have 0 < alpha < 0.5 and core === 0.
    if (alpha > 0 && alpha < 0.5 && core === 0) {
      smokeCount++
      const segLen = Math.hypot(data[o + 4] - data[o], data[o + 5] - data[o + 1], data[o + 6] - data[o + 2])
      if (segLen > maxSegLen) maxSegLen = segLen
    }
  }
  ok(smokeCount >= 40 && maxSegLen < 40, `rocket smoke trail has ${smokeCount} short segments (max=${maxSegLen.toFixed(1)} cells, no muzzle tether)`)
  tools.destroy()
}

console.log('4. Rocket fire cooldown prevents rapid-click strobe barrage (#414 box 31)')
{
  const tools = await createCombatTools(null, 'rgba16float', { raycast: () => null })
  tools.select('rocket')
  for (let i = 0; i < 6; i++) {
    tools.fireRocket(eye, fwd)
    tools.update(1 / 60, eye, fwd)
  }
  ok(tools.state().rocket.fired === 1, `6 clicks in 0.1 s fire only 1 rocket (cooldown=${ROCKET_COOLDOWN}s)`)
  for (let i = 0; i < 24; i++) tools.update(1 / 60, eye, fwd) // +0.40 s
  tools.fireRocket(eye, fwd)
  ok(tools.state().rocket.fired === 2, 'rocket fires again once cooldown elapses')
  tools.destroy()
}

console.log('5. Racket and court semi-transparent prim colours are premultiplied (#414 box 15)')
{
  // Minimal mock SportsWasm sufficient to initialize TennisCourtController and trigger a fading racket swing.
  const mockSports = {
    reset() {},
    setOrigin() {},
    setCourt() {},
    clearRackets() {},
    spawn() { return 1 },
    remove() { return true },
    step() {},
    tick() { return 0 },
    readBall() { return { id: 1, pos: [0, 14, -20], vel: [0, 10, -80], spin: [0, 0, 0], radius: 0.335, flags: 0 } },
    readBallAtTick() { return null },
    readImpacts() { return [] },
    ballHit() { return true },
    racketSwing() { return true },
    replayBallHit() { return true },
    replayBallStep() {},
    replayRacketSwing() { return true },
    rollback() { return 0 },
    shiftBall() {},
    snapBall() {},
    writeSnapshot() { return new Uint8Array(0) },
  }
  const tools = await createCombatTools(null, 'rgba16float', {
    sports: mockSports,
    groundAt: () => 0,
  })
  tools.select('tennis')
  assert.ok(tools.tennisSetup([0, 16, 100]))
  // Trigger a serve which creates visualRacket (life=0.22 s); step 0.18 s (two 0.09 s steps) so fade ≈ 0.33.
  tools.tennisClick([0, 16, 100], [0, 0, 1])
  tools.update(0.09, [0, 16, 100], [0, 0, 1])
  tools.update(0.09, [0, 16, 100], [0, 0, 1])
  // Place camera behind the entire court looking +z so both the court and fading racket are in front of the eye.
  const { data, count } = tools.drawList([0, 16, -50], [0, 0, 1])
  let checkedFaded = 0
  let checkedCourt = 0
  for (let i = 0; i < count; i++) {
    const o = i * PRIM_FLOATS
    const r = data[o + 8], g = data[o + 9], b = data[o + 10], a = data[o + 11], core = data[o + 12]
    if (a > 0 && a < 0.99 && core === 0) {
      // Premultiplied colour invariant: RGB channels must never exceed alpha (would render as additive ghost).
      assert.ok(
        r <= a + 1e-4 && g <= a + 1e-4 && b <= a + 1e-4,
        `prim ${i} has non-premultiplied rgb=(${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)}) > alpha=${a.toFixed(3)}`,
      )
      if (a < 0.45) checkedFaded++
      else checkedCourt++
    }
  }
  ok(checkedFaded >= 10 && checkedCourt >= 6, `checked ${checkedFaded} fading racket prims and ${checkedCourt} semi-transparent court/net prims: all premultiplied`)
  tools.destroy()
}

console.log('6. Build tools EditUndoStack.undo(sample) preserves cells changed since the edit (#412 item 5)')
{
  const N = 64
  const at = (x, y, z) => x + N * (y + N * z)
  const cells = new Uint16Array(N * N * N)
  const sample = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= N || y >= N || z >= N ? 0 : cells[at(x, y, z)])
  const apply = (edit) => {
    const w = edit.words
    for (let i = 2; i < w.length; i += 5) {
      for (let x = w[i]; x < w[i + 1]; x++) cells[at(x, w[i + 2], w[i + 3])] = w[i + 4]
    }
  }
  const stack = new EditUndoStack()
  const BRICK = 8, STONE = 4, WOOD = 9
  // Pre-seed x=33 with WOOD so an unguarded undo after a blast to air would wrongly resurrect WOOD.
  for (let y = 10; y < 16; y++) for (let z = 31; z < 33; z++) cells[at(33, y, z)] = WOOD
  const wall = stampRuns('wall', [32, 10, 32], { mode: 'add', kind: BRICK, size: [10, 6, 2] })
  apply(stack.record(sample, wall.runs, 'wall'))

  // Simulate another edit/blast changing x=32 to STONE and blasting x=33 to air (0).
  for (let y = 10; y < 16; y++) {
    for (let z = 31; z < 33; z++) {
      cells[at(32, y, z)] = STONE
      cells[at(33, y, z)] = 0
    }
  }

  const undoEdit = stack.undo(sample)
  assert.ok(undoEdit)
  apply(undoEdit)

  // Untouched cells (x = 28..31) were undone back to air (0); modified cells (x = 32 STONE, x = 33 air) were NOT clobbered!
  ok(sample(29, 12, 32) === 0, 'guarded undo restores cells that still match the edit')
  ok(sample(32, 12, 32) === STONE, 'guarded undo does not clobber cells overwritten with another material')
  ok(sample(33, 12, 32) === 0, 'guarded undo leaves cells cleared by a later blast intact')
}

console.log('7. Build tools snapPlacement uses oriented OBB extents in free mode and guards zero normals (#397)')
{
  // Free mode: wall [20, 30, 4] at yaw 44° against +z face at z = 50 must not penetrate behind z = 50.
  const wallFree = snapPlacement([48, 10, 50], [0, 0, 1], [20, 30, 4], {
    mode: 'free', step: 1, yaw: 44, pitch: 0, roll: 0, angleStep: 1,
  })
  const stampedWall = stampRuns('wall', wallFree.origin, { mode: 'add', kind: 8, size: [20, 30, 4], yaw: wallFree.yaw, pitch: wallFree.pitch, roll: wallFree.roll })
  ok(stampedWall.box[2] >= 50, `free-mode 44° wall sits flush in front of z=50 (box min z=${stampedWall.box[2]}, origin z=${wallFree.origin[2].toFixed(2)})`)

  // Free mode: pitched slab [20, 4, 20] at pitch 45° on floor y = 10 must not sink below y = 10.
  const pitchedFloor = snapPlacement([48, 10, 48], [0, 1, 0], [20, 4, 20], {
    mode: 'free', step: 1, yaw: 0, pitch: 45, roll: 0, angleStep: 1,
  })
  const stampedSlab = stampRuns('slab', pitchedFloor.origin, { mode: 'add', kind: 8, size: [20, 4, 20], yaw: pitchedFloor.yaw, pitch: pitchedFloor.pitch, roll: pitchedFloor.roll })
  ok(stampedSlab.box[1] >= 10, `free-mode 45° pitched slab sits on floor y=10 without sinking (box min y=${stampedSlab.box[1]})`)

  // Local mode: zero hitNormal must never produce NaN.
  const zeroLocal = snapPlacement([48, 10, 48], [0, 0, 0], [20, 30, 4], {
    mode: 'local', step: 1, yaw: 0, pitch: 0, roll: 0, angleStep: 15,
  })
  ok(
    zeroLocal.origin.every(Number.isFinite) && Number.isFinite(zeroLocal.yaw) && Number.isFinite(zeroLocal.pitch) && Number.isFinite(zeroLocal.roll),
    `local-mode zero normal returns finite placement (origin=${zeroLocal.origin.join(',')})`,
  )
}

console.log(`combat-spells-regressions: ${passed} checks passed`)

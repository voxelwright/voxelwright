// Two mover answers 40 ms apart. At 200 cells/s both endpoints miss a walker by half a cell.
import assert from 'node:assert/strict'
import { BONE, BONE_COUNT, RAGDOLL_MODE } from '../../engine/page/ragdoll-bridge.ts'
import { BONE_KG, RagdollLiveController, RAGDOLL_KG, RAGDOLL_KNOCKDOWN_IMPULSE } from '../../engine/page/ragdoll-live.ts'
import { createRagdollSweep } from '../../engine/page/ragdoll-pedestrian.ts'

function crossing({ speed = 200, seed = -1, y = 9, z = 0, inCar = false, down = false, shield = false } = {}) {
  const live = new RagdollLiveController()
  const hits = [], counters = [], limp = new Map()
  if (seed >= 0) limp.set(seed, {})
  if (down) limp.set(7, {})
  live.adopt(seed, 33, { ragdollHit(...args) { counters.push(args); return true } })
  const folk = new Map([[7, { seed: 7, at: [0, 0, z], inCar }]])
  const sweepRagdolls = createRagdollSweep(() => live, folk, limp, (p, impulse) => {
    if (shield) return
    hits.push({ who: p.seed, impulse })
    limp.set(p.seed, {})
  })
  const bones = Array.from({ length: BONE_COUNT }, () => [0, 0, 0, 1])
  for (const x of [-speed * .02, speed * .02, -speed * .02]) {
    live.ingestPoses([{ id: 33, pelvisPos: [x, y, 0], mode: RAGDOLL_MODE.FullRagdoll, bones, missingLimbs: 0 }], .04)
    sweepRagdolls(-1)
    sweepRagdolls(-1) // same answer on a second render
  }
  return { hits, counters }
}

const { hits, counters } = crossing()
assert.equal(hits.length, 1, 'one knockdown even when crossing back through the limp walker')
assert.equal(hits[0].who, 7)
const [push, up, side] = hits[0].impulse
assert.ok(push >= RAGDOLL_KNOCKDOWN_IMPULSE && up === 0 && side === 0)
// What they were given is taken from the body that hit them, every bone of it slowed alike.
assert.deepEqual(counters.map(([id, bone, , cut]) => [id, bone, cut]), Array.from({ length: BONE_COUNT }, (_, bone) => [33, bone, 0]))
assert.ok(Math.abs(counters.reduce((sum, [, , recoil]) => sum + recoil[0], 0) + push) < 1e-6)
for (const [, bone, recoil] of counters) assert.ok(Math.abs(recoil[0] / BONE_KG[bone] + push / RAGDOLL_KG) < 1e-9 && !recoil[1] && !recoil[2])
assert.equal(crossing({ seed: 9 }).hits.length, 1)
assert.ok(crossing({ speed: 50 }).hits[0].impulse[0] < push)
assert.equal(crossing({ speed: 1000 }).hits[0].impulse[0], push)
assert.ok(crossing({ y: 17.1 }).hits.length && crossing({ y: -0.1 }).hits.length, 'legs over their shoulders, or a chest at their knees from the road beside their kerb, is a hit (#2590)')
// (The body in this check goes upright: its feet are 9 cells under its hips and its head 7 over them.)
const misses = [{ speed: 39 }, { speed: 40 }, { inCar: true }, { down: true }, { shield: true },
  { y: 26.1 }, { y: -9.1 }, { z: 3.51 }]
for (const args of misses) assert.deepEqual(crossing(args), { hits: [], counters: [] }, JSON.stringify(args))
console.log(`ok  ragdoll-pedestrian: ${6 + misses.length} scenarios`)

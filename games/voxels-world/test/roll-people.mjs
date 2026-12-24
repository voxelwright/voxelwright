// Out of a moving car and along the pavement (#2590), on the real core: whoever stands where any part of the rolling body
// passes is knocked down or made to stumble, and takes some of its speed. Only its hips used to be looked at: of 80 places
// it rolled over somebody in, they stood there untouched in 58. A wall and a parked car stop it.
//
//   node games/voxels-world/test/roll-people.mjs
import assert from 'node:assert/strict'
import { createLab, FLAT_STRIP, loadCar, openCore, PAD_Y } from '../../../engine/test/lib/drive-lab.mjs'
import { wordsOf } from '../../../engine/page/decks.ts'
import { BONE, poseToLimbTransforms, RAGDOLL_MODE } from '../../../engine/page/ragdoll-bridge.ts'
import { BONE_KG, RagdollLiveController, RAGDOLL_KNOCKDOWN_IMPULSE } from '../../../engine/page/ragdoll-live.ts'
import { createRagdollSweep } from '../../../engine/page/ragdoll-pedestrian.ts'

const module = openCore(), car = loadCar('hoshi_wrt'), AHEAD = 60
let checks = 0
const ok = (what) => { checks++; console.log(`  ok  ${what}`) }

/** Somebody jumps out at `speed` (cells a second). `people` stand at so many cells along the road and across it from where they left. */
function roll({ speed, people = [], hz = 60, seconds = 5, block }) {
  const lab = createLab(module, FLAT_STRIP), { core } = lab, id = lab.spawn(car, [1000, PAD_Y + 3, 4000])
  const write = (Words, v) => { const at = core.edits_room(v.length); new Words(core.memory.buffer, at, v.length).set(v) }
  lab.settle(id)
  let now = lab.step(id, 1)
  for (let i = 0; i < 3000 && now.speed < speed; i++) now = lab.step(id, 1)
  const start = [now.pos[0] - 5, PAD_Y, now.pos[2] + 17], face = Math.round(start[0] + AHEAD)
  let drawn = null, other = 0
  if (block === 'wall') { write(Int32Array, [5, 1, face, face + 1, PAD_Y, PAD_Y + 30, 3990, 4200, 5]); core.world_edit(-1) }
  if (block === 'drawn car') {
    const rows = Array.from({ length: 14 }, () => [-22, 22, -9, 9]).flat()
    drawn = [...wordsOf({ at: [face + 22, PAD_Y, start[2] + 3], rot: [0, 0, 0, 1], vel: [0, 0, 0], turning: 0, rows }), ...rows]
  }
  if (block === 'car') other = lab.spawn(car, [face, PAD_Y + 1, Math.round(start[2] - 7)])
  const body = core.ragdoll_bail(id, -5, -3, 17, Math.PI / 2 + 0.6, 0, 14, 28)
  assert.ok(body, 'there is room beside the car')
  const live = new RagdollLiveController(), limp = new Map(), met = [], through = new Set()
  live.adopt(-1, body, { ragdollHit: (who, bone, push, cut) => core.ragdoll_hit(who, bone, ...push, cut) !== 0 })
  const folk = new Map(people.map(([along, across], i) => [i + 1, { seed: i + 1, at: [start[0] + along, PAD_Y, start[2] + across], yaw: 0 }]))
  const strike = (bone) => (p, impulse) => {
    const fallen = core.ragdoll_spawn(...p.at, 0)
    core.ragdoll_enable_reflexes(fallen)
    core.ragdoll_hit(fallen, bone, ...impulse, 0)
    limp.set(p.seed, {})
    met.push({ id: fallen, push: Math.hypot(...impulse), modes: new Set() })
  }
  const sweep = createRagdollSweep(() => live, folk, limp, strike(BONE.Pelvis), strike(BONE.ThighL))
  const path = []
  for (let t = 0; t < seconds; t += 1 / hz) {
    if (drawn) { write(Float32Array, drawn); core.bodies_drawn_cars(drawn.length) }
    lab.drive(id, 1)
    if (other) lab.drive(other, 0)
    const { poses } = lab.advance(1 / hz)
    for (const m of met) { const p = poses.find((q) => q.id === m.id); if (p) m.modes.add(p.mode) }
    live.ingestPoses(poses, 1 / hz)
    sweep(-1)
    const own = poses.find((p) => p.id === body)
    if (!own) continue
    const { pelvisPos, limbs } = poseToLimbTransforms(own), last = path.at(-1)
    path.push({ at: pelvisPos, v: last ? Math.hypot(pelvisPos[0] - last.at[0], pelvisPos[2] - last.at[2]) * hz : speed })
    for (const [seed, { at }] of folk) if (limbs.some(({ com }) => Math.hypot(com[0] - at[0], com[2] - at[2]) < 2.2 && com[1] < at[1] + 17)) through.add(seed)
  }
  const rel = path.map((p) => ({ along: p.at[0] - start[0], across: p.at[2] - start[2], v: p.v }))
  return { path: rel, went: rel.at(-1).along, furthest: Math.max(...rel.map((p) => p.along)), met, through }
}

{
  let passed = 0, untouched = [], felled = 0
  for (const speed of [90, 167, 278]) {
    const free = roll({ speed }), by = (x) => free.path.reduce((a, b) => (Math.abs(b.along - x) < Math.abs(a.along - x) ? b : a))
    // (Where it has come to rest it lies at their feet.)
    for (let x = 30; x < free.went && by(x).v > 20; x += 20) for (const aside of [-8, -4, 0, 4, 8]) {
      const one = roll({ speed, people: [[x, by(x).across + aside]], seconds: 3 })
      if (!one.through.size) continue
      passed++
      if (!one.met.length) untouched.push(`${speed}: ${x}/${aside}`)
      else if (one.met[0].modes.has(RAGDOLL_MODE.FullRagdoll)) felled++
    }
  }
  assert.ok(passed > 60, `${passed} places`)
  assert.deepEqual(untouched, [], 'nobody is rolled through')
  assert.ok(felled > passed * 0.8, `${felled} of ${passed} are knocked down`)
  ok(`in ${passed} places where a part of the body passes through somebody, none stands there untouched (${felled} go down)`)
}
for (const speed of [167, 278]) {
  const free = roll({ speed }), mid = free.path.find((p) => p.along > 60), one = roll({ speed, people: [[60, mid.across]] })
  assert.equal(one.met.length, 1)
  assert.ok(one.met[0].push > RAGDOLL_KNOCKDOWN_IMPULSE)
  assert.ok(one.went < free.went * 0.85 && one.went > 60 * 0.8, `${one.went} of ${free.went}`)
  // Three abreast and close behind each other: more of it goes, and the body is not thrown back the way it came.
  const crowd = roll({ speed, people: [0, 1, 2].flatMap((k) => [-5, 0, 5].map((z) => [60 + k * 8, mid.across + z])) })
  assert.ok(crowd.met.length >= 3 && crowd.went < free.went * 0.85, `${crowd.met.length} met, ${crowd.went}`)
  const back = Math.max(...crowd.path.map((p, i) => Math.max(...crowd.path.slice(0, i + 1).map((q) => q.along)) - p.along))
  assert.ok(back < 10, `thrown back ${back.toFixed(0)} cells`)
  ok(`at ${speed} cells/s: ${(free.went / 10).toFixed(1)} m on an empty road, ${(one.went / 10).toFixed(1)} m with one in the way, ${(crowd.went / 10).toFixed(1)} m through ${crowd.met.length} of a crowd`)
}
{
  // Slow, at the end of the roll, they stumble and stay on their feet.
  const free = roll({ speed: 167 }), slow = free.path.find((p, i) => i > 30 && p.v < 30), one = roll({ speed: 167, people: [[slow.along + 5, slow.across]] })
  assert.equal(one.met.length, 1)
  assert.ok(one.met[0].push < RAGDOLL_KNOCKDOWN_IMPULSE && !one.met[0].modes.has(RAGDOLL_MODE.FullRagdoll), `${one.met[0].push}`)
  ok(`slid into at ${slow.v.toFixed(0)} cells/s they only stumble`)
}
for (const block of ['wall', 'drawn car', 'car']) {
  const past = [167, 278, 400].flatMap((speed) => [60, 20].map((hz) => roll({ speed, hz, block }).furthest - AHEAD))
  assert.ok(Math.max(...past) < 2, `${block}: hips ${past.map((v) => v.toFixed(1))} cells past its face`)
  ok(`a ${block} stops them, from 60 to 144 km/h and at 20 and 60 frames a second (hips ${Math.max(...past).toFixed(1)} cells past its face at most)`)
}
{
  // The page's weights are the core's: a bone struck with its own weight's worth goes as fast as any other.
  const lab = createLab(module, FLAT_STRIP), { core } = lab, id = core.ragdoll_spawn(1000, PAD_Y + 100, 4000, 0)
  BONE_KG.forEach((kg, bone) => core.ragdoll_hit(id, bone, kg * 100, 0, 0, 0))
  const at = () => poseToLimbTransforms(lab.advance(1 / 60).poses.find((p) => p.id === id)).limbs.map((l) => l.com[0])
  const from = at(), to = at(), v = from.map((x, k) => (to[k] - x) * 60)
  assert.ok(Math.max(...v) - Math.min(...v) < 6 && Math.abs(v[0] - 100) < 6, `${v.map((x) => x.toFixed(0))}`)
  ok('every bone is slowed alike')
}
console.log(`roll-people: ${checks} ok`)

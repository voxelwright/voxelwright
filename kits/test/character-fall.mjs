// Whoever is struck falls from the pose they were last drawn in (#1405). Their ragdoll used to begin standing to attention,
// arms down and legs straight, whatever they were doing: a jump as it took over, and two people struck together went head
// over heels as one. Every shipped rig is drawn doing different things, handed to the built core and read back. Node, no GPU.
//
//   node kits/test/character-fall.mjs      (after npm --prefix engine run core)
//
// With --standing the same is measured of the standing start, which fails.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createAnimInstance, stepCharacterAnim } from '../characters/character-anim.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import { ragdollRigFor, segmentsOf } from '../characters/character-ragdoll.ts'
import { BONE, drawnWords, poseToLimbTransforms, quatRotate } from '../../engine/page/ragdoll-bridge.ts'
import { read } from '../../engine/page/told.ts'
import { roster, donors } from './motion/cast.mjs'

const STANDING = process.argv.includes('--standing'), DT = 1 / 60
const { instance } = await WebAssembly.instantiate(readFileSync(new URL('../../engine/page/core.wasm', import.meta.url)))
const core = instance.exports
const packs = roster.map((a) => borrowClips(a, donors)).filter((a) => ragdollRigFor(a))
let passed = 0
const ok = (what) => { passed++; console.log(`  ok  ${what}`) }
const X = 720, Z = 4070, FLOOR = core.ground_at(X, Z) + 1
const degrees = (r) => r * 180 / Math.PI
/** The way a bone points, in its own frame: along the limb, forward for a foot and across for the hips. */
const along = (b) => b === BONE.FootL || b === BONE.FootR ? [0, 0, -1] : b === BONE.Pelvis ? [1, 0, 0] : [0, 1, 0]
const between = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])))

const DOING = {
  standing: {}, walking: { walking: 1, pace: 14 }, running: { walking: 1, running: 1, pace: 40 },
  'filming with a phone': { filming: 1 }, 'on a phone as they walk': { reading: 1, walking: 1, pace: 12 }, crouching: { crouching: true, walking: 1, pace: 8 },
}
/** Somebody drawn at the place above for `frames`, then their body as the renderer hands it over. */
const drawnAs = (asset, person, frames, yaw = 0.7) => {
  const inst = createAnimInstance(asset), pace = person.pace ?? 0, go = [Math.sin(yaw) * pace, 0, -Math.cos(yaw) * pace]
  let t = 50
  for (let i = frames; i >= 0; i--) {
    t += DT
    const at = [X - go[0] * i * DT, FLOOR, Z - go[2] * i * DT]
    stepCharacterAnim(inst, { seed: 11, own: false, walking: 0, running: 0, stride: 0, time: t, down: 0, yaw, ...person, at }, [X - 8, FLOOR, Z - 8], t)
  }
  return { body: segmentsOf(asset, ragdollRigFor(asset), inst.worldMats, inst.outModel, inst.outAnchor), go, yaw }
}
const spawn = ({ body, go, yaw }) => {
  if (STANDING) return core.ragdoll_spawn(X, FLOOR, Z, yaw)
  const words = drawnWords(body, go), room = core.edits_room(words.length)
  new Float32Array(core.memory.buffer, room, words.length).set(words)
  return core.ragdoll_spawn_drawn(X, FLOOR, Z, yaw, words.length)
}
const step = (id) => {
  const n = core.bodies_advance(DT)
  return read(new Uint32Array(core.memory.buffer, core.bodies_words(), n)).poses.find((p) => p.id === id)
}

{
  const worst = {}
  for (const asset of packs) for (const [what, person] of Object.entries(DOING)) for (const frames of [60, 71, 83, 95]) {
    const d = drawnAs(asset, person, frames), id = spawn(d), pose = step(id)
    assert.ok(pose, `${asset.name}, ${what}: the core made somebody`)
    const w = worst[what] ??= { turn: 0, foot: 0, hips: 0, spin: 0, who: '', whose: '', spins: '' }
    for (let b = 0; b < 13; b++) {
      const was = quatRotate([...d.body.turns.subarray(b * 4, b * 4 + 4)], along(b)), off = between(was, quatRotate(pose.bones[b], along(b)))
      const name = `${asset.name}, ${Object.keys(BONE).find((k) => BONE[k] === b)}`
      if (b === BONE.FootL || b === BONE.FootR) { if (off > w.foot) { w.foot = off; w.whose = name } } else if (off > w.turn) { w.turn = off; w.who = name }
    }
    const low = quatRotate(pose.bones[BONE.Pelvis], [0, -0.45, 0]), hips = pose.pelvisPos.map((v, k) => v + low[k] - d.go[k] * DT)
    w.hips = Math.max(w.hips, Math.hypot(...hips.map((v, k) => v - d.body.hips[k])))
    // (Nothing has struck them: a limb that turns fast now was thrown about by the start itself. A foot comes down on the road.)
    const next = step(id)
    for (let b = 0; b < 13; b++) { const spin = between(quatRotate(pose.bones[b], along(b)), quatRotate(next.bones[b], along(b))) / DT; if (b !== BONE.FootL && b !== BONE.FootR && spin > w.spin) { w.spin = spin; w.spins = `${asset.name}, ${Object.keys(BONE).find((k) => BONE[k] === b)}` } }
    core.ragdoll_remove(id)
  }
  for (const [what, w] of Object.entries(worst)) console.log(`      ${what}: a foot at most ${degrees(w.foot).toFixed(1)} degrees (${w.whose}); a limb then turns at ${w.spin.toFixed(1)} rad/s at most (${w.spins})`)
  for (const [what, w] of Object.entries(worst)) console.log(`      ${what}: a limb points at most ${degrees(w.turn).toFixed(1)} degrees from where it was drawn (${w.who}), the hips ${w.hips.toFixed(2)} cells`)
  // Two things this body cannot do as it was drawn: its ankles only bend, and turn neither out nor far, and its legs are one
  // length, so that whoever has shorter ones is lifted by the difference. The drawing eases both in (RAGDOLL_IN_SECONDS).
  for (const [what, w] of Object.entries(worst)) {
    assert.ok(degrees(w.turn) < 15, `${what}: ${w.who} jumps ${degrees(w.turn).toFixed(0)} degrees as the ragdoll takes over`)
    assert.ok(degrees(w.foot) < 55, `${what}: ${w.whose} jumps ${degrees(w.foot).toFixed(0)} degrees`)
    assert.ok(w.hips < 1.7, `${what}: the hips jump ${w.hips.toFixed(2)} cells`)
    // (A shin is 4 cells long: it turns at that rate over a planted foot, by itself.)
    const own = (DOING[what].pace ?? 0) / 4
    assert.ok(w.spin < 5 + own, `${what}: ${w.spins} is thrown about at ${w.spin.toFixed(1)} rad/s by the start itself`)
  }
  ok(`${packs.length} rigs, ${Object.keys(DOING).length} things to be doing: the ragdoll begins in the pose that was drawn`)
}
{
  // Four people walking, each at another point of their stride, run into at 50 km/h as the street does it.
  const falls = [60, 68, 76, 84].map((frames) => {
    const d = drawnAs(packs.find((a) => a.name.startsWith('resident')), DOING.walking, frames), id = spawn(d), ways = []
    core.ragdoll_hit(id, BONE.Pelvis, 8000, 1800, 0, 0)
    for (let i = 1; i <= 90; i++) { const p = step(id); if (p && i % 15 === 0) ways.push(quatRotate(p.bones[BONE.Chest], [0, 1, 0])) }
    core.ragdoll_remove(id)
    return ways
  })
  const pairs = falls.flatMap((a, i) => falls.slice(i + 1).map((b) => Math.max(...a.map((v, k) => degrees(between(v, b[k]))))))
  console.log(`      how far any two of them come to lie apart: ${pairs.map((v) => v.toFixed(0)).join(', ')} degrees`)
  assert.ok(Math.min(...pairs) > 20, `two of them fall as one (${Math.min(...pairs).toFixed(0)} degrees apart at most)`)
  ok('struck alike in different strides, no two fall alike')
}
{
  // A driver jumps out at 100 km/h: their ragdoll starts beside the door. Told in the car's own frame, they go out by it.
  const asset = packs[0], rig = ragdollRigFor(asset), inst = createAnimInstance(asset), SPEED = 278, SIDE = 14
  const id = core.ragdoll_spawn(X, FLOOR, Z, 0), raw = step(id)
  core.ragdoll_remove(id)
  let quickest = 0, behind = 0, last = null, end = null
  for (let i = 0; i < 60; i++) {
    const t = 50 + i * DT, z = Z - SPEED * i * DT, at = [X, FLOOR, z], out = i >= 30
    const how = out ? { at: [X + SIDE, FLOOR, z], ragdollPose: poseToLimbTransforms({ ...raw, pelvisPos: [X + SIDE, raw.pelvisPos[1], z] }) } : { at, inCar: true }
    stepCharacterAnim(inst, { seed: 11, own: true, walking: 0, running: 0, stride: 0, time: t, down: 0, yaw: 0, ...how }, [X - 8, FLOOR, Z - 8], t)
    const { hips } = segmentsOf(asset, rig, inst.worldMats, inst.outModel, inst.outAnchor), here = [hips[0] - X, hips[1], hips[2] - z]
    if (out) { quickest = Math.max(quickest, Math.hypot(...here.map((v, k) => v - last[k]))); behind = Math.max(behind, here[2] - Math.max(last[2], 0)) }
    last = here; end = here
  }
  console.log(`      out of the seat they move ${quickest.toFixed(1)} cells a frame at the most, and lag ${behind.toFixed(1)} behind the door`)
  assert.ok(Math.abs(end[0] - SIDE) < 1, `they end where the ragdoll is (${end.map((v) => v.toFixed(1))})`)
  assert.ok(quickest < 2.6, `they are beside the car from one frame to the next (${quickest.toFixed(1)} cells)`)
  assert.ok(behind < 1.5, `they come out ${behind.toFixed(1)} cells behind the door`)
  ok('out of a moving car they go by its door, and not from the seat to the road in two frames')
}
{
  // Words that are no pose: somebody stands there, as before.
  for (const spoil of [(w) => { w[0] = NaN }, (w) => { w.fill(0, 6, 10) }, (w) => w.subarray(1)]) {
    let words = drawnWords(drawnAs(packs[0], {}, 60).body, [0, 0, 0]); words = spoil(words) ?? words
    new Float32Array(core.memory.buffer, core.edits_room(words.length), words.length).set(words)
    const id = core.ragdoll_spawn_drawn(X, FLOOR, Z, 0, words.length), pose = step(id)
    assert.ok(pose && quatRotate(pose.bones[BONE.Chest], [0, 1, 0])[1] > 0.99 && pose.pelvisPos.every(Number.isFinite))
    core.ragdoll_remove(id)
  }
  ok('told nonsense, the core stands them up straight')
}
console.log(`character-fall: ${passed} ok`)

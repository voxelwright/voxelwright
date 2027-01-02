// Whoever is struck falls from the pose they were last drawn in (#1405). Their ragdoll used to begin standing to attention,
// arms down and legs straight, whatever they were doing: a jump as it took over, and two people struck together went head
// over heels as one. Every shipped rig is drawn doing different things, handed to the built core and read back. Node, no GPU.
//
//   node kits/test/character-fall.mjs      (after npm --prefix engine run core)
//
// With --standing the same is measured of the standing start, which fails.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createAnimInstance, drawnBodyOf, stepCharacterAnim } from '../characters/character-anim.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import { ragdollRigFor } from '../characters/character-ragdoll.ts'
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
const footGround = (x, z) => core.ground_at(Math.floor(x), Math.floor(z)) + 1
const degrees = (r) => r * 180 / Math.PI
/** The way a bone points, in its own frame: along the limb, forward for a foot and across for the hips. */
const along = (b) => b === BONE.FootL || b === BONE.FootR ? [0, 0, -1] : b === BONE.Pelvis ? [1, 0, 0] : [0, 1, 0]
const between = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])))

const DOING = {
  standing: {}, walking: { walking: 1, pace: 14 }, running: { walking: 1, running: 1, pace: 40 },
  'filming with a phone': { filming: 1 }, 'on a phone as they walk': { reading: 1, walking: 1, pace: 12 }, crouching: { crouching: true, walking: 1, pace: 8 },
}
/** Somebody drawn at the place above for `frames`, then their body as the renderer hands it over. `aside`: how far from the way
 * they face they go (radians). */
const drawnAs = (asset, person, frames, yaw = 0.7, aside = 0) => {
  const inst = createAnimInstance(asset), pace = person.pace ?? 0, go = [Math.sin(yaw + aside) * pace, 0, -Math.cos(yaw + aside) * pace]
  let t = 50
  for (let i = frames; i >= 0; i--) {
    t += DT
    const at = [X - go[0] * i * DT, FLOOR, Z - go[2] * i * DT]
    stepCharacterAnim(inst, { seed: 11, own: false, walking: 0, running: 0, stride: 0, time: t, down: 0, yaw, footGround, ...person, at }, [X - 8, FLOOR, Z - 8], t)
  }
  return { body: drawnBodyOf(inst), go, yaw, inst, t }
}
const spawn = ({ body, yaw }) => {
  if (STANDING) return core.ragdoll_spawn(X, FLOOR, Z, yaw)
  const words = drawnWords(body, [X, FLOOR, Z]), room = core.edits_room(words.length)
  new Float32Array(core.memory.buffer, room, words.length).set(words)
  return core.ragdoll_spawn_drawn(X, FLOOR, Z, yaw, words.length)
}
const step = (id, dt = DT) => {
  const n = core.bodies_advance(dt)
  return read(new Uint32Array(core.memory.buffer, core.bodies_words(), n)).poses.find((p) => p.id === id)
}

{
  const worst = {}
  for (const asset of packs) for (const [what, person] of Object.entries(DOING)) for (const frames of [60, 71, 83, 95]) {
    const d = drawnAs(asset, person, frames), id = spawn(d), pose = step(id, 0)
    assert.ok(pose, `${asset.name}, ${what}: the core made somebody`)
    const w = worst[what] ??= { turn: 0, foot: 0, hips: 0, spin: 0, who: '', whose: '', spins: '' }
    for (let b = 0; b < 13; b++) {
      const was = quatRotate([...d.body.turns.subarray(b * 4, b * 4 + 4)], along(b)), off = between(was, quatRotate(pose.bones[b], along(b)))
      const name = `${asset.name}, ${Object.keys(BONE).find((k) => BONE[k] === b)}`
      if (b === BONE.FootL || b === BONE.FootR) { if (off > w.foot) { w.foot = off; w.whose = name } } else if (off > w.turn) { w.turn = off; w.who = name }
    }
    const low = quatRotate(pose.bones[BONE.Pelvis], [0, -0.45, 0]), hips = pose.pelvisPos.map((v, k) => v + low[k])
    w.hips = Math.max(w.hips, Math.hypot(...hips.map((v, k) => v - d.body.hips[k])))
    // (Nothing has struck them: a limb that turns fast now was thrown about by the start itself. A foot comes down on the road.)
    const next = step(id)
    for (let b = 0; b < 13; b++) { const spin = between(quatRotate(pose.bones[b], along(b)), quatRotate(next.bones[b], along(b))) / DT; if (b !== BONE.FootL && b !== BONE.FootR && spin > w.spin) { w.spin = spin; w.spins = `${asset.name}, ${Object.keys(BONE).find((k) => BONE[k] === b)}` } }
    core.ragdoll_remove(id)
  }
  for (const [what, w] of Object.entries(worst)) console.log(`      ${what}: a foot at most ${degrees(w.foot).toFixed(1)} degrees (${w.whose}); a limb then turns at ${w.spin.toFixed(1)} rad/s at most (${w.spins})`)
  for (const [what, w] of Object.entries(worst)) console.log(`      ${what}: a limb points at most ${degrees(w.turn).toFixed(1)} degrees from where it was drawn (${w.who}), the hips ${w.hips.toFixed(2)} cells`)
  // One thing this body cannot do as it was drawn: its ankles only bend, and turn neither out nor far. The drawing eases that
  // in (RAGDOLL_IN_SECONDS). Its legs are as long as the drawn ones (own-legs.ts), so the hips are where they were. On one
  // length of leg for everybody they were lifted by up to 16 cm.
  for (const [what, w] of Object.entries(worst)) {
    assert.ok(degrees(w.turn) < 15, `${what}: ${w.who} jumps ${degrees(w.turn).toFixed(0)} degrees as the ragdoll takes over`)
    assert.ok(degrees(w.foot) < 55, `${what}: ${w.whose} jumps ${degrees(w.foot).toFixed(0)} degrees`)
    assert.ok(w.hips < 0.05, `${what}: the hips jump ${w.hips.toFixed(2)} cells`)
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
  // Struck at 50 km/h from every side, nobody's legs open into a split. The hips let a thigh go out straight sideways: in
  // 41 of 96 such falls the legs stood more than 100 degrees apart for over 0.3 s, in the air and on the road.
  const asset = packs.find((a) => a.name.startsWith('resident')), down = [0, -1, 0]
  const HELD = 105
  let open = 0, whose = '', splits = 0, falls = 0, kick = 0
  for (const what of ['walking', 'running', 'standing']) for (const frames of [60, 72]) for (let way = 0; way < 8; way++) {
    const id = spawn(drawnAs(asset, DOING[what], frames)), a = way * Math.PI / 4
    core.ragdoll_hit(id, BONE.Pelvis, 8000 * Math.cos(a), 1800, 8000 * Math.sin(a), 0)
    let wide = 0, longest = 0, seen = 0, from = null, went = 0
    for (let i = 0; i < 150; i++) {
      const p = step(id)
      if (!p) break
      from ??= [...p.pelvisPos]; went = Math.hypot(p.pelvisPos[0] - from[0], p.pelvisPos[2] - from[2]); seen++
      const apart = degrees(between(quatRotate(p.bones[BONE.ThighL], down), quatRotate(p.bones[BONE.ThighR], down)))
      if (apart > open) { open = apart; whose = `${what}, pushed at ${way * 45} degrees` }
      longest = Math.max(longest, wide = apart > HELD ? wide + DT : 0)
      // How far up in front of the body a leg comes with its knee straight.
      const [hx, hy, hz, hw] = p.bones[BONE.Pelvis]
      for (const [thigh, shin] of [[BONE.ThighL, BONE.ShinL], [BONE.ThighR, BONE.ShinR]]) {
        const along = quatRotate(p.bones[thigh], down), d = quatRotate([-hx, -hy, -hz, hw], along)
        if (degrees(between(along, quatRotate(p.bones[shin], down))) < 20) kick = Math.max(kick, degrees(Math.atan2(-d[2], -d[1])))
      }
    }
    core.ragdoll_remove(id)
    assert.ok(seen === 150 && went > 10, `${what}, pushed at ${way * 45} degrees: thrown and followed to the end (${seen} steps, ${went.toFixed(0)} cells)`)
    falls++
    if (longest > 0.3) splits++
  }
  console.log(`      legs at most ${open.toFixed(0)} degrees apart (${whose}); over ${HELD} for more than 0.3 s in ${splits} of ${falls} falls`)
  // (They are held at 100, and are a little past it: lying on them, by a degree or two in one fall of 200, and for the moment a
  // blow lands by more.)
  assert.ok(open < 115 && splits === 0, `people are thrown into splits (${open.toFixed(0)} degrees, ${splits} of ${falls} falls)`)
  assert.ok(kick < 105, `a straight leg comes ${kick.toFixed(0)} degrees up in front of them`)
  ok(`nobody who is struck falls into a split, or kicks a straight leg more than ${kick.toFixed(0)} degrees up`)
}
{
  // A driver jumps out at 100 km/h: their ragdoll starts beside the door. Told in the car's own frame, they go out by it.
  const asset = packs[0], inst = createAnimInstance(asset), SPEED = 278, SIDE = 14
  const id = core.ragdoll_spawn(X, FLOOR, Z, 0), raw = step(id)
  core.ragdoll_remove(id)
  let quickest = 0, behind = 0, last = null, end = null
  for (let i = 0; i < 60; i++) {
    const t = 50 + i * DT, z = Z - SPEED * i * DT, at = [X, FLOOR, z], out = i >= 30
    const how = out ? { at: [X + SIDE, FLOOR, z], ragdollPose: poseToLimbTransforms({ ...raw, pelvisPos: [X + SIDE, raw.pelvisPos[1], z] }) } : { at, inCar: true }
    stepCharacterAnim(inst, { seed: 11, own: true, walking: 0, running: 0, stride: 0, time: t, down: 0, yaw: 0, ...how }, [X - 8, FLOOR, Z - 8], t)
    const { hips } = drawnBodyOf(inst), here = [hips[0] - X, hips[1], hips[2] - z]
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
  // Knocked about, every limb is solid to the others. A phone held to the chest may not be flung off it by the first step:
  // struck twice with nothing left over, they only begin to fall.
  let worst = 0, whose = ''
  for (const asset of packs) for (const what of ['filming with a phone', 'on a phone as they walk', 'running']) {
    const d = drawnAs(asset, DOING[what], 71), id = spawn(d)
    for (const way of [1, -1]) core.ragdoll_hit(id, BONE.Pelvis, 4000 * way, 0, 0, 0)
    // (Asked to step no time at all, the core tells of them as they begin.)
    let was = step(id, 0)
    for (let i = 0; i < 5; i++) {
      const now = step(id, 1 / 240)
      assert.equal(now.mode, 2, 'they are limp')
      for (let b = 0; b < 13; b++) {
        const spin = between(quatRotate(was.bones[b], along(b)), quatRotate(now.bones[b], along(b))) * 240 - (DOING[what].pace ?? 0) / 4
        if (b !== BONE.FootL && b !== BONE.FootR && spin > worst) { worst = spin; whose = `${asset.name}, ${what}, ${Object.keys(BONE).find((k) => BONE[k] === b)}` }
      }
      was = now
    }
    core.ragdoll_remove(id)
  }
  console.log(`      limp, a limb turns at ${worst.toFixed(1)} rad/s at the most in the first steps (${whose})`)
  assert.ok(worst < 8, `a limb is flung off the body it starts in (${worst.toFixed(1)} rad/s: ${whose})`)
  ok('nor are limbs that touch flung apart as they go limp')
}
{
  // An officer backs off and steps aside with their eyes on whoever they aim at. Struck, they fell towards them.
  for (const aside of [Math.PI, Math.PI / 2, -Math.PI / 2]) {
    const { body, go } = drawnAs(packs[0], { walking: 1, pace: 18 }, 60, 0.7, aside)
    assert.ok(Math.hypot(body.goes[0] - go[0], body.goes[2] - go[2]) < 1 && body.goes[1] === 0, `they fall the way they went (${body.goes}, not ${go})`)
  }
  ok('they fall the way they were going, whichever way they faced')
}
{
  // Limp, they are told from where they were drawn and then from where their body is. The step between the two is no speed of
  // theirs, and what they had before it was told from another place: the next blend begins with neither.
  for (const asset of packs) {
    const d = drawnAs(asset, DOING.running, 60), id = spawn(d), { inst } = d
    core.ragdoll_hit(id, BONE.Chest, 0, 0, 700, 0)
    const kept = []
    for (let i = 1; i < 15; i++) {
      const ragdollPose = poseToLimbTransforms(step(id)), was = inst.ragdollFromPlace
      stepCharacterAnim(inst, { seed: 11, own: false, walking: 0, running: 0, stride: 0, down: 0, yaw: ragdollPose.yaw, at: ragdollPose.feetPos, time: d.t + i * DT, ragdollPose }, [X - 8, FLOOR, Z - 8], d.t + i * DT)
      kept.push(was && !inst.ragdollFromPlace ? 'from their body' : inst.inertializer.hasVelocity)
      if (kept.at(-1) === 'from their body') assert.equal(inst.inertializer.hasVelocity, false, `${asset.name}: a speed from before is kept as they are told from their body`)
    }
    core.ragdoll_remove(id)
    assert.deepEqual([kept.filter((k) => k === 'from their body').length, kept.at(-1)], [1, true], `${asset.name}: once, and then they have a speed again (${kept})`)
  }
  ok('no speed is carried over from where they were drawn to where their body is')
}
{
  // Put down somewhere else: the body that was drawn is not there, and the way there was no speed of theirs.
  const there = drawnAs(packs[0], DOING.walking, 60)
  assert.equal(drawnWords(there.body, [X + 100, FLOOR, Z]), undefined, 'a body drawn 10 m away is nobody’s here')
  assert.equal(drawnWords(there.body, [X - 10, FLOOR, Z]), undefined, 'nor is one drawn a metre away')
  assert.ok(drawnWords(there.body, [X + 3, FLOOR, Z]), 'one that was drawn a step ago is')
  const { inst, t } = there, pose = { ...step(spawn(there)) }, at = [X + 100, FLOOR, Z], anchor = [X - 8, FLOOR, Z - 8]
  const how = { seed: 11, own: false, walking: 0, running: 0, stride: 0, down: 0, yaw: 0.7, at }
  stepCharacterAnim(inst, { ...how, time: t + DT }, anchor, t + DT)
  let far = 0
  for (let i = 2; i < 14; i++) {
    stepCharacterAnim(inst, { ...how, time: t + i * DT, ragdollPose: poseToLimbTransforms({ ...pose, pelvisPos: [at[0], pose.pelvisPos[1], Z] }) }, anchor, t + i * DT)
    const { hips } = drawnBodyOf(inst)
    far = Math.max(far, Math.hypot(hips[0] - at[0], hips[2] - Z))
  }
  assert.ok(far < 4, `struck as they were put down, they are drawn ${far.toFixed(0)} cells from where they lie`)
  ok('somebody put down elsewhere falls there, and does not fly on')
}
{
  // Words that are no pose: somebody stands there, as before.
  for (const spoil of [(w) => { w[0] = NaN }, (w) => { w.fill(0, 6, 10) }, (w) => w.subarray(1)]) {
    let words = drawnWords(drawnAs(packs[0], {}, 60).body, [X, FLOOR, Z]); words = spoil(words) ?? words
    new Float32Array(core.memory.buffer, core.edits_room(words.length), words.length).set(words)
    const id = core.ragdoll_spawn_drawn(X, FLOOR, Z, 0, words.length), pose = step(id)
    assert.ok(pose && quatRotate(pose.bones[BONE.Chest], [0, 1, 0])[1] > 0.99 && pose.pelvisPos.every(Number.isFinite))
    core.ragdoll_remove(id)
  }
  // A place that is none: nobody is made, and that is said.
  const words = drawnWords(drawnAs(packs[0], {}, 60).body, [X, FLOOR, Z])
  for (const at of [[NaN, FLOOR, Z], [X, Infinity, Z], [X, FLOOR, -Infinity]]) {
    new Float32Array(core.memory.buffer, core.edits_room(words.length), words.length).set(words)
    assert.deepEqual([core.ragdoll_spawn_drawn(...at, 0, words.length), core.ragdoll_spawn(...at, 0)], [0, 0])
  }
  ok('told nonsense, the core stands them up straight')
}
console.log(`character-fall: ${passed} ok`)

// Headless checks of how skinned people move and stand, on the shipped packs (Node, no GPU):
//   - #1078  every pack's soles meet Y = 0 in the bind pose and through its idle (a guard: today's packs pass; the
//            sunk shoe the review saw is not in the packs, see the PR)
//   - #1083  a change of gait keeps the feet in step; a pace hovering at a gait boundary does not flip clips; armed,
//            the legs go the way the body moves (sideways, backwards) while the chest keeps its aim; the drawn body
//            turns to a new facing smoothly, at the same pace at any frame rate, and at once when aiming
//   - #1130  standing loops keep the elbows in at the sides (the lent phone clip splayed them 17 to 28 cm) with the
//            hands where the clip holds them; standing loops do not come round on one fixed beat, nor in step
//   - #1131  a push reels the body: the hands stay below the chin and the neck stays straight
//   - #1176  running armed up and down a stepped slope: one gait, no jump clip for a frame off the ground, each foot on
//            the slope (not sunk into it uphill), the chest leaning into the hill within bounds, the rifle in both hands
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { bindJoints, skinOf, skinnedMiddle, kneeBend, rotationDegrees } from './motion/skin.mjs'
import { CHR_STATIC_FLOATS, resolveClipAliases } from '../../engine/page/character-format.ts'
import { chooseClipPlanForPerson, createAnimInstance, crowdVariety, fitLeg, stepCharacterAnim, writeCharacterModelMatrix } from '../characters/character-anim.ts'
import * as borrow from '../characters/character-borrow.ts'
import { ACTION_CLIPS, askClip, BORROWED_CLIPS, borrowClips, clipAsks, forgetAsks, lendClip } from '../characters/character-borrow.ts'
import { forwardKinematics, limbRigFor, solveTwoBone, translateNodeModel } from '../characters/character-ik.ts'
import { emotesOf, learnEmotes } from '../../engine/page/emotes.ts'
import { footGroundAt } from '../../engine/page/foot-ground.ts'
import { moveOf } from '../../engine/page/moves.ts'
import { SF_PLAYER_SKIN, SF_SPECIALIST_SKINS } from '../../engine/page/sf-resident-roster.ts'

import { roster as raw, donors } from './motion/cast.mjs'
let passed = 0
const failed = []
const ok = (msg) => { passed++; console.log(`  ok  ${msg}`) }
/** Runs one check; a failure is reported and the rest still run, so a run on old code shows every fault at once. */
const check = (fn) => { try { fn() } catch (e) { failed.push(e); console.log(`  FAIL  ${e instanceof Error ? e.message : String(e)}`) } }

assert.ok(raw.length >= 20, `expected the shipped roster, found ${raw.length} packs`)
// As the street has them: every pack lent the clips it lacks (character-borrow.ts).
const packs = raw.map((a) => borrowClips(a, donors))
const byName = new Map(packs.map((a) => [a.name, a]))
const player = byName.get('player-one')
assert.ok(player, 'player-one ships')

const FPS = 60, DT = 1 / FPS
const deg = (r) => (r * 180) / Math.PI

/** Model-space (feet at 0, facing -Z, cells) position of a node after the last step. */
const local = (inst, node) => [inst.worldMats[node * 16 + 12], inst.worldMats[node * 16 + 13], inst.worldMats[node * 16 + 14]]
/** World position (cells, anchor 0) of a node after the last step. */
const world = (inst, node) => {
  const m = inst.model, [x, y, z] = local(inst, node)
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]
}
/** A node's world axis (column `c` of its world matrix through the model matrix), normalized. */
const axisOf = (inst, node, c) => {
  const m = inst.model, w = inst.worldMats, o = node * 16 + c * 4
  const x = m[0] * w[o] + m[4] * w[o + 1] + m[8] * w[o + 2], y = m[1] * w[o] + m[5] * w[o + 1] + m[9] * w[o + 2], z = m[2] * w[o] + m[6] * w[o + 1] + m[10] * w[o + 2]
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
/** The drawn facing (Person.yaw convention) from the model matrix: forward is -(column 2). */
const drawnYaw = (inst) => Math.atan2(-inst.model[8], inst.model[10])
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))

// At the frunk, check the drawn hands against the two lower edges of the
// module. Merely attaching it to a reading clip leaves a palm out of reach.
check(() => {
  const asset = byName.get(SF_SPECIALIST_SKINS.clerk)
  const inst = createAnimInstance(asset)
  const p = { at: [0, 0, 0], yaw: 0, seed: 1086001, reading: 1, handR: new Float64Array(12) }
  const hands = ['Left', 'Right'].map(side => asset.nodes.findIndex(n => n.name.endsWith(side + 'HandIndex2')))
  assert.ok(hands.every(id => id >= 0))
  for (let i = 0; i < 90; i++) {
    const h = 11.31 + 0.09 * Math.sin(i * DT * 2.5)
    p.carry = { left: [-1.24, h, -4.4], right: [1.24, h, -4.4], weight: 1 }
    stepCharacterAnim(inst, p, [0, 0, 0], i * DT)
    for (const [side, joint] of hands.entries()) {
      const target = side ? p.carry.right : p.carry.left
      const miss = Math.hypot(...sub(world(inst, joint), target)) * 10
      assert.ok(miss < 5, `Mack's index finger misses the grip by ${miss.toFixed(1)} cm`)
    }
  }
  ok('Mack supports the Core with both hands through the inspection')
})

// #1427. A loose wrist's thumb axis used to roll the whole prop across the thigh.
// Measure the actual grip and finger joints through the idle and a moving carry.
check(() => {
  const tip = player.nodes.findIndex(n => /RightHandIndex4$/i.test(n.name))
  assert.ok(tip >= 0)
  for (const tool of ['sixSeven', 'deagle', 'mac10']) {
    const inst = createAnimInstance(player)
    const h = new Float64Array(12)
    const p = { at: [0, 0, 0], yaw: 0, seed: 1, own: true, handR: h, weaponAnim: { tool, ads: false, fireAge: Infinity } }
    for (let i = 0; i < 180; i++) {
      // The knockdown blend approaches zero asymptotically after getting up.
      if (i === 90) p.down = 1e-6
      if (i > 60) {
        p.walking = 1
        p.pace = 14
        p.yaw += 0.035
        p.at[0] += Math.sin(p.yaw) * p.pace * DT
        p.at[2] -= Math.cos(p.yaw) * p.pace * DT
      }
      stepCharacterAnim(inst, p, [0, 0, 0], i * DT)
      const right = norm(inst.model.subarray(0, 3)), back = norm(inst.model.subarray(8, 11))
      const grip = h.subarray(9), along = h.subarray(3, 6)
      assert.ok(dot(right, h) > 0.93, tool + ' stays side-on to the thigh')
      assert.ok(h[4] > 0.65 && dot(back, along) > 0.25, tool + ' hangs down and forward')
      assert.ok(dot(right, sub(grip, p.at)) > 1.9, tool + ' clears the leg')
      assert.ok(Math.hypot(...sub(grip, world(inst, player.bones.rightHand))) < 1, tool + ' stays in the palm')
      // (The first finger is on the trigger, a cell ahead of the middle of the grip; how the palm lies is weapon-clearance.mjs's.)
      assert.ok(Math.hypot(...sub(grip, world(inst, tip))) < 1.25, tool + ' fingers wrap the grip')
    }
  }
  ok('sidearms hang beside the leg with a closed grip while standing, walking and turning')
})

// Running with a sidearm keeps the barrel forward and slightly outward/down (never pitched
// steeply into the thigh or poking the grip out the back of the hand). The barrel is the
// one shots leave from, `handR`; the grip is the drawn one, which swings with the arm, and its
// barrel with it: down along the thigh and up again, never in to the legs or back.
check(() => {
  for (const tool of ['sixSeven', 'deagle', 'mac10']) {
    const inst = createAnimInstance(player)
    const h = new Float64Array(12)
    const p = { at: [0, 0, 0], yaw: 0, seed: 1, own: true, walking: 1, running: 1, pace: 48, handR: h, weaponAnim: { tool, ads: false, fireAge: Infinity } }
    for (let i = 0; i < 150; i++) {
      p.at[2] -= p.pace * DT
      stepCharacterAnim(inst, p, [0, 0, 0], i * DT)
      if (i < 45) continue
      const right = norm(inst.model.subarray(0, 3)), back = norm(inst.model.subarray(8, 11))
      const fwd = [-back[0], -back[1], -back[2]]
      const barrel = [-h[3], -h[4], -h[5]], sightsUp = [-h[6], -h[7], -h[8]]
      const drawn = p.handDrawn ?? h, grip = drawn.subarray(9), swung = [-drawn[3], -drawn[4], -drawn[5]]
      assert.ok(dot(barrel, fwd) > 0.72, `${tool} running barrel shots leave from points forward (got ${dot(barrel, fwd).toFixed(2)})`)
      assert.ok(dot(barrel, right) > 0.05, `${tool} running barrel shots leave from clears torso outward (got ${dot(barrel, right).toFixed(2)})`)
      assert.ok(barrel[1] > -0.52 && barrel[1] < 0.25, `${tool} running barrel shots leave from stays natural in pitch (got y=${barrel[1].toFixed(2)})`)
      assert.ok(sightsUp[1] > 0.75, `${tool} running sights of it stay upright (got y=${sightsUp[1].toFixed(2)})`)
      if (p.handDrawn) {
        assert.ok(dot(swung, fwd) > 0.35 && swung[1] < 0 && swung[1] > -0.92, `${tool} swinging barrel points down and ahead (got ${dot(swung, fwd).toFixed(2)}, y=${swung[1].toFixed(2)})`)
        assert.ok(dot(swung, right) > -0.05, `${tool} swinging barrel stays out of the legs (got ${dot(swung, right).toFixed(2)})`)
      }
      assert.ok(Math.hypot(...sub(grip, world(inst, player.bones.rightHand))) < 1.35, `${tool} grip stays in the right palm`)
    }
  }
  ok('sidearms stay aligned forward-and-outward in the right palm while running')
})

// #1405. Inspect the composed pose, not the choice of gait. A full idle
// overlay used to pin both hands to the hips even with the right leg clip.
check(() => {
  for (const asset of packs) {
    const { armL, armR } = limbRigFor(asset)
    const variety = crowdVariety(1405, asset.name, true)
    for (const pace of [14.5, 32, 45]) {
      const carry = createAnimInstance(asset, variety), free = createAnimInstance(asset, variety)
      const swing = [], other = [], shoulders = []
      const span = xs => Math.max(...xs) - Math.min(...xs)
      for (let f = 0; f < 135; f++) {
        const p = { at: [0, 0, -pace * f * DT], own: true, seed: 1, yaw: 0, walking: 1, pace, running: +(pace >= 24) }
        stepCharacterAnim(free, p, [0, 0, 0], f * DT)
        stepCharacterAnim(carry, { ...p, weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity } }, [0, 0, 0], f * DT)
        if (f < 35) continue
        for (const bone of [armL[2], asset.bones.leftFoot, asset.bones.rightFoot]) {
          const error = Math.hypot(...sub(local(carry, bone), local(free, bone)))
          assert.ok(error < 0.01, `${asset.name} at ${pace}: low carry displaced ${asset.nodes[bone].name} by ${error} cells`)
        }
        swing.push(local(carry, armL[2])[2])
        other.push(local(carry, armR[2])[2])
        shoulders.push(local(carry, armL[0])[2] - local(carry, armR[0])[2])
      }
      if (asset === player) {
        assert.ok(span(swing) > 3 && span(shoulders) > 0.5, 'the free arm swings and the shoulders counter-rotate')
        assert.ok(span(other) > 1 && span(other) < span(swing), 'the carrying arm has a shorter swing')
      }
    }
  }
  ok(`#1405 the low carry keeps the free hand and both feet in stride across ${packs.length} rigs at three speeds`)
})

// Compare identical stride phases on a straight path and a bend. Read
// the lean above the pelvis separately from the yaw of the whole figure.
check(() => {
  const rig = limbRigFor(player)
  for (const fps of [30, 60, 120]) for (const sign of [-1, 1]) {
    const straight = createAnimInstance(player), corner = createAnimInstance(player)
    const at = [0, 0, 0]
    let peak = 0, offset = 0
    for (let i = 0; i <= fps * 3; i++) {
      const t = i / fps, yaw = sign * Math.PI * Math.max(0, Math.min(0.5, t - 1))
      at[0] += Math.sin(yaw) * 45 / fps
      at[2] -= Math.cos(yaw) * 45 / fps
      const p = { seed: 1, walking: 1, running: 1, pace: 45 }
      stepCharacterAnim(straight, { ...p, yaw: 0, at: [0, 0, -45 * t] }, [0, 0, 0], t)
      stepCharacterAnim(corner, { ...p, yaw, at }, [0, 0, 0], t)
      offset = sign * (local(corner, rig.neck)[0] - local(straight, rig.neck)[0])
      peak = Math.max(peak, offset)
      for (const leg of [rig.legL, rig.legR]) {
        const [x, y, z] = sub(local(corner, leg[2]), local(straight, leg[2]))
        assert.ok(Math.abs(y) < 0.06 && Math.hypot(x, z) <= 1.51, 'turn fit lifted or overreached a shoe')
        const heel = leg === rig.legL ? rig.ankleLY : rig.ankleRY
        if (local(straight, leg[2])[1] > heel + 1) {
          assert.ok(Math.hypot(x, y, z) < 0.001, 'the swinging leg must keep the recorded arc')
        }
      }
    }
    assert.ok(peak > 0.25 && peak < 1, `${fps} Hz: lean into the bend by a few cm, got ${peak * 10} cm`)
    assert.ok(Math.abs(offset) < 0.01, 'settle upright after the turn')
  }
  ok('#1405 the body leans into either turn and settles without disturbing the free leg at 30, 60 and 120 Hz')
})

// Measure both balls of the feet in world space through loaded frames
// on a tight arc. Alternate floating origins to catch an anchor-relative lock.
check(() => {
  const rig = limbRigFor(player)
  let worst = 0
  for (const fps of [30, 60, 120]) for (const sign of [-1, 1]) {
    const inst = createAnimInstance(player, crowdVariety(1, player.name, true))
    const at = [0, 0, 0], last = new Map(), slip = []
    for (let i = 0; i < fps * 3; i++) {
      const t = i / fps, yaw = sign * 3 * t
      at[0] += Math.sin(yaw) * 45 / fps
      at[2] -= Math.cos(yaw) * 45 / fps
      const anchor = i % 2 ? [100, 0, -80] : [0, 0, 0]
      stepCharacterAnim(inst, { seed: 1, own: true, at, yaw, walking: 1, running: 1, pace: 45,
        weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity } }, anchor, t)
      if (t < 0.5) continue
      for (const toe of [rig.toeL, rig.toeR]) {
        const point = world(inst, toe).map((v, k) => v + anchor[k])
        const ankle = toe === rig.toeL ? rig.legL[2] : rig.legR[2]
        const down = point[1] < 0.35 && local(inst, ankle)[1] < 1.6
        const prev = last.get(toe)
        if (down && prev) slip.push(Math.hypot(point[0] - prev[0], point[2] - prev[2]) * fps / 45)
        last.set(toe, down ? point : null)
      }
    }
    assert.ok(slip.length > 8)
    worst = Math.max(worst, slip.sort((a, b) => a - b)[Math.floor(slip.length / 2)])
  }
  assert.ok(worst < 0.18, `supporting toe skates at ${(worst * 100).toFixed(1)}% of travel speed`)
  ok(`#1405 a turning sprint holds the loaded toe, worst median slip ${(worst * 100).toFixed(1)}% of travel speed`)
})

check(() => {
  const rig = limbRigFor(player)
  const moving = createAnimInstance(player), reference = createAnimInstance(player)
  let z = 0, launch = 0, brake = 0
  for (let f = 0; f < 205; f++) {
    const run = f >= 20 && f < 95
    const pace = run ? 45 : 0
    z -= pace * DT
    const p = { seed: 1, yaw: 0, walking: +run, running: +run, pace }
    stepCharacterAnim(reference, { ...p, at: [0, 0, 0] }, [0, 0, 0], f * DT)
    stepCharacterAnim(moving, { ...p, at: [0, 0, z] }, [0, 0, 0], f * DT)
    const forward = local(reference, rig.neck)[2] - local(moving, rig.neck)[2]
    if (run) launch = Math.max(launch, forward)
    else brake = Math.max(brake, -forward)
    if (f === 204) assert.ok(Math.abs(forward) < 0.01, 'the body settles after braking')
  }
  assert.ok(launch > 0.15 && brake > 0.15, `push off and brake with the body (${launch}, ${brake})`)
  ok('#1405 the body pushes forward on starting and rocks back to a settled stop')
})

check(() => {
  for (const fps of [30, 60, 120]) {
    const inst = createAnimInstance(player)
    for (let f = 0; f <= fps / 2; f++) {
      const before = drawnYaw(inst)
      stepCharacterAnim(inst, {
        own: true, seed: 1, at: [0, 0, 0], yaw: f ? Math.PI : 0,
        weaponAnim: { tool: 'sixSeven', ads: false, fireAge: Infinity },
      }, [0, 0, 0], f / fps)
      if (f) assert.ok(Math.abs(wrap(drawnYaw(inst) - before)) * fps < 15, `${fps} Hz: reversal spins too far in one frame`)
    }
    assert.ok(Math.abs(wrap(drawnYaw(inst) - Math.PI)) < 0.03, 'complete the turn within half a second')
  }
  ok('#1405 a free half turn has a bounded turn rate at phone and desktop frame rates')
})

// Third-person free movement changes heading before the old velocity has
// died away. Keep the stride moving forward through that reversal. Aiming
// while backing up deliberately still needs the reverse cycle.
check(() => {
  for (const tool of ['sixSeven', 'rifle']) for (const fps of [30, 60, 120]) {
    const inst = createAnimInstance(player)
    let z = 0, speed = -45
    for (let f = -fps; f <= fps; f++) {
      speed += ((f < 0 ? -45 : 45) - speed) * (1 - Math.exp(-10 / fps))
      z += speed / fps
      const ads = f >= fps * 0.75
      stepCharacterAnim(inst, {
        own: true, seed: 1, at: [0, 0, z], yaw: f < 0 || ads ? 0 : Math.PI,
        walking: 1, running: 1, pace: Math.abs(speed),
        weaponAnim: { tool, ads, fireAge: Infinity },
      }, [0, 0, 0], 1 + f / fps)
      if (!ads) {
        assert.ok(inst.activeRate > 0, `${tool} ${fps} Hz: free turn reversed the stride on frame ${f}`)
        assert.ok(Math.abs(inst.warp) < 0.01, `${tool} ${fps} Hz: free turn twisted the legs on frame ${f}`)
      }
    }
    assert.ok(inst.activeRate < 0, 'deliberate backpedaling still reverses the gait')
  }
  ok('#1405 an about-face keeps a forward stride while intentional backpedaling reverses it')
})

// Include quick reversals as well as a full raise and release. Follow the
// final displayed basis, since stabilization can override the raw wrist.
check(() => {
  for (const tool of ['sixSeven', 'deagle', 'mac10']) {
    const inst = createAnimInstance(player), h = new Float64Array(12)
    const p = { at: [0, 0, 0], yaw: 0, seed: 1, own: true, handR: h, weaponAnim: { tool, ads: false, fireAge: Infinity } }
    let prev
    for (let i = 0; i < 70; i++) {
      const raised = (i >= 12 && i < 30) || (i >= 46 && i < 49)
      p.weaponAnim.ads = raised
      p.move = raised ? { aim: [0, 15, -80] } : undefined
      stepCharacterAnim(inst, p, [0, 0, 0], i * DT)
      const along = h.slice(3, 6)
      if (prev) {
        const angle = deg(Math.acos(Math.min(1, dot(prev, along))))
        assert.ok(angle < 24, tool + ' jumps ' + angle.toFixed(1) + '° on frame ' + i)
      }
      assert.ok(Math.abs(Math.hypot(...along) - 1) < 1e-5 && Math.abs(dot(h, along)) < 1e-5, 'orthonormal grip')
      if (i === 28) assert.ok(h[5] > 0.95, 'fully raised')
      if (i === 44 || i === 69) assert.ok(h[4] > 0.65, 'lowered')
      prev = along
    }
  }
  ok('sidearm rotation follows the arm through raise, lower and interrupted aim')
})

/** The furthest the middle of a drawn hand may be from its wrist, in cells: a hand is about 19 cm long. */
const HAND_REACH = 2

/**
 * Drives a standing person as the street does (no override) until their loop has gone right round, in steps under the
 * animator's cap of 0.1 s a frame (longer ones are cut short, and the end of a long clip was never looked at).
 */
function wholeLoop(inst, person, look) {
  const STEP = 0.05
  let last = null, gone = 0, duration = Infinity
  for (let i = 0; i < 2000 && gone < duration; i++) {
    const pose = stepCharacterAnim(inst, person, [0, 0, 0], i * STEP)
    duration = inst.asset.clips[pose.activeClipIndex].duration
    if (last !== null) gone += (pose.activeTime - last + duration) % duration
    last = pose.activeTime
    look()
  }
  assert.ok(gone >= duration, `${inst.asset.name}: the standing loop was seen round once (${gone.toFixed(1)} of ${duration.toFixed(1)} s)`)
}

// Inspect the source too, before the relaxed-hand fit can hide a bad
// recording. In a loose walk a wrist should not swing through more than
// an eighth of a turn relative to the cuff, including on the backswing.
check(() => {
  for (const slot of ['walk', 'stroll']) {
    const clip = player.clips[player.clipAliases[slot]]
    for (const hand of [player.bones.leftHand, player.bones.rightHand]) {
      const track = clip.channels.find(c => c.node === hand && c.path === 'rotation')
      if (!track) continue
      const q = track.values
      for (let i = 0; i < q.length; i += 4) for (let j = 0; j < i; j += 4) {
        assert.ok(rotationDegrees(q, i, q, j) <= 45,
          `${clip.name} ${player.nodes[hand].name} swings over 45° between samples ${j / 4} and ${i / 4}`)
      }
    }
  }
  ok('#1405 both recorded walks keep a loose wrist through each backswing')
})

// Compare moving shoulders and skinned hands with each rig's own rest pose.
// The knuckle pivot can be off centre, especially on the commuter, so check
// the change in the visible hand's angle and each finger's local turn.
check(() => {
  let samples = 0, worst = 0, min = 1
  for (const asset of packs) {
    const rig = limbRigFor(asset), inst = createAnimInstance(asset)
    asset.nodes.forEach((node, i) => {
      inst.localT.set(node.translation, i * 3)
      inst.localR.set(node.rotation, i * 4)
      inst.localS.set(node.scale, i * 3)
    })
    forwardKinematics(asset, inst.localT, inst.localR, inst.localS, inst.worldMats)
    const span = () => Math.hypot(...sub(local(inst, rig.armL[0]), local(inst, rig.armR[0])))
    const rest = span(), joints = bindJoints(asset)
    const hands = [rig.armL, rig.armR].map(([, elbow, hand]) => {
      const index = asset.nodes.findIndex(node => node.parent === hand && /handindex1$/i.test(node.name))
      // On a pack with whole hands the finger's skin hangs on the joint that follows the rig's (#2498).
      const joint = asset.jointNodes.indexOf(index), shown = asset.followers?.find(f => f.source === joint)?.joint ?? joint
      const knuckles = skinOf(asset, shown)
      assert.ok(knuckles.length, asset.name + ' has skinned knuckles')
      const angle = palette => {
        const wrist = local(inst, hand)
        const forearm = norm(sub(wrist, local(inst, elbow)))
        const palm = norm(sub(skinnedMiddle(asset, palette, knuckles), wrist))
        return deg(Math.acos(Math.min(1, Math.max(-1, dot(forearm, palm)))))
      }
      return { angle, neutral: angle(joints), elbow, hand }
    })
    const digits = asset.nodes.flatMap((node, i) => /hand(index|thumb)/i.test(node.name) ? [i] : [])
    for (const slot of ['idle', 'walk', 'stroll', 'briskWalk', 'run']) {
      const clip = asset.clips[asset.clipAliases[slot]]
      if (!clip) continue
      for (let i = 0; i < 32; i++) {
        stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1 }, [0, 0, 0], samples++ / 60,
          { clip: slot, paused: true, time: clip.duration * i / 32 })
        const at = asset.name + ' ' + slot
        // The elder deliberately reaches forward in a separate, stooped take.
        if (clip.name !== 'Old Man Idle') {
          const ratio = span() / rest
          min = Math.min(min, ratio)
          assert.ok(ratio > 0.90 && ratio < 1.10, `${at} shoulders ${(100 * ratio).toFixed(1)}% of rest`)
        }
        for (const { angle, neutral, elbow, hand } of hands) {
          if (slot === 'idle') {
            const drop = local(inst, elbow)[1] - local(inst, hand)[1]
            assert.ok(drop > 0.5, at + ' empty wrist should hang below the elbow')
          }
          // The hand can swivel outward without changing its angle to the
          // forearm. Check its whole local rotation, including that twist.
          const q = asset.nodes[hand].rotation
          const cosHalf = Math.abs(q.reduce((sum, x, k) => sum + x * inst.localR[4 * hand + k], 0))
          assert.ok(cosHalf > Math.cos(Math.PI / 18), at + ' loose wrist turns more than 20 degrees from rest')
          const bend = Math.abs(angle(inst.currJoints) - neutral)
          assert.ok(bend < 20, `${at} wrist changed by ${bend.toFixed(1)} degrees at the cuff`)
          worst = Math.max(worst, bend)
        }
        for (const j of digits) {
          const q = asset.nodes[j].rotation
          const cosHalf = Math.abs(q.reduce((sum, x, k) => sum + x * inst.localR[4 * j + k], 0))
          assert.ok(cosHalf > Math.cos(Math.PI / 12), `${at} ${asset.nodes[j].name} curls more than 30 degrees past rest`)
        }
      }
    }
  }
  ok(`#1423 across ${samples} poses, shoulder width ≥ ${(100 * min).toFixed(1)}% of rest, wrist bend within ${worst.toFixed(1)}°`)
})

// Check actual posed heights rather than the normalized bind boxes. A few
// centimetres of random variation alone still gave the cast one eye line.
check(() => {
  const heights = []
  for (const a of raw) {
    const variety = crowdVariety(1, a.name, true)
    const inst = createAnimInstance(a, variety)
    stepCharacterAnim(inst, { seed: 1, own: true, at: [0, 0, 0], yaw: 0 }, [0, 0, 0], 0)
    let top = -Infinity, bottom = Infinity
    for (let v = 0; v < a.vertexCount; v++) {
      const y = skinnedMiddle(a, inst.currJoints, [v])[1] * inst.model[5]
      top = Math.max(top, y)
      bottom = Math.min(bottom, y)
    }
    const cm = (top - bottom) * 10
    assert.ok(cm > 155 && cm < 195, `${a.name} stands ${cm.toFixed(1)} cm`)
    heights.push(cm)
    if (a.name === SF_PLAYER_SKIN) {
      assert.ok(cm >= 180 && cm <= 184, `player stands ${cm.toFixed(1)} cm`)
      const remote = crowdVariety(23, a.name)
      assert.equal(remote.heightScale, variety.heightScale)
      assert.notEqual(remote.phase, variety.phase)
    }
    const repeat = crowdVariety(21, a.name)
    assert.deepEqual(crowdVariety(21, a.name), repeat)
    assert.ok(Math.abs(repeat.heightScale / variety.heightScale - 1) <= 0.04)
  }
  heights.sort((a, b) => a - b)
  const spread = heights[Math.floor(heights.length * 0.75)] - heights[Math.floor(heights.length * 0.25)]
  assert.ok(spread >= 10, `middle half of the cast differs by only ${spread.toFixed(1)} cm`)
  ok(`#1423 distinct standing silhouettes across ${heights.length} rigs, middle half spans ${spread.toFixed(1)} cm`)
})

// ── #1078: soles on the ground ──
check(() => {
  const HALF_CELL = 0.5
  for (const asset of raw) {
    const footJoints = new Set()
    asset.jointNodes.forEach((n, j) => { if (/foot|toe/i.test(asset.nodes[n].name)) footJoints.add(j) })
    assert.ok(footJoints.size >= 2, `${asset.name}: has foot joints`)
    const inst = createAnimInstance(asset)
    const idle = asset.clipAliases.idle
    // The bind pose (every node at rest, no clip), then the idle at four times round.
    const times = [null, ...(idle === undefined ? [] : [0, 0.25, 0.5, 0.75].map((f) => f * asset.clips[idle].duration))]
    for (const t of times) {
      const pose = t === null ? 'bind' : `idle t=${t.toFixed(2)}`
      if (t !== null) stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1 }, [0, 0, 0], t, { clip: 'idle', time: t })
      const J = t === null ? bindJoints(asset) : inst.currJoints, V = asset.staticVertices
      let sole = Infinity, lowest = Infinity
      for (let v = 0; v < asset.vertexCount; v++) {
        const o = v * CHR_STATIC_FLOATS, x = V[o], y = V[o + 1], z = V[o + 2]
        let wy = 0, foot = 0
        for (let i = 0; i < 4; i++) {
          const w = asset.skinWeights[v * 4 + i] / 65535
          if (!w) continue
          const j = asset.skinJoints[v * 4 + i]
          wy += w * (J[j * 16 + 1] * x + J[j * 16 + 5] * y + J[j * 16 + 9] * z + J[j * 16 + 13])
          if (footJoints.has(j)) foot += w
        }
        if (wy < lowest) lowest = wy
        if (foot > 0.5 && wy < sole) sole = wy
      }
      assert.ok(Math.abs(sole) <= HALF_CELL, `${asset.name}: ${pose} sole at ${sole.toFixed(2)} cells, not within half a cell of the road`)
      assert.ok(lowest >= -HALF_CELL, `${asset.name}: ${pose} lowest vertex ${lowest.toFixed(2)} cells sinks below the road`)
    }
  }
  ok(`#1078 every pack's soles sit within half a cell of Y=0 in the bind pose and through its idle (${raw.length} packs)`)
})
check(() => {
  // #1078: standing across a discrete 1-voxel (10 cm) camber/terrace step across rotated yaws (0, +-pi/4, +-pi/2, pi):
  //  1. Left and right `footGround` sample points match the exact GPU-rendered world XZ (`writeCharacterModelMatrix` +
  //     skinning / FK) of the left and right shoes to < 0.05 cells.
  //  2. Neither shoe sinks below (> 0.3 cells) nor floats (> 0.3 cells) above the ground under its own load-bearing
  //     world XZ, including the `plaza` outer-toe-graze stance (where only the outer toe bumper touches +1 while the
  //     ankle, midfoot and ball sit on 0), and flat ground keeps zero IK offset.
  const MAX_ERR = 0.3
  const SAMPLE_TOL = 0.05
  const stepGround = (x) => (Math.floor(x) >= 100 ? 1 : 0)
  const flatGround = () => 0
  const gpuMat = new Float32Array(16)
  const measureFeet = (asset, inst, person, ground) => {
    const rig = limbRigFor(asset)
    const footL = new Set(), footR = new Set()
    asset.jointNodes.forEach((n, j) => {
      const nm = asset.nodes[n].name
      if (/left.*(foot|toe)/i.test(nm)) footL.add(j)
      if (/right.*(foot|toe)/i.test(nm)) footR.add(j)
    })
    writeCharacterModelMatrix(gpuMat, person, [0, 0, 0], asset.bounds, inst.variety.heightScale, inst.facing)
    const J = inst.currJoints, M = gpuMat, V = asset.staticVertices, wm = inst.worldMats
    const gpuNode = (node) => {
      const lx = wm[node * 16 + 12], ly = wm[node * 16 + 13], lz = wm[node * 16 + 14]
      return [
        M[0] * lx + M[4] * ly + M[8] * lz + M[12],
        M[1] * lx + M[5] * ly + M[9] * lz + M[13],
        M[2] * lx + M[6] * ly + M[10] * lz + M[14],
      ]
    }
    const supportPoints = (ankle, toe) => {
      const a = gpuNode(ankle)
      const b = toe >= 0
        ? gpuNode(toe)
        : [
            a[0] + M[8] * -1.4,
            a[1],
            a[2] + M[10] * -1.4,
          ]
      const m = [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.5 * (a[2] + b[2])]
      return [a, m, b]
    }
    const ptsL = supportPoints(rig.legL[2], rig.toeL)
    const ptsR = supportPoints(rig.legR[2], rig.toeR)
    const supGL = Math.max(...ptsL.map((q) => ground(q[0], q[2])))
    const supGR = Math.max(...ptsR.map((q) => ground(q[0], q[2])))
    let minYL = Infinity, minYR = Infinity, minGL = Infinity, maxGL = -Infinity, minGR = Infinity, maxGR = -Infinity
    let cleanSink = 0
    for (let v = 0; v < asset.vertexCount; v++) {
      let fL = 0, fR = 0
      for (let i = 0; i < 4; i++) {
        const w = asset.skinWeights[v * 4 + i] / 65535
        if (!w) continue
        const j = asset.skinJoints[v * 4 + i]
        if (footL.has(j)) fL += w
        if (footR.has(j)) fR += w
      }
      if (fL <= 0.5 && fR <= 0.5) continue
      const o = v * CHR_STATIC_FLOATS, x = V[o], y = V[o + 1], z = V[o + 2]
      let lx = 0, ly = 0, lz = 0
      for (let i = 0; i < 4; i++) {
        const w = asset.skinWeights[v * 4 + i] / 65535
        if (!w) continue
        const j = asset.skinJoints[v * 4 + i]
        lx += w * (J[j * 16] * x + J[j * 16 + 4] * y + J[j * 16 + 8] * z + J[j * 16 + 12])
        ly += w * (J[j * 16 + 1] * x + J[j * 16 + 5] * y + J[j * 16 + 9] * z + J[j * 16 + 13])
        lz += w * (J[j * 16 + 2] * x + J[j * 16 + 6] * y + J[j * 16 + 10] * z + J[j * 16 + 14])
      }
      const wx = M[0] * lx + M[4] * ly + M[8] * lz + M[12]
      const wy = M[1] * lx + M[5] * ly + M[9] * lz + M[13]
      const wz = M[2] * lx + M[6] * ly + M[10] * lz + M[14]
      const g = ground(wx, wz)
      if (fL > 0.5) { minYL = Math.min(minYL, wy); minGL = Math.min(minGL, g); maxGL = Math.max(maxGL, g) }
      if (fR > 0.5) { minYR = Math.min(minYR, wy); minGR = Math.min(minGR, g); maxGR = Math.max(maxGR, g) }
    }
    if (minGL === maxGL) cleanSink = Math.max(cleanSink, minGL - minYL)
    if (minGR === maxGR) cleanSink = Math.max(cleanSink, minGR - minYR)
    return {
      ptsL,
      ptsR,
      worstSink: Math.max(cleanSink, supGL - minYL, supGR - minYR),
      maxFloat: Math.max(minYL - supGL, minYR - supGR),
    }
  }

  // Without per-foot grounding, a character straddling the 1-voxel camber step sinks > 0.9 cells.
  const ungrounded = createAnimInstance(byName.get('resident-01-tech-founder'))
  const ungroundedPerson = { at: [99.5, 0, 100.5], yaw: 0, seed: 1 }
  stepCharacterAnim(ungrounded, ungroundedPerson, [0, 0, 0], 0)
  const ungroundedRes = measureFeet(ungrounded.asset, ungrounded, ungroundedPerson, stepGround)
  assert.ok(ungroundedRes.worstSink > 0.9, `expected ungrounded camber stance to sink > 0.9 cells, got ${ungroundedRes.worstSink.toFixed(2)}`)

  // Outer-toe-graze regression (`plaza` geometry: center 2.0 cells from the +1 step, matching x=769 vs step at x=771):
  // ankle, midfoot and ball of the right shoe sit on 0 while only the outermost toe bumper extends past x = 100 onto 1
  // — the right shoe must stay grounded on 0 (not hike +10 cm up).
  const founder = byName.get('resident-01-tech-founder')
  // Keep the exact original stance and repeat at the new stature, moving the
  // step with the shoe. At a fixed 20 cm the taller rig's ball crosses it.
  const variety = crowdVariety(91001, founder.name)
  const originalScale = 0.9903966924285691
  for (const heightScale of [originalScale, variety.heightScale]) {
    const plazaInst = createAnimInstance(founder, { ...variety, heightScale })
    const plazaPerson = { at: [100 - 2 * heightScale / originalScale, 0, 100.5], yaw: 0, seed: 91001, footGround: stepGround }
    stepCharacterAnim(plazaInst, plazaPerson, [0, 0, 0], 0)
    const plazaRes = measureFeet(founder, plazaInst, plazaPerson, stepGround)
    assert.ok(plazaRes.ptsR.every(p => p[0] < 100), 'only the outside of the shoe may graze the step')
    assert.equal(plazaInst.footOffR, 0, `outer-toe-graze stance must not hike right shoe up, got footOffR=${plazaInst.footOffR.toFixed(3)}`)
    assert.ok(plazaRes.maxFloat <= MAX_ERR, `outer-toe-graze stance floated ${plazaRes.maxFloat.toFixed(2)} cells above ground`)
  }

  let worstSinkAll = 0, worstFloatAll = 0, worstSampleErr = 0
  for (const asset of packs) {
    // Flat terrace: zero offsets, flush at Y=0.
    const flatInst = createAnimInstance(asset, crowdVariety(7, asset.name))
    const flatPerson = { at: [100.5, 0, 100.5], yaw: 0, seed: 7, footGround: flatGround }
    stepCharacterAnim(flatInst, flatPerson, [0, 0, 0], 0)
    assert.equal(flatInst.footOffL, 0, `${asset.name}: flat terrace left foot offset should be 0`)
    assert.equal(flatInst.footOffR, 0, `${asset.name}: flat terrace right foot offset should be 0`)
    assert.equal(flatInst.hipOff, 0, `${asset.name}: flat terrace hip offset should be 0`)
    const flatRes = measureFeet(asset, flatInst, flatPerson, flatGround)
    assert.ok(flatRes.worstSink <= MAX_ERR && flatRes.maxFloat <= MAX_ERR, `${asset.name}: flat terrace not flush`)

    // Straddling a 1-voxel step across rotated yaws (0, +-pi/4, +-pi/2, pi) & lower/upper center offsets.
    for (const yaw of [0, Math.PI / 4, Math.PI / 2, -Math.PI / 4, -Math.PI / 2, Math.PI]) {
      for (const px of [98.5, 99.5, 100.5, 101.5]) {
        const py = stepGround(px, 100.5)
        const sampled = []
        const captureGround = (wx, wz) => { sampled.push([wx, wz]); return stepGround(wx, wz) }
        const inst = createAnimInstance(asset, crowdVariety(7, asset.name))
        const person = { at: [px, py, 100.5], yaw, seed: 7, footGround: captureGround }
        stepCharacterAnim(inst, person, [0, 0, 0], 0)
        const res = measureFeet(asset, inst, person, stepGround)
        assert.equal(sampled.length, 6, `${asset.name} yaw=${yaw.toFixed(2)}: expected 3 left + 3 right sample points, got ${sampled.length}`)
        for (let k = 0; k < 3; k++) {
          const eL = Math.hypot(sampled[k][0] - res.ptsL[k][0], sampled[k][1] - res.ptsL[k][2])
          const eR = Math.hypot(sampled[3 + k][0] - res.ptsR[k][0], sampled[3 + k][1] - res.ptsR[k][2])
          worstSampleErr = Math.max(worstSampleErr, eL, eR)
          assert.ok(eL < SAMPLE_TOL, `${asset.name} yaw=${yaw.toFixed(2)}: left sample ${k} missed GPU XZ by ${eL.toFixed(3)} cells`)
          assert.ok(eR < SAMPLE_TOL, `${asset.name} yaw=${yaw.toFixed(2)}: right sample ${k} missed GPU XZ by ${eR.toFixed(3)} cells`)
        }
        worstSinkAll = Math.max(worstSinkAll, res.worstSink)
        worstFloatAll = Math.max(worstFloatAll, res.maxFloat)
        assert.ok(res.worstSink <= MAX_ERR, `${asset.name} yaw=${yaw.toFixed(2)} x=${px}: shoe sinks ${res.worstSink.toFixed(2)} cells below its own ground`)
        assert.ok(res.maxFloat <= MAX_ERR, `${asset.name} yaw=${yaw.toFixed(2)} x=${px}: shoe floats ${res.maxFloat.toFixed(2)} cells above its own ground`)
      }
    }
  }
  ok(`#1078 standing across a 1-voxel step at 6 rotated yaws keeps all ${packs.length} packs flush (sample err ${worstSampleErr.toFixed(4)}, worst sink ${worstSinkAll.toFixed(2)}, worst float ${worstFloatAll.toFixed(2)} cells; flat offset 0)`)
})
check(() => {
  // #1078: `Person` allows one explicit foot elevation with no sampler; the other foot keeps the body's height.
  const asset = byName.get('player-one')
  for (const [given, other] of [['L', 'R'], ['R', 'L']]) {
    const inst = createAnimInstance(asset)
    stepCharacterAnim(inst, { at: [100.5, 0, 100.5], yaw: 0, seed: 1, [`footGround${given}`]: 1 }, [0, 0, 0], 0)
    assert.ok(inst[`footOff${given}`] > 0, `only footGround${given}: that foot should rise, got ${inst[`footOff${given}`]}`)
    assert.equal(inst[`footOff${other}`], 0, `only footGround${given}: the other foot should stay at body height`)
  }
  ok('#1078 one explicit foot elevation with no sampler grounds that foot and leaves the other at body height')
})
check(() => {
  // #1078: the map's heights know nothing of edits. One column: the map says feet at 10; `solid` is the world as it is.
  const column = (solid) => ({
    ground_at: () => 9,
    feet_at: () => 10,
    world_under: (_x, y, _z, depth) => {
      for (let at = y; at > y - depth; at--) if (solid(at)) return at + 1
      return -2147483648
    },
  })
  const asBuilt = column((y) => y < 10)
  const block = column((y) => y < 11)
  const hole = column((y) => y < 8)
  for (const [what, core, bodyY, want] of [
    ['a step down to the road', asBuilt, 11, 10],
    ['a step up onto the kerb', asBuilt, 9, 10],
    ['a body between two heights', asBuilt, 10.25, 10],
    ['level ground', asBuilt, 10, 10],
    ['a block laid on the road', block, 11, 11],
    ['standing in a dug hole', hole, 8, 8],
    ['one foot over the edge of a hole', hole, 10, 10],
  ]) assert.equal(footGroundAt(core, 0.5, 0.5, bodyY), want, `${what}: body at ${bodyY}`)
  ok('#1078 foot ground follows a block laid or a hole dug under the shoe, and the map elsewhere')
})
check(() => {
  // #1078: walking across a longitudinal 1-voxel camber step and up/down a transverse 1-voxel terrace step.
  const HALF_CELL = 0.5
  const checkWalk = (asset, label, startX, ground) => {
    const rig = limbRigFor(asset)
    const footL = new Set(), footR = new Set()
    asset.jointNodes.forEach((n, j) => {
      const nm = asset.nodes[n].name
      if (/left.*(foot|toe)/i.test(nm)) footL.add(j)
      if (/right.*(foot|toe)/i.test(nm)) footR.add(j)
    })
    const inst = createAnimInstance(asset)
    let z = 100.5, worstSink = 0, prevHipY = null, maxHipJump = 0
    for (let f = 0; f < 150; f++) {
      z -= 14.5 * DT
      const py = ground(startX, z)
      stepCharacterAnim(inst, { at: [startX, py, z], yaw: 0, seed: 1, walking: 1, pace: 14.5, footGround: ground }, [0, 0, 0], f * DT)
      for (const v of inst.worldMats) assert.ok(Number.isFinite(v), `${asset.name} ${label}: non-finite joint`)
      const hipY = world(inst, rig.hips)[1]
      if (prevHipY !== null) maxHipJump = Math.max(maxHipJump, Math.abs(hipY - prevHipY))
      prevHipY = hipY
      const supG = (ankle, toe) => {
        const a = world(inst, ankle), b = toe >= 0 ? world(inst, toe) : [a[0], a[1], a[2] - 1.4]
        return Math.max(ground(a[0], a[2]), ground(0.5 * (a[0] + b[0]), 0.5 * (a[2] + b[2])), ground(b[0], b[2]))
      }
      const supGL = supG(rig.legL[2], rig.toeL)
      const supGR = supG(rig.legR[2], rig.toeR)
      const J = inst.currJoints, M = inst.model, V = asset.staticVertices
      let minYL = Infinity, minYR = Infinity
      for (let v = 0; v < asset.vertexCount; v++) {
        let fL = 0, fR = 0
        for (let i = 0; i < 4; i++) {
          const w = asset.skinWeights[v * 4 + i] / 65535
          if (!w) continue
          const j = asset.skinJoints[v * 4 + i]
          if (footL.has(j)) fL += w
          if (footR.has(j)) fR += w
        }
        if (fL <= 0.5 && fR <= 0.5) continue
        const o = v * CHR_STATIC_FLOATS, x = V[o], y = V[o + 1], zz = V[o + 2]
        let lx = 0, ly = 0, lz = 0
        for (let i = 0; i < 4; i++) {
          const w = asset.skinWeights[v * 4 + i] / 65535
          if (!w) continue
          const j = asset.skinJoints[v * 4 + i]
          lx += w * (J[j * 16] * x + J[j * 16 + 4] * y + J[j * 16 + 8] * zz + J[j * 16 + 12])
          ly += w * (J[j * 16 + 1] * x + J[j * 16 + 5] * y + J[j * 16 + 9] * zz + J[j * 16 + 13])
          lz += w * (J[j * 16 + 2] * x + J[j * 16 + 6] * y + J[j * 16 + 10] * zz + J[j * 16 + 14])
        }
        const wy = M[1] * lx + M[5] * ly + M[9] * lz + M[13]
        if (fL > 0.5) minYL = Math.min(minYL, wy)
        if (fR > 0.5) minYR = Math.min(minYR, wy)
      }
      worstSink = Math.max(worstSink, supGL - minYL, supGR - minYR)
    }
    assert.ok(worstSink <= HALF_CELL, `${asset.name} ${label}: walking shoe sank ${worstSink.toFixed(2)} cells`)
    assert.ok(maxHipJump < 0.65, `${asset.name} ${label}: hip jumped ${maxHipJump.toFixed(2)} cells in one frame`)
    return worstSink
  }

  let worstWalk = 0
  for (const name of ['player-one', 'resident-01-tech-founder', 'npc-s01-sfpd-patrol']) {
    const a = byName.get(name)
    worstWalk = Math.max(worstWalk, checkWalk(a, 'camber-low', 99.5, (x) => (Math.floor(x) >= 100 ? 1 : 0)))
    worstWalk = Math.max(worstWalk, checkWalk(a, 'camber-high', 100.5, (x) => (Math.floor(x) >= 100 ? 1 : 0)))
    worstWalk = Math.max(worstWalk, checkWalk(a, 'terrace-up-down', 100.5, (_x, z) => (Math.floor(z) <= 95 && Math.floor(z) >= 85 ? 1 : 0)))
  }
  ok(`#1078 walking across 1-voxel camber and terrace up/down steps keeps both shoes clear (worst sink ${worstWalk.toFixed(2)} cells) and hips smooth`)
})

// ── #1083: gait changes keep the feet in step; boundaries do not flip; facing turns smoothly ──
const gaitSwitchCheck = (asset, label) => {
  const rig = limbRigFor(asset)
  const inst = createAnimInstance(asset, crowdVariety(77, asset.name))
  // Each clip's own pose at a time, read from the feet: how far the left foot is ahead of the right (cells, model
  // frame), against that clip's widest stride. (The blend hides a mismatch for a frame or two; the clips do not.)
  const probe = createAnimInstance(asset)
  const leadAt = (clip, time) => {
    stepCharacterAnim(probe, { at: [0, 0, 0], yaw: 0, seed: 1 }, [0, 0, 0], 0, { clip: asset.clips[clip].name, time })
    return local(probe, rig.legR[2])[2] - local(probe, rig.legL[2])[2]
  }
  const reach = new Map()
  const widest = (clip) => {
    if (!reach.has(clip)) {
      let w = 0
      for (let k = 0; k < 24; k++) w = Math.max(w, Math.abs(leadAt(clip, (k / 24) * asset.clips[clip].duration)))
      reach.set(clip, w)
    }
    return reach.get(clip)
  }
  const at = [0, 0, 0]
  let t = 0, clip = -1, time = 0, switches = 0, worst = 0
  // A pace that ramps walk -> run -> sprint -> run -> walk with the weapon out (the armed sprint has its own clip).
  const trace = []
  for (let i = 0; i < 240; i++) trace.push(14 + (i / 240) * 34)
  for (let i = 0; i < 240; i++) trace.push(48 - (i / 240) * 34)
  for (const pace of trace) {
    at[2] -= pace * DT
    const pose = stepCharacterAnim(inst, { at: [...at], yaw: 0, seed: 77, walking: 1, running: pace >= 24 ? 1 : 0, pace, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }, [0, 0, 0], t)
    t += DT
    if (clip >= 0 && pose.activeClipIndex !== clip) {
      switches++
      // Where each clip's stride is, as a fraction of its own widest: the old one just before, the new one just after.
      const before = leadAt(clip, time) / widest(clip)
      const after = leadAt(pose.activeClipIndex, pose.activeTime) / widest(pose.activeClipIndex)
      worst = Math.max(worst, Math.abs(after - before))
    }
    clip = pose.activeClipIndex; time = pose.activeTime
  }
  assert.ok(switches >= 2, `${label}: the ramp changes gait (${switches})`)
  // In step, the feet agree to within a third of a stride; out of step they can be a whole stride apart (2.0).
  assert.ok(worst < 0.35, `${label}: a gait change put the feet ${(worst * 50).toFixed(0)}% of a stride out of step`)
  return { switches, worst }
}
check(() => {
  let total = 0, worst = 0
  for (const name of ['player-one', 'npc-s01-sfpd-patrol', 'resident-03-marina-runner', 'resident-10-chinatown-elder']) {
    const a = byName.get(name)
    if (!a) continue
    const r = gaitSwitchCheck(a, name)
    total += r.switches; worst = Math.max(worst, r.worst)
  }
  ok(`#1083 ${total} gait changes (walk, run, sprint) keep the feet in step (at most ${(worst * 50).toFixed(0)}% of a stride apart)`)
})
check(() => {
  // A pace hovering at the run/sprint and walk/run boundaries, armed, with a frame off the ground now and then.
  for (const [lo, hi, label] of [[35, 40, 'run/sprint'], [21, 26, 'walk/run']]) {
    const inst = createAnimInstance(player)
    let t = 0, clip = -1, changes = 0, jumped = 0
    const at = [0, 0, 0]
    for (let i = 0; i < 600; i++) {
      const pace = i % 20 < 10 ? lo : hi
      at[2] -= pace * DT
      const pose = stepCharacterAnim(inst, { at: [...at], yaw: 0, seed: 1, walking: 1, running: pace >= 24 ? 0.6 : 0.2, pace, aloft: i % 13 === 0, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }, [0, 0, 0], t)
      t += DT
      if (pose.activeClipIndex === player.clipAliases.jump) jumped++
      if (pose.activeClipIndex !== clip) { if (clip >= 0) changes++; clip = pose.activeClipIndex }
    }
    assert.ok(changes <= 1, `${label}: a pace hovering at the boundary changed clips ${changes} times in 10 s`)
    assert.equal(jumped, 0, `${label}: a single frame off the ground played the jump clip ${jumped} times`)
  }
  ok('#1083 #1176 a pace hovering at a gait boundary keeps one clip, and one frame off the ground is no jump')
})
check(() => {
  // Armed, facing north (-Z): moving east, the legs turn toward east while the chest keeps facing north; moving south
  // (backwards), the cycle plays in reverse.
  const rig = limbRigFor(player)
  const chest = rig.spine[rig.spine.length - 1]
  const run = (vx, vz, frames = 90) => {
    const inst = createAnimInstance(player)
    let t = 0, pose
    const at = [0, 0, 0]
    const times = []
    let swing = [0, 0, 0], widest = 0
    for (let i = 0; i < frames; i++) {
      at[0] += vx * DT; at[2] += vz * DT
      pose = stepCharacterAnim(inst, { at: [...at], yaw: 0, seed: 1, walking: 1, running: 0.6, pace: Math.hypot(vx, vz), weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }, [0, 0, 0], t)
      t += DT
      times.push(pose.activeTime)
      const d = sub(world(inst, rig.legL[2]), world(inst, rig.legR[2]))
      d[1] = 0
      const l = Math.hypot(...d)
      if (i > 30 && l > widest) { widest = l; swing = norm(d) }
    }
    // The chest's forward (-Z of the model through the spine) and the stride's line between the feet.
    const fwd = axisOf(inst, chest, 2)
    return { inst, pose, times, swing, chestFwdZ: -fwd[2] * Math.sign(-fwd[2] || 1), fwd }
  }
  const north = run(0, -30)
  const chestRef = norm([north.fwd[0], 0, north.fwd[2]])
  const east = run(30, 0)
  const stride = Math.abs(east.swing[0])
  assert.ok(stride > 0.8, `strafing east, the feet stride east-west (|x| of the stride ${stride.toFixed(2)})`)
  const chestEast = norm([east.fwd[0], 0, east.fwd[2]])
  assert.ok(dot(chestRef, chestEast) > 0.95, `strafing east, the chest keeps the forward aim (dot ${dot(chestRef, chestEast).toFixed(3)})`)
  const back = run(0, 30)
  const dts = back.times.slice(31).map((v, i) => v - back.times[30 + i]).filter((d) => Math.abs(d) < 0.3)
  const backwards = dts.filter((d) => d < 0).length / dts.length
  assert.ok(backwards > 0.9, `moving backwards, the run cycle plays in reverse (${(backwards * 100).toFixed(0)}% of frames)`)
  const strideBack = Math.abs(back.swing[2])
  assert.ok(strideBack > 0.8, `backing off, the feet stride along the way back (${strideBack.toFixed(2)})`)
  ok(`#1083 armed: strafing turns the legs to the way they go (stride line ${stride.toFixed(2)} along it) with the chest on its aim; backing off plays the cycle in reverse`)
})
check(() => {
  // Facing: a quarter turn at once in the Person is drawn over a few frames, the same at 30 and 144 fps; aiming is at once.
  const turnAt = (fps, aim, seconds) => {
    const inst = createAnimInstance(player)
    let t = 0
    const steps = Math.round(seconds * fps)
    let yaw = 0
    for (let i = 0; i <= steps; i++) {
      if (i === Math.round(0.1 * fps)) yaw = Math.PI / 2
      stepCharacterAnim(inst, { at: [0, 0, 0], yaw, seed: 1, weaponAnim: aim ? { tool: 'ak47', ads: true, fireAge: Infinity } : undefined }, [0, 0, 0], t)
      t += 1 / fps
    }
    return wrap(drawnYaw(inst) - Math.PI / 2)
  }
  const oneFrame = Math.abs(turnAt(60, false, 0.1 + 1 / 60))
  assert.ok(oneFrame > deg(0) && oneFrame > (40 * Math.PI) / 180, `one frame after a quarter turn the body is still turning (${deg(oneFrame).toFixed(1)} deg left)`)
  const settled = Math.abs(turnAt(60, false, 0.5))
  assert.ok(settled < (3 * Math.PI) / 180, `0.4 s after a quarter turn the body faces it (${deg(settled).toFixed(2)} deg left)`)
  // (The frame that brings the new facing turns by its own time step, so the rates differ by up to one 60 fps frame.)
  const at60 = turnAt(60, false, 0.2), at144 = turnAt(144, false, 0.2)
  assert.ok(Math.abs(at60 - at144) < (5 * Math.PI) / 180, `the turn is the same at 60 and 144 fps (${deg(at60).toFixed(1)} vs ${deg(at144).toFixed(1)} deg left at 0.1 s)`)
  const aimed = Math.abs(turnAt(60, true, 0.1 + 1 / 60))
  assert.ok(aimed < 1e-3, `aiming, the body faces the aim at once (${deg(aimed).toFixed(2)} deg left)`)
  ok(`#1083 a quarter turn is drawn over about 0.2 s (${deg(oneFrame).toFixed(0)} deg left after one frame, same at 60 and 144 fps), at once when aiming`)
})

check(() => {
  // Crouched and armed, backing off: the crouched cycle plays in reverse too.
  const inst = createAnimInstance(player)
  let z = 0, last = null, back = 0, n = 0
  for (let i = 0; i < 90; i++) {
    z += 10 * DT
    const pose = stepCharacterAnim(inst, { at: [0, 0, z], yaw: 0, seed: 1, walking: 1, pace: 10, crouching: true, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }, [0, 0, 0], i * DT)
    if (i > 30 && Math.abs(pose.activeTime - last) < 0.3) { n++; if (pose.activeTime < last) back++ }
    last = pose.activeTime
  }
  assert.ok(back / n > 0.9, `crouched and moving backwards, the cycle plays in reverse (${((back / n) * 100).toFixed(0)}% of frames)`)
  ok('#1083 crouched, backing off plays the crouched cycle in reverse')
})
check(() => {
  // A developer's override puts Run over a walk half way through its stride: the walk blends out from where it was,
  // not jumped to the phase of a clip that starts at its beginning.
  const inst = createAnimInstance(player)
  const walking = { at: [0, 0, 0], yaw: 0, seed: 1, walking: 1, pace: 14 }
  let z = 0, pose
  for (let i = 0; i < 50; i++) { z -= 14 * DT; pose = stepCharacterAnim(inst, { ...walking, at: [0, 0, z] }, [0, 0, 0], i * DT) }
  const run = player.clips[player.clipAliases.run].name, was = pose.activeTime, duration = player.clips[pose.activeClipIndex].duration
  stepCharacterAnim(inst, { ...walking, at: [0, 0, z] }, [0, 0, 0], 50 * DT, { clip: run })
  const moved = Math.abs(((inst.prevTime - was + duration * 1.5) % duration) - duration * 0.5)
  assert.ok(moved < 0.05, `the walk blending out jumped ${moved.toFixed(2)} s when the override came on`)
  ok('#1083 a clip put on by an override leaves the one blending out where it was')
})
check(() => {
  // A turn, two changes of clip close together (so the blend is from a snapshot), then the sights come up.
  const inst = createAnimInstance(player)
  const gun = (ads) => ({ tool: 'ak47', ads, fireAge: Infinity })
  let t = 0
  const step = (p) => { stepCharacterAnim(inst, { at: [0, 0, 0], seed: 1, ...p }, [0, 0, 0], t); t += DT }
  for (let i = 0; i < 30; i++) step({ yaw: 0, weaponAnim: gun(false) })
  step({ yaw: Math.PI / 2, walking: 1, pace: 14, weaponAnim: gun(false) })
  step({ yaw: Math.PI / 2, weaponAnim: gun(false) })
  assert.ok(inst.snapElapsed < inst.snapDuration, 'the second change blends from a snapshot')
  // (It comes round to the aim in a few frames, #2590: the drawn body with it, and nothing of the blend on top.)
  for (let i = 0; i < 12; i++) {
    step({ yaw: Math.PI / 2, weaponAnim: gun(true) })
    const off = Math.abs(wrap(drawnYaw(inst) - inst.facing))
    assert.ok(off < 1e-3, `aiming in the middle of a blend, the body is drawn the way it faces (${deg(off).toFixed(1)} deg off)`)
  }
  const left = Math.abs(wrap(drawnYaw(inst) - Math.PI / 2))
  assert.ok(left < 0.02, `and faces the aim within a fifth of a second (${deg(left).toFixed(1)} deg left)`)
  ok('#1083 aiming in the middle of a clip blend turns the drawn body with the aim')
})
check(() => {
  // A bare three-joint limb, for the two solves the shipped rigs do not reach.
  const rig = (translations) => {
    const nodes = translations.map((translation, i) => ({ name: `n${i}`, parent: i - 1, translation, rotation: [0, 0, 0, 1], scale: [1, 1, 1] }))
    const asset = { nodes, evalOrder: nodes.map((_, i) => i), rootNorm: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1) }
    const t = Float32Array.from(translations.flat()), r = Float32Array.from(nodes.flatMap((n) => n.rotation)), s = new Float32Array(nodes.length * 3).fill(1), wm = new Float32Array(nodes.length * 16)
    return { asset, t, r, s, wm, pose: () => forwardKinematics(asset, t, r, s, wm), at: (i) => [wm[i * 16 + 12], wm[i * 16 + 13], wm[i * 16 + 14]] }
  }
  // A limb lying along +X, asked to reach a point on it, with the pole along it too: it still has to bend and get there.
  const limb = rig([[0, 0, 0], [1, 0, 0], [1, 0, 0]])
  limb.pose()
  solveTwoBone(limb.asset, limb.wm, limb.r, [0, 1, 2], 0.5, 0, 0, 1, 0, 0, 1)
  limb.pose()
  const miss = Math.hypot(...sub(limb.at(2), [0.5, 0, 0]))
  assert.ok(miss < 0.01, `a straight limb with its pole along the reach ends ${miss.toFixed(2)} cells from its target`)
  // A parent twice as tall as it is wide: moving the child down one cell moves it one cell.
  const hips = rig([[0, 0, 0], [0, 3, 0]])
  hips.s[1] = 2
  hips.pose()
  const before = hips.at(1)
  translateNodeModel(hips.asset, hips.wm, hips.t, 1, 0, -1, 0)
  hips.pose()
  const dropped = before[1] - hips.at(1)[1]
  assert.ok(Math.abs(dropped - 1) < 1e-5, `under a parent scaled 1 x 2 x 1, a drop of one cell moved ${dropped.toFixed(2)}`)
  ok('#1176 the limb solver bends when its pole gives no side, and a drop in model space is true under uneven scale')
})

// ── #1130: elbows in, hands kept, no common beat ──
check(() => {
  const ELBOW_MAX = 1.5 // cells: 15 cm out from the shoulder, the most a relaxed standing arm shows on these packs
  let worst = 0, worstAt = '', checked = 0
  for (const asset of packs) {
    const rig = limbRigFor(asset)
    if (!rig.armL || !rig.armR) continue
    const chest = rig.spine[rig.spine.length - 1]
    for (const key of ['idle', 'phoneRead']) {
      const ci = asset.clipAliases[key]
      if (ci === undefined) continue
      const clip = asset.clips[ci]
      const inst = createAnimInstance(asset, crowdVariety(5, asset.name))
      const reading = key === 'phoneRead' ? 0.9 : 0
      wholeLoop(inst, { at: [0, 0, 0], yaw: 0, seed: 5, reading }, () => {
        for (const arm of [rig.armL, rig.armR]) {
          const side = Math.sign(local(inst, arm[0])[0] - local(inst, chest)[0]) || 1
          const out = (local(inst, arm[1])[0] - local(inst, arm[0])[0]) * side
          if (out > worst) { worst = out; worstAt = `${asset.name} ${key} (${clip.name})` }
        }
        checked++
      })
    }
  }
  assert.ok(worst <= ELBOW_MAX, `an elbow stands ${(worst * 10).toFixed(0)} cm out from its shoulder in ${worstAt} (at most ${ELBOW_MAX * 10} cm)`)
  ok(`#1130 standing (idle, on the phone) every elbow stays within ${ELBOW_MAX * 10} cm of the shoulder line (worst ${(worst * 10).toFixed(0)} cm, ${checked} poses over ${packs.length} packs)`)
})
check(() => {
  // On the phone, the hands hold it before the belly: in front of the body, between the hips and the chest, and
  // closer together than the lent clip had them (each about 29 cm out at the hip).
  // The wrist joints alone passed a rig whose joints are not in its arms (#1293), so the drawn hands are read too: the
  // middle of the skin each wrist moves is in front of the hips and near that wrist.
  let worstFront = -Infinity, worstApart = 0, worstLow = Infinity, worstHigh = -Infinity, n = 0
  let worstSkin = -Infinity, worstAway = 0, awayAt = ''
  for (const asset of packs) {
    const rig = limbRigFor(asset)
    if (!rig.armL || !rig.armR || asset.clipAliases.phoneRead === undefined) continue
    const chest = rig.spine[rig.spine.length - 1]
    const inst = createAnimInstance(asset)
    const hands = [rig.armL[2], rig.armR[2]].map((node) => ({ node, skin: skinOf(asset, asset.jointNodes.indexOf(node)) }))
    wholeLoop(inst, { at: [0, 0, 0], yaw: 0, seed: 1, reading: 0.9 }, () => {
      const hips = local(inst, rig.hips), top = local(inst, chest)
      const l = local(inst, rig.armL[2]), r = local(inst, rig.armR[2])
      worstFront = Math.max(worstFront, l[2] - hips[2], r[2] - hips[2])
      worstApart = Math.max(worstApart, Math.abs(l[0] - r[0]))
      worstLow = Math.min(worstLow, l[1] - hips[1], r[1] - hips[1])
      worstHigh = Math.max(worstHigh, l[1] - top[1], r[1] - top[1])
      for (const { node, skin } of hands) {
        if (!skin.length) continue
        const drawn = skinnedMiddle(asset, inst.currJoints, skin), wrist = local(inst, node)
        worstSkin = Math.max(worstSkin, drawn[2] - hips[2])
        const away = Math.hypot(...sub(drawn, wrist))
        if (away > worstAway) { worstAway = away; awayAt = asset.name }
      }
      n++
    })
  }
  assert.ok(worstFront < -1, `on the phone, a hand is only ${(-worstFront).toFixed(1)} cells in front of the hips`)
  assert.ok(worstApart < 4, `on the phone, the hands are ${(worstApart * 10).toFixed(0)} cm apart`)
  assert.ok(worstLow > 0 && worstHigh < 0, `on the phone, a hand is outside hips to chest (${worstLow.toFixed(1)}, ${worstHigh.toFixed(1)} cells)`)
  assert.ok(worstAway < HAND_REACH, `on the phone, the drawn hand of ${awayAt} is ${(worstAway * 10).toFixed(0)} cm from its wrist`)
  assert.ok(worstSkin < 0, `on the phone, a drawn hand is ${(worstSkin * 10).toFixed(0)} cm behind the hips`)
  ok(`#1130 on the phone the hands hold it before the belly, at most ${(worstApart * 10).toFixed(0)} cm apart, wrists and drawn skin both (${n} poses)`)
})
check(() => {
  // Eight shoppers in one shop (interior-blueprint.ts seeds: one base, +100 + 17 s), standing for two minutes: when each comes
  // round its loop. No two in step, and no one on a fixed beat.
  const asset = byName.get('resident-04-fidi-executive')
  const base = 0x5eed1130
  const people = Array.from({ length: 8 }, (_, s) => ({ seed: (base + 100 + s * 17) >>> 0 }))
  const wraps = people.map(() => [])
  const insts = people.map((p) => createAnimInstance(asset, crowdVariety(p.seed, asset.name)))
  let t = 0
  const last = insts.map(() => -1)
  for (let i = 0; i < 120 * 20; i++) {
    for (let k = 0; k < insts.length; k++) {
      const pose = stepCharacterAnim(insts[k], { at: [k * 10, 0, 0], yaw: 0, seed: people[k].seed, reading: 0.75 }, [0, 0, 0], t)
      if (last[k] >= 0 && pose.activeTime < last[k]) wraps[k].push(t)
      last[k] = pose.activeTime
    }
    t += 1 / 20
  }
  const dur = asset.clips[asset.clipAliases.phoneRead].duration
  let spreadWorst = Infinity
  for (let a = 0; a < wraps.length; a++) for (let b = a + 1; b < wraps.length; b++) {
    const d = Math.abs(wraps[a][0] - wraps[b][0])
    spreadWorst = Math.min(spreadWorst, d)
  }
  let beatWorst = Infinity, meanAll = 0, nAll = 0
  for (const w of wraps) {
    const gaps = w.slice(1).map((v, i) => v - w[i])
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length
    const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length)
    beatWorst = Math.min(beatWorst, sd / mean)
    meanAll += gaps.reduce((a, b) => a + b, 0); nAll += gaps.length
  }
  meanAll /= nAll
  assert.ok(beatWorst > 0.04, `a shopper's phone loop comes round on a fixed beat (spread ${(beatWorst * 100).toFixed(1)}% of its length)`)
  assert.ok(meanAll >= dur * 1.03, `the standing loop is not lengthened (mean ${meanAll.toFixed(2)} s against ${dur.toFixed(2)} s authored)`)
  assert.ok(spreadWorst > 0.05, `two shoppers come round their loop together (${spreadWorst.toFixed(3)} s apart)`)
  ok(`#1130 eight shoppers in one shop: loops ${meanAll.toFixed(1)} s on average (authored ${dur.toFixed(1)} s), each varying at least ${(beatWorst * 100).toFixed(0)}% loop to loop, never two in step`)
})

// ── #1131: a push reels the body; hands below the chin, neck straight ──
check(() => {
  let worstHand = -Infinity, worstNeck = 0, where = ''
  for (const name of ['player-one', 'resident-04-fidi-executive', 'resident-01-tech-founder', 'npc-s01-sfpd-patrol']) {
    const asset = byName.get(name)
    const rig = limbRigFor(asset)
    const chest = rig.spine[rig.spine.length - 1]
    for (const way of [[0, 0, 1], [0, 0, -1], [1, 0, 0], [-0.7, 0, 0.7]]) {
      const inst = createAnimInstance(asset), unpushed = createAnimInstance(asset)
      const toward = norm(way)
      let t = 0, mostLean = 0, lean = 0
      for (let i = 0; i < 70; i++) {
        const st = i * DT
        stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1, struck: { t: st, way } }, [0, 0, 0], t)
        stepCharacterAnim(unpushed, { at: [0, 0, 0], yaw: 0, seed: 1 }, [0, 0, 0], t)
        t += DT
        // How much further the chest tips the way of the push than it would have (radians, near enough).
        lean = dot(sub(axisOf(inst, chest, 1), axisOf(unpushed, chest, 1)), toward)
        mostLean = Math.max(mostLean, lean)
        const neck = world(inst, rig.neck)
        for (const arm of [rig.armL, rig.armR]) {
          const hand = world(inst, arm[2])
          const above = hand[1] - (neck[1] - 1.5)
          if (above > worstHand) { worstHand = above; where = `${name} way ${way} t=${st.toFixed(2)}` }
        }
        const bend = Math.acos(Math.max(-1, Math.min(1, dot(axisOf(inst, rig.head, 1), axisOf(inst, chest, 1)))))
        worstNeck = Math.max(worstNeck, bend)
      }
      assert.ok(mostLean > 0.05 && mostLean < 0.5, `${name} way ${way}: pushed, the chest tips ${deg(mostLean).toFixed(1)} deg that way (a small lean)`)
      assert.ok(Math.abs(lean) < 0.02, `${name} way ${way}: a second on, the chest is back (${deg(lean).toFixed(1)} deg off)`)
    }
  }
  assert.ok(worstHand <= 0, `pushed, a hand came ${worstHand.toFixed(2)} cells above the chin line (${where})`)
  assert.ok(worstNeck < (30 * Math.PI) / 180, `pushed, the neck bent ${deg(worstNeck).toFixed(0)} deg from the chest`)
  ok(`#1131 a push leans the chest that way and lets it back, with the hands below the chin and the head within ${deg(worstNeck).toFixed(0)} deg of the chest`)
})

// ── #1176: running armed up and down a stepped slope ──
check(() => {
  const rig = limbRigFor(player)
  const chest = rig.spine[rig.spine.length - 1]
  const GRADE = 0.3
  const runSlope = (grade, dirZ) => {
    const inst = createAnimInstance(player)
    let t = 0, clip = -1, changes = 0, jumped = 0, sinkWorst = Infinity, leanWorst = 0, aimWorst = 1, handWorst = 0
    const handR = new Float64Array(12)
    let z = 0
    for (let i = 0; i < 240; i++) {
      const pace = 36.5 + 2.5 * Math.sin(i * 0.4)
      z += dirZ * pace * DT
      // The ground under the feet as the core has it: whole cells, a step up every few cells of the climb (north up).
      const ground = (zz) => grade * (-zz)
      const y = Math.floor(ground(z))
      // Test the player's free carry. NPCs stabilize to their heading after the hand solve.
      const p = { own: true, at: [0, y, z], yaw: dirZ < 0 ? 0 : Math.PI, seed: 1, walking: 1, running: 1, pace, aloft: i % 17 === 5, handR, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }
      const pose = stepCharacterAnim(inst, p, [0, 0, 0], t)
      t += DT
      if (pose.activeClipIndex === player.clipAliases.jump) jumped++
      if (pose.activeClipIndex !== clip) { if (clip >= 0) changes++; clip = pose.activeClipIndex }
      if (i < 60) continue
      for (const leg of [rig.legL, rig.legR]) {
        const ankle = world(inst, leg[2])
        // Height of the ankle over the slope through the feet's point (the street's grade, wherever the steps fall).
        sinkWorst = Math.min(sinkWorst, ankle[1] - (y + ground(ankle[2]) - ground(z)))
      }
      const up = axisOf(inst, chest, 1)
      leanWorst = Math.max(leanWorst, Math.acos(Math.max(-1, Math.min(1, up[1]))))
      for (const v of inst.worldMats) assert.ok(Number.isFinite(v), 'every joint is finite')
      assert.ok([...handR].every(Number.isFinite), 'the weapon hand frame is finite')
      // The rifle as it is handed to the drawing: its barrel (the frame's -u) a unit vector from the grip to the other hand.
      const barrel = [-handR[3], -handR[4], -handR[5]], grip = [handR[9], handR[10], handR[11]]
      assert.ok(Math.abs(Math.hypot(...barrel) - 1) < 1e-6, `the barrel axis is a unit vector (${Math.hypot(...barrel).toFixed(3)})`)
      aimWorst = Math.min(aimWorst, dot(barrel, norm(sub(world(inst, player.bones.leftHand), grip))))
      const lh = world(inst, player.bones.leftHand), rh = world(inst, player.bones.rightHand)
      handWorst = Math.max(handWorst, Math.hypot(...sub(lh, rh)))
    }
    return { changes, jumped, sinkWorst, leanWorst, aimWorst, handWorst }
  }
  // The same run on the flat gives each ankle's own lowest height over the ground.
  const flat = runSlope(0, -1)
  for (const [grade, dirZ, label] of [[GRADE, -1, 'uphill'], [GRADE, 1, 'downhill']]) {
    const r = runSlope(grade, dirZ)
    assert.ok(r.changes <= 1, `${label}: the run changed clips ${r.changes} times`)
    assert.equal(r.jumped, 0, `${label}: a frame off the ground played the jump clip`)
    assert.ok(r.sinkWorst >= flat.sinkWorst - 0.6, `${label}: an ankle sinks ${(flat.sinkWorst - r.sinkWorst).toFixed(2)} cells further into the slope than on the flat`)
    assert.ok(r.leanWorst < (25 * Math.PI) / 180, `${label}: the chest leans ${deg(r.leanWorst).toFixed(0)} deg`)
    assert.ok(r.handWorst < 8.5, `${label}: the hands part ${r.handWorst.toFixed(1)} cells (the rifle needs both)`)
    // (To its wrist, which is under the fore-end the hand holds and not on the barrel's own line: 14 degrees at the most.)
    assert.ok(r.aimWorst > 0.97, `${label}: the barrel runs from the grip to the other hand (dot ${r.aimWorst.toFixed(3)})`)
  }
  ok(`#1176 armed runs up and down a ${GRADE * 100}% stepped slope keep one gait, no jump clip, ankles no deeper in the slope than on the flat, the chest within 25 deg, the rifle in both hands`)
})

// ── Degenerate frames: the eased velocity, grade, facing and warp divide by dt and by distance, so a zero, tiny,
// huge or backward step must not leave a NaN that sticks in them for good. ──
check(() => {
  const rig = limbRigFor(player)
  const inst = createAnimInstance(player)
  let t = 0, z = 0, y = 0
  // dt: normal, zero, a hair (with a whole cell moved), five seconds, backwards, then normal frames to recover.
  const steps = [DT, 0, 1e-7, 5, -0.5, ...Array(60).fill(DT)]
  for (let i = 0; i < steps.length; i++) {
    t += steps[i]
    z -= i === 2 ? 1 : 0.5
    y += i === 2 ? 1 : 0
    const p = { at: [0, y, z], yaw: i * 0.7, seed: 3, walking: 1, running: 1, pace: 30, aloft: i === 3, struck: i < 6 ? { t: t - 0.1, way: [0, 0, 0] } : undefined, weaponAnim: { tool: 'ak47', ads: false, fireAge: Infinity } }
    stepCharacterAnim(inst, p, [0, 0, 0], t)
    for (const v of inst.worldMats) assert.ok(Number.isFinite(v), `a joint went non-finite after a step of ${steps[i]} s`)
    for (const v of inst.model) assert.ok(Number.isFinite(v), `the model matrix went non-finite after a step of ${steps[i]} s`)
  }
  for (const k of ['velX', 'velZ', 'grade', 'facing', 'warp']) assert.ok(Number.isFinite(inst[k]), `${k} is ${inst[k]} after the degenerate steps`)
  const hips = world(inst, rig.hips)
  assert.ok(Math.abs(hips[1] - y) < 20, `the hips sit ${(hips[1] - y).toFixed(1)} cells from the feet after the degenerate steps`)
  ok('a zero, tiny, five-second and backward step leave every joint finite and the body recovers')
})

// A shoe held through a bend is moved over, and goes back by degrees as it lifts. Beside a kerb there may be no room for that:
// refused there on one frame, it was put there on the next ones, on its way back.
check(() => {
  let held = 0, inside = 0, who = ''
  const { legL, legR, toeL, toeR, ankleLY, ankleRY } = limbRigFor(player)
  for (const turn of [1.5, 2.6, 4, 6, 8]) for (const way of [1, -1]) for (const start of [0, 10, 20]) for (let kerb = 0.5; kerb < 2; kerb += 0.25) {
    const inst = createAnimInstance(player), at = [0, 0, 0], ground = (x) => x >= kerb ? 1 : 0
    let yaw = way * 0.4
    for (let f = 0; f < 100; f++) {
      if (f > start && f % 60 < 40) yaw += way * turn * DT
      at[0] = Math.min(at[0] + Math.sin(yaw) * 6 * DT, kerb - 0.1); at[2] -= Math.cos(yaw) * 6 * DT
      stepCharacterAnim(inst, { at: [...at], yaw, seed: 1, walking: 1, pace: 6, footGround: ground }, [0, 0, 0], f * DT)
      // (The legs must be as they were moved over: not reached down to the ground as well.)
      if (inst.heldToe < 0 || Math.abs(inst.footOffL) + Math.abs(inst.footOffR) > 0.01) continue
      held++
      const left = inst.heldToe === toeL, ankle = (left ? legL : legR)[2], over = local(inst, ankle)[1] - (left ? ankleLY : ankleRY)
      if (over < 0.8 && [ankle, left ? toeL : toeR].some((n) => ground(world(inst, n)[0]) > 0)) { inside++; who ||= `turning at ${way * turn} rad/s, kerb ${kerb}, frame ${f}` }
    }
  }
  assert.ok(held > 4000, `shoes are held beside a kerb (${held} frames)`)
  assert.equal(inside, 0, `a held shoe stands in the kerb on ${inside} of ${held} frames (${who})`)
  ok(`#1405 a shoe held through a bend, or on its way back from that, is never put into a kerb (${held} frames)`)
})

check(() => {
  const elder = byName.get('resident-10-chinatown-elder')
  const inst = createAnimInstance(elder)
  const gait = (pace, time) => stepCharacterAnim(inst, {
    seed: 1, at: [0, 0, 0], walking: 1, yaw: 0, pace,
  }, [0, 0, 0], time).activeClipIndex
  assert.equal(gait(3, 0), elder.clipAliases.walk)
  assert.notEqual(gait(14.5, DT), elder.clipAliases.walk)
  assert.equal(gait(3, 2 * DT), elder.clipAliases.walk)
  ok('#1405 the elder keeps the original shuffle at low speed and takes longer steps to keep up')
})

// The stroll almost straightens the knee during the swing. A borrowed
// take must keep it bending forward before the terrain solver engages.
check(() => {
  let worst = 0, worstBend = -Infinity, who = ''
  for (const asset of packs) {
    const { legL, legR } = limbRigFor(asset)
    const level = createAnimInstance(asset), up = createAnimInstance(asset), down = createAnimInstance(asset)
    const pace = 9
    for (let f = 0; f < 120; f++) {
      const p = { at: [0, 0, -pace * f * DT], yaw: 0, seed: 1, footMotion: { requested: pace, measured: pace } }
      stepCharacterAnim(level, { ...p, footGround: () => 0 }, [0, 0, 0], f * DT)
      stepCharacterAnim(up, { ...p, footGround: () => 0.02 }, [0, 0, 0], f * DT)
      stepCharacterAnim(down, { ...p, footGround: () => -0.02 }, [0, 0, 0], f * DT)
      for (const leg of [legL, legR]) {
        const bend = kneeBend(level.worldMats, leg)
        if (bend > worstBend) { worstBend = bend; who = `${asset.name}, frame ${f}` }
        for (const other of [up, down]) worst = Math.max(worst, Math.hypot(...sub(world(other, leg[1]), world(level, leg[1]))))
      }
    }
  }
  const result = `${who}, backwards bend ${(10 * Math.max(0, worstBend)).toFixed(1)} cm, knee travel for 2 mm of ground change ${(10 * worst).toFixed(1)} cm`
  assert.ok(worstBend <= 0 && worst < 0.35, result)
  ok(`#1405 stroll keeps the knees forward through small ground changes across ${packs.length} rigs (${result})`)
})

// A running shoe points backwards as the heel comes up. Even a 2 mm change
// of pavement used to swing the knee behind the thigh on that frame.
check(() => {
  let worst = 0, who = ''
  for (const asset of packs) {
    const { legL, legR, ankleLY, ankleRY } = limbRigFor(asset)
    for (const pace of [14.5, 32, 45]) {
      const level = createAnimInstance(asset), street = createAnimInstance(asset)
      const curbs = [createAnimInstance(asset), createAnimInstance(asset)]
      for (let f = 0; f < 100; f++) {
        const p = { at: [0, 0, -pace * f * DT], yaw: 0, seed: 1, walking: 1, pace }
        stepCharacterAnim(level, p, [0, 0, 0], f * DT)
        stepCharacterAnim(street, { ...p, footGround: () => 0.02 }, [0, 0, 0], f * DT)
        for (const [side, leg] of [legL, legR].entries()) {
          const [, knee, ankle] = leg
          const error = Math.hypot(...sub(world(street, knee), world(level, knee)))
          if (error > worst) { worst = error; who = `${asset.name} at ${pace} cells/s, frame ${f}` }
          // Raise just this foot by one 10 cm cell. When the shoe is
          // bearing weight the knee must stay ahead of the hip-ankle line.
          const curb = curbs[side]
          stepCharacterAnim(curb, { ...p, footGroundL: 1 - side, footGroundR: side }, [0, 0, 0], f * DT)
          if (local(level, ankle)[1] <= (side ? ankleRY : ankleLY) + 0.6) {
            const [h, k, a] = leg.map(n => local(curb, n))
            const axis = norm(sub(a, h)), thigh = sub(k, h)
            assert.ok(thigh[2] < dot(thigh, axis) * axis[2],
              `${asset.name}: knee reversed on the curb at ${pace} cells/s, side ${side}, frame ${f}`)
          }
        }
      }
    }
  }
  // Even a fully extended 90 cm leg bends only 3 cm for a 2 mm lift.
  const result = `${who}, worst knee deviation ${(10 * worst).toFixed(1)} cm`
  assert.ok(worst < 0.35, result)
  ok(`#1405 both knees follow the recorded stride on raised pavement and bend forward on a curb across ${packs.length} rigs (${result})`)
})

// Place an almost straight leg at a measured bend and bearing, then
// observe the actual joints after the contact pass, including its fade.
function kneeProbe(leg) {
  const inst = createAnimInstance(player)
  const { localT, localR, localS, worldMats } = inst
  const update = () => forwardKinematics(player, localT, localR, localS, worldMats)
  stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1 }, [0, 0, 0], 0)
  const [hip, knee, foot] = leg.map(n => local(inst, n))
  const thigh = Math.hypot(...sub(knee, hip)), shin = Math.hypot(...sub(foot, knee))
  const rest = localR.slice()
  return (bend, bearing, lift, weight) => {
    const y = hip[1] - Math.sqrt(thigh ** 2 - bend ** 2) - Math.sqrt(shin ** 2 - bend ** 2)
    localR.set(rest)
    update()
    solveTwoBone(player, worldMats, localR, leg, hip[0], y, hip[2], Math.sin(bearing), 0, -Math.cos(bearing), 1)
    update()
    fitLeg(inst, leg, hip[0], y + lift, hip[2], weight)
    update()
    const target = [hip[0], y + lift, hip[2]]
    if (weight === 1) assert.ok(Math.hypot(...sub(local(inst, leg[2]), target)) < 0.01, 'supporting foot missed target')
    return sub(local(inst, leg[1]), hip)
  }
}

check(() => {
  const { legL, legR } = limbRigFor(player)
  for (const leg of [legL, legR]) {
    const probe = kneeProbe(leg)
    let last = probe(0.2, Math.PI, 1, 1)
    for (let i = 1; i <= 160; i++) {
      const bend = 0.2 + 0.002 * i
      const at = probe(bend, Math.PI, 1, 1)
      assert.ok(Math.hypot(...sub(at, last)) < 0.15, `knee flipped at bend ${bend}`)
      last = at
    }
  }
  ok('#1405 a shallow backward bend changes continuously as the foot takes weight on a curb')
})

check(() => {
  const { legL, legR } = limbRigFor(player)
  let worst = 0
  for (const leg of [legL, legR]) {
    const probe = kneeProbe(leg)
    // The old unwrap flipped at +/-135 degrees. Sweep the full circle
    // in quarter degrees so moving the seam elsewhere cannot pass.
    let last = probe(0.375, 0, 1, 1)
    for (let i = 1; i <= 1440; i++) {
      const at = probe(0.375, i * Math.PI / 720, 1, 1)
      worst = Math.max(worst, Math.hypot(...sub(at, last)))
      last = at
    }
  }
  const result = `largest knee step over a full circle on a curb ${(10 * worst).toFixed(2)} cm`
  assert.ok(worst < 0.1, result)
  ok(`#1405 ${result}`)
})

check(() => {
  const { legL, legR } = limbRigFor(player)
  let worst = 0
  for (const leg of [legL, legR]) {
    const probe = kneeProbe(leg)
    let last = probe(0.25, Math.PI, 0, 0)
    // Exercise the old solver cutoff on both contact and release.
    const fade = [0, 0.0002, ...Array.from({ length: 100 }, (_, i) => (i + 1) / 100)]
    for (const weight of [...fade, ...fade.slice().reverse()]) {
      const at = probe(0.25, Math.PI, 0, weight)
      worst = Math.max(worst, Math.hypot(...sub(at, last)))
      if (weight === 1) assert.ok(at[2] < -0.24, 'a planted, hyperextended knee should bend forward')
      last = at
    }
    assert.ok(last[2] > 0.24, 'release should restore the recorded knee')
  }
  const result = `largest knee step as contact fades over a fixed ankle ${(10 * worst).toFixed(2)} cm`
  assert.ok(worst < 0.02, result)
  ok(`#1405 ${result}`)
})

// #1405: a sideways stride can still run the wrong way. Measure how fast a planted toe
// actually travels over the road, signed along the direction of travel, through several strides.
for (const [label, pace, lateral, armed] of [
  ['strolling', 10, 0, false], ['walking', 14.5, 0, false], ['running', 32, 0, false], ['sprinting', 45, 0, false],
  ['armed sprint', 45, 0, true], ['strafing right', 32, 1, true], ['strafing left', 32, -1, true],
]) check(() => {
  let worst = 0
  for (const asset of packs) {
    const inst = createAnimInstance(asset, crowdVariety(1405, asset.name, asset === player))
    const rig = limbRigFor(asset)
    const tracks = [[], []]
    const dx = lateral, dz = lateral ? 0 : -1
    for (let frame = 0; frame < 180; frame++) {
      const t = frame * DT
      stepCharacterAnim(inst, {
        at: [dx * pace * t, 0, dz * pace * t], seed: 1, yaw: 0, walking: 1, running: +(pace >= 24), pace,
        footMotion: label === 'strolling' ? { requested: pace, measured: pace } : undefined,
        weaponAnim: armed ? { tool: 'rifle', ads: true, fireAge: Infinity } : undefined,
      }, [0, 0, 0], t)
      if (frame < 45) continue
      if (label === 'strolling') {
        assert.equal(inst.activeClip, asset.clipAliases.stroll, asset.name)
        assert.notEqual(inst.activeClip, asset.clipAliases.walk, asset.name)
      }
      tracks[0].push(world(inst, rig.toeL))
      tracks[1].push(world(inst, rig.toeR))
    }
    const slip = []
    for (const track of tracks) {
      const floor = Math.min(...track.map(p => p[1]))
      for (let j = 1; j < track.length - 1; j++) {
        if (track[j][1] > floor + 0.15) continue
        const [x, , z] = sub(track[j + 1], track[j - 1])
        slip.push(Math.abs(dx * x + dz * z) / (2 * DT * pace))
      }
    }
    assert.ok(slip.length > 10, asset.name)
    const median = slip.sort((a, b) => a - b)[Math.floor(slip.length / 2)]
    worst = Math.max(worst, median)
    assert.ok(median < 0.18, `${asset.name} ${label}: planted toe slides at ${(100 * median).toFixed(1)}% of travel speed`)
  }
  ok(`#1405 ${label} across ${packs.length} rigs, worst median toe slide ${(100 * worst).toFixed(1)}% of travel speed`)
})

check(() => {
  for (const asset of packs) {
    for (const tool of ['pistol', 'sixSeven', 'deagle', 'rifle', 'awp']) {
      const inst = createAnimInstance(asset)
      const aim = (f, fireAge) => stepCharacterAnim(inst, {
        at: [0, 0, -f * 0.5], seed: 1, yaw: 0, walking: 1, running: 1, pace: 30,
        weaponAnim: { tool, ads: true, fireAge, fireSeq: 1 },
      }, [0, 0, 0], f * DT)
      const ready = aim(0, Infinity).upperClipName
      const fired = aim(1, 0).upperClipName
      assert.ok(ready && fired && fired !== ready, `${asset.name} ${tool}: ${ready} -> ${fired}`)
      assert.equal(inst.activeClip, asset.clipAliases.run)
    }
  }
  ok(`#1405 ${packs.length} rigs keep running and play distinct aim and shot tracks for all five actions`)
})

check(() => {
  // A scene helper and the head bone's +Z need not have the same orientation
  // on two imports. Test the reach on the moving body as well as the donor.
  for (const asset of packs) {
    for (const tool of ['pistol', 'sixSeven', 'rifle']) {
      const arms = [0, 1].map(walking => {
        const inst = createAnimInstance(asset)
        stepCharacterAnim(inst, { seed: 1, at: [0, 0, 0], yaw: 0, walking, pace: 32,
          weaponAnim: { tool, ads: true, fireAge: Infinity },
        }, [0, 0, 0], 0)
        const wrist = tool === 'rifle' ? asset.bones.leftHand : asset.bones.rightHand
        return sub(local(inst, wrist), local(inst, asset.bones.head))
      })
      for (const [x, , z] of arms) assert.ok(-z > Math.abs(x), `${asset.name} ${tool}: hand extends sideways or backwards (${x.toFixed(1)}, ${z.toFixed(1)})`)
      assert.ok(Math.hypot(...sub(...arms)) < 0.1, `${asset.name}: switching to a moving base turned the ${tool} pose`)
    }
  }
  ok('#1405 all rigs preserve the head-to-hand direction between standing and running')
})

check(() => {
  // Walking into a stop used to fade the upper action out twice as fast as the
  // standing pose came in. One frame of the underlying arm pump leaked through.
  let lowest = Infinity
  for (const asset of [player, byName.get('npc-s01-sfpd-patrol')]) {
    for (let stop = 30; stop < 80; stop += 2) {
      const inst = createAnimInstance(asset)
      for (let f = 0; f < stop + 15; f++) {
        stepCharacterAnim(inst, {
          at: [0, 0, -Math.min(f, stop) * 0.5], seed: 1, yaw: 0, walking: +(f < stop), pace: f < stop ? 30 : 0,
          weaponAnim: { tool: 'rifle', ads: true, fireAge: Infinity },
        }, [0, 0, 0], f * DT)
        if (f < stop) continue
        const reach = local(inst, asset.bones.hips)[2] - local(inst, asset.bones.leftHand)[2]
        lowest = Math.min(lowest, reach)
      }
    }
  }
  assert.ok(lowest > 4, `support hand fell back to ${(lowest * 10).toFixed(1)} cm in front of the hips on stopping`)
  ok('#1405 coming to a stop at any stride phase keeps the hands up')
})

check(() => {
  const inst = createAnimInstance(player)
  const heights = []
  for (let f = 0; f <= 32; f++) {
    stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 1, weaponAnim: {
      tool: 'pistol', ads: true, fireAge: f === 0 ? Infinity : (f - 1) * DT, fireSeq: 1,
    } }, [0, 0, 0], f * DT)
    heights.push(local(inst, player.bones.rightHand)[1])
  }
  assert.ok(Math.max(...heights.slice(1, 9)) > heights[0] + 0.5, 'one-hand shot has no visible response within 120 ms')
  assert.ok(Math.abs(heights.at(-1) - heights[0]) < 0.3, 'one-hand shot has not settled after half a second')
  ok('#1405 one-hand shot responds on the beat and settles back to its starting stance')
})

// #1968: a move name that only the donor pack holds. These rigs have no wave of their own, and the street's fixed list
// does not lend one, so before this they stood idle.
check(() => {
  const street = BORROWED_CLIPS.filter((k) => !ACTION_CLIPS.includes(k))
  const bytes = (a) => { const had = new Set(); let n = 0; for (const c of a.clips) for (const ch of c.channels) for (const v of [ch.times, ch.values]) if (!had.has(v)) { had.add(v); n += v.byteLength } return n }
  // A pack that holds clips nobody else has, under names no fixed slot reads: what the next takes packed will look like.
  const named = ['Shrug', 'Bow', 'Salute', 'Wave'].map((name) => ({ ...donors[0].clips[donors[0].clipAliases.wave], name }))
  const donor = { ...donors[0], clips: [...donors[0].clips.filter((c) => c.name !== 'Wave'), ...named] }
  donor.clipNameLookup = new Map(donor.clips.map((c, i) => [c.name.toLowerCase(), i]))
  learnEmotes(donor.clips)
  const from = [donor, ...donors.slice(1)]
  const rigs = raw.filter((a) => a.clipAliases.wave === undefined && a.name !== donor.name).map((a) => borrowClips(a, donors, street))
  assert.ok(rigs.length >= 5, `expected several rigs without a wave, found ${rigs.length}`)
  const playing = (asset, moveName, t, move = moveOf(moveName) ?? undefined) => {
    const inst = createAnimInstance(asset)
    for (let f = 0; f <= 20; f++) stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 9, moveName, move: move && { move, t: t + f * DT } }, [0, 0, 0], f * DT)
    return asset.clips[inst.activeClip].name
  }
  for (const rig of rigs) {
    const idle = rig.clips[rig.clipAliases.idle].name
    const asks = clipAsks()
    let asset = rig, bakes = 0, looks = 0
    const frame = (name) => {
      askClip(asks, asset, name)
      const next = asks.wanted.shift()
      if (next === undefined) return
      looks++
      const lent = lendClip(asset, from, next)
      if (lent.clips !== asset.clips) bakes++
      asset = lent
    }
    for (let f = 0; f < 30; f++) frame('wave')
    assert.equal(playing(asset, 'wave', 0), 'Wave (from player-one)', `${rig.name}: told to wave`)
    assert.equal(bakes, 1, `${rig.name}: one clip asked for, one baked`)
    assert.equal(asset.clips.length, rig.clips.length + 1, `${rig.name}: nothing else came with it`)
    // Nowhere: one look, no bake, no error, and it stands as it stood.
    looks = 0
    for (let f = 0; f < 30; f++) frame('cartwheel')
    assert.equal(looks, 1, `${rig.name}: a name on no donor is looked for once, not every frame`)
    assert.equal(bakes, 1)
    assert.equal(playing(asset, 'cartwheel', 0), idle, `${rig.name}: a name on no donor leaves it idle`)
    forgetAsks(asks)
    frame('cartwheel')
    assert.equal(looks, 2, `${rig.name}: looked for again once the donors change`)
    // Played once, it is over.
    frame('shrug')
    assert.equal(playing(asset, 'shrug', 0), 'Shrug (from player-one)')
    assert.equal(playing(asset, 'shrug', 5), idle, `${rig.name}: a clip played once does not hold its last frame`)
    // A fixed slot lent afterwards keeps the names lent before it.
    const armed = borrowClips(asset, from)
    assert.ok(armed.clips.length > asset.clips.length)
    assert.equal(playing(armed, 'wave', 0), 'Wave (from player-one)', `${rig.name}: still waves after more slots are lent`)
  }
  const before = rigs.reduce((n, a) => n + bytes(a), 0)
  const one = bytes(named.reduce((a, c) => lendClip(a, from, c.name), rigs[0])) - bytes(rigs[0])
  assert.ok(one < 60_000, `four short clips on one rig cost ${one} bytes`)
  assert.equal(rigs.reduce((n, a) => n + bytes(a), 0), before, 'rigs that never asked hold what they held')
  ok(`#1968 ${rigs.length} rigs without a wave play the donor's by name; a name nobody has leaves them idle; four names on one rig add ${(one / 1024).toFixed(0)} KB there and nothing elsewhere`)
})

// #1968: what the wheel offers is what the pack holds.
check(() => {
  // The pack grows by grafts (engine/sf/character-graft.ts): the wave is first, every grafted emote (a clip that does not
  // claim a non-emote gameplay slot) is on the wheel once, and grafted gameplay clips stay off the wheel.
  const SAID = new Set(['wave', 'cheer', 'clap', 'dance'])
  const held = learnEmotes(donors[0].clips), grafted = JSON.parse(readFileSync(new URL('../../engine/sf/characters/clip-sources.json', import.meta.url), 'utf8')).clips.filter((c) => c.pack === 'style-c.chr')
  assert.deepEqual(held[0], { name: 'wave', label: 'Wave' }, 'the wave is the first emote of the shipped donor pack')
  assert.ok(grafted.length >= 2, 'clip-sources.json records the grafted clips')
  for (const c of grafted) {
    const isGameplaySlot = Object.keys(resolveClipAliases([{ name: c.clip }])).some((k) => !SAID.has(k))
    if (isGameplaySlot) assert.deepEqual(held.filter((e) => e.label === c.clip), [], `the grafted gameplay clip "${c.clip}" stays off the emote wheel`)
    else assert.deepEqual(held.filter((e) => e.label === c.clip), [{ name: c.clip.toLowerCase(), label: c.clip }], `the grafted emote "${c.clip}" is on the wheel once`)
  }
  assert.equal(new Set(held.map((e) => e.name)).size, held.length, 'no emote is on the wheel twice')
  const more = [...donors[0].clips, { name: 'Shimmy Test', duration: 2 }, { name: 'hip_hop Dance', duration: 4 }, { name: 'Walk Backwards', duration: 1 }, { name: '<b>x</b>', duration: 1 }]
  assert.deepEqual(learnEmotes(more).map((e) => e.label), [...held.map((e) => e.label), 'Shimmy Test', 'Hip hop Dance'], 'a clip packed later is on the wheel; a walk and a name that is no name are not')
  assert.deepEqual(emotesOf(donors[0].clips).map((e) => e.name), held.map((e) => e.name))
  assert.equal(moveOf('constructor'), null)
  ok('#1968 the emotes are the ones the donor pack holds')
})

// #1968: a move name picks a clip the same way for playing it and for borrowing it: its exact name, or a canonical key.
check(() => {
  learnEmotes(donors[0].clips)
  const clipOf = (asset, moveName) => asset.clips[chooseClipPlanForPerson(asset, { at: [0, 0, 0], yaw: 0, seed: 1, moveName, move: { move: moveOf(moveName), t: 0 } }).base.clip].name
  const style = byName.get('player-one')
  assert.equal(clipOf(style, 'fire'), clipOf(style, 'point'), 'a move no clip is called stands as it stood')
  assert.doesNotMatch(clipOf(style, 'fire'), /Pistol/, '"fire" is a move of the cell figure, not part of a gun clip\'s name')
  assert.equal(clipOf(style, 'drive'), 'Driving')
  assert.equal(clipOf(style, 'wave'), 'Wave')
  const resident = raw.find((a) => a.name === 'resident-01-tech-founder')
  assert.equal(clipOf(resident, 'sit'), 'Sitting Idle')
  assert.equal(clipOf(resident, 'wave'), 'Waving')
  // A rig with no clip of its own borrows it under the same name.
  const bare = raw.find((a) => a.clipAliases.sit === undefined && a.clipAliases.drive === undefined)
  for (const [name, want] of [['sit', 'Sitting Idle'], ['drive', 'Driving'], ['car_open', 'car_open'], ['car_pull', 'car_pull'], ['car_enter', 'car_enter'], ['wave', 'Wave']]) {
    const lent = lendClip(bare, donors, name)
    assert.ok(clipOf(lent, name).startsWith(`${want} (from `), `${bare.name}: ${name} plays ${clipOf(lent, name)}`)
  }
  assert.equal(lendClip(bare, donors, 'fire'), bare, 'nothing is borrowed for part of a name')
  ok('#1968 a move name is an exact clip name or a canonical key, for playing and for borrowing')
})

// #1968: a move played once shows the frame its own age says, not the frame of a clock the drawing started.
check(() => {
  learnEmotes(donors[0].clips)
  const name = 'vault low cover', move = moveOf(name), rig = byName.get('player-one')
  const long = rig.clips.find((c) => c.name === 'Vault Low Cover').duration
  for (const walking of [0, 1]) {
    const inst = createAnimInstance(rig)
    let clock = 0
    const step = (t, n = move) => stepCharacterAnim(inst, { at: [0, 0, 0], yaw: 0, seed: 9, walking, moveName: name, move: { move: n, t } }, [0, 0, 0], (clock += DT))
    const shown = () => (walking ? inst.upperTime : inst.activeTime)
    step(long - 0.1)
    assert.ok(Math.abs(shown() - (long - 0.1)) < 0.02, `told late (walking ${walking}): at ${shown().toFixed(3)} s of a move ${(long - 0.1).toFixed(3)} s old`)
    // Started again while it is still showing.
    for (let i = 0; i <= 21; i++) step(i * DT)
    assert.ok(Math.abs(shown() - 0.35) < 0.02)
    step(0)
    assert.ok(shown() < 0.02, `restarted (walking ${walking}): at ${shown().toFixed(3)} s`)
  }
  ok('#1968 a one-shot is driven by the age of its move, told late or started again')
})

// #1968: what a rig remembers being asked is bounded, however a name is spelt and however many are sent.
check(() => {
  const asks = clipAsks(), rig = raw.find((a) => a.clipAliases.wave === undefined)
  for (let i = 0; i < 10_000; i++) askClip(asks, rig, ' '.repeat(i % 30) + (i & 1 ? 'WAVE' : 'wave') + '\t'.repeat(i % 7))
  assert.equal(asks.seen.size, 1, `spellings of one name made ${asks.seen.size} entries`)
  assert.deepEqual(asks.wanted, ['wave'])
  for (let i = 0; i < 10_000; i++) askClip(asks, rig, `dance ${i}`)
  assert.ok(borrow.CLIP_ASKS_MOST <= 256 && asks.seen.size <= borrow.CLIP_ASKS_MOST && asks.wanted.length <= borrow.CLIP_ASKS_MOST, `${asks.seen.size} remembered, ${asks.wanted.length} waiting`)
  askClip(asks, rig, ' '.repeat(2048) + 'bow')
  assert.ok(!asks.wanted.includes('bow'), 'an over-long name is not read')
  ok(`#1968 a rig remembers at most ${borrow.CLIP_ASKS_MOST} names, one for all the spellings of one`)
})

// #1968: the page's own lending, a frame at a time (characters.ts `stepBorrow` calls it).
check(() => {
  assert.equal(typeof borrow.stepLoans, 'function', 'the page\'s lending can be run without the page')
  learnEmotes(donors[0].clips)
  const slugs = donors.map((a) => a.name)
  const bare = raw.filter((a) => a.clipAliases.wave === undefined && !slugs.includes(a.name))
  const model = (asset, id = asset.name) => ({ id, asset, asks: clipAsks(), borrowFor: 0, borrowKeys: [], needsActions: false })
  /** A page with `have` loaded among the donors and two people to lend to. */
  const page = (have = slugs) => {
    const models = new Map(), loads = []
    for (const a of donors) if (have.includes(a.name)) models.set(a.name, model(a))
    const one = model(bare[0]), two = model(bare[1])
    models.set(one.id, one); models.set(two.id, two)
    const loading = new Set(), failed = new Set()
    const load = (slug) => { loads.push(slug); loading.add(slug); return new Promise(() => {}) }
    const step = (player = null) => borrow.stepLoans({ models, player, donorSlugs: slugs, loading, failed, load })
    return { models, one, two, step, loads, loading, failed }
  }
  const waves = (m) => m.asset.clipNameLookup.has('wave')
  { // The player's asking goes first, ahead of an earlier one and of the slots that may be wanted later.
    const { one, two, step } = page()
    askClip(one.asks, one.asset, 'wave'); askClip(two.asks, two.asset, 'wave')
    assert.equal(step(two.id), null)
    assert.ok(waves(two) && !waves(one), 'the player first')
    assert.equal(two.asset.clips.length, bare[1].clips.length + 1, 'one bake a frame')
    step(two.id)
    assert.ok(waves(one), 'then the next')
  }
  { // Someone removed while theirs is waiting takes it with them.
    const { models, one, two, step } = page()
    askClip(one.asks, one.asset, 'wave'); askClip(two.asks, two.asset, 'wave')
    models.delete(one.id)
    step()
    assert.ok(waves(two) && one.asset === bare[0], 'nothing is baked for someone who is gone')
  }
  { // The player's pack is slow: nobody else's clip is taken instead, and it is served when it comes.
    const { models, one, step, loads } = page(slugs.slice(1))
    for (let f = 0; f < 3; f++) { askClip(one.asks, one.asset, 'wave'); step(one.id) }
    assert.ok(loads.filter((s) => s === slugs[0]).length === 1, 'it is fetched once')
    assert.ok(!waves(one), 'no stand-in while it may still come')
    models.set(slugs[0], model(donors[0]))
    borrow.donorsChanged(models.values())
    for (let f = 0; f < 3; f++) { askClip(one.asks, one.asset, 'wave'); step(one.id) }
    assert.ok(one.asset.clips.some((c) => c.name === 'Wave (from player-one)'), 'asked again once it is here')
  }
  { // A second donor that comes late has what the first did not.
    const { models, one, step } = page(slugs.slice(0, 1))
    const name = 'texting while standing'
    askClip(one.asks, one.asset, name); step(one.id)
    assert.ok(!one.asset.clipNameLookup.has(name))
    models.set(slugs[1], model(donors[1]))
    borrow.donorsChanged(models.values())
    askClip(one.asks, one.asset, name); step(one.id)
    assert.ok(one.asset.clipNameLookup.has(name), 'found on the donor that came late')
  }
  { // The player's pack never comes: the others lend.
    const { one, step, failed } = page(slugs.slice(1))
    failed.add(slugs[0])
    askClip(one.asks, one.asset, 'wave'); step(one.id)
    assert.ok(waves(one), 'another donor\'s wave')
  }
  ok('#1968 the page lends the player\'s asking first, nothing to those gone, and again when a donor comes late')
  { // #2590: a slot nobody waits for is filled a slice a frame, and comes to the same clips; a clip asked for between two slices is not lost.
    const slices = (sliceMs, asked) => {
      const { models, one, loading, failed, load } = page(), clips = one.asset.clips.length
      let frames = 0, idle = 0
      while (idle < 3 && frames < 20_000) {
        const had = one.asset
        if (asked && frames === 5) askClip(one.asks, one.asset, 'wave')
        assert.equal(borrow.stepLoans({ models, player: one.id, donorSlugs: slugs, loading, failed, load, sliceMs }), null)
        assert.ok(one.asset.clips.length <= had.clips.length + 1, 'one clip a frame at the most')
        idle = one.asset === had && !one.loan && !one.borrowKeys.length ? idle + 1 : 0
        frames++
      }
      return { asset: one.asset, frames, clips }
    }
    const whole = slices(undefined), thin = slices(0), asked = slices(0, true)
    assert.ok(whole.asset.clips.length > whole.clips + 5 && thin.frames > whole.frames * 10, `${thin.asset.clips.length - thin.clips} clips in ${thin.frames} slices (whole: ${whole.frames} frames)`)
    assert.deepEqual(thin.asset.clipAliases, whole.asset.clipAliases)
    assert.deepEqual(thin.asset.clips.map((c) => [c.name, c.channels.length, c.channels[0].values.at(-1)]), whole.asset.clips.map((c) => [c.name, c.channels.length, c.channels[0].values.at(-1)]))
    assert.ok(asked.asset.clipNameLookup.has('wave'), 'the clip asked for between two slices is there')
    assert.deepEqual(Object.keys(asked.asset.clipAliases).sort(), Object.keys(whole.asset.clipAliases).sort(), 'and so are all the slots')
    ok(`#2590 ${whole.asset.clips.length - whole.clips} clips are lent in ${thin.frames} slices as they are whole`)
  }
})

if (failed.length) {
  console.log(`character-motion: ${failed.length} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`character-motion: ${passed} checks passed`)

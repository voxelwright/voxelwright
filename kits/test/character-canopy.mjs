// A parachute is hung over the character itself (#2405): opening one used to swap them for the voxel figure. Every shipped
// rig hangs by its own two hands from the ends of the lines, and what is drawn besides the body is the canopy alone.
// Node, no GPU.
//
//   node kits/test/character-canopy.mjs
import assert from 'node:assert/strict'
import { createAnimInstance, stepCharacterAnim } from '../characters/character-anim.ts'
import { borrowClips } from '../characters/character-borrow.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { drawCanopy, figure } from '../../engine/page/people.ts'
import { roster, donors } from './motion/cast.mjs'

const DT = 1 / 60, EACH = 24, anchor = [64, 0, 128]
/** Where a joint is drawn, in the world's cells. */
const joint = (inst, node) => {
  const m = inst.model, w = inst.worldMats, o = node * 16 + 12
  return [0, 1, 2].map((a) => anchor[a] + m[a] * w[o] + m[4 + a] * w[o + 1] + m[8 + a] * w[o + 2] + m[12 + a])
}
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

let worst = 0, leap = 0
for (const asset of roster.map((a) => borrowClips(a, donors))) {
  const inst = createAnimInstance(asset), rig = limbRigFor(asset), palm = asset.rightHandPalmOffset
  assert.ok(rig.armL && rig.armR, `${asset.name} has two arms`)
  let t = 10, y = 400, was = null
  const step = (person) => {
    t += DT
    const p = { seed: 7, own: true, yaw: 0.6 + Math.max(0, t - 12) * 0.8, walking: 0, running: 0, stride: 0, time: t, down: 0, ...person, at: [80, y, 140] }
    stepCharacterAnim(inst, p, anchor, t)
    return p
  }
  for (let i = 0; i < 40; i++) { y -= 1.5; step({ aloft: true }) }
  for (let i = 0; i < 240; i++) {
    y -= 40 * DT
    const p = step({ aloft: true, canopy: Math.min(1, i * DT / 0.5) })
    const hands = [rig.armL, rig.armR].map((arm) => joint(inst, arm[2])), rel = hands.flat().map((v, a) => v - p.at[a % 3])
    if (was) leap = Math.max(leap, ...rel.map((v, a) => Math.abs(v - was[a])))
    was = rel
    if (i < 32) continue
    for (const side of [-1, 1]) {
      const k = side < 0 ? 0 : 3, grip = [0, 1, 2].map((a) => p.at[a] + p.risers[k + a]), hand = hands[k / 3]
      const shoulder = joint(inst, (side < 0 ? rig.armL : rig.armR)[0])
      assert.ok(grip[1] - shoulder[1] > 0.8 * far(grip, shoulder), `${asset.name}: an arm is not up`)
      // The wrist is a palm's length from what the palm holds, whatever the clip and the turn.
      const off = Math.abs(far(hand, grip) - palm * Math.hypot(inst.model[0], inst.model[1], inst.model[2]))
      worst = Math.max(worst, off)
      assert.ok(off < 0.1, `${asset.name}: a hand is ${(off / 10).toFixed(2)} m off its riser`)
    }
  }
}
assert.ok(leap < 2.2, `a hand moves ${leap.toFixed(2)} cells in one frame`)
console.log(`  ok  ${roster.length} rigs hang by both hands, ${(worst * 10).toFixed(1)} cm off the risers at the most (fastest hand ${leap.toFixed(2)} cells a frame)`)

// The canopy alone: what the voxel figure has under one, less the figure itself and its harness of four.
{
  const out = new Float32Array(EACH * 400), p = { seed: 7, at: [80, 300, 140], yaw: 0.6, walking: 0, running: 0, stride: 0, time: 1 }
  const bare = figure(p, out, 0, anchor) / EACH, hung = figure({ ...p, canopy: 1 }, out, 0, anchor) / EACH, alone = drawCanopy({ ...p, canopy: 1 }, out, 0, anchor) / EACH
  assert.equal(alone, hung - bare - 4)
  // Nothing of it is on the body: only the lines come down to the hands.
  for (let b = 0; b < alone; b++) assert.ok(out[b * EACH + 1] + anchor[1] - p.at[1] > 24, `box ${b} hangs on the body`)
  assert.equal(drawCanopy(p, out, 0, anchor), 0, 'no canopy, nothing drawn')
  console.log(`  ok  ${alone} boxes of canopy and lines, none of a body`)
}

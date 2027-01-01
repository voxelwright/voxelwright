// The arm check against motion known to be good, a planted fault, and the pistol as the game carries it today (#2962).
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { wearMotion, type MotionAsset } from '../../characters/motion-match.ts'
import { sampleClipPose, type CharacterAnimInstance } from '../../characters/character-anim.ts'
import { forwardKinematics } from '../../characters/character-ik.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import type { Person } from '../../../engine/page/people.ts'
import { WEAPONS } from '../../combat/combat-tools.ts'
import { armShare, carryJoints, carryReadings, diagnoseCarry, LEAST_ARM, LEAST_WRIST, RUNS, wristShare, type CarrySample } from './carry.ts'
import { file, player } from './cast.mjs'
import { course } from './course.mjs'

const set = parseMotionSet(file('sf/characters/player.mot'))
const fitted: MotionAsset = wearMotion(player!, set, sampleClipPose)
const ran = (samples: readonly CarrySample[]) => carryReadings(samples).filter((r) => r.speed >= RUNS)

/** A take as it was fitted on the player, before the game does anything to it. */
function take(index: number): CarrySample[] {
  const t = set.takes[index], clip = fitted.clips[fitted.motion!.first + index], n = fitted.nodes.length
  const T = new Float32Array(n * 3), R = new Float32Array(n * 4), S = new Float32Array(n * 3), wm = new Float32Array(n * 16)
  const seconds = t.count / set.fps, out: CarrySample[] = []
  for (let i = 0; i / 60 < (t.loop ? 2 * seconds : seconds - 1 / 60); i++) {
    const at = (i / 60) % seconds, o = 3 * (t.first + Math.max(0, Math.min(t.count - 7, Math.floor(at * set.fps))))
    sampleClipPose(fitted, clip, at, T, R, S)
    forwardKinematics(fitted, T, R, S, wm)
    // (The root is in cells. Six frames of it, for a speed without the noise of one.)
    const speed = Math.hypot(set.root[o + 18] - set.root[o], set.root[o + 19] - set.root[o + 1]) / 10 * set.fps / 6
    out.push({ time: i / 60, speed, joints: carryJoints(fitted, wm) })
  }
  return out
}

type Keys = readonly (readonly [seconds: number, keys: readonly string[]])[]
const JOG: Keys = [[1, []], [3, ['KeyW']]], SPRINT: Keys = [[1, []], [3, ['KeyW', 'ShiftLeft']]], BEND: Keys = [[1.5, []], [1.25, ['KeyA']], [1.25, ['KeyW']]]
const REVERSAL: Keys = [[0.5, []], [1.5, ['KeyW', 'ShiftLeft']], [2, ['KeyS', 'ShiftLeft']]], TURN: Keys = [[0.5, []], [1.5, ['KeyW', 'ShiftLeft']], [1.5, ['KeyA', 'ShiftLeft']]]
type Course = { me: { weapon: unknown; weaponSpeed: number }; step(keys: readonly string[]): { inst: CharacterAnimInstance; p: Person } }
/** The player over a flat road by these keys, in the game's own pose code. */
function play(keys: Keys, carries: 'nothing' | 'pistol' | 'aimed pistol', fps = 60, tool: 'sixSeven' | 'deagle' = 'sixSeven'): CarrySample[] {
  const c = (course as unknown as (o: object) => Course)({ asset: fitted, fps }), aims = carries === 'aimed pistol', out: CarrySample[] = []
  if (carries !== 'nothing') {
    c.me.weapon = { model: WEAPON_MESHES[tool], anim: { tool, ads: aims, fireAge: Infinity } }
    c.me.weaponSpeed = WEAPONS[tool].maxMoveSpeed
  }
  for (const [seconds, held] of keys) for (let i = 0; i < Math.round(seconds * fps); i++) {
    const { inst, p } = c.step(held)
    out.push({ time: out.length / fps, speed: (p.footMotion?.measured ?? 0) / 10, heading: p.yaw, aims, joints: carryJoints(fitted, inst.worldMats) })
  }
  return out
}

test('every fitted recording swings its arms', () => {
  let running = 0
  for (const [i, { name }] of set.takes.entries()) {
    const samples = take(i)
    if (ran(samples).length) running++
    assert.deepEqual(diagnoseCarry(samples), [], name)
  }
  assert.equal(running, 126)
})

test('empty hands and a steady aim pass in the game', () => {
  for (const fps of [30, 60, 120]) for (const keys of [JOG, SPRINT, BEND]) for (const carries of ['nothing', 'aimed pistol'] as const) {
    const samples = play(keys, carries, fps)
    assert.ok(ran(samples).length > fps / 2, 'it ran')
    assert.deepEqual(diagnoseCarry(samples), [], `${carries} at ${fps} Hz`)
  }
})

/** A good run with its right arm put where `arm` says: the elbow and the wrist from the shoulder (cm), by frame. */
type Arm = (i: number, s: CarrySample) => readonly [elbow: readonly number[], wrist: readonly number[]]
const withArm = (good: readonly CarrySample[], arm: Arm) => good.map((s, i) => {
  const [e, w] = arm(i, s), at = (v: readonly number[]) => v.map((x, k) => x + s.joints.shoulders[1][k])
  return { ...s, joints: { ...s.joints, elbows: [s.joints.elbows[0], at(e)], wrists: [s.joints.wrists[0], at(w)] } }
})
const off = (a: readonly number[], b: readonly number[]) => a.map((v, k) => v - b[k])
const symptoms = (samples: readonly CarrySample[]) => diagnoseCarry(samples).map((f) => [f.symptom, f.joint])

test('an arm held still in a good run is found, and only that', () => {
  const good = play(SPRINT, 'nothing'), { elbows, wrists, shoulders } = good[120].joints, e = off(elbows[1], shoulders[1]), w = off(wrists[1], shoulders[1])
  // (Of an arm that hangs still, what is left is the turn of the shoulders, and that goes with its own leg.)
  const still = (samples: readonly CarrySample[]) => { const found = symptoms(samples); assert.deepEqual(found[0], ['still arm', 'rightArm']); assert.ok(found.every(([, joint]) => joint === 'rightArm')) }
  still(withArm(good, () => [e, w]))
  // One frame that jumps 25 cm, every 0.67 s, is no swing.
  still(withArm(good, (i) => [e, i % 40 ? w : [w[0], w[1] + 25, w[2]]]))
})

test('a hand held beside the hip of a moving elbow is found', () => {
  const good = play(SPRINT, 'nothing'), { wrists, shoulders } = good[120].joints, w = off(wrists[1], shoulders[1])
  assert.deepEqual(symptoms(withArm(good, (_, { joints: j }) => [off(j.elbows[1], j.shoulders[1]), w])), [['still hand', 'rightArm']])
})

test('an arm that swings the wrong way in a good run is found, and only that', () => {
  for (const keys of [JOG, SPRINT]) {
    const good = play(keys, 'nothing'), { elbows, wrists, shoulders } = good[120].joints, e = off(elbows[1], shoulders[1]), w = off(wrists[1], shoulders[1])
    // The left arm's swing, which goes with the right leg. (It runs along z: its mirror is over x.)
    const over = ([x, y, z]: readonly number[]) => [-x, y, z]
    assert.deepEqual(symptoms(withArm(good, (_, { joints: j }) => [over(off(j.elbows[0], j.shoulders[0])), over(off(j.wrists[0], j.shoulders[0]))])), [['arm with its own leg', 'rightArm']])
    // 15 cm out and in, and no way ahead. (Turned with the body, or the turn of the shoulders is a swing.)
    const flaps: Arm = (i, { joints: { hips: [hl, hr], shoulders: [sl, sr] } }) => {
      const turn = ([ax, , az]: readonly number[], [bx, , bz]: readonly number[]) => Math.atan2(bz - az, bx - ax), yaw = (turn(hl, hr) + turn(sl, sr)) / 2, x = 15 * Math.sin(i / 60 * 2 * Math.PI * 1.4)
      return [[(12 + x / 2) * Math.cos(yaw), -25, (12 + x / 2) * Math.sin(yaw)], [(20 + x) * Math.cos(yaw), -45, (20 + x) * Math.sin(yaw)]]
    }
    assert.deepEqual(symptoms(withArm(good, flaps)), [['sideways arm', 'rightArm']])
  }
})

// The fault the check was made for (#2962): the lowered pistol's wrist was pinned beside the hip, and the legs ran without it.
test('the arm with a lowered pistol swings on the run, less than the free one', () => {
  for (const keys of [JOG, SPRINT, BEND]) {
    const samples = play(keys, 'pistol'), least = (side: 0 | 1) => Math.min(...ran(samples).map((r) => armShare(r, side)))
    assert.deepEqual(diagnoseCarry(samples), [])
    assert.ok(least(1) > 1.5 * LEAST_ARM, `the gun arm has ${least(1).toFixed(3)} of the legs' path`)
    assert.ok(least(0) > least(1), 'the free arm swings further')
  }
  for (const tool of ['sixSeven', 'deagle'] as const) for (const fps of [30, 60, 120]) for (const keys of [REVERSAL, TURN]) {
    const samples = play(keys, 'pistol', fps, tool), hand = Math.min(...ran(samples).map((r) => wristShare(r, 1)))
    assert.deepEqual(diagnoseCarry(samples), [], `${tool} at ${fps} Hz`)
    assert.ok(hand > 1.5 * LEAST_WRIST, `the gun hand has ${hand.toFixed(3)} of the legs' path in a turn`)
  }
})

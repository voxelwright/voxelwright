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
import { armShare, carryJoints, carryReadings, diagnoseCarry, LEAST_ARM, RUNS, type CarrySample } from './carry.ts'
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
type Course = { me: { weapon: unknown; weaponSpeed: number }; step(keys: readonly string[]): { inst: CharacterAnimInstance; p: Person } }
/** The player over a flat road by these keys, in the game's own pose code. */
function play(keys: Keys, carries: 'nothing' | 'pistol' | 'aimed pistol', fps = 60): CarrySample[] {
  const c = (course as unknown as (o: object) => Course)({ asset: fitted, fps }), aims = carries === 'aimed pistol', out: CarrySample[] = []
  if (carries !== 'nothing') {
    c.me.weapon = { model: WEAPON_MESHES.sixSeven, anim: { tool: 'sixSeven', ads: aims, fireAge: Infinity } }
    c.me.weaponSpeed = WEAPONS.sixSeven.maxMoveSpeed
  }
  for (const [seconds, held] of keys) for (let i = 0; i < Math.round(seconds * fps); i++) {
    const { inst, p } = c.step(held)
    out.push({ time: out.length / fps, speed: p.footMotion!.measured / 10, aims, joints: carryJoints(fitted, inst.worldMats) })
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
  assert.ok(running > 40, `only ${running} takes run`)
})

test('empty hands and a steady aim pass in the game', () => {
  for (const fps of [30, 60, 120]) for (const keys of [JOG, SPRINT, BEND]) for (const carries of ['nothing', 'aimed pistol'] as const) {
    const samples = play(keys, carries, fps)
    assert.ok(ran(samples).length > fps / 2, 'it ran')
    assert.deepEqual(diagnoseCarry(samples), [], `${carries} at ${fps} Hz`)
  }
})

test('an arm held still in a good run is found, and only that', () => {
  const good = play(SPRINT, 'nothing'), held = good[120].joints
  // The right arm as it was at one moment, hung from the shoulder it has now.
  const from = (p: readonly number[], o: readonly number[], to: readonly number[]) => p.map((v, k) => v - o[k] + to[k])
  const arm = good.map((s) => ({ ...s, joints: { ...s.joints,
    elbows: [s.joints.elbows[0], from(held.elbows[1], held.shoulders[1], s.joints.shoulders[1])],
    wrists: [s.joints.wrists[0], from(held.wrists[1], held.shoulders[1], s.joints.shoulders[1])] } }))
  assert.deepEqual(diagnoseCarry(arm).map((f) => [f.symptom, f.joint]), [['still arm', 'rightArm']])
})

// The fault the check was made for (#2962): the lowered pistol's wrist was pinned beside the hip, and the legs ran without it.
test('the arm with a lowered pistol swings on the run, less than the free one', () => {
  for (const keys of [JOG, SPRINT, BEND]) {
    const samples = play(keys, 'pistol'), least = (side: 0 | 1) => Math.min(...ran(samples).map((r) => armShare(r, side)))
    assert.deepEqual(diagnoseCarry(samples), [])
    assert.ok(least(1) > 1.5 * LEAST_ARM, `the gun arm has ${least(1).toFixed(3)} of the legs' path`)
    assert.ok(least(0) > least(1), 'the free arm swings further')
  }
})

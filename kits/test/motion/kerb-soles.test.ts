// A planted shoe stays on the ground it stands on where a sprint turns across a kerb on a street that runs downhill (#3185).
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { wearMotion, type MotionAsset } from '../../characters/motion-match.ts'
import { sampleClipPose, type CharacterAnimInstance } from '../../characters/character-anim.ts'
import { limbRigFor } from '../../characters/character-ik.ts'
import type { Person } from '../../../engine/page/people.ts'
import { file, player } from './cast.mjs'
import { course, FLOOR, START } from './course.mjs'
import { lowest, shoeVertices } from './skin.mjs'

const fitted: MotionAsset = wearMotion(player!, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
const rig = limbRigFor(fitted), shoes = shoeVertices(fitted, rig) as number[][], ankles = [rig.legL![2], rig.legR![2]], balls = [rig.toeL, rig.toeR]

/** How far the street falls for each cell down it, and how far to the left of the runner its kerb of one cell (10 cm) is. */
const FALLS = 0.15, KERB = 8
/** The deepest a planted shoe may go into the ground, cm. */
const MOST = 2
const CONTACTS = [3, 12] as const

type Frame = { inst: CharacterAnimInstance; p: Person; anchor: readonly number[] }
type Course = { step(keys: readonly string[]): Frame }
type Turn = { deepest: number; where: string; planted: number; missed: number; sunk: number }

/** A sprint down the street for `sprint` seconds, 0.2 s with no key, then left across the kerb: how deep the planted soles go from the brake on.
 * `missed`: frames over `MOST` only because of a step that is under neither the ankle, the midfoot nor the ball. `sunk`: those that are as deep in the ground under these. */
function turn(fps: number, sprint: number, kerb = true): Turn {
  const ground = (x: number, z: number) => FLOOR - FALLS * (START[1] - z) + (kerb && x < START[0] - KERB ? 1 : 0)
  const c = (course as unknown as (o: object) => Course)({
    asset: fitted, fps, slope: -FALLS,
    blocks: kerb ? [[-120, 0, -100, -KERB, 1, 700]] : [],
    beforePose(p: Person | null) { if (p) p.footGround = ground },
  })
  const brake = Math.round(sprint * fps), side = brake + Math.round(0.2 * fps), end = side + Math.round(1.5 * fps)
  const out: Turn = { deepest: 0, where: '', planted: 0, missed: 0, sunk: 0 }
  for (let i = 0; i < end; i++) {
    const { inst, p, anchor } = c.step(i < brake ? ['KeyW', 'ShiftLeft'] : i < side ? [] : ['KeyA'])
    if (i < brake || !inst.matched || p.aloft) continue
    const m = inst.model, wm = inst.worldMats
    const under = (x: number, z: number) => ground(anchor[0] + m[12] + m[0] * x + m[8] * z, anchor[2] + m[14] + m[2] * x + m[10] * z)
    const into = (k: number, floor: (x: number, z: number) => number) =>
      -10 * m[5] * lowest(fitted, inst.currJoints, shoes[k], (x: number, z: number) => (floor(x, z) - anchor[1] - m[13]) / m[5]).y
    for (const k of [0, 1] as const) {
      if (!(inst.matcher!.now.contacts & CONTACTS[k]) || inst.shoes[k].step) continue
      out.planted++
      const cm = into(k, under)
      if (cm > out.deepest) {
        out.deepest = cm
        out.where = `${k ? 'right' : 'left'} shoe, ${((i - side) / fps).toFixed(2)} s after the side key, sprint of ${sprint.toFixed(2)} s, ${fitted.clips[inst.activeClip].name}`
      }
      if (cm <= MOST) continue
      const a = ankles[k] * 16, t = balls[k] * 16
      const known = Math.max(...[0, 0.5, 1].map((f) => under(wm[a + 12] + f * (wm[t + 12] - wm[a + 12]), wm[a + 14] + f * (wm[t + 14] - wm[a + 14]))))
      if (into(k, (x, z) => { const y = under(x, z); return y > known + 0.5 ? known : y }) > MOST) out.sunk++
      else out.missed++
    }
  }
  return out
}

/** The same turn begun at twelve moments of one stride. */
function turns(fps: number, kerb = true): Turn {
  const all = Array.from({ length: 12 }, (_, n) => turn(fps, 1 + n * 0.4 / 12, kerb)), worst = all.reduce((a, b) => b.deepest > a.deepest ? b : a)
  const sum = (of: 'planted' | 'missed' | 'sunk') => all.reduce((n, t) => n + t[of], 0)
  return { deepest: worst.deepest, where: worst.where, planted: sum('planted'), missed: sum('missed'), sunk: sum('sunk') }
}

test('the street itself: without its kerb every planted sole is on it', () => {
  const { deepest, where, planted } = turns(60, false)
  assert.ok(planted > 500, `${planted} planted shoes`)
  assert.ok(deepest <= MOST, `${deepest.toFixed(1)} cm: ${where}`)
})

for (const fps of [30, 60, 120]) test(`a planted shoe stays within ${MOST} cm of a kerb on a falling street, ${fps} Hz`, (t) => {
  const { deepest, where, planted, missed, sunk } = turns(fps)
  const said = `${deepest.toFixed(1)} cm into the ground (${where}). Of ${planted} planted shoes ${missed + sunk} are over ${MOST} cm: ${missed} over a step under the toe tip or edge only, ${sunk} in the ground under the ankle and ball`
  t.diagnostic(said)
  assert.ok(planted > 8 * fps, `${planted} planted shoes`)
  assert.ok(deepest <= MOST, said)
})

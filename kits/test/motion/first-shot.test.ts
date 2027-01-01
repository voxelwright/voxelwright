// The first shot from a lowered gun (#2962): the body comes round to the aim over a few pictures, as it does when told to aim. The page's own
// mover runs before the weapon is posed (frame-loop.ts, `syncWeapon`), so the way it faces follows the shot by one frame.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createWeaponAnimTracker } from '../../../engine/page/people.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import { weaponPose } from '../../../engine/page/weapon-pose.ts'
import { createAnimInstance, crowdVariety, stepCharacterAnim } from '../../characters/character-anim.ts'
import type { Person } from '../../../engine/page/people.ts'
import { drawnHand, fitted, type Step } from './armed.ts'
import { player } from './cast.mjs'
import { course } from './course.mjs'

type V3 = [number, number, number]
type Gun = 'sixSeven' | 'ak47'
type Frame = { facing: number; body: number; gun: number; yaw: number; at: V3 }
type Course = { me: { weapon: unknown; frame(dt: number): unknown; feet: { at: V3; yaw: number } | null }; pose: { yaw: number; pitch: number }; step(keys: readonly string[]): Step }
const GUNS = ['sixSeven', 'ak47'] as const, RATES = [30, 60, 120] as const, RAISED = 0.45
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const deg = (a: number) => a * 180 / Math.PI

/** The player with a gun as the page has them: the mover first, then the weapon, then the picture. `early`: the weapon before the mover. */
function play(tool: Gun, fps: number, early = false) {
  const c = (course as unknown as (o: object) => Course)({ asset: fitted, fps }), tracker = createWeaponAnimTracker(), dt = 1 / fps
  let now = 0, shotAt = -Infinity, ads = false
  const sync = () => {
    const from = (c.me.feet?.at ?? [0, 0, 0]) as V3, age = now - shotAt, raised = ads || age < RAISED, fireAge = Number.isFinite(age) ? age : Infinity
    const way: V3 = [Math.sin(c.pose.yaw) * Math.cos(c.pose.pitch), Math.sin(c.pose.pitch), -Math.cos(c.pose.yaw) * Math.cos(c.pose.pitch)]
    const { anim } = tracker.step({ tool, fireAge, ads: raised, dt, hasSkinnedPlayer: true })
    const target = from.map((v, k) => v + (k === 1 ? 15 : 0) + way[k] * 240) as V3
    const action = { tool, now, lastFireTool: tool, lastFireAge: fireAge }
    c.me.weapon = { ...weaponPose(action as never, from, c.me.feet?.yaw ?? 0, way, target, now, raised), model: WEAPON_MESHES[tool], shoulder: raised, ads, anim: anim ?? undefined }
    now += dt
  }
  const frame = c.me.frame.bind(c.me)
  c.me.frame = (by) => { if (early) sync(); const took = frame(by); if (!early) sync(); return took }
  const step = (keys: readonly string[]): Frame => {
    const { inst, p } = c.step(keys), h = drawnHand(p), b = p.chest!, aim = c.pose.yaw
    // (The barrel goes down along the hand, its own -y; the chest looks the way opposite to its back.)
    const gun = Math.acos(Math.max(-1, Math.min(1, (h[5] * Math.cos(aim) - h[3] * Math.sin(aim)) / Math.hypot(h[3], h[4], h[5]))))
    return { facing: inst.facing, body: Math.atan2(-b[6], b[8]), gun, yaw: p.yaw, at: [...p.at] as V3 }
  }
  const run = (seconds: number, keys: readonly string[]) => { let f!: Frame; for (let i = 0; i < Math.round(seconds * fps); i++) f = step(keys); return f }
  return { pose: c.pose, step, run, fire: () => { shotAt = now }, aim: (on: boolean) => { ads = on } }
}
type Play = ReturnType<typeof play>
/** They have run at us and stand, or jog across the picture: the keys they then hold. */
const WAYS = {
  'standing, facing us': (a: Play) => { a.run(1.3, ['KeyS', 'ShiftLeft']); a.run(1.2, []); return [] as string[] },
  'jogging sideways': (a: Play) => { a.run(1.6, ['KeyD']); return ['KeyD'] },
} as const

/** What `seconds` after the shot look like: the most the body turns from one picture to the next, and the first frame in which it turns, faces the aim and has the gun on it. */
function watch(a: Play, keys: readonly string[], fps: number, before: Frame, seconds = 0.4) {
  let was = before, most = 0, chest = 0, starts = -1, faces = -1, points = -1
  const frames: Frame[] = []
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    const f = a.step(keys), by = Math.abs(wrap(f.facing - was.facing))
    frames.push(f)
    most = Math.max(most, by); chest = Math.max(chest, Math.abs(wrap(f.body - was.body)))
    if (starts < 0 && by > 0.1) starts = i
    const off = Math.abs(wrap(f.facing - a.pose.yaw))
    if (off > 0.15) faces = -1; else if (faces < 0) faces = i
    if (f.gun > 0.15) points = -1; else if (points < 0) points = i
    was = f
  }
  return { most, chest, starts, faces, points, frames }
}
/** The most of `turn` an eased turn to an aim does in one frame: 24 a second (`TURN_RATE_AIM`), and a little for the body's own. */
const share = (turn: number, fps: number) => turn * (1 - Math.exp(-24 / fps)) + 0.06

for (const [way, go] of Object.entries(WAYS)) for (const tool of GUNS) for (const fps of RATES) test(`${way}, ${tool}, ${fps} Hz: the first shot turns the body round, not in one picture`, (t) => {
  const a = play(tool, fps), keys = go(a), before = a.step(keys), turn = Math.abs(wrap(before.facing - a.pose.yaw))
  assert.ok(turn > 1.3, `they begin turned from the aim (${deg(turn).toFixed(0)} degrees)`)
  a.fire()
  const r = watch(a, keys, fps, before)
  t.diagnostic(`turned ${deg(turn).toFixed(0)}; most in one frame ${deg(r.most).toFixed(0)} (chest ${deg(r.chest).toFixed(0)}); starts in frame ${r.starts}, faces the aim in ${r.faces}, gun on it in ${r.points}`)
  assert.ok(r.most <= share(turn, fps), `${deg(r.most).toFixed(0)} degrees from one picture to the next`)
  assert.ok(r.starts >= 0 && r.starts <= 1, `it starts to turn in the frame after the shot (${r.starts})`)
  assert.ok(r.faces >= 0 && r.faces / fps <= 0.17, `and faces the aim within a sixth of a second (${r.faces})`)
})

test('the shot and the way it faces in one frame: the turn is eased, as it was', () => {
  for (const tool of GUNS) for (const fps of RATES) {
    const a = play(tool, fps, true), keys = WAYS['standing, facing us'](a), before = a.step(keys)
    a.fire()
    const r = watch(a, keys, fps, before)
    assert.ok(r.most > 0.5 && r.most <= share(Math.PI, fps) && r.starts === 0 && r.faces / fps <= 0.17, `${tool} ${fps} Hz: ${deg(r.most).toFixed(0)} degrees in one frame, from frame ${r.starts}, there in ${r.faces}`)
  }
})

test('a second shot while it still turns neither starts the turn again nor snaps it', () => {
  for (const tool of GUNS) for (const fps of RATES) for (const after of [0.034, 0.07]) {
    const [one, two] = [play(tool, fps), play(tool, fps)].map((a, twice) => {
      const keys = WAYS['standing, facing us'](a)
      a.step(keys); a.fire()
      return Array.from({ length: Math.round(0.4 * fps) }, (_, i) => { if (twice && i === Math.round(after * fps)) a.fire(); return a.step(keys).facing })
    })
    one.forEach((f, i) => assert.ok(Math.abs(wrap(f - two[i])) < 1e-6, `${tool} ${fps} Hz, again after ${after} s: frame ${i} is ${deg(wrap(f - two[i])).toFixed(1)} degrees off`))
  }
})

test('a shot again just as the gun comes down from the last is eased too', () => {
  for (const tool of GUNS) for (const fps of RATES) {
    const a = play(tool, fps), keys = WAYS['jogging sideways'](a)
    a.step(keys); a.fire()
    const before = a.run(0.6, keys)
    assert.ok(Math.abs(wrap(before.facing)) > 1.3, 'they have turned to where they go again')
    a.fire()
    const r = watch(a, keys, fps, before)
    assert.ok(r.most <= share(Math.PI / 2, fps), `${tool} ${fps} Hz: ${deg(r.most).toFixed(0)} degrees in one frame`)
  }
})

test('what the mouse does while it turns is on the body in the same frame', () => {
  for (const tool of GUNS) for (const fps of RATES) {
    const [still, moved] = [0, 3 / fps].map((rate) => {
      const a = play(tool, fps), keys = WAYS['standing, facing us'](a)
      a.step(keys); a.fire(); a.step(keys); a.step(keys)
      return Array.from({ length: Math.round(0.2 * fps) }, () => { a.pose.yaw += rate; return a.step(keys).facing })
    })
    still.forEach((f, i) => assert.ok(Math.abs(wrap(moved[i] - f - (i + 1) * 3 / fps)) < 1e-6, `${tool} ${fps} Hz: frame ${i} is ${deg(wrap(moved[i] - f - (i + 1) * 3 / fps)).toFixed(1)} degrees behind the mouse`))
  }
})

test('already aiming, a shot and the widest flick are followed to the frame', () => {
  for (const tool of GUNS) for (const fps of RATES) {
    const a = play(tool, fps)
    a.run(0.5, []); a.aim(true); a.run(0.5, []); a.fire()
    for (const by of [0, 0.02, 0.6, -1.5, 3, 0, 0.1]) {
      a.pose.yaw += by
      const f = a.step([])
      assert.ok(Math.abs(wrap(f.facing - a.pose.yaw)) < 1e-6, `${tool} ${fps} Hz: ${deg(wrap(f.facing - a.pose.yaw)).toFixed(1)} degrees off after ${by}`)
    }
  }
})

test('facing the aim already, the mouse right after the first shot is on the body in the same frame', () => {
  for (const tool of GUNS) for (const fps of RATES) {
    // (More than a whole turn of the eye a second: as fast as a hand goes.)
    const by = 8 / fps
    const [still, moved] = [0, by].map((rate) => {
      const a = play(tool, fps)
      a.run(1, ['KeyW']); a.fire(); a.step(['KeyW'])
      return Array.from({ length: 6 }, () => { a.pose.yaw += rate; return a.step(['KeyW']).facing })
    })
    still.forEach((f, i) => assert.ok(Math.abs(wrap(moved[i] - f - (i + 1) * by)) < 1e-6, `${tool} ${fps} Hz: frame ${i} is ${deg(wrap(moved[i] - f - (i + 1) * by)).toFixed(1)} degrees behind the mouse`))
  }
})

test('a frame drawn again between the shot and the turn changes nothing', () => {
  const inst = createAnimInstance(player!, crowdVariety(42, player!.name)), handR = new Float64Array(12)
  const p = (yaw: number, fireAge: number) => ({ at: [0, 0, 0], yaw, seed: 42, own: true, handR, weaponAnim: { tool: 'sixSeven', ads: fireAge < RAISED, fireAge } }) as unknown as Person
  const at = (q: Person, t: number) => { stepCharacterAnim(inst, q, [0, 0, 0], t); return inst.facing }
  for (let i = 0; i < 4; i++) at(p(0, Infinity), i / 60)
  at(p(0, 0), 4 / 60); at(p(0, 0), 4 / 60)
  const shot = at(p(0, 0), 4 / 60)
  assert.equal(at(p(3, 0), 4 / 60), shot, 'no time has gone by')
  assert.ok(Math.abs(wrap(at(p(3, 1 / 60), 5 / 60) - shot)) < share(3, 60), 'and then it is eased')
})

test('without a shot a jog is turned as the mover turns it', () => {
  for (const tool of GUNS) for (const fps of RATES) {
    const a = play(tool, fps)
    let was = a.run(1, ['KeyW']), most = 0
    for (const keys of [['KeyD'], ['KeyW'], ['KeyA'], ['KeyS']]) for (let i = 0; i < 0.8 * fps; i++) { const f = a.step(keys); most = Math.max(most, Math.abs(wrap(f.facing - was.facing))); was = f }
    assert.ok(most * fps < 20, `${tool} ${fps} Hz: ${deg(most).toFixed(0)} degrees in one frame`)
  }
})

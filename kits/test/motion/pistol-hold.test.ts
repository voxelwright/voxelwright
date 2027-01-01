// What a pistol that swings on the run keeps from frame to frame (#2962), and where it points in the frame of a shot.
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { wearMotion } from '../../characters/motion-match.ts'
import { sampleClipPose, type CharacterAnimInstance } from '../../characters/character-anim.ts'
import { dropHold, holdWeapon, type WeaponHold } from '../../characters/weapon-hold.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import type { Person } from '../../../engine/page/people.ts'
import { WEAPONS } from '../../combat/combat-tools.ts'
import { file, player } from './cast.mjs'
import { course } from './course.mjs'

const fitted = wearMotion(player!, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
const SPRINT = ['KeyW', 'ShiftLeft'], JOG = ['KeyW'], PISTOLS = ['sixSeven', 'deagle'] as const
type Step = { inst: CharacterAnimInstance; p: Person; anchor: [number, number, number] }
type Course = { me: { weapon: unknown; weaponSpeed: number }; step(keys: readonly string[]): Step }
/** The player over a flat road with a pistol; `fires` shoots `age` seconds ago. */
function armed(tool: (typeof PISTOLS)[number], fps = 60) {
  const c = (course as unknown as (o: object) => Course)({ asset: fitted, fps })
  const fires = (age: number) => { c.me.weapon = { model: WEAPON_MESHES[tool], anim: { tool, ads: false, fireAge: age } } }
  fires(Infinity)
  c.me.weaponSpeed = WEAPONS[tool].maxMoveSpeed
  const run = (seconds: number, keys: readonly string[]) => { let s!: Step; for (let i = 0; i < Math.round(seconds * fps); i++) s = c.step(keys); return s }
  return { run, fires, step: (keys: readonly string[]) => c.step(keys) }
}
const kept = (h: WeaponHold) => [h.taken, h.raised, h.runs, ...h.swung, ...h.crook, ...h.clears, h.elbows[1]]
const sound = (s: Step, what: string) => assert.ok([...kept(s.inst.hold), ...s.p.handR!, ...s.inst.worldMats].every(Number.isFinite), what)

test('a clock that is not a number or goes back moves nothing', () => {
  for (const dt of [NaN, -0.1, -Infinity, Infinity]) {
    const a = armed('sixSeven'), s = a.run(1.5, SPRINT), before = kept(s.inst.hold)
    assert.equal(s.inst.hold.runs, 1, 'it runs')
    holdWeapon(s.inst, s.p, s.anchor, dt, false)
    sound(s, `dt ${dt}`)
    assert.deepEqual(kept(s.inst.hold).slice(0, 9), before.slice(0, 9), `dt ${dt}`)
    sound(a.step(SPRINT), `the frame after dt ${dt}`)
  }
})

test('a number that is none does not stay', () => {
  for (const key of ['swung', 'crook', 'clears', 'elbows'] as const) for (const bad of [NaN, Infinity]) {
    const a = armed('sixSeven'), { inst } = a.run(1.5, SPRINT)
    inst.hold[key].fill(bad)
    a.step(SPRINT)
    sound(a.step(SPRINT), `${key} was ${bad}`)
  }
})

test('a dropped hold keeps nothing of the run', () => {
  const a = armed('sixSeven'), { inst } = a.run(1.5, SPRINT), { hold } = inst
  assert.ok(hold.runs === 1 && hold.swung.some(Boolean) && hold.crook.some(Boolean), 'it swung')
  hold.clears.fill(1)
  dropHold(hold)
  assert.deepEqual([hold.runs, ...hold.swung, ...hold.crook, ...hold.clears], Array(10).fill(0))
  // Got out of a car standing still: no running carry.
  a.run(1, [])
  hold.runs = 1
  dropHold(hold)
  for (let i = 0; i < 20; i++) assert.equal(a.step([]).inst.hold.runs, 0)
})

test('a shot on the run leaves a pistol that is up', () => {
  for (const tool of PISTOLS) for (const fps of [30, 60, 120]) for (const keys of [JOG, SPRINT]) for (let phase = 0; phase < 8; phase++) {
    const a = armed(tool, fps)
    a.run(1.5 + phase * 0.09, keys)
    // (The trigger is pulled between two frames: the first that is drawn is one old.)
    a.fires(1 / fps)
    const { p } = a.step(keys), h = p.handR!, off = Math.acos(Math.min(1, -h[3] * Math.sin(p.yaw) + h[5] * Math.cos(p.yaw))) * 180 / Math.PI
    assert.ok(off < 5, `${tool} at ${fps} Hz, ${keys.join('+')}, phase ${phase}: ${off.toFixed(1)} degrees off the aim`)
  }
})

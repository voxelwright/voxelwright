// What a pistol that swings on the run keeps from frame to frame (#2962), how it comes up for a shot, and where that starts.
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { wearMotion } from '../../characters/motion-match.ts'
import { sampleClipPose, stepCharacterAnim, type CharacterAnimInstance } from '../../characters/character-anim.ts'
import { dropHold, holdWeapon, SWINGS_ON, type WeaponHold } from '../../characters/weapon-hold.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import type { Person } from '../../../engine/page/people.ts'
import { FACES } from '../../../engine/page/driver.ts'
import { createCombatTools, WEAPONS } from '../../combat/combat-tools.ts'
import { file, player, roster } from './cast.mjs'
import { course } from './course.mjs'

const fitted = wearMotion(player!, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
const SPRINT = ['KeyW', 'ShiftLeft'], JOG = ['KeyW'], PISTOLS = ['sixSeven', 'deagle'] as const
type Step = { inst: CharacterAnimInstance; p: Person; anchor: [number, number, number]; t: number }
type Course = { me: { weapon: unknown; weaponSpeed: number; packed?: boolean }; step(keys: readonly string[]): Step }
/** The player over a flat road with a pistol; `fires` shoots `age` seconds ago. */
function armed(tool: (typeof PISTOLS)[number] | 'mac10', fps = 60, asset = fitted) {
  const c = (course as unknown as (o: object) => Course)({ asset, fps })
  const fires = (age: number) => { c.me.weapon = { model: WEAPON_MESHES[tool], anim: { tool, ads: false, fireAge: age } } }
  fires(Infinity)
  c.me.weaponSpeed = WEAPONS[tool].maxMoveSpeed
  const run = (seconds: number, keys: readonly string[]) => { let s!: Step; for (let i = 0; i < Math.round(seconds * fps); i++) s = c.step(keys); return s }
  return { me: c.me, run, fires, step: (keys: readonly string[]) => c.step(keys) }
}
const kept = (h: WeaponHold) => [h.taken, h.raised, h.runs, h.swings, ...h.barrel, ...h.swung, ...h.crook, ...h.clears, h.elbows[1]]
const sound = (s: Step, what: string) => assert.ok([...kept(s.inst.hold), ...s.p.handR!, ...s.inst.worldMats].every(Number.isFinite), what)

test('a clock that is not a number or goes back moves nothing', () => {
  for (const dt of [NaN, -0.1, -Infinity, Infinity]) {
    const a = armed('sixSeven'), s = a.run(1.5, SPRINT), before = kept(s.inst.hold)
    assert.equal(s.inst.hold.swings, 1, 'it swings')
    holdWeapon(s.inst, s.p, s.anchor, dt, false)
    sound(s, `dt ${dt}`)
    assert.deepEqual(kept(s.inst.hold), before, `dt ${dt}`)
    sound(a.step(SPRINT), `the frame after dt ${dt}`)
  }
})

test('a number that is none is gone in the next frame', () => {
  for (const key of ['swung', 'crook', 'clears', 'elbows'] as const) for (const bad of [NaN, Infinity]) {
    const a = armed('sixSeven'), { inst } = a.run(1.5, SPRINT)
    inst.hold[key].fill(bad)
    sound(a.step(SPRINT), `${key} was ${bad}`)
  }
})

test('a dropped hold keeps nothing of the run', () => {
  const a = armed('sixSeven'), { inst } = a.run(1.5, SPRINT), { hold } = inst
  assert.ok(hold.swings === 1 && hold.swung.some(Boolean) && hold.crook.some(Boolean), 'it swung')
  hold.clears.fill(1)
  dropHold(hold)
  assert.deepEqual([hold.swings, ...hold.swung, ...hold.crook, ...hold.clears], Array(10).fill(0))
  // Got out of a car standing still: no running carry.
  a.run(1, [])
  hold.swings = 1
  dropHold(hold)
  for (let i = 0; i < 20; i++) assert.equal(a.step([]).inst.hold.swings, 0)
})

/** Where the barrel points, from straight ahead of the body (degrees), and its turn since (`way`). */
const drawnHand = (p: Person) => p.handDrawn ?? p.handR!
const between = (a: readonly number[], b: readonly number[]) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180 / Math.PI
const way = (h: Float64Array) => [-h[3], -h[4], -h[5]], ahead = (p: Person) => [Math.sin(p.yaw), 0, -Math.cos(p.yaw)]

test('a shot on the run brings a pistol up in a twentieth of a second, and not in one frame', () => {
  for (const tool of PISTOLS) for (const fps of [30, 60, 120]) for (const keys of [JOG, SPRINT]) for (let phase = 0; phase < 8; phase++) {
    const a = armed(tool, fps), what = `${tool} at ${fps} Hz, ${keys.join('+')}, phase ${phase}`
    let was = way(drawnHand(a.run(1.5 + phase * 0.09, keys).p)), off = 180
    // (The trigger is pulled between two frames: the first that is drawn is one old.)
    for (let i = 1; i <= Math.ceil(0.05 * fps); i++) {
      a.fires(i / fps)
      const { p } = a.step(keys), now = way(drawnHand(p)), turn = between(was, now)
      assert.ok(turn < (fps === 30 ? 60 : 30), `${what}, frame ${i}: it turns by ${turn.toFixed(1)} degrees`)
      was = now; off = between(now, ahead(p))
    }
    assert.ok(off < 1, `${what}: ${off.toFixed(1)} degrees off the aim`)
  }
})

// A hand at the thigh is lower than the cover in front of it: what is fired starts where a gun held still is.
test('a level shot from a sprint clears a wall 80 cm high', async () => {
  let fired = 0, hit = 0
  for (const tool of PISTOLS) for (let phase = 0; phase < 42; phase++) {
    const a = armed(tool), { p } = a.run(1.5 + phase / 60, SPRINT), h = p.handR!, [x, y, z] = p.at, eye = [x, y + 18.5, z + 46]
    assert.ok(p.handDrawn, 'it swings')
    const wall = (o: readonly number[], d: readonly number[], most: number) => {
      const t = (z - 20 - o[2]) / d[2], at = o[1] + d[1] * t
      return t > 0 && t <= most && at < y + 8 ? { pos: [o[0] + d[0] * t, at, z - 20], normal: [0, 0, 1], dist: t, hard: true } : null
    }
    const options = {
      holder: () => ({ feet: p.at, handPos: [h[9], h[10], h[11]], handRight: [h[0], h[1], h[2]], handUp: [h[3], h[4], h[5]], handBack: [h[6], h[7], h[8]], yaw: p.yaw }),
      raycast: wall, groundAt: () => y, ballisticsFire: (_: unknown, __: unknown, ___: unknown, met: unknown) => { fired++; if (met) hit++; return 1 },
    }
    const tools = await createCombatTools(null as never, 'rgba16float', options as never)
    tools.select(tool)
    tools.primary(eye as never, [0, 0, -1], true)
  }
  assert.deepEqual([fired, hit], [84, 0])
})

test('a frame drawn again at the same time moves nothing', () => {
  for (const tool of PISTOLS) for (const jumps of [false, true]) for (const shot of [false, true]) {
    const a = armed(tool)
    a.me.packed = true
    for (let i = 0; i < 125; i++) {
      if (shot && i > 110) a.fires((i - 110) / 60)
      const s = a.step(jumps && i >= 90 && i < 98 ? [...SPRINT, 'Space'] : SPRINT)
      if (i < 88) continue
      const all = () => [...kept(s.inst.hold), ...drawnHand(s.p), ...s.p.handR!], first = all()
      let most = 0
      for (let k = 0; k < 3; k++) { stepCharacterAnim(s.inst, s.p, s.anchor, s.t); most = Math.max(most, ...all().map((v, j) => Math.abs(v - first[j]))) }
      assert.ok(most < 1e-3, `${tool}, frame ${i}${jumps ? ', a jump' : ''}${shot ? ', a shot' : ''}: ${most}`)
    }
  }
})

test('nothing swings in the air, with a stock or on a body it was not measured on', () => {
  const air = armed('sixSeven')
  let aloft = 0
  for (let i = 0; i < 150; i++) { const s = air.step(i >= 90 && i < 98 ? [...SPRINT, 'Space'] : SPRINT); aloft = s.p.aloft ? aloft + 1 : 0; if (aloft > 10) assert.equal(s.inst.hold.swings, 0) }
  const stocked = armed('mac10').run(1.5, SPRINT)
  assert.ok(stocked.inst.hold.swings === 0 && !stocked.p.handDrawn)
  for (const name of FACES) {
    const s = armed('sixSeven', 30, roster.find((b) => b.name === name)).run(1, SPRINT)
    assert.equal(s.inst.hold.swings > 0, SWINGS_ON.has(name), name)
  }
})

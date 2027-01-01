// What a pistol that swings on the run keeps from frame to frame (#2962), how it comes up for a shot, and where that starts.
import assert from 'node:assert/strict'
import test from 'node:test'
import { stepCharacterAnim } from '../../characters/character-anim.ts'
import { limbRigFor } from '../../characters/character-ik.ts'
import { dropHold, holdWeapon, SWINGS_ON, type WeaponHold } from '../../characters/weapon-hold.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import type { Person } from '../../../engine/page/people.ts'
import { FACES } from '../../../engine/page/driver.ts'
import { createCombatTools } from '../../combat/combat-tools.ts'
import { roster } from './cast.mjs'
import { armed, drawnHand, fitted, JOG, PISTOLS, SPRINT, worn, type Step } from './armed.ts'


const kept = (h: WeaponHold) => [h.taken, h.raised, h.runs, h.swings, h.left, h.swungFit.tip, ...h.barrel, ...h.swung, ...h.crook, ...h.clears, h.elbows[1], ...h.swungFit.elbows]
const sound = (s: Step, what: string) => assert.ok([...kept(s.inst.hold), ...s.p.handR!, ...drawnHand(s.p), ...s.inst.worldMats].every(Number.isFinite), what)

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
  for (const key of ['swung', 'crook', 'clears', 'elbows', 'drawnAt', 'drawnArms', 'beside', 'apart', 'out', 'clips', 'swings', 'left', 'settles', 'swungFit', 'stillFit'] as const) for (const bad of [NaN, Infinity]) for (const hit of [false, true]) {
    const a = armed('sixSeven'), { inst } = a.run(1.5, SPRINT), { hold } = inst
    if (typeof hold[key] === 'number') (hold as unknown as Record<string, number>)[key] = bad
    else if (key === 'swungFit' || key === 'stillFit') { hold[key].tip = bad; hold[key].elbows.fill(bad); hold[key].hung.fill(bad); hold[key].hungWay.fill(bad) }
    else (hold[key] as Float64Array).fill(bad)
    // (Cut short in that frame, what is left of the swing is all that is drawn of it.)
    if (hit) a.me.flinch([0, 0, 1])
    const s = a.step(SPRINT), what = `${key} was ${bad}${hit ? ', and struck' : ''}`
    if (hit) assert.ok([...s.p.handR!, ...drawnHand(s.p), ...s.inst.worldMats].every(Number.isFinite), what)
    else sound(s, what)
  }
})

test('a dropped hold keeps nothing of the run', () => {
  const a = armed('sixSeven'), { inst } = a.run(1.5, SPRINT), { hold } = inst
  assert.ok(hold.swings === 1 && hold.swung.some(Boolean) && hold.crook.some(Boolean), 'it swung')
  hold.clears.fill(1)
  dropHold(hold)
  assert.deepEqual([+hold.swinging, hold.swings, ...hold.swung, ...hold.crook, ...hold.clears], Array(11).fill(0))
  // Got out of a car standing still: no running carry.
  a.run(1, [])
  hold.swings = 1
  dropHold(hold)
  for (let i = 0; i < 20; i++) assert.equal(a.step([]).inst.hold.swings, 0)
})

/** Degrees between two ways; which way a barrel points, and a body. */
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

/** The same body, and a pistol does not swing on it: what is fired starts where it does there. */
const still = (() => {
  const twin = worn(), names = SWINGS_ON as Set<string>
  names.delete(twin.name)
  armed('sixSeven', 60, twin).step([])
  names.add(twin.name)
  return twin
})()
test('where a shot starts knows nothing of the swing, whatever cuts it short', () => {
  // (A blow is timed by the clock of play, which is the computer's here.)
  const own = performance.now
  let clock = 0
  performance.now = () => clock
  try {
    for (const tool of PISTOLS) for (const fps of [30, 60, 120]) for (const cut of ['nothing', 'flinch', 'push', 'stop', 'jump', 'shot', 'switch', 'reload', 'aim'] as const) for (const from of [1.5, 1.72]) {
      const hands = [fitted, still].map((asset) => {
        // (From the same time for both, or a blow's age differs in its last digit.)
        clock = 1e5
        const a = armed(tool, fps, asset), all: number[][] = [], at = Math.round(from * fps)
        let drawn = 0
        for (let i = 0; i < at + fps; i++) {
          clock += 1000 / fps
          const since = (i - at) / fps, cuts = i >= at
          if (i === at && cut === 'flinch') a.me.flinch([0, 0, 1])
          if (i === at && cut === 'push') a.me.push([0, 0, 70])
          if (cuts && cut === 'shot') a.fires(since + 1 / fps)
          if (cuts && cut === 'switch') a.me.weapon = { model: WEAPON_MESHES.ak47, anim: { tool: 'ak47', ads: false, fireAge: Infinity } }
          if (cuts && cut === 'reload') a.me.weapon = { model: WEAPON_MESHES[tool], anim: { tool, ads: false, fireAge: Infinity, reload: Math.min(1, since) } }
          if (cuts && cut === 'aim') a.me.weapon = { model: WEAPON_MESHES[tool], anim: { tool, ads: true, fireAge: Infinity } }
          const s = a.step(cuts && cut === 'stop' ? [] : cuts && cut === 'jump' && since < 0.13 ? [...SPRINT, 'Space'] : SPRINT)
          if (s.p.handDrawn) drawn++
          all.push([...s.p.handR!])
        }
        assert.equal(drawn > 0, asset === fitted, 'it swings on the one and not on the other')
        return all
      })
      const first = hands[0].findIndex((h, i) => h.some((v, k) => v !== hands[1][i][k]))
      assert.equal(first, -1, `${tool} at ${fps} Hz, ${cut} at ${from} s: frame ${first}`)
    }
  } finally { performance.now = own }
})

test('an arm whose swing is cut short goes on from where it was', () => {
  for (const fps of [30, 60, 120]) for (const cut of ['flinch', 'push', 'stop', 'jump', 'reload'] as const) for (let phase = 0; phase < 6; phase++) {
    const a = armed('sixSeven', fps), at = Math.round((1.5 + phase * 0.09) * fps)
    let was: number[] | null = null, most = 0
    for (let i = 0; i < at + fps * 0.8; i++) {
      if (i === at && cut === 'flinch') a.me.flinch([0, 0, 1])
      if (i === at && cut === 'push') a.me.push([0, 0, 70])
      if (i >= at && cut === 'reload') a.me.weapon = { model: WEAPON_MESHES.sixSeven, anim: { tool: 'sixSeven', ads: false, fireAge: Infinity, reload: Math.min(1, (i - at) / fps) } }
      const { p } = a.step(i >= at && cut === 'stop' ? [] : i >= at && i < at + fps * 0.13 && cut === 'jump' ? [...SPRINT, 'Space'] : SPRINT), h = drawnHand(p), now = [0, 1, 2].map((k) => h[9 + k] - p.at[k])
      if (was && i >= at) most = Math.max(most, 10 * Math.hypot(...now.map((v, k) => v - was![k])))
      was = now
    }
    assert.ok(most < (fps === 30 ? 26 : 18), `${cut} at ${fps} Hz, phase ${phase}: the hand moves ${most.toFixed(1)} cm in a frame`)
  }
})

// A hand at the thigh is lower than the cover in front of it: what is fired starts where a gun held still is.
test('shoes that still come down from a heavy landing leave the arm that swings where it is', () => {
  for (const tool of PISTOLS) for (const fps of [30, 60, 120]) {
    const a = armed(tool, fps), palm = limbRigFor(fitted).armR![2] * 16 + 12
    let s = a.run(1.5, SPRINT), lifted = 0
    /** From the wrist to the gun, both as they are drawn, in cells. */
    const apart = () => {
      const { model: m, worldMats: wm } = s.inst, [x, y, z] = wm.subarray(palm, palm + 3), h = drawnHand(s.p)
      return Math.hypot(...[0, 1, 2].map((k) => s.anchor[k] + m[12 + k] + m[k] * x + m[4 + k] * y + m[8 + k] * z - h[9 + k]))
    }
    const held = apart(), { landed } = s.inst
    // (What `keepLandedSoles` leaves of a lift when the next run begins.)
    landed.y = s.p.at[1]; landed.lift.fill(0.9); landed.ankle.fill(NaN)
    for (let i = 0; i < fps / 4; i++) {
      s = a.step(SPRINT)
      if (landed.lift.some((l) => l > 1e-3)) lifted++
      assert.ok(s.inst.hold.swinging, 'it swings')
      assert.ok(Math.abs(apart() - held) < 0.05, `${tool} ${fps} Hz, frame ${i}: the gun is ${(apart() * 10).toFixed(1)} cm from the wrist, ${(held * 10).toFixed(1)} on the run`)
    }
    assert.ok(lifted > 0, `${tool} ${fps} Hz: a shoe was lifted`)
  }
})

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

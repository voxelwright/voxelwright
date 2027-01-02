// #2969. A street with walls across it and somebody who runs at them with the powered strike: the real controller, core and strike tool.
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { createAppHsm } from '../../../../engine/runtime/app-hsm.ts'
import { input } from '../../../../engine/page/input.ts'
import type { Person } from '../../../../engine/page/people.ts'
import { read, type Told } from '../../../../engine/page/told.ts'
import { MATERIALS } from '../../../../engine/rules/blows.ts'
import { PlayerHealth } from '../../../../kits/combat/player-health.ts'
import { course, START } from '../../../../kits/test/motion/course.mjs'
import { localStrike, outOfHand } from '../../places/sf/main/local-strike.ts'
import { PoliceSystem } from '../../src/police.ts'

type Wall = readonly [material: string, near: number, thick: number, top?: number]
/** One frame as it is drawn: how far along the feet are, and what was told. */
export interface Seen { ahead: number; speed: number; aloft: boolean; smashed: number; barge: Person['barge'] }
export const SPRINT = ['KeyW', 'ShiftLeft']

/** The street, and a runner who holds the strike from the 20th frame on. `hear`: who else is given each answer of the core, as the sound is. */
export function street(t: TestContext, walls: readonly Wall[], { rupture = true, clock = 1 / 60, floor = 700, down = -60, between = 0, hear = null as ((told: Told) => void) | null } = {}) {
  const events = new EventTarget(), saved = { document: globalThis.document, addEventListener: globalThis.addEventListener }
  t.after(() => { Object.assign(globalThis, saved) })
  Object.assign(globalThis, { document: Object.assign(new EventTarget(), { documentElement: { dataset: {} } }), addEventListener: events.addEventListener.bind(events) })
  const { me, core, put, step, pose, inst } = course({ fps: 60 })
  // (As on a desktop in the streamed city: up to 12 steps in an answer.)
  core.world_budget(0, 512, 256, 400); core.bay_begin()
  put([[-120, -60, -10, 120, 0, 700]], MATERIALS.indexOf('rock'))
  if (floor < 700) put([[-120, down, floor, 120, 0, 700]], 0)
  for (const [material, z, thick, top = 32] of walls) put([[-36, 0, z, 36, top, z + thick]], MATERIALS.indexOf(material))
  // The picture's frame is as long as the clock says. A step of the world is of at most a tenth of a second, as the bridge asks for.
  const frame = me.frame.bind(me)
  me.frame = () => frame(clock)
  const controls = input(new EventTarget() as HTMLCanvasElement, { storage: null, hsm: createAppHsm({ host: null, attach: false }) })
  let police: PoliceSystem | null = null
  const health = new PlayerHealth(() => {}, () => police?.phase === 'busted'), game = { visiting: 0, resetting: false }
  police = new PoliceSystem({
    groundAt: () => 0, hasLos: () => true, spawnCruiser: () => ({ id: 1, x: 80, y: 0, z: 0, heading: 0 }),
    whereCruiser: (_id, out) => { out.set([80, 0, 0, 0, 0]); return true }, guideCruiser() {}, setCruiserSiren() {}, removeCruiser() {},
  }, health, 1337)
  const gone = outOfHand({ health: () => health.health, police: () => police, recovering: () => false, visiting: () => game.visiting })
  const look = { calls: 0, most: 0 }
  const tool = localStrike(controls, me, { world_kind: core.world_kind, world_stops: (x, y, z) => { look.calls++; return core.world_stops(x, y, z) } }, () => {}, () => game.resetting || gone(), undefined, rupture)
  tool.pick(true)
  const seen: Seen[] = []
  let strong = false
  const go = (keys = SPRINT): Seen => {
    if (seen.length === 20) { assert.equal(look.calls, 0, 'nobody looks at the world while no run is on'); controls.press!(true) }
    const looked = look.calls
    const smash = tool.smash(), had = core.living_smashed(me.id)
    if (smash) { core.living_smash(smash.id, smash.mass); if ('rupture' in smash) core.living_rupture(smash.id, 1); strong = true }
    const p = step(keys, [0, 0], Math.min(clock, 0.1)).p as Person | null
    const barge = me.barge
    // (Frames the page draws while the world has nothing new to say.)
    for (let i = 0; i < between; i++) { frame(clock); assert.equal(!!me.barge, !!barge, 'the same between two answers') }
    look.most = Math.max(look.most, look.calls - looked)
    assert.ok(p)
    assert.equal(p.barge, barge, 'the figure is told what the eye is')
    const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said())), { live } = told
    hear?.(told)
    if (smash) core.living_smash(smash.id, 0)
    const smashed = smash ? core.living_smashed(me.id) - had : 0
    tool.step(core.bodies_last_steps() / 120, live, smash ? smashed : undefined, strong ? core.living_footless(me.id) / 120 : undefined)
    const now = { ahead: START[1] - p.at[2], speed: live.find(l => l.id === me.id)?.speed ?? 0, aloft: live.find(l => l.id === me.id)?.feet === 0, smashed, barge }
    seen.push(now)
    return now
  }
  const until = (done: (now: Seen) => boolean, keys = SPRINT) => { for (let i = 0; i < 900; i++) if (done(go(keys))) return; assert.fail(`never: ${JSON.stringify(seen.at(-1))}`) }
  return { me, core, inst, tool, controls, pose, health, police, game, seen, go, until, look }
}

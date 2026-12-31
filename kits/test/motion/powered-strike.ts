// #2969. Replay button levels, never edit a wall from the input script.
import assert from 'node:assert/strict'
import { BODY } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { poweredStrike, type StrikeResult } from '../../combat/powered-strike.ts'
import { course, FLOOR, START } from './course.mjs'

export const shots = ['tap', 'charge', 'sprint', 'steel', 'miss', 'cancel', 'chain'] as const
export const rates = [30, 60, 120] as const
type Shot = typeof shots[number]
type Rate = typeof rates[number]
type Exit = { t: number; speed: number }

export function strikeCourse(shot: Shot, fps: Rate) {
  const { step, me, core, put } = course({ fps })
  const strike = poweredStrike(core), id = core.living_last()
  const [sx, sz] = START
  const running = shot === 'sprint' || shot === 'steel' || shot === 'miss' || shot === 'chain'
  // As in breach.ts, give the one-cell course floor a foundation.
  put([[-80, -130, -10, 80, 0, shot === 'chain' ? 350 : 210]], MATERIALS.indexOf('rock'))

  function wall(near: number, material: 'glass' | 'steel', halfWidth = 36, depth = 4) {
    const far = near + depth, height = 32
    put([[-halfWidth, 0, near, halfWidth, height, far]], MATERIALS.indexOf(material))
    function damage() {
      let removed = 0, deepest = 0
      for (let d = 1; d <= depth; d++) {
        for (let y = FLOOR; y < FLOOR + height; y++) {
          for (let x = sx - halfWidth; x < sx + halfWidth; x++) {
            if (core.world_kind(x, y, sz - near - d)) continue
            removed++
            deepest = d
          }
        }
      }
      return { removed, deepest }
    }
    assert.equal(damage().removed, 0, 'fixture must start solid')
    let exit: Exit | null = null, minSpeed = Infinity, airborne = 0, deviation = 0
    return {
      sample(t: number, travel: number, speed: number, grounded: boolean, lateral: number, rise: number) {
        if (exit || travel < near - 8) return
        minSpeed = Math.min(minSpeed, speed)
        if (!grounded) airborne++
        deviation = Math.max(deviation, Math.abs(lateral), Math.abs(rise))
        // Straight approach down -Z. Wait for the trailing edge to clear.
        if (travel >= far + BODY[2] / 2) exit = { t, speed }
      },
      report: () => ({ material, near, far, ...damage(), exit, minSpeed, airborne, deviation }),
    }
  }
  const walls = shot === 'chain'
    ? [wall(120, 'glass'), wall(190, 'glass'), wall(260, 'steel', 12, 24)]
    : [wall(running ? 120 : 6, shot === 'steel' ? 'steel' : 'glass')]

  // Seconds of simulation. Release early on a run so the fist initially
  // reaches only air. Contact must come from movement during the swing.
  const releases = shot === 'chain' ? [1.8, 2.8, 3.8] : [running ? (shot === 'miss' ? 1 : 1.8) : 0.8]
  const hold = shot === 'charge' || shot === 'cancel' ? 0.6 : 0.1
  const duration = shot === 'chain' ? 4.6 : running ? 2.6 : 1.6
  const events: (StrikeResult & { t: number; speed: number; travel: number })[] = []
  let travel = 0, speed = 0
  for (let frame = 1; frame <= Math.round(fps * duration); frame++) {
    const t = frame / fps
    step(running ? ['KeyW', 'ShiftLeft'] : t > releases[0] ? ['KeyW'] : [])
    const feet = me.feet
    assert.ok(feet)
    const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
    const live = told.live.find(l => l.id === id)
    assert.ok(live, 'runner missing from solver answer')
    travel = sz - feet.at[2]
    speed = live.speed
    for (const w of walls) w.sample(t, travel, speed, live.feet > 0, feet.at[0] - sx, feet.at[1] - FLOOR)
    const pressed = releases.some(end => frame >= Math.round((end - hold) * fps) && t < end)
    const result = strike(1 / fps, pressed, live.feet ? { ...feet, speed } : null, shot === 'cancel' && t === 0.7)
    if (result) events.push({ ...result, t, speed, travel })
  }
  return { shot, fps, events, walls: walls.map(w => w.report()), travel, speed }
}

if (import.meta.main) {
  const [which, hz, ...extra] = process.argv.slice(2)
  const selected = shots.filter(s => !which || s === which)
  const frequencies = rates.filter(r => !hz || r === Number(hz))
  if (!selected.length || !frequencies.length || extra.length) {
    console.error(`Usage: node kits/test/motion/powered-strike.ts [${shots.join('|')} [30|60|120]]`)
    process.exit(1)
  }
  for (const shot of selected) for (const fps of frequencies) console.log(JSON.stringify(strikeCourse(shot, fps)))
}

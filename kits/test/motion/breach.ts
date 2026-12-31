// A moving control for Gameplay Lab (#2961). Real controller and solver on
// the traversal course, with a direct voxel blast and no city or renderer.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import type { CoreSubset } from '../../../engine/page/core-abi.d.ts'
import { coreBuildOf } from '../../../engine/page/core-meta.ts'
import { BODY } from '../../../engine/page/person.ts'
import type { Keyframe, ReplayEdit } from '../../../engine/page/recorder.ts'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { file } from './cast.mjs'
import { course, FLOOR, START } from './course.mjs'

type Shot = 'glass' | 'offset' | 'brick'
type Sample = Pick<Keyframe, 't' | 'mode' | 'input'> & {
  step: number
  // The course has an eye but no screen or field of view.
  pose: [number, number, number, number, number]
  foot: NonNullable<Keyframe['foot']>
}

// Read the same answer course.step just delivered, before another call replaces
// it. LIVE is forward speed at the solver, whereas foot.speed eases into a stop.
function impactProbe(core: CoreSubset<'living_last' | 'bodies_words' | 'bodies_said' | 'world_stops' | 'world_kind'>) {
  const id = core.living_last()
  let previous: number | null = null
  return (step: number, t: number) => {
    const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
    const live = told.live.find(l => l.id === id)
    assert.ok(live, 'runner missing from solver answer')
    const speedBefore = previous, speedAfter = live.speed
    previous = speedAfter
    if (speedBefore === null) return null // prime at the pre-blast sample

    // STRUCK retains the hardest hits, ordered by impulse, not substep.
    // This sprint goes down -Z. Either side of a contact can be the runner.
    for (const hit of told.struck) {
      if (hit.a !== id && hit.b !== id) continue
      const isA = hit.a === id
      const took = hit.took[isA ? 0 : 1], pushZ = isA ? hit.way[2] : -hit.way[2]
      if (took <= 0 || pushZ <= 0) continue
      const runner = told.moves.find(m => m.id === id)
      assert.ok(runner)
      const otherId = isA ? hit.b : hit.a // 0 is the standing world
      const kind = (isA ? hit.kindB : hit.kindA) & 15
      // The contact point is reported, the exact world voxel is not. Probe
      // just the cell containing that point at the end of the step.
      const cell = hit.at.map(Math.floor) as [number, number, number]
      return {
        step, t, at: hit.at, otherId,
        material: kind ? MATERIALS[kind] : 'unknown',
        took, pushZ, speedBefore, speedAfter, speedLost: speedBefore - speedAfter,
        runner: { id, size: BODY, center: runner.pos, rot: runner.rot, groundedFeet: live.feet },
        candidateCell: otherId === 0 && core.world_stops(...cell) ? { at: cell, material: MATERIALS[core.world_kind(...cell) & 15] } : null,
      }
    }
    return null
  }
}

// Times are simulation ms. Sample the end of each controller step. At
// 1000 ms the edit follows that sample, before the next step begins.
export function breachApproach(shot: Shot, fps: 30 | 60 | 120) {
  const scene = course({ fps })
  const [startX, startZ] = START
  const material = shot === 'brick' ? 'brick' : 'glass'
  const wall = { material, nearZ: startZ - 120, farZ: startZ - 123 }
  // Support the pad under the blast. The course's one-cell floor on its
  // own can collapse, turning a blocked run into a fall underneath.
  scene.put([[-80, -130, -10, 80, 0, 210]], MATERIALS.indexOf('rock'))
  scene.put([[-66, 0, 120, 66, 35, 123]], MATERIALS.indexOf(material))

  const at: [number, number, number] = [startX + (shot === 'offset' ? 54 : 0), FLOOR + 10, wall.nearZ - 1]
  const edit = { t: 1000, op: 'strike', at, radius: 12, spark: false } satisfies ReplayEdit
  const held = ['KeyW', 'ShiftLeft']
  const keyframes: Sample[] = []
  const probe = impactProbe(scene.core)
  let firstImpact: ReturnType<typeof probe> = null
  // Follow the runner past the debris too. At 2.5 s they can still be
  // moving through the bricks, even when the opening is passable.
  const seconds = shot === 'brick' ? 4 : 2.5
  for (let step = 1; step <= fps * seconds; step++) {
    scene.step(held)
    const feet = scene.me.feet
    assert.ok(feet)
    const { x, y, z, yaw, pitch } = scene.pose
    const t = Math.round(step * 1000 / fps)
    if (step >= fps) firstImpact ??= probe(step, t)
    keyframes.push({
      step, t, mode: 'foot', pose: [x, y, z, yaw, pitch],
      input: { held, stick: [0, 0] },
      foot: { at: [...feet.at], speed: feet.speed, yaw: feet.yaw, aloft: scene.me.aloft, canopy: scene.me.canopy },
    })
    if (step === fps) {
      assert.ok(scene.core.world_kind(...at), 'strike must hit the wall')
      scene.core.bodies_blast(...at, edit.radius, -1, 0)
      assert.equal(scene.core.world_kind(...at), 0, 'strike must clear the impact cell')
    }
  }
  return {
    scenario: 'breach-approach', shot, fps, seed: 1, wall, clock: 'simulation-ms',
    keyframes, edits: [edit], events: [], firstImpact,
  }
}

if (import.meta.main) {
  const [shot, rate = '60', ...extra] = process.argv.slice(2)
  const fps = Number(rate)
  if ((shot !== 'glass' && shot !== 'offset' && shot !== 'brick') ||
      (fps !== 30 && fps !== 60 && fps !== 120) || extra.length) {
    console.error('Usage: node kits/test/motion/breach.ts glass|offset|brick [30|60|120]')
    process.exit(1)
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim()
  const meta = {
    build: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')),
    coreBuild: await coreBuildOf(new Uint8Array(file('page/core.wasm'))),
  }
  console.log(JSON.stringify({ meta, ...breachApproach(shot, fps) }))
}

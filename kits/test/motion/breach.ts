// A moving control for Gameplay Lab (#2961). Real controller and solver on
// the traversal course, with a direct voxel blast and no city or renderer.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { coreBuildOf } from '../../../engine/page/core-meta.ts'
import type { Keyframe, ReplayEdit } from '../../../engine/page/recorder.ts'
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
  for (let step = 1; step <= fps * 2.5; step++) {
    scene.step(held)
    const feet = scene.me.feet
    assert.ok(feet)
    const { x, y, z, yaw, pitch } = scene.pose
    keyframes.push({
      step, t: Math.round(step * 1000 / fps), mode: 'foot', pose: [x, y, z, yaw, pitch],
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
    keyframes, edits: [edit], events: [],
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

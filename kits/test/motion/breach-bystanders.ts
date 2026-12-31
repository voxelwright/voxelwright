// Two idle walkers behind a grounded panel, with a matched pressure-only replay (#2965).
import assert from 'node:assert/strict'
import type { CoreSubset } from '../../../engine/page/core-abi.d.ts'
import { boxes } from '../../../engine/page/edits.ts'
import { numbers } from '../../../engine/page/living.ts'
import { BODY, ON_FOOT } from '../../../engine/page/person.ts'
import { materialOfKind, traceWorldRay } from '../../../engine/page/ray-hit.ts'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { ROCKET_PRESSURE, ROCKET_RADIUS } from '../../combat/combat-tools.ts'
import { file } from './cast.mjs'
import { FLOOR, START } from './course.mjs'

type Core = CoreSubset<
  | 'edits_room' | 'world_edit' | 'world_kind' | 'living_figure' | 'living_last' | 'living_motor' | 'living_walk'
  | 'shockwave_blast' | 'bodies_blast' | 'bodies_advance' | 'bodies_words' | 'bodies_carve_sphere'
>
export const BYSTANDER_CASES = [
  ['brick', -1], ['brick', 1], ['wood', -1], ['wood', 1], ['layered', -1], ['layered', 1],
] as const
type Wall = typeof BYSTANDER_CASES[number][0]
export const BYSTANDER_MAX_DISP_M = 0.4 // One body width.
export const BYSTANDER_MIN_PRESSURE_M = 0.08
const ROCK = MATERIALS.indexOf('rock')
const HZ = 30

function runPair(wasm: WebAssembly.Module, wall: Wall, dir: -1 | 1, pressureOnly: boolean) {
  const core = new WebAssembly.Instance(wasm, {}).exports as Core
  const answer = (words: number) => read(new Uint32Array(core.memory.buffer, core.bodies_words(), words))
  const step = () => answer(core.bodies_advance(1 / HZ))
  const [x, z] = START, near = z + dir * 120, far = near + dir * 3
  const kind = MATERIALS.indexOf(wall === 'layered' ? 'wood' : wall)
  const panel = (a: number, b: number, material: number) =>
    [x - 80, x + 80, FLOOR, FLOOR + 35, Math.min(a, b), Math.max(a, b), material]
  const edit = boxes(Int32Array.from([
    x - 120, x + 120, 0, FLOOR, z - 220, z + 220, ROCK,
    ...panel(near, far, kind),
    ...(wall === 'layered' ? panel(far - dir, far, MATERIALS.indexOf('plaster')) : []),
  ]), [x - 130, 0, z - 230, x + 130, FLOOR + 45, z + 230])
  const ptr = core.edits_room(edit.words.length)
  new Int32Array(core.memory.buffer, ptr, edit.words.length).set(edit.words)
  core.world_edit(-1)
  const back = core.world_kind(x, FLOOR + 10, Math.min(far, far - dir))
  assert.equal(materialOfKind(back), wall === 'layered' ? MATERIALS.indexOf('plaster') : kind)

  // Integer low corners put the three-cell-deep figures' centres 15.5 cells past the back face.
  const motor = numbers(ON_FOOT), centreZ = far + dir * 15.5
  const walkers = [-1, 1].map(sideM => {
    const centreX = x + 10 * sideM
    core.living_figure(centreX - BODY[0] / 2, FLOOR + 3, centreZ - BODY[2] / 2, ...BODY)
    const id = core.living_last(), ptr = core.edits_room(motor.length)
    new Float32Array(core.memory.buffer, ptr, motor.length).set(motor)
    assert.equal(core.living_motor(id, motor.length), 1)
    assert.equal(core.living_walk(id, 0, 0, 0, 0, 0), 1)
    return { id, centreX, sideM }
  })
  let before = step()
  for (let i = 1; i < HZ / 2; i++) before = step()
  const pair = walkers.map(({ id, centreX, sideM }) => {
    const start = before.moves.find(m => m.id === id)?.pos
    const live = before.live.find(l => l.id === id)
    assert.ok(start && live && !live.aloft && live.feet > 0, `${wall} dir=${dir} side=${sideM}: not standing before blast`)
    assert.deepEqual([start[0], start[2]], [centreX, centreZ])
    return { id, start, previous: start, sideM, contacts: 0, maxDeltaVMps: 0, maxDispM: 0, airborneTicks: 0, awake: 0, sleeping: false, gaps: 0 }
  })

  const hit = traceWorldRay([x + 0.2, FLOOR + 10.2, near - dir * 50], [0, 0, dir], 90, {
    worldKind: (x, y, z) => core.world_kind(x, y, z),
  })
  assert.ok(hit && hit.material === kind && hit.normal[2] === -dir)
  // Ordinary rounded rockets, plus the struck-cell control for wood over plaster.
  const cell = (i: number) => wall === 'layered' ? Math.floor(hit.pos[i] - hit.normal[i] / 2) : Math.round(hit.pos[i])
  assert.ok(core.shockwave_blast(...hit.pos, ROCKET_RADIUS, ROCKET_PRESSURE, 24) > 0, 'expected rocket pressure')
  const { born } = answer(core.bodies_blast(cell(0), cell(1), cell(2), Math.min(16, Math.round(ROCKET_RADIUS * 0.3)), -1, 1))
  assert.ok(born.length > 0, 'expected fragments from the wall')
  const fragments = new Set(born.map(b => b.id))
  if (pressureOnly) for (const b of born) {
    const c = b.low.map((p, i) => p + b.com[i])
    const cut = answer(core.bodies_carve_sphere(b.id, c[0], c[1], c[2], Math.hypot(...b.size) + 1))
    assert.deepEqual(cut.gone.map(m => m.id), [b.id])
    assert.equal(cut.edits.length + cut.born.length + cut.broke.length, 0)
  }

  for (let i = 0; i < 2 * HZ; i++) {
    const t = step()
    for (const b of t.born) fragments.add(b.id)
    for (const w of pair) {
      const pos = t.moves.find(m => m.id === w.id)?.pos
      assert.ok(pos, `missing walker ${w.id} on frame ${i}`)
      const live = t.live.find(l => l.id === w.id)
      if (live) {
        w.awake++
        if (live.aloft || !live.feet) w.airborneTicks++
      } else {
        // tell_live skips sleepers. The last quiet step can still move the foot spring
        // before sleep (Body::tally, under 1.5 cells/s for 1 s). Then MOVES must hold still.
        const drift = Math.hypot(...pos.map((v, j) => v - w.previous[j]))
        const still = drift <= (w.sleeping ? 0 : 1.5 / HZ)
        const ground = core.world_kind(Math.floor(pos[0]), FLOOR - 1, Math.floor(pos[2]))
        const foot = ON_FOOT.feet[0], height = pos[1] - BODY[1] / 2 + foot.at[1] - FLOOR
        if (w.awake < HZ || !still || materialOfKind(ground) !== ROCK || height < 0 || height > foot.reach) w.gaps++
      }
      w.sleeping = !live
      w.previous = pos
      w.maxDispM = Math.max(w.maxDispM, Math.hypot(pos[0] - w.start[0], pos[2] - w.start[2]) / 10)
      for (const h of t.struck) {
        const other = h.a === w.id ? h.b : h.b === w.id ? h.a : -1
        if (!fragments.has(other)) continue
        w.contacts++
        w.maxDeltaVMps = Math.max(w.maxDeltaVMps, h.took[h.a === w.id ? 0 : 1] / 10)
      }
    }
  }
  return { blastBodies: born.length, pair }
}

export function breachBystanders(material: Wall, direction: -1 | 1, { wasm }: { wasm: WebAssembly.Module }) {
  const normal = runPair(wasm, material, direction, false)
  const pressure = runPair(wasm, material, direction, true)
  assert.equal(pressure.blastBodies, normal.blastBodies, 'replay must start with the same fragment count')
  return { material, direction, blastBodies: normal.blastBodies, normal: normal.pair, pressure: pressure.pair }
}

export function checkBreachBystanders(wasm = new WebAssembly.Module(file('page/core.wasm'))) {
  for (const [material, direction] of BYSTANDER_CASES) {
    const { normal, pressure } = breachBystanders(material, direction, { wasm })
    for (const run of [pressure, normal]) for (const w of run) {
      const tag = `${material} dir=${direction} side=${w.sideM}m ${run === pressure ? 'pressure' : 'normal'}: ` +
        `${w.maxDispM.toFixed(4)}m, ${w.airborneTicks} frames off ground, ${w.contacts} debris contacts, peak ${w.maxDeltaVMps.toFixed(4)}m/s`
      if (run === pressure) assert.equal(w.contacts, 0, tag)
      assert.equal(w.airborneTicks, 0, tag)
      assert.equal(w.gaps, 0, `${tag}, ${w.gaps} unverified frames`)
      assert.ok(w.maxDispM >= BYSTANDER_MIN_PRESSURE_M && w.maxDispM <= BYSTANDER_MAX_DISP_M, tag)
      assert.ok(w.maxDeltaVMps < 0.5, tag)
    }
  }
}

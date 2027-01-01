// Where flash and tracer of a pistol start that swings on the run (#2962): at the gun as it is drawn, and nothing else of a shot does.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCombatTools } from '../../combat/combat-tools.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import { armed, drawnHand, JOG, PISTOLS, SPRINT } from './armed.ts'

/** What a shot says to whom, and what is drawn of it in the frames after (`drawList`). `drawn`: whether the tools are told where the gun is drawn. */
async function shot(tool: (typeof PISTOLS)[number], fps: number, keys: readonly string[], phase: number, drawn: boolean, wall: number, frames = 2) {
  const a = armed(tool, fps), random = Math.random
  let { p } = a.run(1.5 + phase * 0.09, keys), seed = 1
  const said: string[] = [], z = p.at[2], view = () => [p.at[0], p.at[1] + 18.5, p.at[2] + 46]
  const met = (o: readonly number[], d: readonly number[], most: number) => {
    const t = (z - wall - o[2]) / d[2]
    return t > 0 && t <= most ? { pos: [0, 1, 2].map((k) => o[k] + d[k] * t), normal: [0, 0, 1], dist: t, hard: true } : null
  }
  const holder = () => { const h = p.handR!; return { feet: p.at, handPos: [h[9], h[10], h[11]], handRight: [h[0], h[1], h[2]], handUp: [h[3], h[4], h[5]], handBack: [h[6], h[7], h[8]], yaw: p.yaw, ...(drawn && { drawn: p.handDrawn }) } }
  const told: Record<string, unknown> = { holder, raycast: met, groundAt: () => p.at[1] }
  // (All else it can say is written down: rounds, damage, holes, sounds, what goes to the others.)
  const tools = await createCombatTools(null as never, 'rgba16float', new Proxy(told, {
    get: (t, k) => t[k as string] ?? (/^(probe|is|can|view|melee|combatAudio|then|sightWithin|firearmRaycast)/.test(String(k)) ? undefined : (...q: unknown[]) => { said.push(`${String(k)} ${JSON.stringify(q)}`); return undefined }),
  }) as never)
  Math.random = () => (seed = seed * 16807 % 2147483647) / 2147483647
  try {
    tools.select(tool)
    const hand = [...p.handR!.subarray(9)]
    tools.primary(view() as never, [0, 0, -1], true)
    const lists: { data: Float32Array; eye: number[]; hand: number[]; muzzle: number[] }[] = []
    for (let i = 1; i <= frames; i++) {
      a.fires(i / fps)
      p = a.step(keys).p
      tools.update(1 / fps, view() as never, [0, 0, -1])
      const { data, count } = tools.drawList(view() as never, [0, 0, -1]), h = drawnHand(p), m = WEAPON_MESHES[tool].muzzle
      lists.push({ data: data.slice(0, count * 16), eye: view(), hand, muzzle: [0, 1, 2].map((k) => h[9 + k] + h[k] * m[0] + h[3 + k] * m[1] + h[6 + k] * m[2]) })
    }
    return { said, lists, wallAt: z - wall }
  } finally { Math.random = random }
}
type List = Awaited<ReturnType<typeof shot>>['lists'][number]
const prims = ({ data, eye }: List) => Array.from({ length: data.length / 16 }, (_, i) => { const at = (o: number) => [0, 1, 2].map((k) => data[i * 16 + o + k] + eye[k]); return { a: at(0), b: at(4), mode: data[i * 16 + 15] } })
const apart = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

test('flash and tracer leave the gun as it is drawn', async () => {
  for (const tool of PISTOLS) for (const fps of [30, 60, 120]) for (const keys of [JOG, SPRINT]) for (let phase = 0; phase < 4; phase++) {
    const { lists } = await shot(tool, fps, keys, phase, true, 400), what = `${tool} at ${fps} Hz, ${keys.join('+')}, phase ${phase}`
    for (const [i, list] of lists.entries()) {
      if ((i + 1) / fps < 0.045) { const d = Math.min(...prims(list).map((q) => apart(q.a, list.muzzle))); assert.ok(d < 0.02, `${what}, frame ${i + 1}: the flash is ${(d * 10).toFixed(1)} cm off the muzzle`) }
      if (i > 0) continue
      const trace = prims(list).find((q) => q.mode === 2)
      assert.ok(trace, `${what}: no tracer in the first frame`)
      const d = [0, 1, 2].map((k) => trace.b[k] - trace.a[k]), l = Math.hypot(...d), t = [0, 1, 2].reduce((s, k) => s + (list.muzzle[k] - trace.a[k]) * d[k] / l, 0), off = apart(list.muzzle, [0, 1, 2].map((k) => trace.a[k] + d[k] / l * t))
      assert.ok(t < 0.02 && off < 0.05, `${what}: the tracer passes the muzzle ${(off * 10).toFixed(1)} cm off`)
    }
  }
})

test('where a gun is drawn changes nothing but the picture', async () => {
  for (const tool of PISTOLS) for (const keys of [JOG, SPRINT]) for (const wall of [10, 20, 400]) for (let phase = 0; phase < 4; phase++) {
    const [without, told] = [await shot(tool, 60, keys, phase, false, wall), await shot(tool, 60, keys, phase, true, wall)]
    assert.ok(without.said.some((s) => s.startsWith('ballisticsFire')), 'a round is told of')
    assert.deepEqual(told.said, without.said, `${tool}, ${keys.join('+')}, a wall ${wall} cells off`)
  }
})

test('with the barrel in a wall all of a shot stays on this side of it', async () => {
  for (const tool of PISTOLS) for (let phase = 0; phase < 8; phase++) {
    const a = armed(tool), { p } = a.run(1.5 + phase * 0.09, SPRINT), h = p.handR!
    // (Between the hand and the muzzle of the gun that the round is fired from.)
    const wall = p.at[2] - (h[11] - 0.5), [told, without] = [await shot(tool, 60, SPRINT, phase, true, wall, 1), await shot(tool, 60, SPRINT, phase, false, wall, 1)]
    assert.deepEqual(told.lists[0].data, without.lists[0].data, `${tool}, phase ${phase}: drawn as it was`)
    assert.ok(prims(told.lists[0]).some((q) => apart(q.a, told.lists[0].hand) < 0.02), 'the flash is at the hand')
    assert.ok(!prims(told.lists[0]).some((q) => q.mode === 2 && Math.min(q.a[2], q.b[2]) < told.wallAt - 0.02), 'no tracer beyond the wall')
  }
})

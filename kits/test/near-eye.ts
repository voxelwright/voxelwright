// The player's own figure with the eye close behind its head (#3165), through the page's own renderers (motion/renderer.ts): loaded, put on, its corners dropped once
// they are uploaded, and one body after another. Left out of the picture while its near edge would cut them open (near-eye.ts), and else drawn. What is cut is asked
// of the pose the renderer uploads, by the body's own triangles, which near-eye.ts does not read.
//
//   node kits/test/near-eye.ts
import { course, viewOf } from './motion/course.mjs'
import { player, roster } from './motion/cast.mjs'
import { cutOpen } from './motion/cut-open.ts'
import * as page from './motion/renderer.ts'
import { createWeaponAnimTracker } from '../../engine/page/people.ts'
import { WEAPON_MESHES } from '../../engine/page/weapon-mesh.ts'
import { weaponPose } from '../../engine/page/weapon-pose.ts'
import { createAnimInstance, crowdVariety } from '../characters/character-anim.ts'
import { stepNearEye } from '../characters/near-eye.ts'
import type { Person } from '../../engine/page/people.ts'

const PI = Math.PI, failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
type V3 = [number, number, number]
type Course = ReturnType<typeof course>
const wall = (gap: number): never => [[-119, 0, -gap - 4, 119, 90, -gap]] as never

// A wall close behind, looked from down to up: whoever is drawn with the eye within 9 cells of the head is not cut open, whatever they do, and is drawn some of the
// time. Body 15 is the one modelled lying down. The player comes twice: a body put on again has its corners dropped already.
const aside = (t: number) => (Math.floor(t / 0.9) % 2 ? 'KeyD' : 'KeyA')
const DOES: [string, number, number, (t: number) => string[], number?][] = [
  ['standing', 4, 30, () => []], ['standing', 4, 60, () => []], ['turning', 5, 30, () => [], 1.2], ['running aside', 6, 30, (t) => [aside(t), 'ShiftLeft']],
  ['jumping aside', 8, 30, (t) => [aside(t), ...(t % 0.9 < 0.1 ? ['Space'] : [])]], ['jumping aside', 8, 60, (t) => [aside(t), ...(t % 0.9 < 0.1 ? ['Space'] : [])]], ['crouched', 6, 30, () => ['KeyC']],
]
for (const body of ['', 'resident-08', 'resident-15', '']) {
  const asset = (body ? roster.find((a) => a.name.startsWith(body)) : player)!, cut = cutOpen(asset)
  await page.wear(asset)
  for (const [what, gap, hz, keys, turns = 0] of DOES) {
    const c = course({ fps: hz, floor: 400, asset, render: page, blocks: wall(gap) } as never)
    let near = 0, drawn = 0, open = 0
    for (let i = 0; i < 5 * hz; i++) {
      const t = i / hz
      c.pose.pitch = Math.max(-1.3, Math.min(1.3, -1.3 + 2.6 * (t - 0.5) / 4)); c.pose.yaw = turns * Math.sin(1.5 * t)
      const r = c.step(keys(t))
      if (t < 0.5 || c.me.back >= 9) continue
      near++
      if (!r.drawn) continue
      drawn++
      if (cut(r.drawn, r.anchor, viewOf(c.pose))) open++
    }
    check(near > 20 && drawn > 0 && !open, `${body || 'the player'} ${what} by a wall ${gap} cells behind, ${hz} Hz: drawn in ${drawn} of ${near} frames with the eye close, cut open in ${open}`)
  }
}

// The eye on its own way from the head, at a distance of our own (cells). Kept 8.5 off by a shop front, standing or crouched, they are drawn, and at a hand's breadth
// they are not. And an eye that swings to and fro beside a wall, as the look drifts, does not have them come and go: out of sight, back once at the most, and out again.
for (const hz of [30, 60]) for (const [what, keys, far, drawn] of [
  ['8.5 cells off', [], () => 8.5, true], ['8.5 cells off, crouched', ['KeyC'], () => 8.5, true], ['a cell off', [], () => 1, false],
  ['from 5.96 to 6.71 cells off and back', [], (t) => 6.335 + 0.375 * Math.sin(4 * PI * t), true], ['from 1.7 to 6.7 cells off and back', [], (t) => 4.2 + 2.5 * Math.sin(2 * PI * t), null],
] as [string, string[], (t: number) => number, boolean | null][]) {
  const moved: typeof page.render = (p, view, t) => {
    const head = [p!.at[0], p!.at[1] + (keys.length ? 11.3 : 16.5), p!.at[2]], off = view.eye.map((v, a) => v - head[a]), k = far(t) / Math.hypot(...off)
    p!.nearEye!.close = true
    return page.render(p, { ...view, eye: off.map((v, a) => head[a] + v * k) as V3 }, t)
  }
  const c = course({ fps: hz, render: { render: moved, treads: page.treads } } as never)
  c.pose.pitch = -0.1
  let out = 0, changes = 0, was = false, n = 0
  for (let i = 0; i < 9 * hz; i++) {
    const { hidden, t } = c.step(keys)
    if (t < 1) continue
    if (n++ && hidden !== was) changes++
    was = hidden
    if (hidden) out++
  }
  check(changes <= (drawn === null ? 3 : 0) && (drawn === null || out === (drawn ? 0 : n)), `standing with the eye ${what}, ${hz} Hz: undrawn in ${out} of ${n} frames, ${changes} changes`)
}

// Looked up at from behind with a wall 9 or 10 cells off, and nothing of them near the eye: drawn in every frame, jogging along it, or standing with any gun in hand, aimed
// or not. (By stray influences on a joint, and by one box round the whole of a launcher and its swing, they were not.)
function gun(c: Course, tool: keyof typeof WEAPON_MESHES, ads: boolean, tracker: ReturnType<typeof createWeaponAnimTracker>, t: number, dt: number) {
  const from = (c.me.feet?.at ?? [0, 0, 0]) as V3, { yaw, pitch } = c.pose, way: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const { anim } = tracker.step({ tool, fireAge: Infinity, ads, dt, hasSkinnedPlayer: true } as never), target = from.map((v, k) => v + (k === 1 ? 15 : 0) + way[k] * 240) as V3
  const action = { tool, now: t, saberIgnited: false, saberSwinging: false, saberSwingT: -1, saberSwingSide: 1, saberSwingTime: 0.2, saberRecoverTime: 0.2, laserFiring: false, lastFireTool: null, lastFireAge: Infinity }
  c.me.weapon = { ...weaponPose(action as never, from, c.me.feet?.yaw ?? 0, way, target, t, ads), model: WEAPON_MESHES[tool], shoulder: ads, ads, anim: anim ?? undefined } as never
}
const armed = (['sixSeven', 'ak47', 'awp', 'rocket', 'laser'] as const).flatMap((tool) => [[tool, false], [tool, true]] as const)
for (const [tool, ads, way] of [[null, false, 'KeyD'] as const, ...armed.map(([tool, ads]) => [tool, ads, ''] as const)]) {
  const hz = 30, c = course({ fps: hz, floor: 400, render: page, blocks: wall(tool ? 9 : 10) } as never), tracker = createWeaponAnimTracker()
  c.pose.pitch = 0.7
  let near = 0, drawn = 0, least = Infinity
  for (let i = 0; i < 5 * hz; i++) {
    const t = i / hz
    if (tool) gun(c, tool, ads, tracker, t, 1 / hz)
    const r = c.step(tool || t < 1 ? [] : [way])
    if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (t < 1.5 || c.me.back >= 9) continue
    near++; least = Math.min(least, c.me.back)
    if (r.drawn) drawn++
  }
  check(near > 90 && drawn === near, `${tool ? `standing, the ${tool} ${ads ? 'aimed' : 'lowered'}` : 'jogging'}, looked up at along a wall: drawn in ${drawn} of ${near} frames, the eye ${least.toFixed(2)} cells off`)
}

// A body whose corners were dropped before anybody took its boxes: nothing is known of it, so it is left out as soon as the eye is close.
{
  const bare = { ...player!, nodes: [...player!.nodes], staticVertices: new Float32Array(0), skinWeights: new Uint16Array(0), skinJoints: new Uint16Array(0) } as NonNullable<typeof player>
  const near = { close: true, hidden: false, clear: NaN, shown: -Infinity, wait: 0 }
  check(stepNearEye(near, createAnimInstance(bare, crowdVariety(1, bare.name, true)), {} as Person, [0, 0, 0], viewOf({ x: 0, y: 0, z: 100, yaw: 0, pitch: 0 }), 1),
    'a body with nothing known of its shape is left out with the eye close')
}

console.log(failures.length ? `near-eye: ${failures.length} failed` : 'near-eye: ok')
process.exit(failures.length ? 1 : 0)

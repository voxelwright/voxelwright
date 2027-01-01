// The player's own figure with the eye close behind its head (#3165), through the page's own renderers (motion/renderer.ts): loaded, put on, its corners dropped once
// they are uploaded, and one body after another. Left out of the picture while its near edge would cut them open (near-eye.ts), and else drawn. What is cut is asked
// of the pose the renderer uploads, by the body's own triangles, which near-eye.ts does not read.
//
//   node kits/test/near-eye.ts
import { course, viewOf } from './motion/course.mjs'
import { player, roster } from './motion/cast.mjs'
import { cutOpen } from './motion/cut-open.ts'
import * as page from './motion/renderer.ts'
import { createPack } from '../../engine/page/jetpack-pack.ts'
import { createWeaponAnimTracker } from '../../engine/page/people.ts'
import { WEAPON_MESHES } from '../../engine/page/weapon-mesh.ts'
import { weaponPose } from '../../engine/page/weapon-pose.ts'
import { createAnimInstance, crowdVariety } from '../characters/character-anim.ts'
import { CHAR_INST_WGSL, CHAR_WGSL } from '../characters/characters-wgsl.ts'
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
    p!.nearEye!.off = far(t)
    return page.render(p, { ...view, eye: off.map((v, a) => head[a] + v * k) as V3 }, t)
  }
  const c = course({ fps: hz, render: { render: moved, treads: page.treads } } as never)
  c.pose.pitch = -0.1
  let out = 0, changes = 0, was = false, n = 0
  for (let i = 0; i < 9 * hz; i++) {
    // (Gone for how near the eye is to the head they come and go by degrees: what is counted is the near edge's own.)
    const { hidden, t } = c.step(keys), cut = c.me.figure.nearEye!.cut
    if (t < 1) continue
    if (n++ && cut !== was) changes++
    was = cut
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

// What they carry is drawn by as much as they are: none of it when they are gone for how near the eye is to the head, though the picture would cut nothing of them, and no
// more of it while they come and go. And whoever fires, or hangs something on them, is told so in the same frame.
const packs = createPack()
for (const [what, gap, hz, pitch, tool, ads, seconds, keys, yaw] of [
  ['the rifle aimed, backed away from', 32, 30, -0.65, 'ak47', true, 5, (t) => t >= 1 && t < 2.6 ? ['KeyS'] : [], () => 0], ['the launcher lowered', 4, 60, -0.85, 'rocket', false, 4, () => [], () => 0],
  ['the jetpack, turning', 4, 30, -0.45, null, false, 8, () => [], (t) => t], ['the launcher lowered, looking down', 4, 60, -1.1, 'rocket', false, 4, () => [], (t) => 0.5 * Math.sin(1.5 * t)],
] as [string, number, number, number, 'ak47' | 'rocket' | null, boolean, number, (t: number) => string[], (t: number) => number][]) {
  const c = course({ fps: hz, floor: 400, render: page, blocks: wall(gap) } as never), tracker = createWeaponAnimTracker(), from = c.pose.yaw
  if (!tool) {
    c.me.packed = true
    page.folk.mounts = () => {
      packs.step(1 / hz, c.me.chest, { on: false, cruising: 0, boosting: 0, throttle: 0, charge: 1, bank: 0, stalled: 0 } as never)
      for (const part of packs.mounts) part.fade = c.me.figure.nearEye?.fade
      return packs.mounts
    }
  }
  let gone = 0, alone = 0, told = 0, half = 0, off = 0, whole = 0
  for (let i = 0; i < seconds * hz; i++) {
    const t = i / hz
    c.pose.pitch = pitch; c.pose.yaw = from + yaw(t)
    if (tool) gun(c, tool, ads, tracker, t, 1 / hz)
    const r = c.step(keys(t)), gear = page.uploads.get('weapon hand frames'), body = r.drawn?.outModel[36] ?? 0
    if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (t < 0.5) continue
    const seen = gear ? gear[12]! > 1 ? 2 - gear[12]! : 1 : 0
    if (body <= 0) { gone++; if (gear) alone++; if (c.me.visible || c.me.handR || c.me.chest) told++ }
    else if (body < 1) { half++; off = Math.max(off, Math.abs(seen - body)) } else if (gear) whole++
  }
  page.folk.mounts = undefined as never
  check(gone > 0 && !alone && !told && off < 1e-5, `${what}, by a wall ${gap} cells behind, ${hz} Hz: gone in ${gone} frames, with something they carry still there in ${alone} and told as there in ${told}; ${half} frames half drawn, what they carry by ${off.toFixed(2)} otherwise (${whole} whole)`)
}

// Out of sight by a wall, and then drawn by something else, as getting into a car is, or put somewhere else: out in the open again they are there, and do not come in from that wall.
for (const way of ['a car entered', 'the first person'] as const) {
  const c = course({ fps: 30, floor: 400, render: page, blocks: wall(4) } as never)
  c.pose.pitch = -0.3
  let r = c.step([]), lost = false
  for (let i = 0; i < 60; i++) { r = c.step([]); lost ||= r.hidden }
  const was = r.hidden, feet = c.me.feet!.at, entry = { at: [...feet], yaw: c.me.feet!.yaw, walking: 0, running: 0, pace: 0, stride: 0, enclosed: false, seatBlend: 0 }
  c.put(wall(4), 0)
  if (way === 'a car entered') c.me.carEntryPose = entry as never
  else c.me.view = 'head'
  for (let i = 0; i < 45; i++) c.step([])
  c.me.carEntryPose = null; c.me.view = 'behind'
  let least = Infinity, n = 0
  for (let i = 0; i < 60; i++) { r = c.step(['KeyW']); if (c.me.back >= 9) { n++; least = Math.min(least, r.drawn?.outModel[36] ?? 0) } }
  check(was && n > 30 && least === 1, `hidden by a wall (${was}), then ${way}, then walking in the open: drawn by at least ${least.toFixed(2)} in ${n} frames`)
}

// How much of a pixel the character shader draws, by its own words: of the player while they may be drawn all of it, head and torso and arms, from a little farther out than
// the corner of the near plane, and none of what that plane could cut. Of everybody else what it was: they fade from 8.5 cells to 2, as nothing hides them in time.
{
  const fields = [...CHAR_INST_WGSL.replace(/\/\/.*/g, '').matchAll(/(\w+): (mat4x4f|u32|f32)/g)], at: Record<string, number> = {}
  let words = 0
  for (const [, name, type] of fields) { at[name] = words; words += type === 'mat4x4f' ? 16 : 1 }
  const line = CHAR_WGSL.match(/let shown = (.*);/)![1]!.replace(/instances\[in\.slot\]\.(\w+)/g, 'inst[at.$1]').replace('length(in.worldPos - u.eye)', 'd').replace('max(', 'Math.max(')
  const shown = new Function('inst', 'd', 'at', 'cameraNearDitherFade', `return ${line}`) as (...of: unknown[]) => number
  const smooth = (d: number, end: number, start: number) => { const k = Math.max(0, Math.min(1, (d - end) / (start - end))); return k * k * (3 - 2 * k) }
  check(/return smoothstep\(fadeEnd, fadeStart, camDist\);/.test(CHAR_WGSL) && words === 44, `the shader's fade is the one read here, and a figure is ${words} numbers`)
  const c = course({ fps: 60, render: page } as never), eye = (off: number, aspect = 16 / 9, away = 1) => {
    const r = c.step([]), p = r.p as unknown as Person, view = viewOf(c.pose, aspect), head = [p.at[0], p.at[1] + 16.5, p.at[2]], from = view.eye.map((v, a) => v - head[a]), k = off / Math.hypot(...from)
    p.nearEye!.close = off < 9; p.nearEye!.off = off
    return page.render(p, { ...view, up: view.up as V3, right: view.right.map((v) => v * away) as V3, forward: view.forward.map((v) => v * away) as V3, eye: from.map((v, a) => head[a] + v * k) as V3 }, r.t, [aspect * 720, 720])?.outModel
  }
  const corner = (aspect: number) => Math.hypot(1, Math.tan(35 * PI / 180), Math.tan(35 * PI / 180) * aspect)
  for (const aspect of [9 / 19.5, 16 / 9, 32 / 9]) {
    let least = Infinity, cut = 0, n = 0
    for (let i = 0; i < 60; i++) {
      const inst = eye(4 + i % 46 / 10, aspect)
      if (!inst || i < 15) continue
      n++
      for (let d = corner(aspect) + 0.81; d < 12; d += 0.1) least = Math.min(least, shown(inst, d, at, smooth))
      for (let d = 1; d <= corner(aspect); d += 0.05) cut = Math.max(cut, shown(inst, d, at, smooth))
    }
    check(n > 20 && least === 1 && cut === 0, `the player with the eye 4 to 8.5 cells off, a picture ${aspect.toFixed(2)} wide for its height: solid from ${(corner(aspect) + 0.8).toFixed(1)} cells out (least ${least.toFixed(2)}), nothing of them where the near plane could cut (${cut.toFixed(2)})`)
  }
  // (Looked away from, as nothing of them is cut then, and they are not hidden.)
  const near = [2.3, 2].map((off) => { for (let i = 0; i < 90; i++) eye(off, 16 / 9, -1); return eye(off, 16 / 9, -1)?.[at.fade!] ?? 0 })
  check(near.every((v) => v < 0.15), `with the eye at 2.3 and 2 cells from their head they are as good as gone (${near.map((v) => v.toFixed(2)).join(', ')})`)
  eye(1); let back: number[] = []
  for (let i = 0; i < 60; i++) { const inst = eye(6); if (inst) back.push(inst[at.fade!]!) }
  const whole = back.indexOf(1)
  check(back[0]! < 0.3 && whole > 5 && whole < 12 && back.every((v, i) => !i || v >= back[i - 1]!), `back in sight they come in over ${whole} frames at 60 Hz, from ${back[0]?.toFixed(2)}`)
  const other = page.render({ at: [700, 513, 4060], seed: 99, yaw: 0, avatar: player!.name }, { ...viewOf({ x: 70, y: 53, z: 410, yaw: 0, pitch: -0.1 }) } as never, 99)?.outModel
  let off = 0
  if (other) for (let d = 0.5; d < 12; d += 0.1) off = Math.max(off, Math.abs(shown(other, d, at, smooth) - smooth(d, 2, 8.5)))
  check(Boolean(other) && off < 1e-6, `somebody else fades from 8.5 cells to 2 as before (off by ${off.toFixed(6)})`)
}

// A body whose corners were dropped before anybody took its boxes: nothing is known of it, so it is left out as soon as the eye is close.
{
  const bare = { ...player!, nodes: [...player!.nodes], staticVertices: new Float32Array(0), skinWeights: new Uint16Array(0), skinJoints: new Uint16Array(0) } as NonNullable<typeof player>
  const near = { close: true, hidden: false, fade: 1, cut: false, clear: NaN, shown: -Infinity, wait: 0, back: -Infinity, off: 5 }
  check(stepNearEye(near, createAnimInstance(bare, crowdVariety(1, bare.name, true)), {} as Person, [0, 0, 0], viewOf({ x: 0, y: 0, z: 100, yaw: 0, pitch: 0 }), 1),
    'a body with nothing known of its shape is left out with the eye close')
}

console.log(failures.length ? `near-eye: ${failures.length} failed` : 'near-eye: ok')
process.exit(failures.length ? 1 : 0)

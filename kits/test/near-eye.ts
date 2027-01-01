// The player's own figure with the eye close behind its head (#3165), through the page's own renderers (motion/renderer.ts): loaded, put on, its corners dropped once
// they are uploaded, and one body after another. Left out of the picture while its near edge would cut them open (near-eye.ts), and else drawn. What is cut is asked
// of the pose the renderer uploads, by the body's own triangles, which near-eye.ts does not read.
//
//   node kits/test/near-eye.ts
import { course, viewOf } from './motion/course.mjs'
import { player, roster } from './motion/cast.mjs'
import { cutOpen } from './motion/cut-open.ts'
import { gearRule } from './motion/gear-rule.ts'
import * as page from './motion/renderer.ts'
import { createPack } from '../../engine/page/jetpack-pack.ts'
import { createWeaponAnimTracker } from '../../engine/page/people.ts'
import { WEAPON_MESHES } from '../../engine/page/weapon-mesh.ts'
import { weaponPose, weaponWorks } from '../../engine/page/weapon-pose.ts'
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
function gun(c: Course, tool: keyof typeof WEAPON_MESHES, ads: boolean, tracker: ReturnType<typeof createWeaponAnimTracker>, t: number, dt: number, fireAge = Infinity, lit = false) {
  const from = (c.me.feet?.at ?? [0, 0, 0]) as V3, { yaw, pitch } = c.pose, way: V3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const { anim } = tracker.step({ tool, fireAge, ads, dt, hasSkinnedPlayer: true } as never), target = from.map((v, k) => v + (k === 1 ? 15 : 0) + way[k] * 240) as V3
  const action = { tool, now: t, saberIgnited: lit && tool === 'saber', saberSwinging: false, saberSwingT: -1, saberSwingSide: 1, saberSwingTime: 0.2, saberRecoverTime: 0.2, laserFiring: lit && tool === 'laser', lastFireTool: tool, lastFireAge: fireAge }
  c.me.weapon = { ...weaponPose(action as never, from, c.me.feet?.yaw ?? 0, way, target, t, ads), model: WEAPON_MESHES[tool], shoulder: ads, ads, anim: anim ?? undefined, works: weaponWorks(action as never) } as never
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

// What they wear and carry goes when less than half of them is drawn and is back when three quarters have been for a while (gear-rule.ts), so that it does not come and go, and
// whoever fires or hangs something on them is told so in the same frame. It is a ghost's by as much as its bearer is, and by nothing else. (Last: how often it may change.)
const packs = createPack()
const swings = (t: number) => 0.5 * Math.sin(1.5 * t), none = () => 0
const sways = (about: number, by: number) => (t: number) => about + by * Math.sin(5 * t), drifts = sways(-0.915, 0.02)
for (const [what, gap, hz, pitch, tool, ads, seconds, keys, yaw, ghost = 0, may = Infinity] of [
  ['the jetpack, the look drifting', 4, 30, -0.8, null, false, 6, () => [], drifts, 0, 0], ['the jetpack, the look drifting', 4, 60, -0.8, null, false, 6, () => [], drifts, 0, 0],
  // (From under a half to over three quarters and back, by how the body swings: once back and there, or not at all. With no wait it was 8, 9, 9, 4, 9 and 9 times.)
  ...[30, 60, 120].map((hz) => ['the jetpack, the look drifting farther round', 4, hz, -0.8, null, false, 6, () => [], sways(-0.926, 0.02), 0, hz === 30 ? 0 : 1]),
  ['the launcher lowered, the look swinging', 4, 30, -0.9, 'rocket', false, 6, () => [], sways(-0.95, 0.25), 0, 2],
  // (The worst of 18,000 places by a wall with no more than 0.2 s to wait: 7 and 9 times.)
  ['the jetpack, the look drifting a little farther', 4, 30, -0.8, null, false, 6, () => [], sways(-0.94, 0.02), 0, 3], ['the launcher lowered, the look swinging over the shoulder', 5, 30, -0.2, 'rocket', false, 6, () => [], sways(-1.14, 0.25), 0, 3],
  ['the rifle aimed, backed away from', 32, 30, -0.65, 'ak47', true, 5, (t) => t >= 1 && t < 2.6 ? ['KeyS'] : [], none], ['the launcher lowered', 4, 60, -0.85, 'rocket', false, 4, () => [], none],
  ['the launcher lowered, looking about', 4, 60, -1.1, 'rocket', false, 4, () => [], swings], ['the jetpack, turning', 4, 30, -0.45, null, false, 8, () => [], (t) => t],
  ['a ghost with the launcher, looking about', 4, 60, -1.1, 'rocket', false, 6.5, () => [], swings, 1, 0], ['a ghost with the jetpack, turning', 4, 30, -0.45, null, false, 8, () => [], (t) => t, 1],
  ['half a ghost with the jetpack, looking about', 4, 60, -1.1, null, false, 6.5, () => [], swings, 0.5],
  ['the rifle, sprinted away with', 4, 60, -0.1, 'ak47', false, 4, (t) => t >= 1 ? ['KeyW', 'ShiftLeft'] : [], none, 0, 1], ['the launcher, sprinted away with', 4, 60, -0.1, 'rocket', false, 4, (t) => t >= 1 ? ['KeyW', 'ShiftLeft'] : [], none, 0, 1],
] as [string, number, number, number, 'ak47' | 'rocket' | null, boolean, number, (t: number) => string[], (t: number) => number, number?, number?][]) {
  const c = course({ fps: hz, floor: 400, render: page, blocks: wall(gap) } as never), tracker = createWeaponAnimTracker(), from = c.pose.yaw
  page.folk.ownGhost = () => ghost
  if (!tool) {
    c.me.packed = true
    page.folk.mounts = () => {
      packs.step(1 / hz, c.me.chest, { on: false, cruising: 0, boosting: 0, throttle: 0, charge: 1, bank: 0, stalled: 0 } as never)
      for (const part of packs.mounts) part.ghost = ghost
      return packs.mounts
    }
  }
  let most = 0, under = 0, alone = 0, without = 0, told = 0, other = 0, changes = 0, was: boolean | null = null
  const rule = gearRule(), at: number[] = []
  for (let i = 0; i < seconds * hz; i++) {
    const t = i / hz
    c.pose.pitch = pitch; c.pose.yaw = from + yaw(t)
    if (tool) gun(c, tool, ads, tracker, t, 1 / hz)
    const r = c.step(keys(t)), gear = page.uploads.get('weapon hand frames'), body = r.drawn?.outModel[36] ?? 0
    const there = rule(body, r.t, Boolean(tool && c.me.figure.weaponAnim?.transition))
    if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (t < 0.5) continue
    if (was !== null && was !== Boolean(gear)) { changes++; at.push(t) }
    was = Boolean(gear)
    if (there) { most++; if (!gear) without++ } else { under++; if (gear) alone++ }
    if (c.me.visible !== body > 0 || Boolean(c.me.chest) !== there || Boolean(c.me.handR) !== (there || body > 0.9999)) told++
    for (let k = 12; gear && k < gear.length; k += 16) if (Math.abs(gear[k]!) !== ghost) other++
  }
  page.folk.mounts = page.folk.ownGhost = undefined as never
  const most2 = Math.max(0, ...at.map((from) => at.filter((t) => t >= from && t <= from + 1).length))
  check(under > 0 && most2 <= 2 && !alone && !without && !told && !other && (may === 1 ? changes === 1 : changes <= may), `${what}, by a wall ${gap} cells behind, ${hz} Hz: of ${under} frames with too little of them drawn ${alone} with what they carry, of ${most} others ${without} without, ${changes} changes, ${most2} within a second; told otherwise in ${told}, drawn as another ghost than they are ${other} times`)
}

// Shot as soon as they are solid again, with the gun not back yet: the round is from the hand, and the gun is there in the next frame. Not shot, it is half a second later, and so it is aimed.
for (const [what, ads, shoots] of [['the rifle, not fired', false, false], ['the rifle aimed, not fired', true, false], ['the rifle fired', false, true], ['the rifle aimed and fired', true, true]] as const) {
  const hz = 60, c = course({ fps: hz, floor: 400, render: page, blocks: wall(4) } as never), tracker = createWeaponAnimTracker()
  c.pose.pitch = -0.1
  let solid = -1, hand = false, came = -1, under = 0
  for (let i = 0; i < 4 * hz && came < 0; i++) {
    const t = i / hz
    gun(c, 'ak47', ads, tracker, t, 1 / hz, shoots && solid >= 0 ? (i - solid) / hz : Infinity)
    const r = c.step(t >= 1.5 ? ['KeyW', 'ShiftLeft'] : []), body = r.drawn?.outModel[36] ?? 0, gear = Boolean(page.uploads.get('weapon hand frames'))
    if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (t < 1) continue
    if (body < 0.5) under++
    if (solid < 0 && under && body > 0.9999) { solid = i; hand = Boolean(c.me.handR) && !gear }
    if (solid >= 0 && gear) came = i - solid
  }
  check(hand && (shoots ? came === 1 : came > 20 && came <= 30), `hidden by a wall with ${what}: a shot is from the hand as soon as they are solid (${hand}), and the gun is there ${came} frames later at 60 Hz`)
}

// What gives off light is not seen without what it comes from: a beam held on, a lit blade, the flames of a jetpack. Run or flown away from the wall with, they are back as soon as the body is solid.
// (Jumping too: in the air a body has no `weaponAnim`.)
for (const [what, jumps] of [['laser', false], ['laser', true], ['saber', false], ['jetpack', false]] as const) for (const hz of [30, 60, 120]) {
  const c = course({ fps: hz, floor: 400, render: page, blocks: wall(4) } as never), tracker = createWeaponAnimTracker(), jet = what === 'jetpack'
  c.pose.pitch = -0.1
  if (jet) {
    c.me.lift = 'jet'; c.me.packed = true
    page.folk.mounts = () => { packs.step(1 / hz, c.me.chest, c.me.jet); return packs.mounts }
  }
  let bare = 0, solid = 0, gone = 0
  for (let i = 0; i < 3.5 * hz; i++) {
    const t = i / hz
    if (jet && i === Math.round(1.5 * hz)) c.me.fly()
    if (!jet) gun(c, what, false, tracker, t, 1 / hz, Infinity, true)
    const r = c.step(t >= 1.5 ? ['KeyW', 'ShiftLeft', ...(jumps && t < 1.6 ? ['Space'] : [])] : []), body = r.drawn?.outModel[36] ?? 0, gear = Boolean(page.uploads.get('weapon hand frames'))
    if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (t < 1) continue
    if (!gear) gone++
    if (body > 0.9999 && (!jet || c.me.jet.on)) { solid++; if (!gear) bare++ }
    // (The hand is what a beam and a blade are drawn from, and the chest is what the flames are.)
    else if (!gear && (jet ? c.me.chest : c.me.handR)) bare++
  }
  page.folk.mounts = undefined as never
  check(gone > 0 && solid > hz / 2 && !bare, `hidden by a wall with the ${what} ${jet ? 'lit' : 'on'} and then away from it${jumps ? ', jumping' : ''}, ${hz} Hz: solid in ${solid} frames, and its light there without it in ${bare}`)
}
// And swung to and fro by that wall with a beam or a blade on, they come and go no more often than the body itself, from less than half of it to all of it: on a small drift three times at the most.
for (const tool of ['laser', 'saber'] as const) for (const [gap, pitch, about, by] of [[4, -0.8, -0.926, 0.02], [4, -0.8, -0.94, 0.02], [4, -0.9, -0.95, 0.25], [5, -0.2, -1.14, 0.25]] as const) for (const hz of [30, 60, 120]) {
  const c = course({ fps: hz, floor: 400, render: page, blocks: wall(gap) } as never), tracker = createWeaponAnimTracker(), yaw = sways(about, by), at: number[] = []
  let was: boolean | null = null, there = true, swings = 0
  for (let i = 0; i < 6 * hz; i++) {
    const t = i / hz
    c.pose.pitch = pitch; c.pose.yaw = yaw(t)
    gun(c, tool, false, tracker, t, 1 / hz, Infinity, true)
    const body = c.step([]).drawn?.outModel[36] ?? 0, stood = there
    there = there ? body >= 0.5 : body > 0.9999
    if (t >= 0.5 && there !== stood) swings++
    const gear = Boolean(page.uploads.get('weapon hand frames'))
    if (i % 10 === 0) await new Promise((resolve) => setImmediate(resolve))
    if (t >= 0.5 && was !== null && was !== gear) at.push(t)
    was = gear
  }
  const most = Math.max(0, ...at.map((from) => at.filter((t) => t >= from && t <= from + 1).length))
  check(by < 0.1 ? at.length <= 3 && most <= 2 : at.length <= swings + 1 && most <= 3, `the ${tool} on, by a wall ${gap} cells behind, the look swinging by ${by} about ${about}, ${hz} Hz: ${at.length} changes, ${most} within a second, and the body's own ${swings}`)
}

// Out of sight by a wall, and then drawn by something else, as getting into a car is, or put somewhere else: out in the open again they are there, and do not come in from that wall.
for (const way of ['a car entered', 'the first person', 'put 10.1 m ahead', 'put 25 m ahead'] as const) {
  const moved = way.startsWith('put') ? parseFloat(way.slice(4)) * 10 : 0
  const c = course({ fps: 30, floor: 400, render: page, blocks: wall(3) } as never)
  c.pose.pitch = -0.1
  let r = c.step([])
  for (let i = 0; i < 60; i++) r = c.step([])
  const was = r.hidden, { at: feet, yaw } = c.me.feet!
  if (moved) c.me.standAt([feet[0]!, feet[1]!, feet[2]! - moved])
  else {
    c.put(wall(3), 0)
    if (way === 'a car entered') c.me.carEntryPose = { at: [...feet], yaw, walking: 0, running: 0, pace: 0, stride: 0, enclosed: false, seatBlend: 0 } as never
    else c.me.view = 'head'
    for (let i = 0; i < 45; i++) c.step([])
    c.me.carEntryPose = null; c.me.view = 'behind'
  }
  let least = Infinity, n = 0, bare = 0
  for (let i = 0; i < 60; i++) { r = c.step(moved ? [] : ['KeyW']); if (c.me.back >= 9 && c.me.feet) { n++; if (!c.me.chest || !c.me.figure.nearEye!.gear) bare++; least = Math.min(least, r.drawn?.outModel[36] ?? 0) } }
  check(was && n > 30 && least === 1 && !bare, `hidden by a wall (${was}), then ${way}, then in the open: drawn by at least ${least.toFixed(2)} in ${n} frames, ${bare} of them without what they wear`)
}
{
  const c = course({ fps: 30, floor: 400, render: page, blocks: wall(3) } as never)
  c.pose.pitch = -0.1
  for (let i = 0; i < 60; i++) c.step([])
  const near = c.me.figure.nearEye!, was = near.hidden && near.cut
  c.me.walk(false)
  check(was && !near.hidden && !near.cut && near.fade === 1 && Number.isNaN(near.clear), `hidden by a wall (${was}) and off their feet: nothing of it is kept for when they are on them again`)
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
  const near = { close: true, hidden: false, fade: 1, gear: true, enough: NaN, geared: -Infinity, gearWait: 0, cut: false, clear: NaN, shown: -Infinity, wait: 0, back: -Infinity, off: 5 }
  check(stepNearEye(near, createAnimInstance(bare, crowdVariety(1, bare.name, true)), {} as Person, [0, 0, 0], viewOf({ x: 0, y: 0, z: 100, yaw: 0, pitch: 0 }), 1),
    'a body with nothing known of its shape is left out with the eye close')
}

console.log(failures.length ? `near-eye: ${failures.length} failed` : 'near-eye: ok')
process.exit(failures.length ? 1 : 0)

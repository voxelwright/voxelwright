// The eye behind someone climbing or leaping, through the real `person()` on the course (the built core, the recordings as they are), so that it
// is `person.ts` that says what is a climb (#3096): one on foot, where nothing is looked ahead along; not a leap, and not one a car carries, where
// the head goes on at a run or at the car's speed and looking ahead is what keeps the eye from jumping past a wall. And behind someone who backs
// into a wall that stands aslant (#3165). `footEye` on its own is in `engine/test/person-camera.mjs`.
//
//   node kits/test/person-camera-course.ts
import { course, outline, viewOf } from './motion/course.mjs'
import { player, roster } from './motion/cast.mjs'
import { cutOpen } from './motion/cut-open.ts'
import { stepNearEye } from '../characters/near-eye.ts'
import type { NearEye } from '../../engine/page/character-renderer.ts'

const PI = Math.PI, failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
// The frames of `take`, and of the half second after it, with nobody drawn, and the eye's worst jump in them (m). The eye looks `look`, and once
// the runner is past `behind` a wall is put up there.
const through = (fps, { look = 0, behind = 0, ...o }, keys, take, seconds) => {
  const c = course({ fps, ...o }), eyes: number[][] = []
  c.pose.yaw = look
  let last = { at: [0, 0, 0], t: 0 } as ReturnType<typeof c.step>, to = -1, undrawn = 0, jerk = 0, built = false
  for (let i = 0; i < seconds * fps; i++) {
    last = c.step(keys(last))
    if (behind && !built && last.at[2] > behind + 6) { c.put([[-60, 0, behind - 4, 60, 60, behind]]); built = true }
    eyes.push([c.pose.x * 10, c.pose.y * 10, c.pose.z * 10])
    if (last.take === take) to = i
    if (to < 0 || i > to + fps / 2) continue
    if (last.hidden) undrawn++
    jerk = Math.max(jerk, Math.hypot(...eyes[i].map((v, a) => v - 2 * eyes[i - 1][a] + eyes[i - 2][a])) / 10)
  }
  return { undrawn, jerk, did: to >= 0 }
}
const said = (r) => `${r.did ? '' : 'NOT DONE, '}${r.undrawn} undrawn, jerk ${r.jerk.toFixed(3)} m`
// Against a wall from a stand, with another close behind the eye.
for (const h of [25, 32]) {
  const r = through(60, { behind: 80, blocks: [[-60, 0, 100, 60, h, 200]] }, (x) => (x.take ? [] : x.t < 3.2 ? ['KeyW'] : ['KeyW', 'Space']), 'wallClimb', 6)
  check(r.did && !r.undrawn && r.jerk < 0.1, `course: a wall ${h} cells high climbed from a stand: ${said(r)}`)
}
// A leap from roof to roof seen from the side, past a wall on the eye's side.
const leaps = (x) => ['KeyA', 'ShiftLeft', ...(x.at[2] > 60 && x.at[2] < 104 ? ['Space'] : [])]
// A bus or a cable car climbed, which drives off sideways at 60 cells a second as the climb begins, past a wall by the road.
const driven = (t) => { const u = Math.max(0, t - 1.9), gone = u < 0.5 ? 60 * u * u : 60 * (u - 0.25); return [{ rows: outline('cable-car'), at: [gone, 0, 135], heading: PI / 2, vel: 60 * Math.min(1, u * 2) }] }
const jumps = (x) => (x.take ? [] : ['KeyW', 'ShiftLeft', ...(x.at[2] > 100 && x.at[1] < 2 ? ['Space'] : [])])
for (const [fps, most, carried] of [[30, 0.1, 0.35], [60, 0.05, 0.18], [120, 0.03, 0.09]]) {
  const leap = through(fps, { look: PI / 2, floor: 100, blocks: [[-60, -30, 145, 60, 0, 300], [-34, -30, 130, -14, 60, 300]] }, leaps, 'leap', 3)
  check(leap.did && !leap.undrawn && leap.jerk < most, `course: a leap past a wall at ${fps} Hz: ${said(leap)} (under ${most})`)
  const car = through(fps, { blocks: [[30, 0, 20, 60, 60, 80]], cars: driven }, jumps, 'wallClimb', 5)
  check(car.did && !car.undrawn && car.jerk < carried, `course: a climb on a car that drives past a wall at ${fps} Hz: ${said(car)} (under ${carried})`)
}
// A wall close behind, looked from down to up (#3165): whoever is drawn with the eye within 9 cells of the head is not cut open by the picture's near edge, whatever they
// do, and is drawn some of the time. Body 15 is the one modelled lying down.
const aside = (t: number) => (Math.floor(t / 0.9) % 2 ? 'KeyD' : 'KeyA')
const DOES: [string, number, number, (t: number) => string[], number?][] = [
  ['standing', 4, 30, () => []], ['standing', 4, 60, () => []], ['turning', 5, 30, () => [], 1.2], ['running aside', 6, 30, (t) => [aside(t), 'ShiftLeft']],
  ['jumping aside', 8, 30, (t) => [aside(t), ...(t % 0.9 < 0.1 ? ['Space'] : [])]], ['jumping aside', 8, 60, (t) => [aside(t), ...(t % 0.9 < 0.1 ? ['Space'] : [])]], ['crouched', 6, 30, () => ['KeyC']],
]
for (const body of [undefined, 'resident-08', 'resident-15']) for (const [what, gap, hz, keys, turns = 0] of DOES) {
  const asset = (body ? roster.find((a) => a.name.startsWith(body)) : player)!, c = course({ fps: hz, floor: 400, asset, blocks: [[-119, 0, -gap - 4, 119, 90, -gap]] as never }), cut = cutOpen(asset)
  let near = 0, drawn = 0, open = 0
  for (let i = 0; i < 5 * hz; i++) {
    const t = i / hz
    c.pose.pitch = Math.max(-1.3, Math.min(1.3, -1.3 + 2.6 * (t - 0.5) / 4)); c.pose.yaw = turns * Math.sin(1.5 * t)
    const r = c.step(keys(t))
    if (t < 0.5 || c.me.back >= 9) continue
    near++
    if (r.hidden) continue
    drawn++
    if (cut(r.inst, r.anchor, viewOf(c.pose))) open++
  }
  check(near > 20 && drawn > 0 && !open, `course: ${body ?? 'the player'} ${what} by a wall ${gap} cells behind, ${hz} Hz: drawn in ${drawn} of ${near} frames with the eye close, cut open in ${open}`)
}
// The eye on its own way from the head at a distance of our own (cells), for eight seconds (#3165). Kept 8.5 off by a shop front after a run back, standing or crouched, they are drawn, and
// at a hand's breadth they are not. And an eye that swings to and fro beside a wall, as the look drifts, does not have them come and go (by lines at 6 and 6.5 cells
// they did, at every swing): out of sight, back once at the most, and out again.
for (const hz of [30, 60]) for (const [what, keys, far, drawn] of [
  ['8.5 cells off', [], () => 8.5, true], ['8.5 cells off, crouched', ['KeyC'], () => 8.5, true], ['1.5 cells off', [], () => 1.5, false],
  ['from 5.96 to 6.71 cells off and back', [], (t) => 6.335 + 0.375 * Math.sin(4 * PI * t), true], ['from 3.1 to 6.7 cells off and back', [], (t) => 4.9 + 1.8 * Math.sin(2 * PI * t), null],
] as [string, string[], (t: number) => number, boolean | null][]) {
  const c = course({ fps: hz }), near: NearEye = { close: true, hidden: false, clear: NaN, shown: -Infinity, wait: 0 }
  c.pose.pitch = -0.1
  let out = 0, changes = 0, was = false, n = 0
  for (let i = 0; i < 9 * hz; i++) {
    const r = c.step(keys), head = [...c.me.figure.at], view = viewOf(c.pose), t = i / hz
    if (t < 1) continue
    head[1] += keys.length ? 11.3 : 16.5
    const off = view.eye.map((v, a) => v - head[a]), k = far(t) / Math.hypot(...off)
    const hidden = stepNearEye(near, r.inst, r.p!, r.anchor, { ...view, eye: off.map((v, a) => head[a] + v * k) }, t)
    if (n++ && hidden !== was) changes++
    was = hidden
    if (hidden) out++
  }
  check(changes <= (drawn === null ? 3 : 0) && (drawn === null || out === (drawn ? 0 : n)), `course: standing with the eye ${what}, ${hz} Hz: undrawn in ${out} of ${n} frames, ${changes} changes`)
}
// A seat given up with the eye close by: back on their feet, and drawn (#3165: left out while the eye was near, they never came off it).
{
  const c = course({ fps: 60, blocks: [[-119, 0, -12, 119, 90, -8]] as never }), step = (n: number) => { let r = c.step(); for (let i = 1; i < n; i++) r = c.step(); return r }
  step(60)
  const at = [...c.me.figure.at] as [number, number, number], sat = c.me.sit([at[0] + 3, at[1], at[2]], c.pose.yaw)
  step(60); c.me.emote(null)
  const r = step(90), stands = r.p as unknown as { at: number[] }, off = Math.hypot(stands.at[0] - at[0], stands.at[2] - at[2])
  check(sat && c.me.back < 9 && !r.hidden && off < 0.1, `course: up from a seat with the eye ${c.me.back.toFixed(1)} cells off: ${r.hidden ? 'not ' : ''}drawn, ${off.toFixed(2)} cells from where they stand`)
}
// Backing at a sprint along and into a wall that stands aslant, its end 1.2 and 2.5 m from the way gone. A first try at #3165 had the eye jump 1.4 m here, or
// lose the runner. No more frames with nobody drawn or with something between the eye and the head than before that, and no longer way gone by the eye in a
// frame (m, and 1 cm): what was measured then, not what is good. Near the end at 30 Hz nobody is drawn for 0.7 s.
for (const [hz, end, most] of [[30, 12, [21, 0, 0.334]], [30, 25, [0, 0, 0.301]], [60, 12, [0, 0, 0.145]]] as [number, number, number[]][]) {
  const blocks = Array.from({ length: 55 - end }, (_, i) => [end + i, 0, -47 - end - i, end + i + 1, 60, -44 - end - i]), c = course({ fps: hz })
  c.put(blocks)
  c.pose.yaw = -PI / 4; c.pose.pitch = -0.1
  let undrawn = 0, behind = 0, step = 0, t = 0, was: number[] | null = null
  for (let i = 0; i < 2 * hz; i++) {
    const r = c.step(t < 0.3 ? [] : ['KeyS', 'KeyA', 'ShiftLeft']), eye = [c.pose.x * 10, c.pose.y * 10, c.pose.z * 10], head = [...c.me.figure.at]
    t = r.t; head[1] += 16.5
    if (r.hidden) undrawn++
    if (Array.from({ length: 201 }, (_, k) => head.map((v, a) => Math.floor(v + (eye[a] - v) * k / 200))).some(([x, y, z]) => c.core.world_kind(x, y, z) & 15)) behind++
    // (Not the first frame, which puts the eye there.)
    if (was && i > 1) step = Math.max(step, Math.hypot(...eye.map((v, a) => v - was![a])) / 10)
    was = eye
  }
  check(undrawn <= most[0] && behind <= most[1] && step <= most[2] + 0.01, `course: backing into a wall aslant, its end ${end / 10} m off, ${hz} Hz, no worse than it was: ${undrawn} frames undrawn (${most[0]}), ${behind} behind something (${most[1]}), ${step.toFixed(3)} m in a frame (${most[2]})`)
}
// Sprinting backwards, from under an awning or in the open, a quarter turn in 0.22 s at 2.7 s and off to the side along a wall 1.3 m away (#3165). The eye is asked
// 9.9 cells from the head, and came in from 54 with so much speed that in uneven frames it coasted on over the 9 where nobody is drawn, for a second: in the
// open before #3165 too, and under the awning once the eye came out from it again.
const eased = (u: number) => { const k = Math.max(0, Math.min(1, u)); return k * k * k * (k * (k * 6 - 15) + 10) }
for (const [when, dts] of [['17, 67, 17 and 50 ms', [1 / 60, 1 / 15, 1 / 60, 1 / 20]], ['30 Hz', [1 / 30]], ['60 Hz', [1 / 60]]] as [string, number[]][]) for (const awning of [true, false]) {
  const c = course()
  c.put([...(awning ? [[-20, 21, 44, 30, 24, 64]] : []), [-100, 0, 229, -13, 60, 324]])
  c.pose.yaw = PI; c.pose.pitch = -0.4
  let undrawn = 0, near = Infinity, inside = 0
  for (let i = 0, t = 0; t < 5; i++) {
    const dt = dts[i % dts.length]
    c.pose.yaw = PI - PI / 2 * eased((t + dt - 2.7) / 0.22)
    const r = c.step([t + dt > 2.81 ? 'KeyA' : 'KeyS', 'ShiftLeft'], [0, 0], dt)
    t = r.t
    if (t < 2.65) continue
    if (r.hidden) undrawn++
    near = Math.min(near, c.me.back)
    if (c.core.world_kind(Math.floor(c.pose.x * 10), Math.floor(c.pose.y * 10), Math.floor(c.pose.z * 10)) & 15) inside++
  }
  check(!undrawn && near >= 9 && !inside, `course: backwards ${awning ? 'from under an awning' : 'in the open'}, a turn and along a wall, ${when}: ${undrawn} frames undrawn, nearest ${near.toFixed(1)} cells, ${inside} in a wall`)
}

console.log(failures.length ? `person-camera-course: ${failures.length} failed` : 'person-camera-course: ok')
process.exit(failures.length ? 1 : 0)

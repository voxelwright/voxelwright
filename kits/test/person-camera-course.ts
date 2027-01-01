// The eye behind someone climbing or leaping, through the real `person()` on the course (the built core, the recordings as they are), so that it
// is `person.ts` that says what is a climb (#3096): one on foot, where nothing is looked ahead along; not a leap, and not one a car carries, where
// the head goes on at a run or at the car's speed and looking ahead is what keeps the eye from jumping past a wall. `footEye` on its own is in
// `engine/test/person-camera.mjs`.
//
//   node kits/test/person-camera-course.ts
import { course, outline } from './motion/course.mjs'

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

console.log(failures.length ? `person-camera-course: ${failures.length} failed` : 'person-camera-course: ok')
process.exit(failures.length ? 1 : 0)

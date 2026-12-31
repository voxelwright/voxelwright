// The street in the frames between two of its steps (#2590, kits/open-world/street/between-steps.ts). Drawn at 82 or 165 frames
// a second, the traffic and the walkers are stepped by turns and go on in the other frames as they went. It holds that:
//   1. at 60 frames a second every frame steps both, as before;
//   2. at 82 and 165 no frame steps both, and each is stepped at least 40 times a second;
//   3. in every frame a car that drives and somebody who walks get on by as much as their speed says, none of them by jerks;
//   4. a step is worked out from where the last one ended, not from where a car was shown;
//   5. what something else moved between two steps is not put back, a body that falls stops being a walker at once, and
//      nobody who was put somewhere goes on that way.
//
//   node kits/test/street-between-steps.mjs
import { createCarsBetween, createWalkersBetween } from '../open-world/street/between-steps.ts'
import { runDrivewaySim } from './driveway.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (long, wide = 19) => {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  return { name: 'grey car', kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
/** Two roads each way past the walkers, 300 m long, each going on into the way back. */
const cx = 700, cz = 4070, A = 11, B = 12
const roads = [0, 1].flatMap((k) => [
  [900 + k, A + 10 * k, B + 10 * k, 1, 32, [900 + k, A + 10 * k], 0, cx - 1500, cz + 200 + 400 * k, cx + 1500, cz + 200 + 400 * k],
  [900 + k, B + 10 * k, A + 10 * k, 1, 32, [900 + k, B + 10 * k], 0, cx + 1500, cz + 200 + 400 * k, cx - 1500, cz + 200 + 400 * k],
])
const walks = Array.from({ length: 7 }, (_, k) => [100 + k * 2, 101 + k * 2, 0, 100, cx - 40 + k * 12, cz - 240, cx - 40 + k * 12, cz + 160])

async function play(fps) {
  const random = Math.random
  let state = 7
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const out = { frames: 0, drove: 0, walked: 0, both: 0, cars: [], people: [] }
  let crowdSteps = 0
  try {
    await runDrivewaySim({
      cx, cz, walks, roads, models: { saloon: model(47), suv: model(49) },
      makeCar: (fy) => ({ id: 42, alive: true, controls: 'drive', size: [42, 16, 20], motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx - 9000, fy + 8, cz], front: [1, 0, 0], com: [21, 8, 10] } }),
      // (The walkers' ground is the core's; for the cars it is a plain road.)
      more: (core, fy) => ({ land: { ...core, ground_at: () => fy - 1, feet_at: () => fy, world_kind: (_x, y) => (y < fy ? 6 : 0), top_at: () => 6, crowd_step: (...a) => { crowdSteps++; return core.crowd_step(...a) } } }),
    }, async ({ step, street, view }) => {
      const dt = 1 / fps
      const frame = () => { street.frame(dt, view); return step(dt) }
      for (let i = 0; i < 6; i++) { frame(); await new Promise((r) => setTimeout(r, 5)) }
      for (let i = 0; i < 6 * fps; i++) frame()
      const along = new Map(), was = new Map(), wasThere = new Map()
      for (let i = 0; i < 6 * fps; i++) {
        const before = crowdSteps, people = frame(), walked = crowdSteps > before
        let drove = false
        for (const c of street.snapshot(cx, cz, 4000)) {
          if (c.kind !== 'traffic') continue
          if (along.has(c.id) && along.get(c.id) !== c.s) drove = true
          along.set(c.id, c.s)
        }
        for (const c of street.cars(cx, cz, 4000)) {
          const p = was.get(c.id)
          // (In mid-road, at a steady speed: the ends of the roads turn cars round on the spot.)
          if (p && c.kind === 'traffic' && Math.abs(c.x - cx) < 1100 && c.v > 40 && Math.abs(c.v - p.v) < 0.5) out.cars.push(Math.hypot(c.x - p.x, c.z - p.z) / (c.v * dt))
          was.set(c.id, { x: c.x, z: c.z, v: c.v })
        }
        for (const p of people) {
          const q = wasThere.get(p.seed)
          if (q) q.moved.push(Math.hypot(p.at[0] - q.at[0], p.at[2] - q.at[2]) / dt), q.at = [...p.at]
          else wasThere.set(p.seed, { at: [...p.at], moved: [] })
        }
        out.frames++; out.drove += drove; out.walked += walked; out.both += drove && walked
      }
      out.people = [...wasThere.values()].map((q) => q.moved)
    })
  } finally { Math.random = random }
  return out
}
const share = (list, ok) => list.filter(ok).length / Math.max(1, list.length)
/** How far off its own steady pace a walker is in a frame: against the 5 frames before and after. */
const jerks = (people) => people.flatMap((m) => m.slice(5, -5).map((v, i) => { const near = m.slice(i, i + 11).reduce((a, b) => a + b, 0) / 11; return near > 6 ? Math.abs(v / near - 1) : 0 }))

console.log('1. The same street at 60, 82 and 165 frames a second')
for (const fps of [60, 82, 165]) {
  const r = await play(fps), seconds = r.frames / fps, off = jerks(r.people)
  const drives = r.drove / seconds, steps = r.walked / seconds
  if (fps === 60) check(r.drove >= r.frames - 1 && r.walked === r.frames, `at 60 every frame steps the traffic and the walkers (${r.drove} and ${r.walked} of ${r.frames})`)
  else check(r.both === 0 && drives >= 40 && drives <= 77 && steps >= 40 && steps <= 77, `at ${fps} they take turns: ${drives.toFixed(0)} and ${steps.toFixed(0)} steps a second, ${r.both} frames with both`)
  check(r.cars.length > 500 && share(r.cars, (v) => v > 0.9 && v < 1.1) > 0.99, `at ${fps} every car gets on in every frame by what it drives (${(100 * share(r.cars, (v) => v > 0.9 && v < 1.1)).toFixed(1)} % of ${r.cars.length} within a tenth)`)
  check(off.length > 500 && share(off, (v) => v < 0.25) > 0.97, `at ${fps} so does everybody who walks (${(100 * share(off, (v) => v < 0.25)).toFixed(1)} % of ${off.length} within a quarter of their pace)`)
}

console.log('2. Cars between two steps')
{
  const moved = [], between = createCarsBetween((c) => moved.push(c.id)), dt = 1 / 41
  const car = (id, more) => ({ id, x: 0, y: 40, z: 0, heading: 0, pitch: 0, roll: 0, v: 0, ...more })
  const a = car(1), b = car(2, { z: 50 }), c = car(3, { z: 90 }), cars = [a, b, c]
  const step = (to) => { between.before(cars); to(); between.after(cars, dt) }
  step(() => {})
  step(() => { a.x += 100 * dt; a.heading = 0.01; b.x += 100 * dt; c.x += 5000 })
  const at = a.x
  between.goOn(cars, dt / 2)
  check(Math.abs(a.x - at - 50 * dt) < 1e-9 && a.heading > 0.01 && moved.includes(1), `a car goes on at its speed and is where it is shown for whoever asks (${(a.x - at).toFixed(2)} cells)`)
  check(c.x === 5000, 'one that was put somewhere stays there')
  b.x += 7
  const pushed = b.x
  between.goOn(cars, dt * 0.75)
  check(b.x === pushed, 'one that something else moved is left where that put it')
  let from = [0, 0]
  step(() => { from = [a.x, b.x] })
  check(from[0] === at && from[1] === pushed, 'and the next step starts where the last one ended')
  step(() => { a.heading = Math.PI - 0.01 })
  step(() => { a.heading = -Math.PI + 0.01 })
  between.goOn(cars, dt / 2)
  check(Math.abs(a.heading + Math.PI - 0.02) < 1e-9, 'a heading goes on past half a turn the short way')
  const last = a.x
  step(() => { a.x += 10 * dt })
  between.goOn(cars, 3)
  check(a.x - last < 1, 'and when no frame came for long, nobody goes on for long')
}

console.log('3. Walkers between two steps')
{
  const between = createWalkersBetween(), dt = 1 / 41
  const people = [1, 2, 3].map((seed) => ({ at: [seed * 10, 40, 0], yaw: 0, seed, stride: 0.98 })), driver = { at: [0, 0, 0], yaw: 0, seed: 99 }
  const shown = [...people, driver]
  between.after(shown, 3, 0)
  for (const p of people) { p.at[2] += 14 * dt; p.stride = (p.stride + 0.04) % 1 }
  between.after(shown, 3, dt)
  const z = people[0].at[2], stride = people[0].stride
  const left = between.goOn(shown, dt / 2, new Set([2]))
  check(left === 2 && !shown.slice(0, left).some((p) => p.seed === 2), 'a body that falls is no walker from the next frame on')
  check(Math.abs(people[0].at[2] - z - 7 * dt) < 1e-9 && Math.abs(people[0].stride - stride - 0.02) < 1e-9, 'the others walk on, and their steps with them')
  check(new Set(shown).size === 4, 'and nobody is there twice')
  between.goOn(shown, dt * 0.75, new Set())
  check(Math.abs(people[2].at[2] - z - 10.5 * dt) < 1e-9, 'each frame from where their last step ended')
  people[0].at[0] += 300
  between.after(shown, 2, dt)
  const put = people[0].at[0]
  between.goOn(shown, dt / 2, undefined)
  check(people[0].at[0] === put, 'who was put somewhere stays there')
}

console.log(failures.length ? `${failures.length} failed` : 'the street goes on between its steps')
process.exit(failures.length ? 1 : 0)

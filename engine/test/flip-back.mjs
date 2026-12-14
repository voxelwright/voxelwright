// A car resting upside down or on its side is put back on its wheels (#1738): the prompt shows after it has lain over
// for 1.5 s, holding the flip rolls it upright in a short lift-and-roll through cells that are clear, a car no one drives
// does it by itself, and one with no room is told so and left where it is. Made world, no page.
//
//   node test/flip-back.mjs
import { readFileSync } from 'node:fs'
import { FLIP_AUTO, FLIP_DWELL, FLIP_HOLD, FLIP_TIME, FlipWatch, clearOf, upYOf } from '../page/flip-back.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// Ground below y = 0, a wall from x = 300; `ceiling` a roof over the street.
const world = (ceiling = Infinity) => (x, y, z) => y < 0 || x >= 300 || y >= ceiling
const SIZE = [46, 14, 20]
const half = (a) => [Math.sin(a / 2), 0, 0, Math.cos(a / 2)]
const DT = 1 / 60

/** A car at rest turned by `a` about its long axis (π: over, π/2: on its side). Its middle rests half its height (or width) off the ground. */
const car = (a, x = 100) => ({ at: [x, a === Math.PI / 2 ? 10 : 7, 100], rot: half(a), size: SIZE, front: 0 })

/** A frame loop: the watch, and a placed pose is taken as the car's (the solver's `place`); a car set down falls to the ground. */
function run(seconds, c, { held = () => false, auto = false, solid = world() } = {}) {
  const w = new FlipWatch({ solid })
  const log = { first: null, offerAt: null, blockedAt: null, poses: [], rightedAt: null }
  for (let t = 0, i = 0; t < seconds; t += DT, i++) {
    const s = w.step(DT, { at: c.at, rot: c.rot, size: c.size, front: c.front }, held(t), auto)
    if (s.offer && log.offerAt === null) log.offerAt = t
    if (s.blocked && log.blockedAt === null) log.blockedAt = t
    if (s.place) {
      c.at = s.place.at; c.rot = s.place.rot
      log.poses.push({ at: s.place.at, rot: s.place.rot })
      if (log.first === null) log.first = t
      if (!w.righting) {
        // Set down: it falls until its wheels (the box's lowest corner) are on the ground.
        const low = Math.min(...[-1, 1].flatMap((x) => [-1, 1].flatMap((y) => [-1, 1].map((z) => {
          const [qx, qy, qz, qw] = c.rot, v = [x * SIZE[0] / 2, y * SIZE[1] / 2, z * SIZE[2] / 2]
          const tx = 2 * (qy * v[2] - qz * v[1]), ty = 2 * (qz * v[0] - qx * v[2]), tz = 2 * (qx * v[1] - qy * v[0])
          return v[1] + qw * ty + (qz * tx - qx * tz)
        }))))
        c.at = [c.at[0], -low, c.at[2]]
        if (log.rightedAt === null) log.rightedAt = t
      }
    }
  }
  return log
}

/** Whether every one of the car's cells (underside included) is out of solid. */
const embedded = (c, solid) => {
  const [qx, qy, qz, qw] = c.rot
  for (let x = -0.5; x <= 0.5; x += 0.1) for (let y = -0.5; y <= 0.5; y += 0.1) for (let z = -0.5; z <= 0.5; z += 0.1) {
    const v = [x * SIZE[0] * 0.98, y * SIZE[1] * 0.98, z * SIZE[2] * 0.98]
    const tx = 2 * (qy * v[2] - qz * v[1]), ty = 2 * (qz * v[0] - qx * v[2]), tz = 2 * (qx * v[1] - qy * v[0])
    const p = [v[0] + qw * tx + (qy * tz - qz * ty), v[1] + qw * ty + (qz * tx - qx * tz), v[2] + qw * tz + (qx * ty - qy * tx)]
    if (solid(Math.floor(c.at[0] + p[0]), Math.floor(c.at[1] + p[1]), Math.floor(c.at[2] + p[2]))) return true
  }
  return false
}

// The prompt: only after it has lain over for FLIP_DWELL, never for a car on its wheels.
{
  const c = car(Math.PI)
  const log = run(3, c)
  check(log.offerAt !== null && Math.abs(log.offerAt - FLIP_DWELL) < 0.05, `an upside-down car at rest is offered the flip at ${FLIP_DWELL} s (${log.offerAt?.toFixed(2)})`)
  check(log.first === null && upYOf(c.rot) < -0.99, 'nothing is placed while no one holds it')
  check(run(4, car(0)).offerAt === null, 'a car on its wheels is never offered it')
  check(run(3, car(Math.PI / 2)).offerAt !== null, 'a car on its side is offered it too')
}

// Hold: the car ends upright, clear of solid, within a few seconds.
for (const [name, a] of [['over', Math.PI], ['on its side', Math.PI / 2]]) {
  const c = car(a)
  const start = FLIP_DWELL + 0.3
  const log = run(start + FLIP_HOLD + FLIP_TIME + 1, c, { held: (t) => t >= start })
  check(upYOf(c.rot) > 0.99, `${name}: held, the car ends upright (upY ${upYOf(c.rot).toFixed(3)})`)
  check(log.first !== null && log.first >= start + FLIP_HOLD - 0.05, `${name}: the roll starts only after the ${FLIP_HOLD} s hold (${log.first?.toFixed(2)})`)
  check(log.rightedAt !== null && log.rightedAt - log.first <= FLIP_TIME + 0.1, `${name}: the roll takes ${FLIP_TIME} s (${(log.rightedAt - log.first).toFixed(2)})`)
  check(log.poses.length > 20 && log.poses.every((p) => clearOf(world(), p.at, p.rot, SIZE)), `${name}: every pose of the roll is clear of solid cells (${log.poses.length} frames)`)
  check(Math.max(...log.poses.map((p) => p.at[1])) > Math.min(...log.poses.map((p) => p.at[1])) + 4, `${name}: the car is lifted, not rolled on the ground`)
  check(!embedded(c, world()), `${name}: it ends outside solid cells`)
  check(Math.hypot(c.at[0] - 100, c.at[2] - 100) < 1, `${name}: it ends where it lay (${c.at[0].toFixed(1)}, ${c.at[2].toFixed(1)})`)
}
{
  const c = car(Math.PI)
  run(5, c, { held: (t) => t >= 2 && t < 2 + FLIP_HOLD - 0.15 })
  check(upYOf(c.rot) < -0.99, 'a hold let go before FLIP_HOLD does nothing')
}

// A car no one drives rights itself after a few seconds.
{
  const c = car(Math.PI)
  const log = run(FLIP_AUTO + FLIP_TIME + 1, c, { auto: true })
  check(upYOf(c.rot) > 0.99 && log.first !== null && Math.abs(log.first - FLIP_AUTO) < 0.1, `a car no one drives rights itself at ${FLIP_AUTO} s (${log.first?.toFixed(2)}), upY ${upYOf(c.rot).toFixed(3)}`)
  check(!embedded(c, world()), 'the one that righted itself ends outside solid cells')
}

// Under a roof it is lifted clear or refused; it never goes into it.
{
  const c = car(Math.PI / 2), solid = world(40)
  const log = run(5, c, { held: (t) => t >= 2, solid })
  check(log.poses.every((p) => clearOf(solid, p.at, p.rot, SIZE)) && !embedded(c, solid), `under a roof nothing is placed in it (${log.poses.length} frames, upY ${upYOf(c.rot).toFixed(2)})`)
}
// Under a low roof there is no room: the car says so and stays.
{
  const c = car(Math.PI)
  const was = [...c.rot]
  const log = run(5, c, { held: (t) => t >= 2, solid: world(16) })
  check(log.blockedAt !== null && log.first === null && c.rot.every((v, i) => v === was[i]), 'with no room it is told so and not moved')
}

// Wired: the vehicle kit's controller runs the watch each frame, F (the get-off key) holds it, and a Flip button offers it.
{
  const dir = new URL('../../kits/vehicles/living/', import.meta.url)
  const controller = readFileSync(new URL('controller.ts', dir), 'utf8'), flip = readFileSync(new URL('flip.ts', dir), 'utf8')
  check(/createLivingFlip\(ls, placeThing\)/.test(controller) && /flip\.frame\(dt\)/.test(controller), 'the kit runs the flip watch each frame')
  check(/new FlipWatch\(/.test(flip) && /actions\.held\(ls\.o\.input, "vehicle"\)/.test(flip) && /button\('flip'/.test(controller), 'the ridden car reads F and the Flip button')
}

if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nflip-back ok')

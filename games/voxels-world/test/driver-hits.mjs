// Whether a driver is hit fairly in a moving car (#2447). The world steps a car and tells where it is thirty times a
// second and who sits in it ten times, over lines that are late and uneven; a page draws both by its own clock
// (door-clock.ts, body-track.ts, person-track.ts), meets the box it drew with its own ray (ray-hit.ts), finds the
// driver in it (friends-hit.ts) and says so; the world looks back to that moment and judges it (engine/rules/hits.mjs).
// All of that is the game's own code. The car, the lines and the clock are played by hand from seeds: across, towards
// and away from the shooter, on a slope and in a turn, at 5, 15 and 30 m/s. Whoever aims at the driver as they are
// drawn hits them; whoever aims a metre and a half beside the car as it is drawn does not, nor by saying they did.
//
//   node games/voxels-world/test/driver-hits.mjs
import assert from 'node:assert/strict'
import { bodyLine } from '../../../engine/page/body-track.ts'
import { doorClock } from '../../../engine/page/door-clock.ts'
import { shotQueue } from '../../../engine/page/fired.ts'
import { personTrack } from '../../../engine/page/person-track.ts'
import { traceWorldRay } from '../../../engine/page/ray-hit.ts'
import { hits as hitting } from '../../../engine/rules/hits.mjs'
import { passives } from '../../../engine/rules/passive.mjs'
import { mark, markHeard } from '../../../engine/rules/sampled.mjs'
import { hitsTold, ROUND } from '../../../engine/rules/shots.mjs'
import { createCombatTools } from '../../../kits/combat/combat-tools.ts'
import { friendsHit } from '../places/sf/main/friends-hit.ts'

const NOW = 1_700_000_000_000, STEP = 16, CAR = 5, WAIT = 1500
/** A car of 4.4 by 1.4 by 1.8 m, its nose to +x, weighed in its middle; and where its driver sits from there. */
const SIZE = [44, 14, 18], COM = [22, 7, 9], SEAT = [2, -2, -4]
const unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l) }
const times = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]
const turned = (q, v) => { const [a, b, c, w] = q, t = [2 * (b * v[2] - c * v[1]), 2 * (c * v[0] - a * v[2]), 2 * (a * v[1] - b * v[0])]; return [v[0] + w * t[0] + b * t[2] - c * t[1], v[1] + w * t[1] + c * t[0] - a * t[2], v[2] + w * t[2] + a * t[1] - b * t[0]] }
/** Whichever way it goes (along the ground, x and z) on a hill that climbs `up` for each cell of x: how it is turned. */
const stands = (x, z, up) => { const yaw = Math.atan2(-z, x), nose = Math.atan2(up * x, Math.hypot(x, z)); return times([0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], [0, 0, Math.sin(nose / 2), Math.cos(nose / 2)]) }
/** The ways it is driven: where it is `s` cells from its middle, along x and z, and which way it goes there; how far it is driven; how steep the hill is. */
const WAYS = {
  across: { on: (s) => [s, 200, 1, 0], long: 900 },
  'close by': { on: (s) => [s, 80, 1, 0], long: 500 },
  'off from beside them': { on: (s) => [s + 210, 60, 1, 0], long: 300 },
  towards: { on: (s) => [6, -s + 520, 0, -1], long: 900 },
  away: { on: (s) => [6, s + 560, 0, 1], long: 900 },
  'up a slope': { on: (s) => [s, 200, 1, 0], long: 600, up: 0.2 },
  'down a slope': { on: (s) => [-s, 200, -1, 0], long: 600, up: 0.2 },
  'in a turn': { on: (s, r) => [r * Math.sin(s / r), 250 + r * (1 - Math.cos(s / r)), Math.cos(s / r), Math.sin(s / r)], long: 1200 },
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
/** Where the eye is of someone at 0, 0 who aims at `to`: five metres behind them and beside the gun by a metre and a half, as in the game. And the hand, on the gun held along that. */
const stance = (to) => {
  const l = Math.hypot(to[0], to[2]), f = [to[0] / l, 0, to[2] / l], right = [-f[2], 0, f[0]], eye = [0, 1, 2].map((i) => right[i] * -10 - f[i] * 46 + (i === 1 ? 32 : 0)), dir = unit(to.map((x, i) => x - eye[i]))
  const handUp = dir.map((x) => -x), handBack = unit([0, 1, 0].map((x, i) => x - dir[1] * dir[i])), hand = [0, 1, 2].map((i) => right[i] * 3 + f[i] * 5 + (i === 1 ? 13 : 0))
  return { eye, dir, holder: { feet: [0, 0, 0], handPos: hand, handRight: cross(handUp, handBack), handUp, handBack, yaw: Math.atan2(f[0], -f[2]) } }
}

/**
 * One drive, shot at ten times a second by someone at 0, 0. `beside`: cells beside the car instead, on the page's own word
 * or (`lies`) on a word that it was him. Answers how many were fired, told and landed, why others did not (`whys`), how far
 * from the driver as drawn the worst round went (`wide`), and how far what was drawn is from where the car was at the moment told (`off`), cells.
 */
async function drive({ on, long, up = 0 }, v, { late = 80, jitter = 30, seed = 1, frame = 1000 / 60, beside = 0, lies = false } = {}) {
  let s = seed; const next = () => (s = (s * 16807) % 2147483647) / 2147483647
  const lasts = Math.min(6000, long / v * 1000), r = Math.max(120, v * v / 60)
  const where = (t) => { const [x, z, a, b] = on((t - WAIT - lasts / 2) / 1000 * v, r); return { pos: [x, 9 + up * x, z], rot: stands(a, b, up) } }
  const solid = (x, y, z) => y < Math.floor(up * x)
  // ── The world ──
  const folk = new Map(), passive = passives(), whys = {}
  const judge = hitting({
    folk, solid, honest: () => true, may: (a, b, now) => passive.mayHurt(a, b, now), woke: () => {}, hurt: () => {}, granted: () => {},
    strikes: (a, b, now) => { if (!passive.mayHurt(a, b, now)) return false; passive.hurt(a, b, now); return true },
  })
  for (const by of ['ada', 'bram']) folk.set(by, { by, seat: false, at: [0, 0, 0], yaw: 0 })
  // ── What happens, and when. Each line keeps its order. ──
  const events = [], at = (t, f) => { let i = events.length; while (i > 0 && events[i - 1][0] > t) i--; events.splice(i, 0, [t, f]) }
  const line = () => { let free = 0; return (f) => { free = Math.max(free, clock + late + next() * jitter); at(free, f) } }
  const up1 = line(), down = line()
  let clock = NOW, fired = 0, told = 0, landed = 0, sent = -Infinity, carried = -Infinity, off = 0, wide = 0
  // ── The page ──
  const mono = () => clock - NOW, door = doorClock(mono), world = bodyLine((x, y, z) => solid(x, y, z)), car = world.track(), track = personTrack()
  const piece = { pos: car.pos, rot: car.rot, cell: 1, born: { size: SIZE, com: COM } }, moving = new Map([[CAR, piece]])
  const q = shotQueue((_shots, hits) => new Promise((ok) => up1(() => { const list = hits.length ? hitsTold(hits) : []; assert.ok(typeof list !== 'string', list); for (const why of judge.judge('ada', list, clock)) { whys[why] = (whys[why] ?? 0) + 1; if (!why) landed++ } down(() => ok(true)) })), () => clock, (f, ms) => at(clock + ms, f))
  const friends = friendsHit({
    far: { clock: () => door.now() / 1000 }, aimed: () => [{ by: 'bram', seed: 7, at: track.at, person: { inCar: true }, riding: 'car', seen: track.seen, passive: false, out: false }],
    thing: (id) => (id === CAR ? 'car' : undefined), clear: () => true, mark: () => {}, now: mono,
  })
  const ray = (from, dir, far) => traceWorldRay(from, dir, far, { worldKind: (x, y, z) => (solid(x, y, z) ? 1 : 0), moving, isVehicleBody: () => true })
  const shoots = (from, dir, met) => {
    let said = friends.round(1, from, dir, met)
    if (said) { const is = where(said[4] - NOW), seat = turned(is.rot, SEAT); off = Math.max(off, Math.hypot(...track.at.map((x, i) => x - is.pos[i] - seat[i]))) }
    if (!said && lies) said = ['bram', 1, 1, Math.round(door.now()), Math.round(car.at), ...from, ...dir, 0]
    if (!beside) { const to = [track.at[0] - from[0], track.at[1] + 6 - from[1], track.at[2] - from[2]], k = to[0] * dir[0] + to[1] * dir[1] + to[2] * dir[2]; wide = Math.max(wide, Math.hypot(...to.map((x, i) => x - dir[i] * k))) }
    fired++; if (said) told++
    q.fire([ROUND, 1, ...from, ...dir, 0, 0], said)
  }
  // The rifle of the game, in the hand of a figure seen from behind.
  let held = null
  const rifle = await createCombatTools(null, 'rgba16float', { holder: () => held, firearmRaycast: ray, sightWithin: friends.within, ballisticsFire: (_calibre, from, dir, met) => { shoots(from, dir, met); return 0 } }, { spreadEnabled: false })
  rifle.select('ak47')
  const ping = () => { const was = mono(); up1(() => { const server = clock; down(() => door.heard(was, server, mono())) }) }
  for (let t = 0; t < WAIT + lasts; t += t < 600 ? 200 : 2000) at(NOW + t, ping)
  for (let t = 0; t < WAIT + lasts; t += STEP) at(NOW + t + 1, () => {
    const now = clock, p = where(now - NOW)
    // (Whoever rides is carried ten times a second, and told with the car's place of the same step: things.mjs `carry`.)
    if (now - carried >= 100 - STEP / 2) {
      carried = now
      const b = folk.get('bram'), seat = turned(p.rot, SEAT), f = turned(p.rot, [1, 0, 0])
      b.at = p.pos.map((x, i) => x + seat[i]); b.yaw = Math.atan2(f[0], -f[2]); b.riding = 'car'
      const m = mark(b, now, 'car'), who = { by: 'bram', name: 'Bram', at: [m.x, m.y, m.z], yaw: m.yaw, seat: false, t: m.t, n: m.n, riding: 'car' }
      judge.seen(b)
      down(() => track.hear(who, door.now() ?? clock))
      const a = folk.get('ada'); a.at = [0, 0, 0]; markHeard(a, now, now); judge.seen(a)
    }
    if (now - sent >= 28) { sent = now; down(() => { world.told(now >>> 0, door.now() ?? clock); car.hear(p.pos, p.rot) }) }
  })
  for (let t = 400; t < WAIT + lasts; t += frame) at(NOW + t, () => {
    const now = door.now()
    if (now === null) return
    // The car is drawn, then the shot is fired at what the last frame showed, then the people are drawn (frame-loop.ts).
    world.draw(now); car.draw(false, { size: SIZE, com: COM })
    if (t > WAIT && Math.floor(t / 100) !== Math.floor((t - frame) / 100)) {
      if (!beside) {
        const { eye, dir, holder } = stance([track.at[0], track.at[1] + 6, track.at[2]])
        held = holder
        // (Each round is the first of a burst: how the gun climbs is another's test.)
        rifle.reload(); for (let k = 0; k < 40; k++) rifle.update(0.1, eye, dir)
        rifle.fireRifle(eye, dir)
      } else {
        // Beside it as it is seen from the gun: off its middle by half its length or width, as it stands, and as much more as is asked.
        const from = [2, 14, 3], a = turned(car.rot, [1, 0, 0]), c = turned(car.rot, [0, 0, 1]), l = Math.hypot(car.pos[0] - from[0], car.pos[2] - from[2]), side = [-(car.pos[2] - from[2]) / l, 0, (car.pos[0] - from[0]) / l]
        const wide = Math.abs(a[0] * side[0] + a[2] * side[2]) * SIZE[0] / 2 + Math.abs(c[0] * side[0] + c[2] * side[2]) * SIZE[2] / 2 + Math.abs(beside)
        const dir = unit(car.pos.map((x, i) => x + side[i] * wide * Math.sign(beside) + (i === 1 ? 4 : 0) - from[i]))
        shoots(from, dir, ray(from, dir, 3000))
      }
    }
    track.draw(now, frame / 1000, car)
  })
  // (An answer is heard before the next thing happens.)
  while (events.length) { const [t, f] = events.shift(); clock = Math.max(clock, t); f(); await null; await null; await null }
  return { fired, told, landed, whys, off, wide }
}

const says = []
for (const v of [50, 150, 300]) {
  const all = { fired: 0, landed: 0, wide: 0, off: 0 }
  for (const [name, way] of Object.entries(WAYS)) for (const frame of [1000 / 60, 50]) for (const late of [40, 80]) {
    const what = `${name} at ${v / 10} m/s, ${Math.round(1000 / frame)} pictures a second, ${late} ms each way`
    let fired = 0, landed = 0; const whys = {}
    for (let seed = 1; seed <= 3; seed++) {
      const r = await drive(way, v, { seed: seed * 7919, frame, late })
      fired += r.fired; landed += r.landed
      for (const k in r.whys) whys[k] = (whys[k] ?? 0) + r.whys[k]
      all.wide = Math.max(all.wide, r.wide); all.off = Math.max(all.off, r.off)
      assert.ok(r.wide < 0.5, `${what}: aimed at the driver, a round goes ${r.wide.toFixed(1)} cells past them`)
      assert.ok(r.off < 1, `${what}: the driver is drawn ${r.off.toFixed(1)} cells from where the car was at the moment told`)
    }
    all.fired += fired; all.landed += landed
    assert.ok(fired > 20 && landed >= fired * 0.95, `${what}: ${landed} of ${fired} landed (${JSON.stringify(whys)})`)
    for (const beside of [15, -15]) for (const lies of [false, true]) { const r = await drive(way, v, { seed: 7919, frame, late, beside, lies }); assert.ok(r.fired > 5); assert.equal(r.landed, 0, `${what}: ${r.landed} of ${r.fired} landed 1.5 m beside the car${lies ? ', by a lie' : ''}`) }
  }
  says.push(`${v / 10} m/s ${all.landed} of ${all.fired} (at most ${all.wide.toFixed(1)} cells past the driver, drawn ${all.off.toFixed(1)} from where they were)`)
}
console.log(`driver-hits: aimed at the driver as drawn, ${Object.keys(WAYS).length} ways to drive, landed: ${says.join('; ')}; none 1.5 m beside the car`)

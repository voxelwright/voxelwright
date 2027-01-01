// #3137: a slow traffic car flashed a wet night street red. Its brake lamp followed `speed < 8` (robotaxis `< 12`), so a car
// creeping near that speed switched the lamp, and the light it casts on the road and the walls, every time its speed crossed
// the line. This drives the real traffic code (`street.frame` on a real `core.wasm`) to see the speed, then holds the lamp's
// rule to what a player should see, at 30, 60 and 165 frames a second and in slow motion. No GPU.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { runDrivewaySim } from './driveway.mjs'
import { createTurns } from '../../engine/page/turns.ts'
import { brakeLampOn } from '../open-world/street/brake-lamp.ts'
import { createCarsBetween } from '../open-world/street/between-steps.ts'
import { createModelsRender } from '../open-world/street/models-render.ts'
import { VehicleTable } from '../open-world/street/vehicles.ts'

const hooks = { isEnabled: () => true, getSimTime: () => 0 }
const models = createModelsRender({ hour: () => 12 } as any, new VehicleTable(), {} as any, hooks as any)
const carModel = { kind: 'car', front: 0, long: 44, wide: 18, size: [44, 15, 18] }
const car = (v: number, more: object = {}): any => ({ kind: 'traffic', lifecycle: { kind: 'driving' }, v, model: carModel, x: 0, y: 0, z: 100, pitch: 0, heading: 0, ...more })
const taxi = (v: number, more: object = {}): any => car(v, { model: { ...carModel, kind: 'robotaxi' }, ...more })

const RATES = [30, 60, 165]
/** Simulation seconds a frame takes, at `hz` frames of a clock that runs at `speed` times real time. */
const SLOWS = [1, 0.25, 0.05]
const START = 10

interface Trace { t: number[]; v: number[]; lit: boolean[]; level: number[] }
/**
 * One car through `seconds` of simulation time; `speed(t)` is its speed at t seconds after the start. `stepped`: the speed is
 * set only in the frames the street steps its cars in (engine/page/turns.ts and between-steps.ts, as `street.frame` does), and
 * the car is moved on by between-steps.ts in the others, as over 72 frames a second and in slow motion.
 */
function run(make: (v: number) => any, speed: (t: number) => number, seconds: number, hz: number, slow = 1, stepped = false, reads = 1): Trace {
  const c = make(speed(0)), out: Trace = { t: [], v: [], lit: [], level: [] }, dt = slow / hz
  const turns = createTurns(), between = createCarsBetween(() => {})
  let since = 0
  for (let i = 0; i * dt <= seconds; i++) {
    const t = i * dt
    if (stepped) {
      turns.next(dt * 1000)
      since += dt
      if (turns.first || i === 0) { between.before([c]); c.v = speed(t); c.x += c.v * since; between.after([c], since); since = 0 } else between.goOn([c], since)
    } else c.v = speed(t)
    let brake = 0
    for (let k = 0; k < reads; k++) brake = models.carLampState(c, START + t).brake
    out.t.push(t); out.v.push(c.v); out.lit.push(brake > 0); out.level.push(brake)
  }
  return out
}
/** A speed that goes straight between these (second, speed) points and stays at the last. */
const knots = (points: readonly (readonly [number, number])[]) => (t: number) => {
  for (let i = 1; i < points.length; i++) if (t < points[i][0]) return points[i - 1][1] + (points[i][1] - points[i - 1][1]) * (t - points[i - 1][0]) / (points[i][0] - points[i - 1][0])
  return points[points.length - 1][1]
}
/** When the lamp changed, in seconds. */
const changes = (r: Trace) => r.t.filter((_, i) => i > 0 && r.lit[i] !== r.lit[i - 1])
const gaps = (list: number[]) => list.slice(1).map((t, i) => t - list[i])
const firstLit = (r: Trace, from: number) => r.t.find((t, i) => t >= from && r.lit[i])
const firstDark = (r: Trace, from: number) => r.t.find((t, i) => t >= from && !r.lit[i])

const KINDS = [['traffic', car, 0.65], ['robotaxi', taxi, 0.85]] as const

test('a car creeping at a steady or wobbling low speed changes its lamp at most once in 3 s', () => {
  const creeps: [string, (t: number) => number][] = [
    ['steady at 8', () => 8],
    ['steady at 11.9', () => 11.9],
    ['8 ± 1 twice a second', (t) => 8 + Math.sin(2 * Math.PI * 2 * t)],
    ['7.6 ± 0.5 twice a second', (t) => 7.6 + 0.5 * Math.sin(2 * Math.PI * 2 * t)],
    ['4.5 ± 3 twice a second, across both of its points', (t) => 4.5 + 3 * Math.sin(2 * Math.PI * 2 * t)],
    ['8 ± 1.9 three times a second, slowing and gathering hard', (t) => 8 + 1.9 * Math.sin(2 * Math.PI * 3 * t)],
    ['6.5 ± 1 twice a second', (t) => 6.5 + Math.sin(2 * Math.PI * 2 * t)],
    ['11.5 ± 1.5 at 1.3 a second', (t) => 11.5 + 1.5 * Math.sin(2 * Math.PI * 1.3 * t)],
    ['a slow car that brakes and gathers in turns', (t) => 9 + 3 * (2 / Math.PI) * Math.asin(Math.sin(2 * Math.PI * 0.8 * t))],
  ]
  for (const [kind, make] of KINDS) for (const hz of RATES) for (const slow of SLOWS) for (const [what, speed] of creeps) {
    const r = run(make, speed, 25, hz, slow), list = changes(r)
    assert.ok(gaps(list).every((g) => g >= 3 - 1e-9), `${kind} ${what} at ${hz} Hz x${slow}: changes at ${list.map((t) => t.toFixed(2)).join(' ')}`)
    assert.ok(list.length <= 1 + Math.floor(25 / 3), `${kind} ${what}: ${list.length} changes`)
  }
})

test('a car that brakes from street speed lights within 100 ms', () => {
  for (const [kind, make, level] of KINDS) for (const hz of RATES) for (const slow of SLOWS) {
    for (const decel of [20, 30, 60, 90]) {
      // Braking starts 0.013 s after a frame, so no frame lands exactly on it.
      const at = 5.013, r = run(make, (t) => Math.max(0, 45 - decel * Math.max(0, t - at)), 12, hz, slow)
      assert.ok(!r.lit[0] && !r.lit.slice(0, r.t.findIndex((t) => t > at - 0.05)).some(Boolean), `${kind}: dark while cruising`)
      const lit = firstLit(r, at)!
      assert.ok(lit - at <= 0.1 + 1e-9, `${kind} at ${hz} Hz x${slow}, ${decel} cells/s2: lit ${((lit - at) * 1000).toFixed(0)} ms after the brake`)
      assert.equal(r.level[r.t.indexOf(lit)], level)
    }
  }
})

test('a stopped car stays lit, and goes dark within 0.5 s of driving off', () => {
  for (const [kind, make, level] of KINDS) for (const hz of RATES) for (const slow of SLOWS) {
    const off = 40.0071, r = run(make, (t) => (t < off ? 0 : Math.min(45, 18 * (t - off))), 50, hz, slow)
    const end = r.t.findIndex((t) => t >= off)
    assert.ok(r.lit.slice(0, end).every(Boolean), `${kind} at ${hz} Hz x${slow}: lit the whole time it stood`)
    assert.ok(r.level.slice(0, end).every((l) => l === level))
    const dark = firstDark(r, off)!
    assert.ok(dark - off <= 0.5, `${kind} at ${hz} Hz x${slow}: dark ${((dark - off) * 1000).toFixed(0)} ms after it drove off`)
    assert.ok(r.lit.slice(r.t.indexOf(dark)).every((l) => !l), 'and stays dark while it drives')
  }
})

test('a car that rolls at street speed is dark, and one that stands from the first frame is lit', () => {
  for (const [, make, level] of KINDS) {
    assert.equal(models.carLampState(make(45), START).brake, 0)
    assert.equal(models.carLampState(make(0), START).brake, level)
    assert.equal(models.carLampState(make(45, { kind: 'tram' }), START).brake, 0, 'a tram has no such lamp')
  }
  assert.equal(models.carLampState(car(0, { kind: 'tram' }), START).brake, 0)
})

test('the lens and the light emitter read the same answer in one frame', () => {
  for (const hz of RATES) for (const [, make] of KINDS) {
    const c = make(0), dt = 1 / hz
    for (let i = 0; i < 20 * hz; i++) {
      const t = START + i * dt
      c.v = Math.max(0, 40 - 30 * Math.abs(((i * dt) % 6) - 3)) + 8 * Math.sin(i * dt * 11)
      const a = models.carLampState(c, t), b = models.carLampState(c, t), z = models.carLampState(c, t)
      assert.deepEqual([b, z], [a, a], `frame ${i} at ${hz} Hz`)
    }
  }
  // Another car, read in between, takes nothing from it, and a copy of a car starts from its own speed.
  const a = car(0), b = car(45)
  assert.equal(models.carLampState(a, START).brake, 0.65)
  assert.equal(models.carLampState(b, START).brake, 0)
  assert.equal(models.carLampState(a, START).brake, 0.65)
  assert.equal(models.carLampState({ ...a, v: 45 }, START).brake, 0)
})

test('stuck and charging robotaxis, hazards and headlamps are as they were', () => {
  const stuck = taxi(0, { lifecycle: { kind: 'robotaxi_stuck', stuck: { at: 1 } } }), charging = taxi(0, { kind: 'parked', lifecycle: { kind: 'depot', depot: { phase: 'charging' } } })
  for (const v of [0, 5, 8, 11, 30]) {
    stuck.v = charging.v = v
    const s = models.carLampState(stuck, START + v), g = models.carLampState(charging, START + v)
    assert.equal(s.brake, 1)
    assert.equal(g.brake, 0.25)
    assert.equal(s.head, g.head)
  }
  assert.equal(models.carLampState(stuck, 1).hazard, 1)
  assert.equal(models.carLampState(stuck, 1.4).hazard, 0)
  assert.equal(models.carLampState(car(0, { beamFlash: 99 }), 5).head, 1.8, 'a flashed beam')
  assert.equal(models.carLampState(car(45), START + 100).head, 0, 'headlamps: the hour is noon')
})

test('a read that steps back in time or after a long pause begins again from the car itself', () => {
  const c = car(45)
  assert.equal(brakeLampOn(c, 50), false)
  c.v = 5
  assert.equal(brakeLampOn(c, 60), true, 'it was not looked at for 10 s: 5 cells/s is a crawl, and not a slowing down from 45')
  c.v = 45
  assert.equal(brakeLampOn(c, 100), false)
  c.v = 7
  assert.equal(brakeLampOn(c, 50), false, 'simulation time went back: 7 cells/s is rolling, and not 200 cells/s^2 of braking')
})

test('a second without a read is a new car, and four tenths of one is not', () => {
  const c = car(45)
  assert.equal(brakeLampOn(c, 50), false)
  c.v = 20
  assert.equal(brakeLampOn(c, 51), false, '25 cells/s lost in a second nobody looked is not braking')
  c.v = 10
  assert.equal(brakeLampOn(c, 51.4), true, '25 cells/s2 over 0.4 s is')
  for (const [v, lit] of [[0, true], [4, true], [5.9, true], [6.1, false], [45, false]] as const) assert.equal(brakeLampOn(car(v), 50), lit, `a car first seen at ${v}`)
})

test('after time goes back a lamp lights as it did before: the old times do not hold it', () => {
  const drive = (c: any, from: number, speed: (t: number) => number, seconds: number) => {
    const lit: number[] = []
    for (let i = 1; i <= seconds * 60; i++) { c.v = speed(i / 60); if (brakeLampOn(c, from + i / 60)) lit.push(i / 60) }
    return lit
  }
  for (const [what, speed, by] of [
    ['braking at 25 cells/s2 from 40', (t: number) => Math.max(20, 40 - 25 * Math.max(0, t - 1)), 1.1],
    ['easing from 7 to a stand at 5 cells/s2', (t: number) => Math.max(1, 7 - 5 * Math.max(0, t - 1)), 2.1],
  ] as const) {
    const c = car(40)
    brakeLampOn(c, 100)
    // It lights, and goes dark again: both of its times are about 101 to 106.
    const before = drive(c, 100, knots([[0, 40], [1, 40], [1.5, 20], [2, 20], [3, 40]]), 6)
    assert.ok(before.length > 0 && before[before.length - 1] < 5.9, `${what}: lit and dark before`)
    c.v = speed(0)
    assert.equal(brakeLampOn(c, 50), false)
    const lit = drive(c, 50, speed, 3)[0]
    assert.ok(lit <= by + 0.02, `${what}: lit ${lit?.toFixed(2)} s after time went back`)
  }
})

test('a frame that did not step the car is not an answer about a car nobody looked at, and starts none', () => {
  const step = { between: false }
  for (const [what, back] of [['nobody looked for 2 s', 12], ['time went back', 5]] as const) {
    const c = car(0, { step })
    step.between = false
    assert.equal(brakeLampOn(c, 10), true)
    c.v = 45; step.between = true
    for (let i = 0; i < 15; i++) assert.equal(brakeLampOn(c, back + i / 1200), false, `${what}: it drives at 45 and its lamp is dark, frame ${i}`)
    step.between = false
    assert.equal(brakeLampOn(c, back + 0.02), false, `${what}: and at its next step`)
    const d = car(45, { step })
    assert.equal(brakeLampOn(d, 10), false)
    d.v = 2; step.between = true
    assert.equal(brakeLampOn(d, back), true, `${what}: it crawls at 2 and is lit`)
  }
  // First seen 1 ms before a step that covers 50 ms: a gentle 10 cells/s2 is not 500.
  const c = car(45, { step })
  step.between = true
  assert.equal(brakeLampOn(c, 10), false)
  step.between = false; c.v = 44.5
  assert.equal(brakeLampOn(c, 10.001), false, 'a gentle slowing down lights nothing')
  // And one that is read all along keeps its lamp between steps.
  c.v = 0
  assert.equal(brakeLampOn(c, 10.051), true)
  step.between = true; c.v = 45
  assert.equal(brakeLampOn(c, 10.06), true)
})

test('a speed or a time that is no number changes nothing, and a car that reverses is as fast as one that drives', () => {
  const c = car(45)
  assert.equal(brakeLampOn(c, 50), false)
  for (const [v, t] of [[NaN, 50.1], [45, NaN], [Infinity, 50.2], [45, Infinity], [-Infinity, -Infinity], [undefined, 50.3]] as const) {
    c.v = v as number
    assert.equal(brakeLampOn(c, t), false, `speed ${v}, time ${t}`)
  }
  for (let i = 1; i <= 120; i++) { c.v = 45; assert.equal(brakeLampOn(c, 50.4 + i / 60), false, 'and it goes on from what it knew') }
  c.v = 0
  assert.equal(brakeLampOn(c, 53), true)
  assert.equal(brakeLampOn(car(NaN), NaN), false, 'a car never read and not a number')
  const lit = car(0)
  assert.equal(brakeLampOn(lit, 50), true)
  lit.v = NaN
  assert.equal(brakeLampOn(lit, 51), true, 'a lit one stays lit')
  for (const hz of RATES) for (const [, make] of KINDS) {
    const r = run(make, () => -20, 10, hz), l = run(make, () => 20, 10, hz)
    assert.deepEqual(r.lit, l.lit, `${hz} Hz: a car that backs at 20 is as dark as one that drives at 20`)
    assert.ok(r.lit.every((x) => !x))
    const b = run(make, knots([[0, -45], [3.013, -45], [4.613, 0], [6, 0]]), 6, hz), f = run(make, knots([[0, 45], [3.013, 45], [4.613, 0], [6, 0]]), 6, hz)
    assert.deepEqual(b.lit, f.lit, `${hz} Hz: and brakes alike`)
  }
})

// The inputs are made beforehand: a number worked out for a call is 16 bytes of the caller's, and the street hands every car
// of a frame the one time. The engine makes garbage of its own until it has optimised the loop, when it likes, so this waits
// for the rounds to settle. A round is short, so that a rule that makes garbage cannot have it collected round after round.
test('the rule takes nothing from the heap a frame', async () => {
  const READS = 2e4, ROUNDS = 400, CALM = 8
  const c = car(0), speeds: any[] = [''], times: any[] = [''], grew: number[] = []
  for (let i = 1; i <= READS; i++) { speeds.push(20.01 + 20 * Math.sin(i * 0.01)); times.push(0.5 + START + i / 60) }
  /** Bytes a read, over one round. */
  const round = async () => {
    const before = process.memoryUsage().heapUsed
    for (let i = 1; i <= READS; i++) { c.v = speeds[i]; brakeLampOn(c, times[i]) }
    const bytes = (process.memoryUsage().heapUsed - before) / READS
    await new Promise((r) => setTimeout(r, 1))
    return bytes
  }
  let calm = 0
  while (calm < CALM && grew.length < ROUNDS) {
    grew.push(await round())
    calm = Math.abs(grew[grew.length - 1]) < 2 ? calm + 1 : 0
  }
  assert.equal(calm, CALM, `bytes a read in the last rounds: ${grew.slice(-10).map((x) => x.toFixed(1)).join(' ')}`)
  // A list that keeps something of every read takes room only now and then, and a lot of it. In twice the reads it has to.
  for (let i = 0, n = grew.length + 4; i < n; i++) {
    const bytes = await round()
    assert.ok(bytes < 64, `${(bytes * READS / 1e6).toFixed(1)} MB taken at once after ${((grew.length + i) * READS / 1e6).toFixed(1)} million reads: something is kept of each`)
  }
})

/** Every way the street can give a car its speed: each frame, in turns at 165 Hz, in turns in slow motion. */
const WAYS: readonly (readonly [string, number, number, boolean])[] = [
  ['30 Hz', 30, 1, false], ['60 Hz', 60, 1, false], ['165 Hz', 165, 1, false],
  ['165 Hz in turns', 165, 1, true], ['60 Hz in turns, a quarter speed', 60, 0.25, true], ['60 Hz in turns, 0.05 speed', 60, 0.05, true], ['30 Hz in turns, 0.05 speed', 30, 0.05, true],
]
/** The worst of each target, over everything that was measured: what the test says when it is done. */
const worst: Record<string, Record<string, number>> = {}
const note = (what: string, way: string, v: number) => { (worst[what] ??= {})[way] = Math.max(worst[what][way] ?? 0, Math.round(v)) }
after(() => console.log('worst case of each target, ms:', JSON.stringify(worst, null, 1)))

test('a stop, a pull away and a stop again: lit for the braking and the standing, dark within 0.5 s of pulling away', () => {
  // Cruise at 40, brake at 25 cells/s2 to a stop, stand 2.4 s, gather 18 cells/s2 to 40, cruise, brake at 30 to a stop, stand, gather.
  const go = knots([[0, 40], [3.013, 40], [4.613, 0], [7, 0], [9.222, 40], [11.013, 40], [12.346, 0], [14.6, 0], [16.822, 40], [20, 40]])
  for (const [kind, make, level] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    const r = run(make, go, 20, hz, slow, stepped), at = `${kind} at ${way}`
    const frame = slow / hz
    for (const [brake, stop, away] of [[3.013, 4.613, 7], [11.013, 12.346, 14.6]]) {
      const lit = firstLit(r, brake)!, dark = firstDark(r, away)!
      note('braking: brake to lamp', way, (lit - brake) * 1000)
      note('pulling away: first gather to dark', way, (dark - away) * 1000)
      assert.ok(lit - brake <= 0.1 + 1e-9, `${at}: lit ${((lit - brake) * 1000).toFixed(0)} ms after the brake at ${brake}`)
      assert.ok(r.lit.slice(r.t.findIndex((x) => x >= lit), r.t.findIndex((x) => x >= away)).every(Boolean), `${at}: lit from the brake to the pull away (${brake})`)
      assert.ok(dark - away <= 0.55 + frame, `${at}: dark ${((dark - away) * 1000).toFixed(0)} ms after it pulled away at ${away}`)
      assert.ok(r.lit.slice(r.t.findIndex((x) => x >= dark), r.t.findIndex((x) => x >= brake + 6.5)).every((x) => !x), `${at}: and dark while it drives`)
      assert.equal(r.level[r.t.indexOf(lit)], level)
      assert.ok(stop < away)
    }
    assert.ok(changes(r).length === 4, `${at}: changes at ${changes(r).map((x) => x.toFixed(2)).join(' ')}`)
  }
})

test('a car that brakes again within 3 s of its lamp lighting waits for the 3 s, and hard braking and a stop never wait', () => {
  // It brakes to a stop, stands a moment, pulls away (the lamp goes dark in 0.5 s), and brakes again 1.3 s after the first light.
  for (const [kind, make] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    const at = `${kind} at ${way}`
    const hard = run(make, knots([[0, 40], [2.013, 40], [2.7, 0], [2.9, 0], [4.3, 40], [4.813, 40], [4.813 + 40 / 80, 0], [9, 0]]), 9, hz, slow, stepped)
    // Lit at 2.0, stands, pulls away at 2.9 (dark by 3.4), brakes at 80 cells/s2 at 4.813: 2.8 s after the light. HARD: at once.
    const litAt = firstLit(hard, 4.813)!
    assert.ok(litAt - 4.813 <= 0.1 + 1e-9, `${at}: hard braking 2.8 s after the last light lit ${((litAt - 4.813) * 1000).toFixed(0)} ms after`)
    note('hard braking 2.8 s after a light: brake to lamp', way, (litAt - 4.813) * 1000)
    // The same at a normal 25 cells/s2: it waits for the 3 s since the last light, and lights then.
    const soft = run(make, knots([[0, 40], [2.013, 40], [2.7, 0], [2.9, 0], [4.3, 40], [4.813, 40], [4.813 + 40 / 25, 0], [9, 0]]), 9, hz, slow, stepped)
    const wait = firstLit(soft, 4.813)!
    assert.ok(wait >= 5 - 1e-9 - slow / hz && wait - 5 <= 0.1 + slow / hz, `${at}: a normal brake 2.8 s after the last light lit at ${wait.toFixed(2)}, 3 s after it`)
    // A stop lights at once however near the last light: rolling at 12 and easing to a stop at 10 cells/s2 (under the braking that lights).
    const ease = run(make, knots([[0, 40], [2.013, 40], [2.7, 0], [2.9, 0], [3.6, 12], [3.8, 12], [5, 0], [9, 0]]), 9, hz, slow, stepped)
    const stopT = ease.t.find((x, i) => x > 3.8 && ease.v[i] < 0.5)!, lit = firstLit(ease, 3.8)!
    note('a stop 1.7 s after a light: v<0.5 to lamp', way, (lit - stopT) * 1000)
    assert.ok(lit - stopT <= 0.1 + slow / hz, `${at}: a stop 1.7 s after the last light lit ${((lit - stopT) * 1000).toFixed(0)} ms after it stood`)
  }
})

test('within 3 s of lighting only a clear pull away puts the lamp out', () => {
  for (const [kind, make] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    const at = `${kind} at ${way}`, frame = slow / hz
    // Lit at 2.0 by braking at 80 cells/s2, it stands from 2.5. A cautious driver gathers 14.5 cells/s2 from 2.6: 8 cells/s by 3.15.
    const away = run(make, knots([[0, 40], [2.013, 40], [2.513, 0], [2.6, 0], [5.36, 40], [9, 40]]), 9, hz, slow, stepped), dark = firstDark(away, 2.6)!
    note('a cautious pull away 0.6 s after a light: first gather to dark', way, (dark - 2.6) * 1000)
    assert.ok(dark - 2.6 <= 0.65 + frame, `${at}: dark ${((dark - 2.6) * 1000).toFixed(0)} ms after a cautious pull away`)
    // It rolls up to 9 at 5 cells/s2 and coasts: that is creeping, and the lamp waits for the 3 s.
    const roll = run(make, knots([[0, 40], [2.013, 40], [2.513, 0], [4.313, 9], [9, 9]]), 9, hz, slow, stepped), out = firstDark(roll, 2.5)!
    assert.ok(out >= 5 && out <= 5.2 + frame, `${at}: a slow roll to 9 went dark at ${out.toFixed(2)}, 3 s after it lit`)
    // It stopped once. Later it brakes from 40 to 20 and gathers 3 cells/s: 3 over the slowest of this braking, and not 23.
    const rolling = run(make, knots([[0, 40], [2.013, 40], [2.513, 0], [2.7, 0], [4.7, 40], [8.013, 40], [8.813, 20], [9.113, 23], [14, 23]]), 14, hz, slow, stepped)
    const lit = firstLit(rolling, 8.013)!, end = firstDark(rolling, lit)!
    assert.ok(end - lit >= 3 - 1e-9 && end - lit <= 3.1 + frame, `${at}: a touch of the throttle after rolling braking put the lamp out ${(end - lit).toFixed(2)} s after it lit`)
  }
})

test('between its two points the speed changes nothing, and nor does a gentle slowing down', () => {
  for (const [kind, make] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    const at = `${kind} at ${way}`
    // A gentle 8 cells/s2 from 60 to 4, then a crawl at 4 (between 2.5 and 6): it never lights.
    const gentle = run(make, knots([[0, 60], [2, 60], [2 + 56 / 8, 4], [30, 4]]), 30, hz, slow, stepped)
    assert.ok(gentle.lit.every((x) => !x), `${at}: slowing at 8 cells/s2 and crawling at 4 stays dark`)
    // Braked hard down to 4 (lit), it crawls at 4 and stays lit; it goes dark only once it rolls on over 6.
    const hard = run(make, knots([[0, 60], [2, 60], [2 + 56 / 40, 4], [30, 4]]), 30, hz, slow, stepped)
    assert.ok(hard.lit.slice(hard.t.findIndex((x) => x >= 3.5)).every(Boolean), `${at}: braked hard to a crawl at 4 it stays lit`)
    // Braked hard, then eased down at 8 cells/s2 (under the 12 it takes to light, over the 4 it takes to go dark): stays lit to the end.
    const eased = run(make, knots([[0, 80], [2, 80], [2.5, 60], [2.5 + 40 / 8, 20], [20, 20]]), 12, hz, slow, stepped)
    assert.ok(eased.lit.slice(eased.t.findIndex((x) => x >= 2.6), eased.t.findIndex((x) => x >= 7.4)).every(Boolean), `${at}: a lit lamp stays lit through an easing at 8 cells/s2`)
    // A car at 4, told it is lit from a stop, stays lit until it rolls over 6: at 5.9 it is lit still.
    const crawl = run(make, knots([[0, 0], [1, 0], [3, 5.9], [30, 5.9]]), 30, hz, slow, stepped)
    assert.ok(crawl.lit.every(Boolean), `${at}: from a stop to a crawl at 5.9 it stays lit`)
  }
})

test('a speed that is a little uneven from one frame to the next lights nothing', () => {
  // ±0.15 cells/s each frame is 18 to 50 cells/s2 between two frames, and nothing in a tenth of a second.
  for (const [kind, make] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    let i = 0
    const r = run(make, () => 20 + (i++ % 2 ? 0.15 : -0.15), 12, hz, slow, stepped)
    assert.ok(r.lit.every((x) => !x), `${kind} at ${way}: a jitter of 0.15 cells/s on a steady 20 lights nothing`)
  }
})

test('the same car has the same lamp at any frame rate, in turns or not, and in slow motion', () => {
  const go = knots([[0, 40], [3.013, 40], [4.613, 0], [7, 0], [9.222, 40], [11.013, 40], [12.346, 0], [14.6, 0], [16.822, 40], [20, 40]])
  for (const [kind, make] of KINDS) {
    const base = changes(run(make, go, 20, 60))
    for (const [way, hz, slow, stepped] of WAYS) {
      const list = changes(run(make, go, 20, hz, slow, stepped)), off = list.map((x, i) => Math.abs(x - base[i]))
      note('the same car: a change off from plain 60 Hz', way, Math.max(...off) * 1000)
      assert.equal(list.length, base.length, `${kind} at ${way}: ${list.map((x) => x.toFixed(2)).join(' ')} against ${base.map((x) => x.toFixed(2)).join(' ')}`)
      assert.ok(Math.max(...off) <= 0.1 + 2 * slow / hz, `${kind} at ${way}: a change is ${(Math.max(...off) * 1000).toFixed(0)} ms off`)
    }
  }
  // Braking at 11 cells/s2 (under what lights) never lights, and at 34 (over it, under HARD) always does, whatever the frames.
  for (const [kind, make] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    const soft = run(make, knots([[0, 50], [2, 50], [2 + 30 / 11, 20], [12, 20]]), 12, hz, slow, stepped)
    assert.ok(soft.lit.every((x) => !x), `${kind} at ${way}: 11 cells/s2 lights nothing`)
    const firm = run(make, knots([[0, 50], [2, 50], [2 + 30 / 34, 20], [12, 20]]), 12, hz, slow, stepped)
    assert.ok(firm.lit.slice(firm.t.findIndex((x) => x >= 2.3)).some(Boolean), `${kind} at ${way}: 34 cells/s2 lights`)
    assert.equal(changes(firm).length, 2, `${kind} at ${way}: and goes dark again once it has rolled for 3 s: ${changes(firm).map((x) => x.toFixed(2)).join(' ')}`)
  }
})

test('several reads in a frame are the first one, and a run of them is the run of one', () => {
  const go = knots([[0, 40], [3.013, 40], [4.613, 0], [7, 0], [9.222, 40], [11.013, 40], [12.346, 0], [14.6, 0], [16.822, 40], [20, 40]])
  for (const [kind, make] of KINDS) for (const [way, hz, slow, stepped] of WAYS) {
    const one = run(make, go, 20, hz, slow, stepped, 1), three = run(make, go, 20, hz, slow, stepped, 3)
    assert.deepEqual(three.level, one.level, `${kind} at ${way}`)
  }
})

const runs = (n: number) => { const b: number[] = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const saloon = () => {
  const size = [47, 15, 19], cells = runs(47 * 15 * 19)
  return { name: 'grey car', kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}

interface Row { t: number; v: number; lens: number | undefined; emit: number; wait: string }
type Scene = 'creep' | 'go' | 'sign'
/**
 * The real street (`street.frame` on a real `core.wasm`) with a straight road and a leader that a car comes up behind: that
 * goes at about `lead` cells a second with a gait (`creep`), that stands 6 s in 14 (`go`), or a stop sign at the end of the
 * road with a road across it (`sign`). Every traffic car's real speed, the lamp its own mesh lens gets (`lamps[0]`, what `show`
 * wrote for the draw) and the one `street.lights()` hands the light packer, at `hz` frames a second.
 */
async function streetRows(scene: Scene, hz: number, lead = 8, gait = 6): Promise<Map<number, Row[]>> {
  const cx = 700, cz = 4070
  const roads: any[] = scene === 'sign'
    ? [[900, 11, 12, 1, 32, [901, 13], 1, cx - 1500, cz, cx + 400, cz], [901, 12, 13, 1, 32, [], 0, cx + 400, cz, cx + 3000, cz], [902, 20, 12, 1, 32, [901, 13], 1, cx + 400, cz + 700, cx + 400, cz], [903, 12, 21, 1, 32, [], 0, cx + 400, cz, cx + 400, cz + 700]]
    : [[900, 11, 12, 1, 32, [900, 11], 0, cx - 1500, cz, cx + 1500, cz]]
  const random = Math.random
  let state = 7
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const out = new Map<number, Row[]>()
  try {
    await runDrivewaySim({
      cx, cz, walks: [] as any[], roads: roads as any, models: { saloon: saloon() },
      makeCar: (fy: number) => ({ id: 42, alive: true, controls: 'drive', size: [42, 16, 20], motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx - 9000, fy + 8, cz], front: [1, 0, 0], com: [21, 8, 10] } }),
      more: (core: any, fy: number) => ({ land: { ...core, ground_at: () => fy - 1, feet_at: () => fy, world_kind: (_x: number, y: number) => (y < fy ? 6 : 0), top_at: () => 6, crowd_step: (...a: any[]) => core.crowd_step(...a) } }),
    }, async ({ step, street, view, car: leader, fy }: any) => {
      const dt = 1 / hz
      for (let i = 0; i < 6; i++) { street.frame(dt, view); step(dt); await new Promise((r) => setTimeout(r, 5)) }
      const emitted: number[][] = []
      const sink = { addVehicle: (x: number, _y: number, z: number, ...r: number[]) => { emitted.push([x, z, r[13]]) }, addBeam() {}, add() {}, addSpot() {} }
      let t = 0, at = 0, mine: any
      if (scene === 'creep') {
        for (let i = 0; i < 5 * hz; i++) { street.frame(dt, view); step(dt) }
        const decks: any[] = []
        street.decks(cx, cz, 3000, decks)
        mine = decks.map((d) => d.of).find((c) => c.kind === 'traffic' && c.v > 20)
        assert.ok(mine, 'a traffic car is on the street')
        at = mine.x + 200
      }
      for (let i = 0, n = (scene === 'creep' ? 20 : 70) * hz; i < n; i++) {
        t += dt
        if (scene === 'creep') {
          const speed = Math.max(0, lead + gait * Math.sin(t * 2 * Math.PI * 1.8))
          at += speed * dt
          leader._where.at = [at, fy + 8, mine.z]; leader.state.speed = speed
        } else if (scene === 'go') {
          const phase = t % 14, speed = phase < 6 ? 0 : Math.min(40, 14 * (phase - 6))
          leader._lead = (leader._lead ?? cx + 700) + speed * dt
          leader._where.at = [leader._lead, fy + 8, cz + 16]; leader.state.speed = speed
        }
        street.frame(dt, view); step(dt)
        const decks: any[] = []
        street.decks(cx, cz, 3000, decks)
        emitted.length = 0
        street.lights(sink)
        for (const d of decks) {
          const c = d.of
          if (c.kind !== 'traffic' || (scene === 'creep' && c !== mine)) continue
          const emit = emitted.find((e) => e[0] === c.x && e[1] === c.z)?.[2] ?? 0
          if (!out.has(c.id)) out.set(c.id, [])
          out.get(c.id)!.push({ t, v: c.v, lens: c.shown === 'mesh' ? c.lamps?.[0] : undefined, emit, wait: c.wait ?? '' })
        }
      }
    })
  } finally { Math.random = random }
  return out
}

/** Real traffic, frame by frame: what the lamp did while the car braked, stood and pulled away. */
function judge(rows: Map<number, Row[]>, hz: number) {
  const k = Math.max(1, Math.round(0.1 * hz)), out = { cars: 0, stops: 0, signs: 0, stood: 0, standDark: 0, gatherLit: 0, gatherRun: 0, brakeDark: 0, brakeRun: 0, brakeDarkLate: 0, mismatch: 0, read: 0 }
  for (const list of rows.values()) {
    out.cars++
    if (list.some((r) => r.wait === 'stop sign')) out.signs++
    if (list.some((r) => r.v < 1.6 && r.t > list[0].t + 1)) out.stops++
    let lit = 0, dark = 0, lastLit = -Infinity
    for (let i = 0; i < list.length; i++) {
      const r = list[i], on = (r.lens ?? 0) > 0
      if (r.lens === undefined) { lit = dark = 0; continue }
      out.read++
      if (on !== r.emit > 0) out.mismatch++
      if (on) lastLit = r.t
      if (r.v < 1.6 && r.t > list[0].t + 0.5) { out.stood++; if (!on) out.standDark++ }
      if (i < k) continue
      const a = (r.v - list[i - k].v) / (r.t - list[i - k].t)
      if (a > 6 && r.v < 60 && on) { lit += 1 / hz; out.gatherLit += 1 / hz; out.gatherRun = Math.max(out.gatherRun, lit) } else lit = 0
      if (a < -20 && r.v > 5 && !on) {
        dark += 1 / hz; out.brakeDark += 1 / hz; out.brakeRun = Math.max(out.brakeRun, dark)
        // (Dark for a while with a lamp that was lit less than 3 s ago is the lamp that waits: that is not counted.)
        if (dark > 0.15 && r.t - lastLit > 3.05) out.brakeDarkLate = Math.max(out.brakeDarkLate, dark)
      } else dark = 0
    }
  }
  return out
}

test('a real traffic car held up at about 8 cells a second: its speed crosses 8, and its lamp does not follow it', async () => {
  for (const [what, lead, gait] of [['steady at 8', 8, 0], ['a gait of 6 cells a second, 1.8 times a second, round 8', 8, 6], ['a gait round 7.95', 7.95, 6]] as const) {
    const r = [...(await streetRows('creep', 60, lead, gait)).values()][0]
    const from = r.findIndex((x) => x.t > 8) // Past its slowing down to the leader.
    const v = r.slice(from).map((x) => x.v), crossings = v.filter((x, i) => i > 0 && (x < 8) !== (v[i - 1] < 8)).length
    const list = r.filter((x, i) => i > from && (x.lens! > 0) !== (r[i - 1].lens! > 0)).map((x) => x.t)
    const trace = `speed ${Math.min(...v).toFixed(3)} to ${Math.max(...v).toFixed(3)}, ${crossings} crossings of 8, lamp changes at ${list.map((x) => x.toFixed(2)).join(' ')}`
    if (gait > 0) assert.ok(crossings >= 20, `the car's speed crosses 8 over and over (${trace})`)
    assert.ok(Math.max(...v) - Math.min(...v) < 1, `and does not swing (${trace})`)
    assert.ok(gaps(list).every((g) => g >= 3 - 1e-9) && list.length <= 4, `${what}: ${trace}`)
    assert.ok(r.every((x) => (x.lens! > 0) === (x.emit > 0)), 'the lens and the light the street gives the packer agree')
  }
})

test('real traffic stopping at a sign and in a queue that moves: lit to stand and to brake, dark within 0.5 s of pulling away', async () => {
  for (const [scene, hz] of [['sign', 60], ['sign', 165], ['sign', 30], ['go', 60], ['go', 165]] as const) {
    const j = judge(await streetRows(scene, hz), hz), at = `${scene} at ${hz} Hz ${JSON.stringify(j, (_, x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x))}`
    note(`real street, ${scene}: longest run lit while gathering speed`, `${hz} Hz`, j.gatherRun * 1000)
    note(`real street, ${scene}: longest dark run braking over 20 with no lamp in 3 s`, `${hz} Hz`, j.brakeDarkLate * 1000)
    assert.ok(j.stops >= 2 && j.read > 1000, `cars stop: ${at}`)
    if (scene === 'sign') assert.ok(j.signs >= 3, `and at the sign: ${at}`)
    assert.equal(j.mismatch, 0, `the lens and the packer agree: ${at}`)
    assert.equal(j.standDark, 0, `every frame a car stands it is lit: ${at}`)
    assert.ok(j.stood > 0.3 * hz, `cars stood: ${at}`)
    assert.ok(j.gatherRun <= 0.6, `lit while it gathers speed for no more than 0.6 s: ${at}`)
    assert.equal(j.brakeDarkLate, 0, `braking at over 20 cells/s2 is never dark for long unless a lamp lit less than 3 s before: ${at}`)
  }
})

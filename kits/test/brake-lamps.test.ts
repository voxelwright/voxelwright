// #3137: a slow traffic car flashed a wet night street red. Its brake lamp followed `speed < 8` (robotaxis `< 12`), so a car
// creeping near that speed switched the lamp, and the light it casts on the road and the walls, every time its speed crossed
// the line. This drives the real traffic code (`street.frame` on a real `core.wasm`) to see the speed, then holds the lamp's
// rule to what a player should see, at 30, 60 and 165 frames a second and in slow motion. No GPU.
import assert from 'node:assert/strict'
import test from 'node:test'
import { runDrivewaySim } from './driveway.mjs'
import { brakeLampOn } from '../open-world/street/brake-lamp.ts'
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
/** One car through `seconds` of simulation time; `speed(t)` is its speed at t seconds after the start. */
function run(make: (v: number) => any, speed: (t: number) => number, seconds: number, hz: number, slow = 1): Trace {
  const c = make(speed(0)), out: Trace = { t: [], v: [], lit: [], level: [] }, dt = slow / hz
  for (let i = 0; i * dt <= seconds; i++) {
    const t = i * dt
    c.v = speed(t)
    const brake = models.carLampState(c, START + t).brake
    out.t.push(t); out.v.push(c.v); out.lit.push(brake > 0); out.level.push(brake)
  }
  return out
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

test('a car that brakes from street speed lights within 100 ms, even just after its lamp went dark', () => {
  for (const [kind, make, level] of KINDS) for (const hz of RATES) for (const slow of SLOWS) {
    for (const decel of [20, 30, 60, 90]) {
      // Braking starts 0.013 s after a frame, so no frame lands exactly on it.
      const at = 5.013, r = run(make, (t) => Math.max(0, 45 - decel * Math.max(0, t - at)), 12, hz, slow)
      assert.ok(!r.lit[0] && !r.lit.slice(0, r.t.findIndex((t) => t > at - 0.05)).some(Boolean), `${kind}: dark while cruising`)
      const lit = firstLit(r, at)!
      assert.ok(lit - at <= 0.1 + 1e-9, `${kind} at ${hz} Hz x${slow}, ${decel} cells/s2: lit ${((lit - at) * 1000).toFixed(0)} ms after the brake`)
      assert.equal(r.level[r.t.indexOf(lit)], level)
    }
    // It stops, drives off, and brakes hard again two seconds later: the hold must not keep that lamp dark.
    const go = (t: number) => (t < 5 ? 0 : t < 7.5 ? 18 * (t - 5) : t < 10.013 ? 45 : Math.max(0, 45 - 60 * (t - 10.013)))
    const r = run(make, go, 16, hz, slow), dark = firstDark(r, 5)!, again = firstLit(r, dark)!
    assert.ok(dark < 6 && again - 10.013 <= 0.1 + 1e-9, `${kind} at ${hz} Hz x${slow}: dark at ${dark.toFixed(2)}, lit again ${((again - 10.013) * 1000).toFixed(0)} ms after a hard brake`)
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
  c.v = 0
  assert.equal(brakeLampOn(c, 60), true, 'it was not looked at for 10 s')
  c.v = 45
  assert.equal(brakeLampOn(c, 20), false, 'simulation time went back')
})

test('the rule takes nothing from the heap a frame', () => {
  const c = car(0)
  for (let i = 0; i < 1e5; i++) { c.v = 20 + 20 * Math.sin(i * 0.01); brakeLampOn(c, START + i / 60) } // warm up
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < 1e6; i++) { c.v = 20 + 20 * Math.sin(i * 0.01); brakeLampOn(c, START + 2000 + i / 60) }
  const grew = process.memoryUsage().heapUsed - before
  assert.ok(grew < 8e6, `${grew} bytes over a million reads`)
})

const runs = (n: number) => { const b: number[] = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const saloon = () => {
  const size = [47, 15, 19], cells = runs(47 * 15 * 19)
  return { name: 'grey car', kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}

/**
 * A traffic car from the real street behind something that goes about 8 cells a second ahead of it in its lane: a person
 * who walks slowly, or a car that crawls, with the unevenness of a gait. What its speed and its brake lamp do over 20 s.
 */
async function creepBehind(lead: number, gait: number) {
  const cx = 700, cz = 4070
  const roads: any[] = [[900, 11, 12, 1, 32, [900, 11], 0, cx - 1500, cz, cx + 1500, cz]]
  const random = Math.random
  let state = 7
  Math.random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const out = { t: [] as number[], v: [] as number[], lit: [] as boolean[], gap: [] as number[] }
  try {
    await runDrivewaySim({
      cx, cz, walks: [] as any[], roads: roads as any, models: { saloon: saloon() },
      makeCar: (fy: number) => ({ id: 42, alive: true, controls: 'drive', size: [42, 16, 20], motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx - 9000, fy + 8, cz], front: [1, 0, 0], com: [21, 8, 10] } }),
      more: (core: any, fy: number) => ({ land: { ...core, ground_at: () => fy - 1, feet_at: () => fy, world_kind: (_x: number, y: number) => (y < fy ? 6 : 0), top_at: () => 6, crowd_step: (...a: any[]) => core.crowd_step(...a) } }),
    }, async ({ step, street, view, car: leader, fy }: any) => {
      const dt = 1 / 60
      for (let i = 0; i < 6; i++) { street.frame(dt, view); step(dt); await new Promise((r) => setTimeout(r, 5)) }
      for (let i = 0; i < 300; i++) { street.frame(dt, view); step(dt) }
      const mine = street.cars(cx, cz, 4000).filter((c: any) => c.kind === 'traffic').find((c: any) => c.v > 20)
      assert.ok(mine, 'a traffic car is on the street')
      const lamp = car(mine.v)
      let at = mine.x + 200, t = 0
      for (let i = 0; i < 20 * 60; i++) {
        t += dt
        const speed = Math.max(0, lead + gait * Math.sin(t * 2 * Math.PI * 1.8))
        at += speed * dt
        leader._where.at = [at, fy + 8, mine.z]; leader.state.speed = speed
        street.frame(dt, view); step(dt)
        const c = street.cars(cx, cz, 4000).find((k: any) => k.id === mine.id)
        out.t.push(t); out.v.push(c.v); out.gap.push(at - c.x)
        lamp.v = c.v
        out.lit.push(models.carLampState(lamp, 1000 + t).brake > 0)
      }
    })
  } finally { Math.random = random }
  return out
}

test('a real traffic car held up at about 8 cells a second: its speed crosses 8, and its lamp does not follow it', async () => {
  for (const [what, lead, gait] of [['steady at 8', 8, 0], ['a gait of 6 cells a second, 1.8 times a second, round 8', 8, 6], ['a gait round 7.95', 7.95, 6]] as const) {
    const r = await creepBehind(lead, gait)
    const from = r.t.findIndex((t) => t > 8) // Past its slowing down to the leader.
    const v = r.v.slice(from), crossings = v.filter((x, i) => i > 0 && (x < 8) !== (v[i - 1] < 8)).length
    const list = changes({ ...r, level: [] } as Trace).filter((t) => t > 8), trace = `speed ${Math.min(...v).toFixed(3)} to ${Math.max(...v).toFixed(3)}, ${crossings} crossings of 8, lamp changes at ${list.map((t) => t.toFixed(2)).join(' ')}`
    if (gait > 0) assert.ok(crossings >= 20, `the car's speed crosses 8 over and over (${trace})`)
    assert.ok(Math.max(...v) - Math.min(...v) < 1, `and does not swing (${trace})`)
    assert.ok(gaps(list).every((g) => g >= 3 - 1e-9) && list.length <= 4, `${what}: ${trace}`)
  }
})

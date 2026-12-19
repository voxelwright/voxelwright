// A straight two-way street on paper for the played check's driver (key-driver.mjs): the same driver, its real looks and its
// real keys, with no page and no GPU. Run 41 took eight minutes of a played run to show that the driver pulls out past one
// car of a queue and then stands in the oncoming lane for good; here that takes a second. It says nothing about the game's street.
import { takeTheWheel } from './key-driver.mjs'

const HALF = 24, WIDE = 11, STEP = 0.05

/** Whether two cars on the ground overlap: each { x, z, yaw, long, wide }, `long` and `wide` in halves. */
function touch(a, b) {
  const dx = b.x - a.x, dz = b.z - a.z
  return [a.yaw, a.yaw + Math.PI / 2, b.yaw, b.yaw + Math.PI / 2].every((w) => {
    const c = Math.cos(w), s = Math.sin(w), reach = (k) => k.long * Math.abs(Math.cos(k.yaw - w)) + k.wide * Math.abs(Math.sin(k.yaw - w))
    return Math.abs(dx * c + dz * s) < reach(a) + reach(b)
  })
}

/**
 * Drives along +x (cells; our lane is z +17, the oncoming one -17) for `seconds`, or until `to`. `cars(t, me)` are the others at
 * second t, each { id, x, z, v, long, wide, model, wait, waitReason, heading }, `lights(t)` the heads, each { x, line, shown }.
 * `at` is where we start. Returns a look each 0.05 s: { t, x, z, v, want, hit, far }, `far` being left of the middle line.
 */
export async function driveOnPaper({ cars, lights = () => [], at = { x: 0, z: 17 }, seconds = 120, to = 3000 }) {
  const me = { ...at, yaw: 0, v: 0 }, held = new Set(), trace = []
  let now = 0, over = false, waiting = [], due = false
  const here = () => cars(now, me).map((c) => ({ kind: 'traffic', modelId: c.model ?? 'pious', y: 0, heading: 0, v: 0, long: 48, wide: 22, wait: '', ...c }))
  const step = () => {
    due = false
    if (over) return
    now += STEP
    const gas = held.has('w'), brake = held.has('s')
    // As the real car answered in run 41: 7 m/s2 on the gas, 12 on the brakes and 5 in reverse.
    me.v += STEP * (gas ? (me.v < 0 ? 120 : 70) : brake ? (me.v > 0 ? -118 : -52) : -Math.sign(me.v) * 8)
    me.v = Math.max(-90, Math.min(200, Math.abs(me.v) < 1 && !gas && !brake ? 0 : me.v))
    const was = { ...me }
    me.yaw += STEP * me.v * ((held.has('d') ? 1 : 0) - (held.has('a') ? 1 : 0)) * Math.min(0.018, 118 / Math.max(1, me.v * me.v))
    me.x += Math.cos(me.yaw) * me.v * STEP; me.z += Math.sin(me.yaw) * me.v * STEP
    // Against somebody it stops where it was before, and can drive away from them.
    const hit = here().find((c) => touch({ ...me, long: HALF, wide: WIDE }, { x: c.x, z: c.z, yaw: c.heading, long: c.long / 2, wide: c.wide / 2 }) && Math.hypot(c.x - me.x, c.z - me.z) < Math.hypot(c.x - was.x, c.z - was.z))
    if (hit) Object.assign(me, was, { v: 0 })
    trace.push({ t: now, x: me.x, z: me.z, v: me.v, far: me.z < 0, hit: hit?.id })
    if (now >= seconds || me.x >= to) over = true
    const call = waiting; waiting = []
    for (const f of call) f(now * 1000)
  }
  const fakes = {
    performance: { now: () => now * 1000 },
    requestAnimationFrame: (f) => { waiting.push(f); if (!due) { due = true; setImmediate(step) } },
    document: { querySelector: () => null },
    engine: {
      alive: {
        riding: { id: 1 }, things: [], telemetry: { get kmh() { return Math.abs(me.v) / 10 * 3.6 } },
        where: () => ({ at: [me.x, 5, me.z], front: [Math.cos(me.yaw), 0, Math.sin(me.yaw)] }),
      },
      intro: { state: 'escaped', scene: 'garage', metres: 0 },
      map: { route: { routed: true, points: Array.from({ length: 81 }, (_, i) => [i * 10 - 200, 0]).flat() } },
      kind: () => 0, ground: () => 0,
      street: {
        roads: () => [{ flags: 0, lanes: 1, line: [-2000, 0, 6000, 0] }], carOfThing: () => ({ id: 0 }),
        snapshot: (x, z, r) => here().filter((c) => Math.hypot(c.x - x, c.z - z) < r + c.long / 2),
        signalsShown: (x, z, r) => lights(now).filter((l) => Math.abs(l.x - x) < r).map((l) => ({ z: 0, dx: 1, dz: 0, ...l })),
      },
    },
  }
  const real = Object.fromEntries(Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
  try {
    const page = { evaluate: async (f, arg) => (over ? null : f(arg)), keyboard: { down: async (k) => { held.add(k) }, up: async (k) => { held.delete(k) } } }
    const wheel = await takeTheWheel(page, { way: [0, 0, 10, 0], spans: [0, 4, 0], bay: [7000, 0] })
    await wheel.driving
    return { trace, looks: wheel.log.filter((l) => !l.hit), reversed: globalThis.__player.me.reversed }
  } finally {
    for (const [k, was] of Object.entries(real)) if (was) Object.defineProperty(globalThis, k, was); else delete globalThis[k]
  }
}

/** The longest (s) it stood still left of the middle line in one go, and when that began: { s, from }. */
export function stoodFar(trace) {
  let from = null, best = { s: 0, from: null }
  for (const l of trace) {
    if (!l.far || Math.abs(l.v) > 15) { from = null; continue }
    from ??= l.t
    if (l.t - from > best.s) best = { s: l.t - from, from }
  }
  return best
}

/**
 * A street drawn from `seed`, for `driveOnPaper`: a light with a queue at it, sometimes one that stands through its green for a minute or two behind
 * a car that waits for its turn, traffic coming the other way, and cars at both kerbs. Everybody keeps behind whoever is ahead, us too.
 */
export function drawnStreet(seed) {
  const rnd = (a, b) => a + (b - a) * ((seed = (seed * 48271) % 2147483647) / 2147483647)
  for (let i = 0; i < 5; i++) rnd(0, 1)
  const line = rnd(500, 1300), green = rnd(0, 60), shown = (t) => { const c = (t + green) % 60; return c < 22 ? 'green' : c < 26 ? 'amber' : 'red' }
  const list = [], held = rnd(0, 1) < 0.5 ? rnd(40, 130) : 0
  const add = (way, x) => { const bus = rnd(0, 1) < 0.2; list.push({ id: 100 + list.length, way, x, z: 17 * way, v: 0, heading: way > 0 ? 0 : Math.PI, long: bus ? 122 : 48, wide: bus ? 26 : 22, model: bus ? 'bus' : 'pious', wait: 'queue' }) }
  for (let n = Math.floor(rnd(1, 6)), x = 75; n > 0 && x < line - 80; n--) { add(1, x); x += rnd(75, 130) + (list.at(-1).long - 48) / 2 }
  const head = list.at(-1)
  for (let x = rnd(200, 900), most = rnd(150, 900); x < 5000; x += rnd(130, most)) { add(-1, x); list.at(-1).v = 100 }
  for (const z of [61, -86]) for (let x = -200 + rnd(0, 60); x < 2600; x += rnd(56, 140)) list.push({ id: 100 + list.length, kind: 'parked', x, z, v: 0, long: 47, wide: 22 })
  let now = 0
  const cars = (t, me) => {
    const dt = t - now
    now = t
    for (const c of list) {
      if (!c.way || !dt) continue
      let free = Infinity
      for (const o of [...list, { x: me.x, z: me.z, long: 48, us: true }]) {
        const ahead = (o.x - c.x) * c.way
        if (o !== c && o.kind !== 'parked' && ahead > 0 && Math.abs(o.z - c.z) < 24) free = Math.min(free, ahead - o.long / 2 - c.long / 2)
      }
      const stop = (line - c.x) * c.way - c.long / 2 + (c.way > 0 ? 0 : -70), red = shown(t) !== 'green' && stop > -5
      const waits = c === head && t < held, want = waits ? 0 : Math.min(130, Math.sqrt(2 * 50 * Math.max(0, Math.min(free - 18, red ? stop : Infinity))))
      c.v = want > c.v ? Math.min(want, c.v + 30 * dt) : Math.max(want, c.v - 90 * dt)
      c.x += c.way * c.v * dt
      c.wait = c.v > 10 ? '' : waits ? 'its turn' : red && stop < free ? 'lights' : free < 60 ? 'queue' : ''
    }
    return list
  }
  return { cars, lights: (t) => [{ x: line, line: 0, shown: shown(t) }], held, queue: list.filter((c) => c.way > 0).length, to: line + 700, seconds: 300 }
}

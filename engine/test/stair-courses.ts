// Random courses over the map's stairs (#3167): road, pavement, landings and flights, kerbs, turns and stops, each from its seed.
// What a runner does on one is measured in the real core: the longest time nothing is under their feet, and how far they come.
// The seeds kept here are to throw nobody off for longer than the core did before a leg knew of slopes.
//
//   node engine/test/stair-courses.ts [--core file.wasm]                      (after npm run core)
//   node engine/test/stair-courses.ts --sweep 1000 [--from 1] before.wasm after.wasm     every course on both cores, compared
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

Object.assign(globalThis, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
const { numbers } = await import('../page/living.ts')
const { BODY, ON_FOOT } = await import('../page/person.ts')
const { read } = await import('../page/told.ts')

interface Core {
  memory: WebAssembly.Memory
  bay_room(n: number): number; bay_load(): number; edits_room(n: number): number; world_edit(n: number): number
  world_under(x: number, y: number, z: number, down: number): number
  living_figure(...at: number[]): number; living_last(): number; living_motor(id: number, n: number): void
  living_walk(id: number, heading: number, go: number, side: number, rise: number, jump: number): void
  bodies_advance(dt: number): number; bodies_words(): number
}
const ROAD = 0, PAVEMENT = 1, STAIR = 65, START = 700, LAST = 2400
/** A stretch of a course: how long it is (cells), how steep (per cent) and what it is. */
interface Stretch { long: number; steep: number; is: number }
interface Course { seed: number; way: 'down' | 'up'; aslant: number; pace: 'walk' | 'jog' | 'sprint'; runUp: number; stretches: Stretch[]; kerbs: { at: number; high: number }[]; then: 'on' | 'turn' | 'stop'; /** Where they turn or stop, from the first stair (cells). */ where: number }
const PACE = { walk: 15 / 70, jog: 37 / 70, sprint: 1 }

const course = (seed: number): Course => {
  let s = seed * 0x9e3779b9 >>> 0
  const any = () => { s = s + 0x6d2b79f5 >>> 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 2 ** 32 }
  const from = (a: number, b: number) => a + any() * (b - a), one = <T>(list: readonly T[]): T => list[Math.floor(any() * list.length)]!
  const way = one(['down', 'up'] as const), pace = one(['walk', 'jog', 'sprint', 'sprint'] as const), stretches: Stretch[] = []
  const road = Math.round(one([0, from(5, 15), from(15, 31), from(15, 31)])), flights = 1 + Math.floor(any() * 3)
  if (any() < 0.5) stretches.push({ long: Math.round(from(5, 40)), steep: one([0, road]), is: PAVEMENT })
  for (let i = 0; i < flights; i++) {
    const steep = Math.round(from(10, 50)), treads = Math.round(2 * 30 ** any())
    // (A riser is two cells.)
    stretches.push({ long: Math.round(Math.min(500, treads * 200 / steep)), steep, is: STAIR })
    if (i < flights - 1) stretches.push({ long: Math.round(from(5, 40)), steep: one([0, 0, road]), is: one([PAVEMENT, PAVEMENT, ROAD]) })
  }
  const length = stretches.reduce((a, b) => a + b.long, 0)
  return {
    seed, way, pace, aslant: any() < 0.5 ? 0 : from(-45, 45), runUp: pace === 'walk' ? from(20, 60) : from(60, 300), then: one(['on', 'on', 'turn', 'stop'] as const), where: from(-20, Math.min(length, 250)),
    stretches: [{ long: START, steep: road, is: ROAD }, ...stretches, { long: LAST, steep: one([0, road]), is: one([PAVEMENT, ROAD]) }],
    kerbs: any() < 0.3 ? [{ at: Math.round(from(-50, length + 30)), high: one([1, 2]) }] : [],
  }
}

interface Run { /** The most steps (1/120 s) on end that nothing was under them, and where. */ air: number; at: number; /** All such steps. */ all: number; /** How far they came over the ground (cells). */ far: number }
const run = (wasm: WebAssembly.Module, c: Course, shift = 0): Run => {
  const core = new WebAssembly.Instance(wasm, {}).exports as unknown as Core, sign = c.way === 'down' ? -1 : 1
  const ends: { to: number; high: number; s: Stretch }[] = []
  for (let to = 0, high = 0, i = 0; i < c.stretches.length; i++) { const s = c.stretches[i]!; to += s.long; high += s.long * s.steep * 0.01 * sign; ends.push({ to, high, s }) }
  const on = (x: number) => ends.find((e) => x < e.to) ?? ends.at(-1)!
  const base = 1500 - ends[0]!.high, level = (x: number) => { const e = on(x); return base + e.high - (e.to - x) * e.s.steep * 0.01 * sign }
  const ground: number[] = []
  for (const [n, by, off] of [[251, 10, 0], [532, 5, -80]] as const) for (let i = 0; i < n * n; i++) ground.push(Math.max(60, Math.round(level(i % n * by + off))))
  const bytes = new Uint8Array(64 + ground.length * 2 + 2 * 532 * 532)
  bytes.set(new Uint8Array(new Int32Array([0x31594142, 0, 0, 2500, 10, 251, 0, 0, 5, 532, -80, -80, 0, 0, 0, 0]).buffer))
  bytes.set(new Uint8Array(new Int16Array(ground).buffer), 64)
  for (let i = 0; i < 532 * 532; i++) bytes[64 + ground.length * 2 + i] = on(i % 532 * 5 - 80).s.is
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer).set(bytes, at)
  assert.ok(core.bay_load() > 0)
  const top = (x: number, z: number) => core.world_under(Math.floor(x), Math.round(level(x)) + 14, Math.floor(z), 60)
  const Z = 1250
  for (const k of c.kerbs) {
    const x = START + k.at, boxes = [5, 0]
    for (let i = 0; i < 20; i++) { boxes.push(x + i, x + i + 1, top(x + i, Z), top(x + i, Z) + k.high, 0, 2500, 10); boxes[1]!++ }
    const room = core.edits_room(boxes.length); new Int32Array(core.memory.buffer, room, boxes.length).set(boxes); core.world_edit(-1)
  }
  const turn = c.aslant * Math.PI / 180, x0 = Math.round(START - c.runUp * Math.cos(turn)) - shift, z0 = Math.round(Z - c.runUp * Math.sin(turn))
  core.living_figure(x0, top(x0, z0) + 4, z0, ...BODY)
  const id = core.living_last(), motor = numbers(ON_FOOT), room = core.edits_room(motor.length)
  new Float32Array(core.memory.buffer, room, motor.length).set(motor); core.living_motor(id, motor.length)
  let x = x0, z = z0, air = 0, past = false
  const out: Run = { air: 0, at: 0, all: 0, far: 0 }
  for (let k = 0; k < 1200; k++) {
    past ||= c.then !== 'on' && x >= START + c.where
    core.living_walk(id, turn, k < 180 || (past && c.then === 'stop') ? 0 : past ? -PACE[c.pace] : PACE[c.pace], 0, 0, 0)
    const n = core.bodies_advance(1 / 120), told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), n))
    const b = told.moves.find((b) => b.id === id), l = (told.live as { id: number; feet: number }[]).find((l) => l.id === id), was = [x, z] as const
    if (b) { x = b.pos[0]!; z = b.pos[2]! }
    if (k < 180) continue
    out.far += Math.hypot(x - was[0], z - was[1])
    if (l?.feet !== 0) { air = 0; continue }
    out.all++
    if (++air > out.air) { out.air = air; out.at = x - START }
  }
  return out
}
const told = (c: Course) => `${c.seed}: ${c.way} ${c.pace}${c.aslant ? ` ${c.aslant.toFixed(0)}° aslant` : ''}, ${c.then}${c.then === 'on' ? '' : ` at ${c.where.toFixed(0)}`}; ${c.stretches.map((s, i) => `${s.is === STAIR ? 'stair' : s.is ? 'pavement' : 'road'} ${s.steep}%${i && i < c.stretches.length - 1 ? ` ${s.long}` : ''}`).join(', ')}${c.kerbs.map((k) => `; kerb of ${k.high} at ${k.at}`).join('')}`

const sweep = process.argv.indexOf('--sweep')
if (sweep > 0) {
  const count = Number(process.argv[sweep + 1]), first = process.argv.indexOf('--from') > 0 ? Number(process.argv[process.argv.indexOf('--from') + 1]) : 1
  const [before, after] = process.argv.filter((a) => a.endsWith('.wasm')).map((f) => new WebAssembly.Module(readFileSync(f))) as [WebAssembly.Module, WebAssembly.Module]
  const shift = process.argv.includes('--noise') ? 1 : 0, rows: { c: Course; a: Run; b: Run }[] = []
  for (let seed = first; seed < first + count; seed++) { const c = course(seed); rows.push({ c, a: run(before, c), b: run(after, c, shift) }) }
  const say = (name: string, part: typeof rows) => {
    const by = part.map((r) => r.b.air - r.a.air), far = part.map((r) => r.b.far / r.a.far - 1), many = (v: number[], ok: (n: number) => boolean) => v.filter(ok).length
    console.log(`${name.padEnd(24)} ${part.length} courses; in the air: ${many(by, (v) => v > 3)} over 3 steps worse, ${many(by, (v) => v > 10)} over 10, ${many(by, (v) => v < -3)} over 3 better, ${many(by, (v) => v < -10)} over 10; longest ${Math.max(...part.map((r) => r.a.air))} -> ${Math.max(...part.map((r) => r.b.air))}, mean ${(part.reduce((a, r) => a + r.a.air, 0) / part.length).toFixed(1)} -> ${(part.reduce((a, r) => a + r.b.air, 0) / part.length).toFixed(1)}; distance: ${many(far, (v) => v < -0.03)} over 3 % less, ${many(far, (v) => v > 0.03)} over 3 % more`)
  }
  say('all', rows)
  for (const way of ['down', 'up'] as const) for (const then of ['on', 'turn', 'stop'] as const) say(`${way}, ${then}`, rows.filter((r) => r.c.way === way && r.c.then === then))
  for (const pace of ['walk', 'jog', 'sprint'] as const) say(pace, rows.filter((r) => r.c.pace === pace))
  console.log('worst in the air'); for (const r of [...rows].sort((p, q) => (q.b.air - q.a.air) - (p.b.air - p.a.air)).slice(0, 15)) console.log(`  ${r.a.air} -> ${r.b.air} at ${r.b.at.toFixed(0)}  ${told(r.c)}`)
  console.log('least distance'); for (const r of [...rows].sort((p, q) => p.b.far / p.a.far - q.b.far / q.a.far).slice(0, 6)) console.log(`  ${r.a.far.toFixed(0)} -> ${r.b.far.toFixed(0)}  ${told(r.c)}`)
  console.log('most distance'); for (const r of [...rows].sort((p, q) => q.b.far / q.a.far - p.b.far / p.a.far).slice(0, 6)) console.log(`  ${r.a.far.toFixed(0)} -> ${r.b.far.toFixed(0)}  ${told(r.c)}`)
  process.exit()
}

/** Seeds, and what the core did on them before #3167: the longest time in the air, and how far they came. The first ones were worse while a stair had no slope but near its top. */
const KEPT = [
  [284, 14, 312], [86, 33, 312], [150, 55, 526], [257, 46, 587], [345, 53, 563],
  [1, 0, 127], [2, 9, 127], [3, 0, 127], [4, 0, 312], [9, 0, 546], [13, 41, 587], [14, 0, 271], [15, 0, 312], [17, 9, 312], [29, 26, 234], [55, 12, 308],
  [58, 9, 303], [99, 51, 564], [145, 20, 573], [156, 67, 587], [209, 34, 573], [221, 50, 318], [246, 60, 561], [307, 41, 587],
] as const
const given = process.argv.indexOf('--core'), wasm = new WebAssembly.Module(readFileSync(given > 0 ? process.argv[given + 1]! : join(import.meta.dirname, '../page/core.wasm')))
let failed = 0, before = 0, after = 0
for (const [seed, air, far] of KEPT) {
  const c = course(seed), r = run(wasm, c), ok = r.air <= air + 3 && r.far > far * (c.then === 'stop' ? 0.9 : 0.97)
  before += air; after += r.air; if (!ok) failed++
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${r.air} steps in the air (${air} before), ${r.far.toFixed(0)} cells (${far}): ${told(c)}`)
}
// (Each may be a little worse. Together they are far better, or a stair has lost its slope.)
if (after > before / 3) { failed++; console.log(`  FAIL ${after} steps in all, ${before} before`) }
console.log(failed ? `stair-courses: ${failed} failed` : `stair-courses: ok, ${KEPT.length} courses, ${after} steps in the air in all, ${before} before`)
process.exit(failed ? 1 : 0)

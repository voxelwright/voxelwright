// Someone who runs up or down a street is drawn evenly over it (#3167). The body rides the surveyed road, which lies up to a cell
// lower than the cells that hold it, and the page drew it on between two answers of the solver only as far down as the tops
// of those cells: in some frames and not in others. The real controller, core and road, with the solver's answers late.
//
//   node engine/test/person-slope.ts [--core file.wasm] [--rows out.json]      (after npm run core)
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

Object.assign(globalThis, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
const { numbers } = await import('../page/living.ts')
const { BODY, ON_FOOT, person } = await import('../page/person.ts')
const { read } = await import('../page/told.ts')

type Asked = Parameters<Parameters<typeof person>[0]['send']>[0]
/** Just what this asks of the core. */
interface Core {
  memory: WebAssembly.Memory
  bay_room(n: number): number; bay_load(): number; edits_room(n: number): number; world_edit(n: number): number
  world_kind(x: number, y: number, z: number): number; world_under(x: number, y: number, z: number, down: number): number
  world_road_top(x: number, z: number, top: number): number
  living_figure(...at: number[]): number; living_last(): number; living_motor(id: number, n: number): void
  living_walk(id: number, heading: number, go: number, side: number, rise: number, jump: number): void
  living_place(id: number, ...to: number[]): void; living_kick(id: number, ...by: number[]): void
  bodies_advance(dt: number): number; bodies_words(): number; bodies_draw_moves(): number; bodies_last_steps(): number
  bodies_last_pose_dt(): number; bodies_pose_horizon(): number; bodies_count(): number
}
const arg = (name: string): string | undefined => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1] }
const wasm = new WebAssembly.Module(readFileSync(arg('core') ?? join(import.meta.dirname, '../page/core.wasm')))

/** A surveyed street that climbs `percent` along z, one knot a metre, each rounded to a cell as the survey's are. */
const street = (percent: number): Core => {
  const core = new WebAssembly.Instance(wasm, {}).exports as unknown as Core
  const ground: number[] = []
  for (const [size, stride] of [[101, 1], [201, 2]] as const) for (let i = 0; i < size * size; i++) ground.push(Math.round(20 + Math.floor(i / size) / stride * percent / 10))
  const bytes = new Uint8Array(64 + ground.length * 2 + 2 * 201 * 201)
  bytes.set(new Uint8Array(new Int32Array([0x31594142, 0, 0, 1000, 10, 101, 0, 0, 5, 201, 0, 0, 0, 0, 0, 0]).buffer))
  bytes.set(new Uint8Array(new Int16Array(ground).buffer), 64)
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer).set(bytes, at)
  assert.ok(core.bay_load() > 0)
  return core
}

interface Row { t: number; at: number[]; drawn: number[]; eye: number; /** The road's height under the drawn feet, and under the body where the core last had it. */ road: number; roadAt: number; air: boolean; /** How far it was pushed back in this frame (cells). */ pushed: number }
interface Run { percent: number; fps: number; head?: boolean; seconds?: number; way?: 'down' | 'up'; /** How many frames the answer of frame `i` takes. */ late: (i: number) => number; lay?: number[]; jumpAt?: number; /** A page that is told of no road, as it was before. */ blind?: boolean; /** When something stands in its way for one frame, just where the core last had it. */ pushAt?: number }

export const run = ({ percent, fps, head = false, seconds = 3, way = 'down', lay, late, jumpAt = Infinity, blind = false, pushAt = Infinity }: Run): Row[] => {
  const core = street(percent), dt = 1 / fps, X = 500, z = way === 'down' ? 850 : 300, floor = Math.round(20 + z * percent / 100) + 1
  if (lay) { const at = core.edits_room(lay.length); new Int32Array(core.memory.buffer, at, lay.length).set(lay); core.world_edit(-1) }
  const pose = { x: X / 10, y: floor / 10 + 2, z: z / 10, yaw: way === 'down' ? 0 : Math.PI, pitch: -0.1 }
  const queue: { ask: Asked; due: number }[] = [], rows: Row[] = []
  let now = 0, frame = 0, press: ((code: string) => void) | undefined
  const shows: ((view: null, seconds: number) => unknown)[] = []
  const o = {
    send: (ask: Asked) => { queue.push({ ask, due: 0 }) }, wake() {}, own: false, seed: 1, pose,
    kind: (x: number, y: number, c: number) => core.world_kind(x, y, c),
    ...(blind ? {} : { roadTop: (x: number, c: number, top: number) => core.world_road_top(x, c, top) }),
    input: { held: (code: string) => now > 0.5 && (code === 'KeyW' || code === 'ShiftLeft'), turn: () => [0, 0], stick: [0, 0], push: (mode: { key?: (code: string) => void }) => { press = mode.key; return () => {} } },
    hud: { card() {}, notice() {} }, folk: { from: shows, draw() {}, drop() {} },
  }
  const me = person(o as unknown as Parameters<typeof person>[0])
  me.walk(true)
  let pushed = 0
  if (pushAt < Infinity) me.footPushOut = (_x, _y, c, _r, by) => {
    const back = me.feet!.at[2] - c
    if (now < pushAt || now >= pushAt + dt || Math.abs(back) < 1e-3) return null
    by[0] = by[1] = 0; by[2] = back; pushed = Math.abs(back)
    return by
  }
  if (head) me.view = 'head'
  const words = (n: number) => new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice()
  const motor = (id: number, list: readonly number[]) => { const at = core.edits_room(list.length); new Float32Array(core.memory.buffer, at, list.length).set(list); core.living_motor(id, list.length) }
  // What mover.ts does with what a person asks, in its order.
  const work = (a: Asked & { tick?: number }) => {
    const ask = a as any
    if (ask.figure) { const n = core.living_figure(X - 2, floor + 1, z - 1, ...BODY), figure = core.living_last(), said = words(n); motor(figure, [...numbers(ON_FOOT)]); me.heard({ figure, spawned: figure, bodies: 1 } as any, read(said)); return }
    if (ask.walk) core.living_walk(ask.walk.id, ask.walk.heading, ask.walk.go, ask.walk.side, ask.walk.rise, ask.walk.jump ? 1 : 0)
    if (ask.motor) motor(ask.motor.id, ask.motor.numbers)
    if (ask.place) core.living_place(ask.place.id, ...ask.place.at, ...ask.place.rot)
    if (ask.kick) core.living_kick(ask.kick.id, ...ask.kick.speed)
    if (ask.tick === undefined) return
    const said = words(core.bodies_advance(ask.tick)), simDt = core.bodies_last_pose_dt(), horizon = core.bodies_pose_horizon(), at = core.bodies_draw_moves()
    const moves = new Uint32Array(core.memory.buffer, at, 2 + new Uint32Array(core.memory.buffer, at, 2)[1]!).slice()
    me.heard({ step: true, steps: core.bodies_last_steps(), simDt, poseHorizon: horizon, bodies: core.bodies_count(), drawMoves: moves } as any, read(said))
    for (const m of read(moves).moves) if (m.id === me.id) me.drawn(m.pos as any, simDt, horizon)
    out = false
  }
  let out = false, owed = 0, jumped = false
  for (; now < seconds; frame++) {
    while (queue.length && queue[0]!.due <= frame) work(queue.shift()!.ask)
    now += dt
    if (now >= jumpAt && !jumped) { jumped = true; press?.('Space') }
    pushed = 0
    me.frame(dt)
    owed = Math.min(owed + dt, 0.2)
    if (!out && me.id) { const tick = Math.min(owed, 0.1); owed -= tick; out = true; me.asked(owed); queue.push({ ask: { tick } as any, due: frame + late(frame) }) }
    const f = me.feet
    if (!f) continue
    shows[0]!(null, 0)
    const drawn = [...me.figure.at], road = (p: readonly number[]) => core.world_road_top(p[0]!, p[2]!, core.world_under(Math.floor(p[0]!), Math.floor(p[1]!) + 3, Math.floor(p[2]!), 40))
    rows.push({ t: now, at: [...f.at], drawn, eye: pose.y * 10, road: road(drawn), roadAt: road(f.at), air: me.figure.aloft === true, pushed })
  }
  return rows
}
/** From one frame to the next, how much the height over the road changes (cm): of the drawn feet, or of the eye. */
const changes = (rows: readonly Row[], high: (r: Row) => number): number[] => {
  const over = rows.filter((r) => r.t > 1.5).map(high)
  return over.slice(1).map((h, i) => Math.abs(h - over[i]!) * 10)
}
/** The same of the body itself, from one answer of the core to the next: no picture of it is evener than that. */
const itself = (rows: readonly Row[]): number => {
  const over = rows.filter((r, i) => r.t > 1.5 && r.at[2] !== rows[i - 1]?.at[2]).map((r) => r.at[1]! - r.roadAt)
  return Math.max(...over.slice(1).map((h, i) => Math.abs(h - over[i]!) * 10))
}
const most = (v: readonly number[]) => Math.max(...v), nearly = (v: readonly number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length * 0.95)]!

if (import.meta.main) {
  const failures: string[] = [], kept: object[] = []
  const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
  const now = (i: number) => i % 7 === 3 ? 2 : 1
  for (const way of ['down', 'up'] as const) for (const percent of [15, 22]) for (const fps of [30, 60, 120]) for (const [name, late] of [['on time', () => 1], ['a frame late', () => 2], ['a frame late now and then', now]] as const) {
    const rows = run({ percent, fps, late, way }), drawn = changes(rows, (r) => r.drawn[1]! - r.road), body = itself(rows)
    const behind = most(changes(rows, (r) => r.eye - r.road)), head = most(changes(run({ percent, fps, late, way, head: true }), (r) => r.eye - r.road))
    kept.push({ way, percent, fps, name, p95: nearly(drawn), most: most(drawn), body, behind, head })
    // (A survey in whole cells is a road in waves, and at few frames a second the body itself rises and sinks a little on them.)
    check(most(drawn) <= Math.max(0.3, body + 0.1), `${way} ${percent} % at ${fps} Hz, answers ${name}: the drawn feet change by ${nearly(drawn).toFixed(2)} (95 %), ${most(drawn).toFixed(2)} cm at most, the body by ${body.toFixed(2)}; the eye behind by ${behind.toFixed(2)}, in the head by ${head.toFixed(2)}`)
  }
  // It is the road that is followed and nothing else: over bare cells, beside a kerb, down a stair, on the level and
  // in the air all is drawn as by a page that knows of no road.
  const box = (x0: number, y0: number, y1: number, z0: number, z1: number) => { const rows: number[] = []; for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) rows.push(x0, 550, y, z, 8 | (30 << 8)); return rows }
  const laid = (boxes: number[][]) => { const rows = boxes.flat(); return [1, rows.length / 5, ...rows] }
  const hill = (z: number) => Math.round(z * 0.15)
  const same: [string, Omit<Run, 'fps' | 'late'>, (r: Row) => boolean][] = [
    ['a bare floor laid on the hill', { percent: 15, lay: laid([box(450, 120, 138, 740, 780)]) }, (r) => r.drawn[2]! > 742 && r.drawn[2]! < 778],
    ['a kerb beside the way down', { percent: 15, lay: laid(Array.from({ length: 180 }, (_, i) => box(501, 20 + hill(620 + i), 23 + hill(620 + i), 620 + i, 621 + i))) }, (r) => r.drawn[2]! < 798],
    ['a stair down the hill', { percent: 15, lay: laid(Array.from({ length: 20 }, (_, i) => box(450, 110, 139 - i, 772 - 8 * i, 780 - 8 * i))) }, (r) => r.drawn[2]! > 622 && r.drawn[2]! < 778],
    ['the level', { percent: 0 }, () => true],
    ['a jump on the level', { percent: 0, jumpAt: 1.5 }, () => true],
    ['the air over the hill', { percent: 15, jumpAt: 1.5 }, (r) => r.air],
    ['the air on the way up', { percent: 15, way: 'up', jumpAt: 1.5 }, (r) => r.air],
  ]
  for (const [what, o, there] of same) for (const fps of [30, 60, 120]) {
    const a = run({ ...o, fps, late: now }), b = run({ ...o, fps, late: now, blind: true }), over = a.map((_, i) => i).filter((i) => there(a[i]!) && there(b[i]!))
    const other = over.filter((i) => a[i]!.drawn.some((v, k) => v !== b[i]!.drawn[k]))
    check(over.length > fps / 4 && !other.length, `${what} at ${fps} Hz: ${other.length} of ${over.length} frames are drawn otherwise than without a road`)
  }
  // Something in its way puts it back from where it was to be drawn: it is at the height of the road there, and not of the road it was to come to.
  for (const way of ['down', 'up'] as const) for (const percent of [15, 30]) for (const fps of [30, 60]) {
    const rows = run({ percent, fps, way, late: () => 2, pushAt: 1.8 }).filter((r) => r.pushed > 0)
    const off = rows.map((r) => ((r.drawn[1]! - r.road) - (r.at[1]! - r.roadAt)) * 10)
    check(rows.length === 1 && Math.abs(off[0]!) < 0.5, `${way} ${percent} % at ${fps} Hz, put back by ${((rows[0]?.pushed ?? 0) * 10).toFixed(0)} cm: the feet are drawn ${off.map((v) => v.toFixed(2)).join(' ')} cm off where the body is over the road`)
  }
  // So it is too where the road it was to come to was none: it stops before a kerb, which it had not been drawn on yet.
  for (const way of ['down', 'up'] as const) for (const percent of [15, 30]) for (const fps of [30, 60]) {
    const ask = { percent, fps, way, late: () => 2, pushAt: 1.8 }, at = run(ask).find((r) => r.pushed > 0)!, sign = way === 'down' ? -1 : 1
    const edge = Math.round(at.drawn[2]! + sign * (at.pushed * 0.5 + 2)), z0 = sign < 0 ? edge - 2 : edge, road = Math.round(20 + edge * percent / 100)
    const kerb: number[] = []; for (let x = 490; x < 510; x++) kerb.push(x, x + 1, road + 1, z0, 8 | (30 << 8), x, x + 1, road + 2, z0, 8 | (30 << 8), x, x + 1, road + 1, z0 + 1, 8 | (30 << 8), x, x + 1, road + 2, z0 + 1, 8 | (30 << 8))
    const rows = run({ ...ask, lay: [1, kerb.length / 5, ...kerb] }).filter((r) => r.pushed > 0)
    const off = rows.map((r) => ((r.drawn[1]! - r.road) - (r.at[1]! - r.roadAt)) * 10)
    check(rows.length === 1 && Math.abs(off[0]!) < 0.5, `${way} ${percent} % at ${fps} Hz, put back before a kerb: the feet are drawn ${off.map((v) => v.toFixed(2)).join(' ')} cm off where the body is over the road`)
  }
  if (arg('rows')) writeFileSync(arg('rows')!, JSON.stringify(kept))
  console.log(failures.length ? `person-slope: ${failures.length} failed` : 'person-slope: ok')
  process.exit(failures.length ? 1 : 0)
}

// A parked car you get into and out of again is still there (#3181). Getting in gives up its parking place; for some frames
// after getting out the player has no feet yet, and the street took a car with neither for one to put away: it was gone.
// The whole street with cars it parked itself, and a small stand-in for what keeps the bodies (`alive`).
//
//   node --test kits/test/parked-car-stays.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Living, Making, Thing } from '../../engine/page/living.ts'
import type { Street, StreetOptions } from '../../engine/page/street-api.ts'
import { street } from '../open-world/street/index.ts'
import { DRAWN, DRIVEN } from '../open-world/street/types.ts'

type V3 = [number, number, number]
interface Body { at: V3; rot: [number, number, number, number]; low: V3 }
type View = Parameters<Street['frame']>[1]

// One street of one lane, east along Z, with places for cars on both sides of it.
const SQUARE = '551.7_4182.5', X0 = 517000, Z = 665500, OFF = 32, GROUND = 41
const park: number[] = []
for (let i = 0; i < 40; i++) for (const side of [1, -1]) park.push(X0 + 400 + i * 58, Z + side * OFF, 0, 0)
const runs = (n: number): string => { const b: number[] = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (name: string) => {
  const size = [47, 15, 20], cells = runs(47 * 15 * 20)
  return { name, kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }, { name: 'red', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const files: Record<string, unknown> = {
  'life/index.json': { life: { [SQUARE]: { path: 'one.json' } } },
  'life/one.json': { walk: [], roads: [[500, 1, 2, 1, 33, [], 0, X0 + 100, Z, X0 + 3400, Z]], park, rail: [], heads: [], roadTags: {} },
  'cars/index.json': { cars: [{ id: 'one', kind: 'car' }, { id: 'two', kind: 'car' }] },
  'cars/one.json': model('one'), 'cars/two.json': model('two'),
}
Object.assign(globalThis, {
  Worker: class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  document: { documentElement: { classList: { contains: () => false }, dataset: {} }, querySelector: () => null, getElementById: () => null },
  fetch: async (url: unknown) => { const name = Object.keys(files).find((f) => String(url).endsWith(f)); return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 }) },
})

/** The street with its cars parked, and somebody on foot on it. */
async function scene() {
  let clock = 1000, ids = 1, feet: V3 | null = null, eye: V3 = [X0 + 1600, 60, Z]
  const bodies = new Map<Thing, Body>(), vanished: Thing[] = [], carved = new Set<Thing>()
  const things: Thing[] = []
  const alive = {
    things, riding: null as Thing | null, near: null,
    where: (t: Thing) => { const b = bodies.get(t); return b && t.alive ? { at: b.at, rot: b.rot, front: [1, 0, 0], com: [23.5, 5, 10] } : null },
    spawn: async (m: Making) => {
      const t = { ...m, id: ids++, alive: true, state: { speed: 0, feet: 4 } } as unknown as Thing
      bodies.set(t, { at: [m.low[0] + 23.5, m.low[1] + 5, m.low[2] + 10], rot: [0, 0, 0, 1], low: [...m.low] as V3 })
      things.push(t)
      return t
    },
    place: (t: Thing, at: V3, rot: Body['rot']) => { const b = bodies.get(t)!; b.at = [...at]; b.rot = [...rot] },
    vanish: (t: Thing) => { if (!t.alive) return; if (alive.riding === t) alive.riding = null; (t as { alive: boolean }).alive = false; things.splice(things.indexOf(t), 1); vanished.push(t) },
    carved: (t: Thing) => carved.has(t),
    heroStatus: () => ({ status: 'ready' }),
    mount: (t: Thing | null) => { alive.riding = t },
    kick() {}, hit() {}, blasted() {}, unpilot() {},
  }
  const none = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }
  // (Only what the street asks for here is stood in for.)
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'), place: { trafficDensity: 0 },
    land: { ground_at: () => GROUND - 1, feet_at: () => GROUND, world_kind: (_x: number, y: number) => (y < GROUND ? 6 : 0), top_at: () => 6 },
    hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => [], feet: () => feet,
    pieces: { add: () => none, refit() {} }, alive: alive as unknown as Living,
    hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
  } as unknown as StreetOptions)
  const debug = () => st.debug as { parked: number; heldSquares: readonly string[] }
  const view = (): View => ({ eye, forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 }) as unknown as View
  const frames = async (n: number, dt = 1 / 60) => { for (let i = 0; i < n; i++) { clock += dt; st.frame(dt, view()); await new Promise(setImmediate) } }
  for (const late = performance.now() + 20_000; !(st.ready && debug().heldSquares.length) && performance.now() < late;) { st.frame(0, view()); await new Promise((r) => setTimeout(r, 5)) }
  for (let i = 0, was = -1, same = 0; i < 900 && same < 20; i++) { await frames(1, 0.05); const now = debug().parked; same = now === was && now ? same + 1 : 0; was = now }
  /** They stand at a place, and so does the eye; `null`: not known to stand anywhere, as just after getting out. */
  const stand = (x: number, z: number) => { feet = [x, GROUND, z]; eye = [x, 60, z] }
  /** The eye goes somewhere and nobody knows their feet: driving, fast travel, an arrest. */
  const carried = (x: number, z: number) => { feet = null; eye = [x, 60, z] }
  const parked = () => st.snapshot(X0 + 1600, Z, 4000).filter((c) => c.kind === 'parked')
  const body = (t: Thing) => bodies.get(t)!
  /** Walks up to the parked car nearest a place, and waits for its body. */
  const walkUp = async (x: number) => {
    const c = parked().filter((p) => p.z > Z).sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x))[0]
    assert.ok(c, 'a car is parked there')
    stand(c.x - 60, c.z + 18); await frames(20)
    stand(c.x, c.z + 18); await frames(20)
    const t = things.find((q) => Math.hypot(body(q).at[0] - c.x, body(q).at[2] - c.z) < 5)
    assert.ok(t, 'it has a body by the time they are beside it')
    return { c, t }
  }
  const getIn = async (t: Thing) => {
    const target = st.entryTargetForThing?.(t)
    assert.ok(target, 'the street knows the car, and it can be got into')
    assert.equal(target.completeMount(), 'mounted')
    feet = null
    await frames(30)
    assert.equal(alive.riding, t)
  }
  /** Out, with no feet for some frames, and then beside the car. */
  const getOut = async (t: Thing, gap = 5) => {
    alive.mount(null)
    await frames(gap)
    if (t.alive) { stand(body(t).at[0], body(t).at[2] + 18); await frames(30) }
  }
  return { st, alive, things, vanished, carved, frames, stand, carried, parked, body, walkUp, getIn, getOut }
}

test('in and out without driving, with no feet for some frames: the same car is where it was, and can be got into again', async () => {
  const s = await scene(), { t } = await s.walkUp(X0 + 1600)
  const was = { id: s.st.carOfThing(t.id), car: s.st.carOf(t), at: [...s.body(t).at] }
  assert.ok(was.id && was.car)
  await s.getIn(t)
  await s.getOut(t)
  assert.ok(t.alive && s.things.includes(t), 'the car is still there')
  assert.deepEqual({ id: s.st.carOfThing(t.id), car: s.st.carOf(t), at: [...s.body(t).at] }, was)
  await s.getIn(t)
  await s.getOut(t)
  assert.ok(t.alive, 'and after the second time')
})

test('a car hurt while they sat in it keeps its hurt: its body is never made anew', async () => {
  const s = await scene(), { t } = await s.walkUp(X0 + 1600)
  await s.getIn(t)
  // (Dents and broken glass are kept by the body, and do not count as `carved`.)
  const hurt = { dents: [1, 2, 3] }
  Object.assign(t, { damage: hurt })
  await s.getOut(t)
  assert.ok(t.alive && !s.vanished.includes(t))
  assert.equal((t as unknown as { damage: unknown }).damage, hurt)
})

test('they walk away and come back, and it stands there', async () => {
  const s = await scene(), { c, t } = await s.walkUp(X0 + 1600)
  const id = s.st.carOfThing(t.id)?.id
  await s.getIn(t)
  await s.getOut(t)
  for (const d of [150, 400, 900, 400, 150, 20]) { s.stand(c.x - d, c.z + 18); await s.frames(20) }
  const back = s.things.find((q) => Math.hypot(s.body(q).at[0] - c.x, s.body(q).at[2] - c.z) < 5)
  assert.ok(back, 'a car stands where it was left')
  assert.equal(s.st.carOfThing(back.id)?.id, id)
  assert.equal(s.st.carOf(back)?.model, s.st.carOf(t)?.model)
})

for (const [how, far] of [['a short way', 10], ['four metres', 40]] as const) {
  test(`a car driven ${how} stays where it was left`, async () => {
    const s = await scene(), { t } = await s.walkUp(X0 + 1600)
    await s.getIn(t)
    for (let i = 0; i < far; i++) { s.body(t).at[0] += 1; await s.frames(1) }
    const left = [...s.body(t).at]
    await s.getOut(t)
    assert.ok(t.alive)
    assert.deepEqual(s.body(t).at, left)
    await s.getIn(t)
  })
}

test('ten times in and out leaves as many cars as before, and no place with two', async () => {
  const s = await scene(), { c, t } = await s.walkUp(X0 + 1600)
  // (A car with a body is not among those drawn asleep: counted by where they stand, each once.)
  const standing = () => {
    const at = new Map<string, number>()
    const put = (x: number, z: number) => { const k = `${Math.round(x / 10)}/${Math.round(z / 10)}`; at.set(k, (at.get(k) ?? 0) + 1) }
    for (const p of s.parked()) if (!s.things.some((q) => s.st.carOfThing(q.id)?.id === p.id)) put(p.x, p.z)
    for (const q of s.things) put(s.body(q).at[0], s.body(q).at[2])
    return at
  }
  const before = standing()
  for (let i = 0; i < 10; i++) { await s.getIn(t); await s.getOut(t, 1 + i) }
  // Far enough for the street to look for free places again, and back.
  for (const d of [500, 20]) { s.stand(c.x - d, c.z + 18); await s.frames(60) }
  const after = standing()
  assert.equal([...after.values()].reduce((a, b) => a + b, 0), [...before.values()].reduce((a, b) => a + b, 0))
  assert.ok([...after.values()].every((n) => n === 1), 'one car to a place')
})

test('a car left far behind is still put away', async () => {
  const s = await scene(), { c, t } = await s.walkUp(X0 + 1600)
  await s.getIn(t)
  await s.getOut(t)
  s.stand(c.x - DRIVEN * 0.9, c.z); await s.frames(30)
  assert.ok(t.alive, 'not while it is near enough to be seen')
  s.stand(c.x - DRAWN * 1.6, c.z); await s.frames(30)
  assert.ok(!t.alive && s.vanished.includes(t))
  assert.equal(s.st.carOfThing(t.id), null)
})

test('a parked car nobody got into still sleeps when they walk on, and keeps its place', async () => {
  const s = await scene(), { c, t } = await s.walkUp(X0 + 1600)
  s.stand(c.x - 400, c.z + 18); await s.frames(30)
  assert.ok(!t.alive, 'its body is put away')
  assert.ok(s.parked().some((p) => p.id === c.id && p.x === c.x && p.z === c.z), 'and it is drawn asleep where it stood')
})

test('a car left behind is put away by where the eye is, when nobody knows their feet', async () => {
  const s = await scene(), { c, t } = await s.walkUp(X0 + 1600)
  await s.getIn(t)
  await s.getOut(t)
  s.carried(c.x - DRIVEN * 0.9, c.z); await s.frames(30)
  assert.ok(t.alive, 'not while it is near enough to be seen')
  s.carried(c.x - DRAWN * 1.6, c.z); await s.frames(30)
  assert.ok(!t.alive && s.vanished.includes(t))
})

test('a parked car nobody got into sleeps as soon as they have no feet, and keeps its place', async () => {
  const s = await scene(), { c, t } = await s.walkUp(X0 + 1600)
  s.carried(c.x, c.z + 18); await s.frames(5)
  assert.ok(!t.alive, 'its body is put away')
  assert.ok(s.parked().some((p) => p.id === c.id && p.x === c.x && p.z === c.z), 'and it is drawn asleep where it stood')
})

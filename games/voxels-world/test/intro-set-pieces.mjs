// The intro's set pieces on Fremont Street (#1972), in the built core over the city's own tiles, with no GPU: where each
// one stands, and what the solver does when a car drives into it.
//   node games/voxels-world/test/intro-set-pieces.mjs          (after npm --prefix engine run core -- --release)
// The car here is the solver's plain four-wheeled box of 40 x 14 x 18 cells, not the Toro or a cruiser's own model.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AX, AZ, alongOf, editOf, placeOf, rightOf } from '../places/sf/intro/fremont.ts'
import { CLEAR, HOARDING, LOAD, RAMP, flight, hoardingData, loadStamp, rampAt, setPieces } from '../places/sf/intro/set-pieces.ts'
import { BATCHES, BRIDGE, LINE, OVER, bridgeRows, corePrint } from '../places/sf/intro/core-print.ts'
import { coreTrial } from '../places/sf/intro/trial.ts'
import { downtownRoute } from '../places/sf/intro/act-zero.ts'
import { createToldScratch, readInto } from '../../../engine/page/told.ts'

const engine = new URL('../../../engine/', import.meta.url).pathname
const root = join(process.env.ENGINE_SF_DIST ?? join(engine, 'dist-sf'), 'sf')
assert.ok(existsSync(join(root, 'current.json')), `the city's tiles are needed at ${root} (node scripts/worktree-link.mjs, or ENGINE_SF_DIST)`)
const { release } = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8'))
const wasm = await WebAssembly.compile(readFileSync(join(engine, 'page/core.wasm')))
const H = 1 / 120, STEELY = 12 | (1 << 8)
let passed = 0
const failures = []
const only = process.argv[2]
const test = async (what, fn) => {
  if (only && !what.includes(only)) return
  try { await fn(); passed++; console.log(`  ok  ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}\n       ${e.stack.split('\n').slice(0, 4).join('\n       ')}`) }
}

/** The city round the straight, in a fresh core: its solver and its cells. */
async function city() {
  const { exports: c } = await WebAssembly.instantiate(wasm)
  c.bay_begin()
  const held = new Set()
  for (const [s, t] of [[-20, 0], [60, 0], [167, -100], [200, 0], [340, 0], [430, 0]]) {
    const [x, z] = placeOf(s, t)
    for (let tx = Math.floor((x - 900) / 2500); tx <= Math.floor((x + 900) / 2500); tx++) for (let tz = Math.floor((z - 900) / 2500); tz <= Math.floor((z + 900) / 2500); tz++) {
      const key = `${tx}_${tz}`
      if (held.has(key)) continue
      held.add(key)
      const tile = readFileSync(join(root, 'releases', release, 'tiles/0', `${key}.bay`)), ptr = c.bay_room(tile.length)
      new Uint8Array(c.memory.buffer, ptr, tile.length).set(tile)
      assert.ok(c.bay_load() > 0, key)
    }
  }
  const words = (list) => { const ptr = c.edits_room(list.length); new Int32Array(c.memory.buffer, ptr, list.length).set(list) }
  const solid = (x, y, z) => { const k = c.world_kind(x, y, z) & 15; return k !== 0 && k !== 5 }
  const world = {
    lays: 0,
    lay(edit) { words(edit.words); c.world_edit(-1); return ++world.lays },
    solid,
    ready: () => true,
    // As main/play-features.ts reads it.
    roadTop(x, z) { const g = c.ground_at(x, z); for (let y = g + 25; y >= g - 40; y--) if (solid(x, y, z)) return y + 1; return g },
  }
  const top = (x, z) => world.roadTop(Math.round(x), Math.round(z), 0)
  const scratch = createToldScratch(), cars = new Map()
  /** A car on the street at (s, t) heading `turn` radians right of the street's way, at `speed` m/s. */
  const car = (s, t, speed, turn = 0) => {
    const [x, z] = placeOf(s, t), y = top(x, z), size = [40, 14, 18]
    words(new Int32Array(40 * 14 * 18).fill(STEELY))
    c.living_spawn(...size, Math.round(x) - 20, y + 3, Math.round(z) - 9, 0)
    const id = c.living_last()
    assert.ok(id > 0)
    const motor = new Float32Array([0, 0.88, 70, 750, 0.716, 0, 0, 0, 0, 0, 420, 32, 3.5, 2.5, 5.2, 1, 1, 32, 3.5, 15.5, 5.2, 1, 1, 8, 3.5, 2.5, 5.8, 0, 1, 8, 3.5, 15.5, 5.8, 0, 1])
    const ptr = c.edits_room(motor.length)
    new Float32Array(c.memory.buffer, ptr, motor.length).set(motor)
    assert.equal(c.living_motor(id, motor.length), 1)
    c.living_mass(id, 1700, NaN, NaN, NaN, 0, 0, 0)
    c.living_keep(id, 1)
    const heading = Math.atan2(AZ, AX) + turn
    c.living_place(id, x, y + 9, z, 0, Math.sin(-heading / 2), 0, Math.cos(heading / 2))
    c.living_drive(id, 0.25, 0, 0, 0, 0)
    c.living_kick(id, Math.cos(heading) * speed * 10, 0, Math.sin(heading) * speed * 10)
    cars.set(id, { s, t, y, speed: speed * 10, feet: 4, wrecked: false, wear: 0, turn: heading })
    return id
  }
  const advance = () => {
    const n = c.bodies_advance(H), told = readInto(new Uint32Array(c.memory.buffer, c.bodies_words(), n), scratch)
    for (const m of told.moves) { const k = cars.get(m.id); if (k) { k.x = m.pos[0]; k.y = m.pos[1]; k.z = m.pos[2]; k.s = alongOf(k.x, k.z); k.t = rightOf(k.x, k.z) } }
    for (const l of told.live) { const k = cars.get(l.id); if (k) { k.speed = l.horizontalSpeed ?? l.speed; k.feet = l.feet; k.wrecked = l.wrecked; k.wear = l.wear } }
  }
  const host = {
    async registerRegion({ cells, size, low }) { words(cells); return c.bodies_region_register(0, ...low, ...size, 0) },
    async registerBreakaway({ lo, hi, shearDip, triggerRegion }) { return c.bodies_breakaway_register(...lo, ...hi, shearDip, triggerRegion) },
  }
  return { c, world, top, car, cars, advance, host }
}

/** Steps a piece as features/intro.ts does, for the car `id`, with the other cars as its police. */
function stage(w, piece, id, police = []) {
  const told = [], hits = []
  let clock = 0
  const street = {
    where: (n, pose) => { const k = w.cars.get(n); if (!k?.x) return false; pose[0] = k.x; pose[1] = k.y - 7; pose[2] = k.z; return true },
    hitCar: (n) => { hits.push(n); return true },
    spawnDriven: (o) => { street.made.push(o); return { id: 900 + street.made.length, body: Promise.resolve(null) } },
    made: [],
  }
  const adopted = []
  return {
    told, hits, street, adopted,
    get clock() { return clock },
    step(dt = H) {
      clock += dt
      const k = w.cars.get(id)
      if (!k.x) return
      piece.step({ dt, clock, scene: 'boost', world: w.world, street, police, car: { at: [k.x, k.y, k.z], front: [Math.cos(k.turn), 0, Math.sin(k.turn)], speed: k.speed, feet: k.feet }, emit: (kind, note) => told.push({ kind, note, at: clock, s: k.s }), adopt: (n) => adopted.push(n) })
    },
  }
}
const kinds = (told) => told.map((e) => e.kind)
const settle = () => new Promise((go) => setTimeout(go, 0))

const base = await city()
await test('the frame is the route\'s: the ramp\'s end is s 0, and the street runs on from it', () => {
  const route = downtownRoute()
  assert.ok(Math.abs(alongOf(route.x.at(-1), route.z.at(-1))) < 0.01 && Math.abs(rightOf(route.x.at(-1), route.z.at(-1))) < 0.01)
  const [x, z] = placeOf(123, -4)
  assert.ok(Math.abs(alongOf(x, z) - 123) < 1e-6 && Math.abs(rightOf(x, z) + 4) < 1e-4)
})
await test('the load hangs over the road\'s right side, clear of cars, its leg on the asphalt and its posts at the kerb', () => {
  const made = loadStamp(base.top)
  assert.equal(made.bays.length, LOAD.bays)
  for (const { cells, size } of made.bays) {
    assert.ok(size.every((n) => n % 4 === 0 && n <= 64) && cells.length <= 65536, `a body of ${size}`)
    assert.ok(cells.filter(Boolean).length > 2000)
  }
  for (let s = LOAD.s; s <= LOAD.s + LOAD.bay * LOAD.bays; s += 1) for (let t = -8; t <= 6; t += 0.5) {
    const y = base.top(...placeOf(s, t))
    assert.ok(Math.abs(y - made.road) <= 3, `the road at s ${s}, t ${t} is ${y - made.road} cells off the leg's foot`)
    assert.ok(made.road + CLEAR - y >= 46, 'at least 4.6 m under it')
    for (let h = 1; h < CLEAR + 16; h += 2) { const [x, z] = placeOf(s, t).map(Math.round); assert.ok(!base.world.solid(x, y + h, z), `something stands at s ${s}, t ${t}, ${h} up`) }
  }
  for (const { lo, hi } of made.legs) assert.ok(lo[1] === made.road && hi[1] === made.road + CLEAR && hi[0] - lo[0] === 2)
  assert.ok(LOAD.leg - 0.2 > 1.2, 'a car two metres wide on the route\'s line passes the leg')
})
await test('the hoarding shuts Natoma Street wall to wall, hides a car, and the street behind it is clear to 1st Street', () => {
  const data = hoardingData(base.top, base.world.solid)
  const have = new Set()
  for (let i = 0; i < data.length; i += 7) { assert.equal(data[i + 6] & 31, 26, 'loose timber'); for (let x = data[i]; x < data[i + 1]; x++) have.add(`${x},${data[i + 4]}`) }
  let gap = 0
  for (let s = HOARDING.s0; s < HOARDING.s1; s += 0.1) {
    const at = [-0.3, -0.2, -0.1, 0, 0.1].some((d) => { const [x, z] = placeOf(s, HOARDING.t + d).map(Math.floor); return have.has(`${x},${z}`) || base.world.solid(x, base.top(...placeOf(167.5, HOARDING.t)) + 10, z) })
    gap = at ? 0 : gap + 0.1
    assert.ok(gap < 0.5, `open at s ${s.toFixed(1)}`)
  }
  assert.ok(HOARDING.tall >= 20)
  for (let t = -2; t > -105; t -= 0.5) for (let s = 164.5; s <= 169.5; s += 0.5) {
    const [x, z] = placeOf(s, t).map(Math.round), y = base.top(x, z), mid = base.top(...placeOf(167, t))
    assert.ok(Math.abs(y - mid) <= 4, `a step of ${y - mid} cells at t ${t}, s ${s}`)
    for (const h of [4, 8, 12]) assert.ok(!base.world.solid(x, y + h, z), `blocked at t ${t}, s ${s}`)
  }
})
await test('the ramp stands on the road, with a lane open each side and flat, clear road where it lands a car', () => {
  const foot = base.top(...placeOf(RAMP.s, RAMP.t))
  for (let s = RAMP.s - 15; s < 400; s += 1) for (let t = -7.5; t <= 7.5; t += 0.5) {
    const [x, z] = placeOf(s, t).map(Math.round), y = base.top(x, z)
    assert.ok(Math.abs(y - foot) <= 4, `the road at s ${s}, t ${t} is ${y - foot} cells off the ramp's foot`)
    if (Math.abs(t) < 5) for (let h = 1; h < 40; h += 2) assert.ok(!base.world.solid(x, y + h, z), `something stands at s ${s}, t ${t}, ${h} up`)
  }
  for (const v of [15, 25, 35, 42]) {
    const t = flight(v)
    assert.ok(t >= 0.4 && RAMP.lip + t * v < 395, `${v} m/s flies ${t.toFixed(2)} s to s ${(RAMP.lip + t * v).toFixed(0)}`)
  }
})
await test('the Core\'s bridge clears the cruisers and is no steeper than a car can take, wide enough, and whole', () => {
  const list = []
  for (let n = 0; n < BATCHES; n++) list.push(...bridgeRows(BRIDGE.s0 + (BRIDGE.s1 - BRIDGE.s0) * n / BATCHES, BRIDGE.s0 + (BRIDGE.s1 - BRIDGE.s0) * (n + 1) / BATCHES, base.top))
  const tops = new Map(), under = new Map()
  for (let i = 0; i < list.length; i += 7) for (let x = list[i]; x < list[i + 1]; x++) {
    const key = `${x},${list[i + 4]}`
    assert.ok(list[i + 2] >= base.top(x, list[i + 4]), 'it never cuts the road')
    tops.set(key, Math.max(tops.get(key) ?? -1e9, list[i + 3])); under.set(key, Math.min(under.get(key) ?? 1e9, list[i + 2]))
  }
  const at = (m, s, t) => { const [x, z] = placeOf(s, t).map(Math.floor); return m.get(`${x},${z}`) }
  let steep = 0
  for (const t of [-2, 0, 2]) for (let s = BRIDGE.s0 + 2; s < BRIDGE.s1 - 3; s += 0.5) {
    assert.ok(at(tops, s, t) !== undefined, `a hole at s ${s}, t ${t}`)
    steep = Math.max(steep, Math.abs(at(tops, s + 1.5, t) - at(tops, s, t)) / 15)
  }
  assert.ok(steep <= 0.2, `the steepest metre and a half is ${(steep * 100).toFixed(0)}%`)
  for (let s = LINE.s - 3; s <= LINE.s + 3; s += 0.5) for (const t of [-2.5, 0, 2.5]) assert.ok(at(under, s, t) - base.top(...placeOf(s, t)) >= 20, `${at(under, s, t) - base.top(...placeOf(s, t))} cells over the road at s ${s}`)
  assert.ok(2 * BRIDGE.half >= 2 * 2 + 1, 'half a car to spare each side')
  assert.ok(BRIDGE.s1 < LOAD.s - 5, 'down before the load')
})
await test('with the trial off nothing of it is made; on only by name', () => {
  for (const q of ['', '?intro=1', '?introTrial', '?introTrial=1', '?introTrial=shutter', '?core=1']) assert.equal(coreTrial(q), false, q)
  assert.equal(coreTrial('?intro=1&introTrial=core'), true)
  const src = readFileSync(new URL('../places/sf/main/play-features.ts', import.meta.url), 'utf8')
  assert.equal(src.match(/core-print\.ts/g)?.length, 1)
  assert.match(src, /if \(coreTrial\(\)\) introStage\.add\(\(await import\('\.\.\/intro\/core-print\.ts'\)\)\.corePrint\(\)\)/)
})

// ── Driven ──

await test('drop: a car that clips the leg keeps going, the load comes down behind it, and the cruiser following is hit', async () => {
  const w = await city(), me = w.car(85, 1.95, 25), cop = w.car(63, 1.95, 25)
  const p = stage(w, setPieces(w.host), me, [cop])
  w.advance(); p.step(); await settle(); for (let i = 0; i < 12; i++) await settle()
  let before = 0, slowest = Infinity, fell = 0
  for (let i = 0; i < 480; i++) {
    w.advance(); p.step()
    const k = w.cars.get(me), c = w.cars.get(cop)
    if (k.s < LOAD.s - 4) before = k.speed
    if (c.s > LOAD.s - 1 && c.s < LOAD.s + 12) slowest = Math.min(slowest, c.speed)
    fell = Math.max(fell, w.c.bodies_sbv_sync())
  }
  const k = w.cars.get(me), c = w.cars.get(cop)
  console.log(`       told ${p.told.map((e) => `${e.kind}${e.note ? ` (${e.note})` : ''} ${e.at.toFixed(2)} s at s ${e.s.toFixed(0)}`).join(', ')}; me ${(before / 10).toFixed(0)} -> ${(k.speed / 10).toFixed(0)} m/s, wear ${k.wear.toFixed?.(2)}, s ${k.s.toFixed(0)}; cop slowest ${(slowest / 10).toFixed(1)} m/s, s ${c.s.toFixed(0)}; ${fell} bodies`)
  assert.deepEqual(kinds(p.told).slice(0, 2), ['creak', 'drop'])
  assert.ok(fell >= LOAD.bays, 'every bay is let go')
  assert.ok(!k.wrecked && k.s > LOAD.s + 30, 'the player drives on')
  assert.ok(p.hits.includes(cop) && p.told[1].note === 'behind hit')
  assert.ok(slowest < before * 0.7, 'the solver itself stops the cruiser under the load')
})
await test('drop: a car on the route\'s line passes, and nothing falls', async () => {
  const w = await city(), me = w.car(85, 0, 25), p = stage(w, setPieces(w.host), me)
  w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
  for (let i = 0; i < 300; i++) { w.advance(); p.step() }
  assert.deepEqual(kinds(p.told), []); assert.equal(w.c.bodies_sbv_sync(), 0)
  assert.ok(w.cars.get(me).s > LOAD.s + 25 && !w.cars.get(me).wrecked)
})
await test('through: a car smashes the hoarding, is not stopped or wrecked by it, and the way is open after', async () => {
  const w = await city(), me = w.car(167.5, -4, 16, -Math.PI / 2), p = stage(w, setPieces(w.host), me)
  for (let i = 0; i < 360; i++) { w.advance(); p.step() }
  const k = w.cars.get(me)
  console.log(`       told ${p.told.map((e) => e.kind + ' ' + e.at.toFixed(2)).join(', ')}; t ${k.t.toFixed(0)}, ${(k.speed / 10).toFixed(0)} m/s, wear ${k.wear}`)
  assert.deepEqual(kinds(p.told), ['through'])
  assert.ok(!k.wrecked && k.t < -35 && k.speed > 100)
  const [x, z] = placeOf(167.5, HOARDING.t).map(Math.floor)
  for (let h = 4; h < 12; h++) assert.ok(!w.world.solid(x, w.c.ground_at(x, z) + h, z), 'the hole is there')
})
for (const v of [18, 28, 40]) await test(`air: at ${v} m/s the ramp throws the car and it lands on its wheels`, async () => {
  const w = await city(), me = w.car(292, 0, v), p = stage(w, setPieces(w.host), me)
  for (let i = 0; i < 460 && w.cars.get(me).s < 400; i++) { w.advance(); p.step() }
  const k = w.cars.get(me)
  console.log(`       told ${p.told.map((e) => `${e.kind} ${e.at.toFixed(2)} s at s ${e.s.toFixed(0)}`).join(', ')}; s ${k.s.toFixed(0)}, t ${k.t.toFixed(1)}, ${(k.speed / 10).toFixed(0)} m/s, wear ${k.wear}`)
  assert.deepEqual(kinds(p.told), ['air', 'land'])
  assert.ok(p.told[1].at - p.told[0].at >= 0.3 && p.told[1].s < 395)
  assert.ok(!k.wrecked && Math.abs(k.t) < 3)
})
for (const v of [14, 22, 32]) await test(`print: at ${v} m/s the bridge is whole before the car is on it, carries it over the line and is taken up again`, async () => {
  const w = await city(), me = w.car(-8, 0, v), piece = corePrint(), p = stage(w, piece, me)
  let ahead = Infinity, high = -Infinity
  for (let i = 0; i < 1600 && kinds(p.told).length < 99; i++) {
    w.advance(); p.step()
    const k = w.cars.get(me)
    if (piece.rows < BATCHES && k.s > BRIDGE.s0 - 5) ahead = Math.min(ahead, BRIDGE.s0 + piece.rows * (BRIDGE.s1 - BRIDGE.s0) / BATCHES - k.s)
    if (Math.abs(k.s - LINE.s) < 1) high = Math.max(high, k.y - w.c.ground_at(Math.round(k.x), Math.round(k.z)))
    if (k.s > 235) break
  }
  const k = w.cars.get(me)
  console.log(`       told ${p.told.map((e) => `${e.kind} ${e.at.toFixed(2)} s at s ${e.s.toFixed(0)}`).join(', ')}; over the line ${high.toFixed(0)} cells up; least lead ${ahead.toFixed(0)} m; s ${k.s.toFixed(0)}, t ${k.t.toFixed(1)}, wear ${k.wear}`)
  assert.deepEqual(kinds(p.told), ['sealed', 'print', 'printed'])
  assert.equal(p.adopted.length, 5)
  assert.ok(ahead > 4, 'the last row is always ahead of the car')
  assert.ok(high >= OVER, 'it goes over the cruisers'); assert.ok(!k.wrecked && Math.abs(k.t) < 5)
  const [x, z] = placeOf(60, 0).map(Math.round)
  for (let y = w.world.roadTop(x, z) ; y < 90; y++) assert.ok(!w.world.solid(x, y, z), 'taken up again')
})
await test('retry: what fell is swept up and hung again, and it falls a second time', async () => {
  const w = await city(), piece = setPieces(w.host), me = w.car(85, 1.95, 25), p = stage(w, piece, me)
  const ready = async () => { w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle() }
  await ready()
  for (let i = 0; i < 420; i++) { w.advance(); p.step() }
  assert.equal(p.told.filter((e) => e.kind === 'creak').length, 1)
  piece.reset()
  const again = w.car(85, 1.95, 25)
  const q = stage(w, piece, again)
  w.advance(); q.step(); for (let i = 0; i < 14; i++) await settle()
  assert.equal(piece.state.load, 'stands')
  for (let i = 0; i < 300; i++) { w.advance(); q.step() }
  assert.deepEqual(kinds(q.told).slice(0, 2), ['creak', 'drop'])
  assert.ok(!w.cars.get(again).wrecked && w.cars.get(again).s > LOAD.s + 25)
})
console.log(`\nintro-set-pieces: ${passed} ok${failures.length ? `, ${failures.length} failed` : ''}`)
process.exit(failures.length ? 1 : 0)

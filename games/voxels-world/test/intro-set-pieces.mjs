// The intro's set pieces on Fremont Street (#1972), in the built core over the city's own tiles, with no GPU: where each
// one stands, and what the solver does when a car drives into it.
//   node games/voxels-world/test/intro-set-pieces.mjs          (after npm --prefix engine run core -- --release)
// The cars are the game's own bodies and motors (page/valet): the player's `furia` and the police's `patrol`, which
// hold their speed with nobody steering.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AX, AZ, alongOf, editOf, placeOf, rightOf } from '../places/sf/intro/fremont.ts'
import { CLEAR, HOARDING, LOAD, RAMP, flight, hoardingData, loadStamp, rampData, rampRise, setPieces } from '../places/sf/intro/set-pieces.ts'
import { BATCHES, BRIDGE, LINE, OVER, bridgeRows, feetOf, corePrint } from '../places/sf/intro/core-print.ts'
import { coreTrial } from '../places/sf/intro/trial.ts'
import { downtownRoute } from '../places/sf/intro/act-zero.ts'
import { numbers as motorNumbers } from '../../../engine/page/living.ts'
import { tellMass, tellMotor } from '../../../engine/page/living/motor.ts'
import { loadCar, SPEC } from '../../../engine/test/lib/drive-lab.ts'
import { createToldScratch, readInto } from '../../../engine/page/told.ts'

const engine = new URL('../../../engine/', import.meta.url).pathname
// The city as it is served, by the release the repository pins: on an older one every piece passed, with the street's newer
// poles in none of them (#1972).
const { release } = JSON.parse(readFileSync(join(engine, 'sf/pilot/current.json'), 'utf8'))
const tiles = [join(homedir(), '.village/engine/bay/450-city-paint'), process.env.ENGINE_SF_DIST ?? join(engine, 'dist-sf')].map((at) => join(at, 'sf/releases', release, 'tiles/0')).find((at) => existsSync(at))
assert.ok(tiles, `the pinned release's tiles are needed (${release}): staged, or in an SF build named by ENGINE_SF_DIST`)
const wasm = await WebAssembly.compile(readFileSync(join(engine, 'page/core.wasm')))
const H = 1 / 120
let passed = 0
const failures = []
const only = process.argv[2]
const test = async (what, fn) => {
  if (only && !what.includes(only)) return
  try { await fn(); passed++; console.log(`  ok  ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}\n       ${e.stack.split('\n').slice(0, 4).join('\n       ')}`) }
}

/** How far a body's own up is up (1 is level), and how far its nose is above its tail. */
const up = ([x, , z]) => 1 - 2 * (x * x + z * z), nose = ([x, y, z, w]) => 2 * (x * y + w * z)
/** A car of the game's own, as the valet and mover make it (with curb mass): its body's cells and its motor. */
const models = new Map()
function model(name) {
  if (!models.has(name)) {
    const car = loadCar(name)
    models.set(name, { size: car.size, body: car.cells, motor: car.motor, packed: motorNumbers(car.motor) })
  }
  return models.get(name)
}
/** The city round the straight, in a fresh core: its solver and its cells. */
async function city() {
  const { exports: c } = await WebAssembly.instantiate(wasm)
  // Not openCity (#3229): the pinned release is staged as tiles alone, with none of the bay/ files a built realm has beside it.
  c.bay_begin()
  const held = new Set()
  for (const [s, t] of [[-20, 0], [60, 0], [167, -100], [200, 0], [340, 0], [430, 0]]) {
    const [x, z] = placeOf(s, t)
    for (let tx = Math.floor((x - 900) / 2500); tx <= Math.floor((x + 900) / 2500); tx++) for (let tz = Math.floor((z - 900) / 2500); tz <= Math.floor((z + 900) / 2500); tz++) {
      const key = `${tx}_${tz}`
      if (held.has(key)) continue
      held.add(key)
      const tile = readFileSync(join(tiles, `${key}.bay`)), ptr = c.bay_room(tile.length)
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
  const car = (s, t, speed, turn = 0, of = 'toro_furia_60') => {
    const [x, z] = placeOf(s, t), y = top(x, z), { size, body, motor, packed } = model(of)
    words(body)
    c.living_spawn(...size, Math.round(x - size[0] / 2), y + 3, Math.round(z - size[2] / 2), 0)
    const id = c.living_last()
    assert.ok(id > 0)
    assert.equal(tellMotor(c, id, packed), true, `living_motor failed for ${of}`)
    assert.ok(motor.mass?.mass, `missing curb mass for ${of}`)
    assert.equal(tellMass(c, id, motor.mass), true, `living_mass failed for ${of}`)
    c.living_keep(id, 1)
    const heading = Math.atan2(AZ, AX) + turn
    c.living_place(id, x, y + 9, z, 0, Math.sin(-heading / 2), 0, Math.cos(heading / 2))
    c.living_kick(id, Math.cos(heading) * speed * 10, 0, Math.sin(heading) * speed * 10)
    cars.set(id, { s, t, y, speed: speed * 10, hold: speed * 10, feet: 4, wrecked: false, wear: 0, turn: heading })
    return id
  }
  const spec = (id) => {
    const count = c.living_spec_get(id)
    assert.equal(count, SPEC.length)
    const floats = new Float32Array(c.memory.buffer, c.living_spec_ptr(), count)
    return Object.fromEntries(SPEC.map((name, i) => [name, floats[i]]))
  }
  // Each car's driver holds the speed it came with, hands off the wheel.
  const advance = () => {
    for (const [id, k] of cars) if (k.hold) c.living_drive(id, Math.max(-0.3, Math.min(1, (k.hold - k.speed) / 40)), 0, 0, 0, 0)
    const n = c.bodies_advance(H), told = readInto(new Uint32Array(c.memory.buffer, c.bodies_words(), n), scratch)
    for (const m of told.moves) { const k = cars.get(m.id); if (k) { k.x = m.pos[0]; k.y = m.pos[1]; k.z = m.pos[2]; k.up = up(m.rot); k.nose = nose(m.rot); k.s = alongOf(k.x, k.z); k.t = rightOf(k.x, k.z) } }
    for (const l of told.live) { const k = cars.get(l.id); if (k) { k.speed = l.horizontalSpeed ?? l.speed; k.feet = l.feet; k.wrecked = l.wrecked; k.wear = l.wear } }
  }
  const host = {
    async registerRegion({ cells, size, low }) { words(cells); return c.bodies_region_register(0, ...low, ...size, 0) },
    async registerBreakaway({ lo, hi, shearDip, triggerRegion }) { return c.bodies_breakaway_register(...lo, ...hi, shearDip, triggerRegion) },
  }
  return { c, world, top, car, cars, advance, host, spec }
}

/** Steps a piece as features/intro.ts does, for the car `id`, with the other cars as its police. */
function stage(w, piece, id, police = [], clock = 0) {
  const told = [], hits = []
  const street = {
    where: (n, pose) => { const k = w.cars.get(n); if (!k?.x) return false; pose[0] = k.x; pose[1] = k.y - 7; pose[2] = k.z; return true },
    hitCar: (n) => { hits.push(n); return true },
    policeModel: () => 'patrol',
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
const trace = (k, i) => { if (process.env.TRACE && i % 12 === 0) console.log(`       s ${k.s.toFixed(1)} t ${k.t.toFixed(1)} y ${k.y.toFixed(1)} up ${k.up?.toFixed(2)} nose ${k.nose?.toFixed(2)} feet ${k.feet} ${(k.speed / 10).toFixed(1)} m/s`) }
const kinds = (told) => told.map((e) => e.kind)
/** A few turns of the page's own: the street under the load is read a metre a turn. */
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((go) => setTimeout(go, 0)) }

const base = await city()
await test('the fixture cars carry real curb masses (1590 kg toro_furia_60, 1780 kg patrol) through living_mass', () => {
  const furia = base.car(0, 0, 0, 0, 'toro_furia_60')
  const patrol = base.car(-15, 0, 0, 0, 'patrol')
  assert.equal(Math.round(base.spec(furia).mass), 1590)
  assert.equal(Math.round(base.spec(patrol).mass), 1780)
})
await test('the frame is the route\'s: the ramp\'s end is s 0, and the street runs on from it', () => {
  const route = downtownRoute()
  assert.ok(Math.abs(alongOf(route.x.at(-1), route.z.at(-1))) < 0.01 && Math.abs(rightOf(route.x.at(-1), route.z.at(-1))) < 0.01)
  const [x, z] = placeOf(123, -4)
  assert.ok(Math.abs(alongOf(x, z) - 123) < 1e-3 && Math.abs(rightOf(x, z) + 4) < 1e-3, 'a millimetre')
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
  for (let n = 0; n < BATCHES; n++) list.push(...bridgeRows(BRIDGE.s0 + (BRIDGE.s1 - BRIDGE.s0) * n / BATCHES, BRIDGE.s0 + (BRIDGE.s1 - BRIDGE.s0) * (n + 1) / BATCHES, base.top, feetOf(base.top)))
  const tops = new Map(), under = new Map()
  for (let i = 0; i < list.length; i += 7) for (let x = list[i]; x < list[i + 1]; x++) {
    const key = `${x},${list[i + 4]}`
    assert.ok(list[i + 2] >= base.top(x, list[i + 4]), 'it never cuts the road')
    tops.set(key, Math.max(tops.get(key) ?? -1e9, list[i + 3])); under.set(key, Math.min(under.get(key) ?? 1e9, list[i + 2]))
  }
  const at = (m, s, t) => { const [x, z] = placeOf(s, t).map(Math.floor); return m.get(`${x},${z}`) }
  // At its feet it is thinner than a cell for a few metres, and the road is the bridge.
  for (const s of [BRIDGE.s0 + 2, BRIDGE.s0 + 4, BRIDGE.s1 - 3, BRIDGE.s1 - 5]) for (let d = -1; d < 2.5; d += 0.1) for (const t of [-2, 0, 2]) {
    const [x, z] = placeOf(s + d, t).map(Math.floor), key = `${x},${z}`
    if (!tops.has(key)) tops.set(key, base.top(x, z))
  }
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
  const w = await city(), me = w.car(85, 1.95, 25), cop = w.car(63, 1.95, 25, 0, 'patrol')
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
  assert.deepEqual(kinds(p.told).filter((k) => k !== 'caught'), ['creak', 'drop'])
  assert.ok(fell >= LOAD.bays, 'every bay is let go')
  assert.ok(!k.wrecked && k.s > LOAD.s + 30, 'the player drives on')
  assert.ok(p.hits.includes(cop) && p.told.find((e) => e.kind === 'drop').note === 'behind' && kinds(p.told).filter((k) => k === 'caught').length === 1)
  assert.ok(slowest < before * 0.7, 'the solver itself stops the cruiser under the load')
})
await test('drop: a car on the route\'s line passes, and nothing falls', async () => {
  const w = await city(), me = w.car(85, 0, 25), p = stage(w, setPieces(w.host), me)
  w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
  for (let i = 0; i < 300; i++) { w.advance(); p.step() }
  assert.deepEqual(kinds(p.told), []); assert.equal(w.c.bodies_sbv_sync(), 0)
  assert.ok(w.cars.get(me).s > LOAD.s + 25 && !w.cars.get(me).wrecked)
})
await test('drop: faster player and wider pursuit gap still catches the cruiser behind', async () => {
  const w = await city(), me = w.car(80, 1.95, 32), cop = w.car(53, 1.95, 30, 0, 'patrol')
  const p = stage(w, setPieces(w.host), me, [cop])
  w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
  for (let i = 0; i < 420; i++) { w.advance(); p.step() }
  const k = w.cars.get(me)
  assert.ok(!k.wrecked && k.s > LOAD.s + 30, 'fast player drives clear')
  assert.equal(p.told.find((e) => e.kind === 'drop')?.note, 'behind')
  assert.ok(p.hits.includes(cop) && kinds(p.told).filter((k) => k === 'caught').length === 1, 'cruiser at 27 m / 30 m/s caught under the falling load')
})
await test('drop: miss cases — far or off-lane cruiser is not falsely caught', async () => {
  for (const [label, copS, copT] of [['far back (55 m)', 30, 1.95], ['left lane (t = -2.5)', 63, -2.5]]) {
    const w = await city(), me = w.car(85, 1.95, 25), cop = w.car(copS, copT, 25, 0, 'patrol')
    const p = stage(w, setPieces(w.host), me, [cop])
    w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
    for (let i = 0; i < 420; i++) { w.advance(); p.step() }
    assert.deepEqual(kinds(p.told), ['creak', 'drop'], `${label}: load drops with no caught event`)
    assert.deepEqual(p.hits, [], `${label}: cruiser is not hit`)
    assert.ok(!w.cars.get(me).wrecked && w.cars.get(me).s > LOAD.s + 30)
  }
})
await test('drop: slower inner-edge clip (20 m/s, t 1.65) still shears cleanly without wrecking the player', async () => {
  const w = await city(), me = w.car(85, 1.65, 20), p = stage(w, setPieces(w.host), me)
  w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
  for (let i = 0; i < 420; i++) { w.advance(); p.step() }
  const k = w.cars.get(me)
  assert.deepEqual(kinds(p.told), ['creak', 'drop'])
  assert.ok(!k.wrecked && k.s > LOAD.s + 20)
})
await test('through: a car smashes the hoarding, is not stopped or wrecked by it, and the way is open after', async () => {
  const w = await city(), me = w.car(167.5, -4, 16, -Math.PI / 2), p = stage(w, setPieces(w.host), me)
  w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
  for (let i = 0; i < 360; i++) { w.advance(); p.step(); trace(w.cars.get(me), i) }
  const k = w.cars.get(me)
  console.log(`       told ${p.told.map((e) => e.kind + ' ' + e.at.toFixed(2)).join(', ')}; t ${k.t.toFixed(0)}, ${(k.speed / 10).toFixed(0)} m/s, wear ${k.wear}`)
  assert.deepEqual(kinds(p.told), ['through'])
  assert.ok(!k.wrecked && k.t < -35 && k.speed > 100)
  // What stood in the way of a car's body is out of it, and one coming after drives through what is left.
  const had = hoardingData(base.top, base.world.solid)
  let all = 0, left = 0
  for (let i = 0; i < had.length; i += 7) for (let x = had[i]; x < had[i + 1]; x++) for (let y = had[i + 2]; y < had[i + 3]; y++) {
    const z = had[i + 4], h = y - had[i + 2]
    if (Math.abs(alongOf(x, z) - 167.5) > 1.2 || had[i + 2] + h - base.top(x, z) > 14) continue
    all++; if (w.world.solid(x, y, z)) left++
  }
  assert.ok(all > 300 && left < all * 0.25, `${left} of ${all} cells still stand in a car's way`)
  const next = w.car(167.5, -4, 14, -Math.PI / 2, 'patrol')
  for (let i = 0; i < 300; i++) { w.advance(); p.step() }
  const n = w.cars.get(next)
  console.log(`       ${left} of ${all} cells left in the way; the next car t ${n.t.toFixed(0)}, ${(n.speed / 10).toFixed(0)} m/s, wear ${n.wear}`)
  assert.ok(!n.wrecked && n.t < -30 && n.speed > 100, 'the next car passes')
})
for (const v of [18, 28, 40]) await test(`air: at ${v} m/s the ramp throws the car and it lands on its wheels`, async () => {
  const w = await city(), me = w.car(292, 0, v), p = stage(w, setPieces(w.host), me)
  for (let i = 0; i < 460 && w.cars.get(me).s < 400; i++) { w.advance(); p.step(); trace(w.cars.get(me), i) }
  const k = w.cars.get(me)
  console.log(`       told ${p.told.map((e) => `${e.kind} ${e.at.toFixed(2)} s at s ${e.s.toFixed(0)}`).join(', ')}; s ${k.s.toFixed(0)}, t ${k.t.toFixed(1)}, ${(k.speed / 10).toFixed(0)} m/s, wear ${k.wear}, up ${k.up.toFixed(2)}`)
  assert.deepEqual(kinds(p.told), ['air', 'land'])
  assert.ok(p.told[1].at - p.told[0].at >= 0.3 && p.told[1].s < 395)
  assert.ok(!k.wrecked && Math.abs(k.t) < 3)
})
for (const v of [14, 22, 32]) await test(`print: at ${v} m/s the bridge is whole before the car is on it, carries it over the line and is taken up again`, async () => {
  const w = await city(), me = w.car(-8, 0, v), piece = corePrint(), p = stage(w, piece, me)
  let ahead = Infinity, high = -Infinity, off = 0
  for (let i = 0; i < 1600 && kinds(p.told).length < 99; i++) {
    w.advance(); p.step(); trace(w.cars.get(me), i)
    const k = w.cars.get(me)
    if (piece.rows < BATCHES && k.s > BRIDGE.s0 - 5) ahead = Math.min(ahead, BRIDGE.s0 + piece.rows * (BRIDGE.s1 - BRIDGE.s0) / BATCHES - k.s)
    if (k.s > BRIDGE.s0 && k.s < BRIDGE.s1) off = Math.max(off, Math.abs(k.t))
    if (Math.abs(k.s - LINE.s) < 1) high = Math.max(high, k.y - w.c.ground_at(Math.round(k.x), Math.round(k.z)))
    if (k.s > 235) break
  }
  const k = w.cars.get(me)
  console.log(`       told ${p.told.map((e) => `${e.kind} ${e.at.toFixed(2)} s at s ${e.s.toFixed(0)}`).join(', ')}; over the line ${high.toFixed(0)} cells up; least lead ${ahead.toFixed(0)} m; s ${k.s.toFixed(0)}, t ${k.t.toFixed(1)}, wear ${k.wear}`)
  assert.deepEqual(kinds(p.told), ['sealed', 'print', 'printed'])
  assert.equal(p.adopted.length, 5)
  assert.ok(ahead > 4, 'the last row is always ahead of the car')
  assert.ok(high >= OVER, 'it goes over the cruisers'); assert.ok(!k.wrecked && k.up > 0.95 && off < 2, `${off.toFixed(1)} m off its middle`)
  const [x, z] = placeOf(60, 0).map(Math.round)
  for (let y = w.world.roadTop(x, z) ; y < 90; y++) assert.ok(!w.world.solid(x, y, z), 'taken up again')
})
await test('retry: what fell is swept up and hung again, and it falls a second time', async () => {
  const w = await city(), piece = setPieces(w.host), me = w.car(85, 1.95, 25), p = stage(w, piece, me)
  const ready = async () => { w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle() }
  await ready()
  for (let i = 0; i < 360; i++) { w.advance(); p.step() }
  assert.equal(p.told.filter((e) => e.kind === 'creak').length, 1)
  piece.reset()
  // Put back up the ramp, as a retry does, while the pieces come to rest.
  const back = w.car(40, 0, 0), b = stage(w, piece, back, [], p.clock)
  w.advance(); b.step(); await settle()
  assert.equal(piece.state.load, 'none', 'not hung while pieces still move')
  for (let i = 0; i < 900; i++) { w.advance(); b.step(); if (i % 60 === 0) for (let n = 0; n < 3; n++) await settle() }
  for (let i = 0; i < 14; i++) await settle()
  assert.equal(piece.state.load, 'stands')
  const again = w.car(85, 1.95, 25), q = stage(w, piece, again, [], b.clock)
  for (let i = 0; i < 300; i++) { w.advance(); q.step() }
  assert.deepEqual(kinds(q.told).slice(0, 2), ['creak', 'drop'])
  assert.ok(!w.cars.get(again).wrecked && w.cars.get(again).s > LOAD.s + 25)
})
await test('retry: wrecked a second after the load came down and back at speed, it hangs again in time, over a clean road', async () => {
  const w = await city(), piece = setPieces(w.host), me = w.car(85, 1.95, 30), p = stage(w, piece, me)
  w.advance(); p.step(); for (let i = 0; i < 14; i++) await settle()
  for (let i = 0; i < 240 && !p.told.some((e) => e.kind === 'creak'); i++) { w.advance(); p.step() }
  const cut = p.clock
  for (let i = 0; i < 120; i++) { w.advance(); p.step() }
  piece.reset()
  for (let i = 0; i < 180; i++) w.advance()
  const back = w.car(-40, -2.6, 22), b = stage(w, piece, back, [], cut + 2.5)
  let stood = NaN, seen = NaN, hung = false
  for (let i = 0; i < 120 * 12 && w.cars.get(back).s < LOAD.s + 30 || i < 2; i++) {
    w.advance(); b.step()
    if (i % 20 === 0) for (let n = 0; n < 3; n++) await settle()
    if (!hung && piece.state.load === 'stands') { hung = true; stood = b.clock - cut; seen = LOAD.s - w.cars.get(back).s }
  }
  const k = w.cars.get(back)
  console.log(`       hung again ${stood.toFixed(1)} s after it fell, ${seen.toFixed(0)} m ahead of the car; the car passes at s ${k.s.toFixed(0)}, ${(k.speed / 10).toFixed(0)} m/s, wear ${k.wear}`)
  assert.ok(hung && seen > 50, 'it is there before the car is')
  assert.ok(!k.wrecked && k.s > LOAD.s + 25 && k.speed > 180, 'nothing lies in the way of a car on the open side')
  const left = []
  for (let i = 0; i < 480; i++) { w.advance(); b.step() }
  for (let s = LOAD.s - 10; s < LOAD.s + 20; s += 0.3) for (let t = -5.5; t < 1; t += 0.3) { const [x, z] = placeOf(s, t).map(Math.round), g = base.top(x, z); if (w.world.solid(x, g + 3, z)) left.push([s.toFixed(0), t.toFixed(1)]) }
  assert.equal(left.length, 0, `litter at ${left.slice(0, 5).join(' ')}`)
})
for (const fell of [false, true]) await test(`end: the street is as it was before the opening, ${fell ? 'the load down' : 'nothing touched'}`, async () => {
  // (Above the road: what fell dents it, and a dent is the city's to keep.)
  const PAVED = 9.9, w = await city(), piece = setPieces(w.host), sum = () => {
    const out = []
    for (const [s0, s1, t0, t1] of [[LOAD.s - 14, LOAD.s + 24, -7, PAVED], [HOARDING.s0 - 1, HOARDING.s1 + 1, HOARDING.t - 2, HOARDING.t + 2], [RAMP.s - 2, RAMP.lip + 2, -5, 5]]) {
      for (let s = s0; s < s1; s += 0.25) for (let t = t0; t < t1; t += 0.25) { const [x, z] = placeOf(s, t).map(Math.round), g = base.top(x, z); for (let y = g; y < g + 70; y += 2) if (w.world.solid(x, y, z) !== base.world.solid(x, y, z)) out.push(`${s.toFixed(0)},${t.toFixed(0)},${y - g}`) }
    }
    return out
  }
  const me = w.car(85, fell ? 1.95 : -2.6, 25), p = stage(w, piece, me)
  for (let i = 0; i < 120 * 11; i++) { w.advance(); p.step(); if (i % 60 === 0) for (let n = 0; n < 6; n++) await settle() }
  assert.deepEqual([piece.state.ramp, piece.state.load], ['stands', fell ? 'spent' : 'stands'])
  assert.ok(sum().length > 500, 'the pieces are there')
  piece.reset(); piece.clear()
  const left = sum()
  assert.equal(left.length, 0, `${left.length} cells differ: ${left.slice(0, 6).join(' ')}`)
  // Its leg is still the solver's: a car through the place where it stood must not bring a load down out of the air.
  const bodies = w.c.bodies_count(), through = w.car(95, 1.95, 25)
  for (let i = 0; i < 240; i++) { w.advance(); p.step() }
  assert.ok(w.c.bodies_count() <= bodies + 1 && w.cars.get(through).speed > 230, 'a car drives through as on any street')
  assert.equal(sum().length, 0, 'and nothing is laid again')
})
console.log(`\nintro-set-pieces: ${passed} ok${failures.length ? `, ${failures.length} failed` : ''}`)
process.exit(failures.length ? 1 : 0)

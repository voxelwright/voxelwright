// Car glow (#632): the stored choice fails soft, the underglow emits only when on and keeps the low tier's budget,
// and the drift and boost marks answer what the car does, on the world's clock, within their cap.
// node test/car-glow.mjs
import assert from 'node:assert/strict'
import {
  ACCENT_CAP, ACCENT_STRIDE, DASH, DEFAULT_PREFS, FLICK, GLOW_COLOURS, GLOW_KEY, KICK, SPARK, UNDERGLOW,
  accents, colourOf, emitUnderglow, loadPrefs, savePrefs,
} from '../page/car-glow.ts'
import { LIGHT_CAR } from '../page/lights.ts'

const ok = (name, fn) => { fn(); console.log(`  ok   ${name}`) }
const memory = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v) }, m } }

ok('a missing, corrupt or throwing store gives the defaults (glow and marks off)', () => {
  assert.deepEqual(loadPrefs(null), DEFAULT_PREFS)
  assert.deepEqual(loadPrefs(memory({ [GLOW_KEY]: '{not json' })), DEFAULT_PREFS)
  assert.deepEqual(loadPrefs({ getItem() { throw new Error('SecurityError') }, setItem() { throw new Error('x') } }), DEFAULT_PREFS)
  assert.equal(DEFAULT_PREFS.glow, false)
  assert.equal(DEFAULT_PREFS.accents, false)
})

ok('an unknown colour or a wrong type falls back field by field', () => {
  const p = loadPrefs(memory({ [GLOW_KEY]: JSON.stringify({ glow: true, colour: 'plaid', accents: 'yes' }) }))
  assert.deepEqual(p, { glow: true, colour: DEFAULT_PREFS.colour, accents: false })
  assert.equal(colourOf('plaid').id, GLOW_COLOURS[0].id)
})

ok('the choice round-trips, and a store that throws on write says so without throwing', () => {
  const m = memory()
  assert.equal(savePrefs(m, { glow: true, colour: 'mission', accents: true }), true)
  assert.deepEqual(loadPrefs(m), { glow: true, colour: 'mission', accents: true })
  assert.equal(savePrefs({ getItem: () => null, setItem() { throw new Error('QuotaExceeded') } }, DEFAULT_PREFS), false)
})

ok('every colour has a name, a swatch and a light; names and ids are unique; the courier kits\' two are there', () => {
  assert.ok(GLOW_COLOURS.length >= 6)
  assert.equal(new Set(GLOW_COLOURS.map((c) => c.id)).size, GLOW_COLOURS.length)
  assert.equal(new Set(GLOW_COLOURS.map((c) => c.name)).size, GLOW_COLOURS.length)
  for (const c of GLOW_COLOURS) {
    assert.match(c.hex, /^#[0-9a-f]{6}$/i)
    assert.ok(c.rgb.every((v) => v >= 0 && v <= 1) && Math.max(...c.rgb) > 0.8, c.id)
  }
  assert.deepEqual([...colourOf('harbor').rgb], [0.15, 0.95, 1.0])
  assert.deepEqual([...colourOf('mission').rgb], [1.0, 0.22, 0.68])
})

const sink = (quality = 'high', dark = 1) => {
  const points = []
  return { quality, dark, eyeX: 0, eyeY: 0, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1, points, addPoint(...a) { points.push(a) }, addSpot() { throw new Error('no spots') }, addVehicle() {}, addStreetLamps() {} }
}
const car = { at: [100, 20, 200], front: [1, 0, 0], up: [0, 1, 0], halfLen: 22, halfWide: 9, halfHigh: 7 }

ok('off, or with no car, the underglow asks for no light', () => {
  const s = sink()
  assert.equal(emitUnderglow(s, car, { ...DEFAULT_PREFS, glow: false }), 0)
  assert.equal(emitUnderglow(s, null, { ...DEFAULT_PREFS, glow: true }), 0)
  assert.equal(s.points.length, 0)
})

ok('on, it lights the ground under the floor in its colour, as a car light under the player\'s own lamps', () => {
  const s = sink('high')
  assert.equal(emitUnderglow(s, car, { glow: true, colour: 'mission', accents: false }), 4)
  for (const [x, y, z, r, g, b, range, , , priority, kind] of s.points) {
    const floor = car.at[1] - car.halfHigh
    assert.ok(y > floor + 1.5 && y < floor + 4.5, `at the sills' height, not grazing the road: ${y - floor}`)
    assert.ok(Math.abs(z - car.at[2]) > car.halfWide * 0.5 && Math.abs(z - car.at[2]) < car.halfWide, 'along the sills')
    assert.ok(Math.abs(x - car.at[0]) < car.halfLen)
    assert.ok(r > g && r > b, 'magenta')
    assert.equal(range, UNDERGLOW.range)
    assert.equal(kind, LIGHT_CAR)
    assert.ok(priority < 1000 && priority > 120)
  }
})

ok('the lowest light tier gets one pool and medium two, so the player\'s lamps keep their reserve', () => {
  assert.equal(emitUnderglow(sink('low'), car, { glow: true, colour: 'harbor', accents: false }), 1)
  assert.equal(emitUnderglow(sink('medium'), car, { glow: true, colour: 'harbor', accents: false }), 2)
})

ok('night is brighter than day and a boost lifts it, within a third', () => {
  const at = (dark, lift) => { const s = sink('high', dark); emitUnderglow(s, car, { glow: true, colour: 'ice', accents: false }, lift); return s.points[0][3] }
  assert.ok(at(1, 0) > at(0, 0) * 1.8)
  assert.ok(at(1, 1) > at(1, 0) && at(1, 1) <= at(1, 0) * (1 + UNDERGLOW.boost) + 1e-9)
})

{
  const { emitDeliveryVehicleLights, defaultUpgrades } = await import('../page/delivery-vehicles.ts')
  const thing = { alive: true, size: [40, 14, 18] }
  const where = { at: [100, 20, 200], rot: [0, 0, 0, 1], front: [1, 0, 0] }
  const cyber = { ...defaultUpgrades(), lighting: 'cyber' }
  const lights = (own) => { const s = sink('high'); emitDeliveryVehicleLights(s, thing, where, cyber, false, 0, own); return s.points }
  const kitOnly = lights(false), shared = lights(true)
  // The kit's pool is the light under the floor; its beacon is over the roof.
  const under = (p) => p[1] < where.at[1], over = (p) => p[1] > where.at[1]
  assert.equal(kitOnly.filter(under).length, 1, 'the kit lights its own pool when the player\'s glow does not')
  assert.equal(shared.filter(under).length, 0, 'one pool under the car, not two')
  assert.equal(shared.filter(over).length, kitOnly.filter(over).length, 'the roof beacon stays')
  // delivery.ts passes `ownUnderglow` only while the player rides that vehicle and their glow is lit (car-glow-ui.ts `lit`).
  console.log('  ok   a courier kit\'s underglow pool gives way to the player\'s own, its beacon stays; with the glow off the kit is as it was')
}

const drive = (over = {}) => ({ driving: true, drifting: false, slip: 0, latSpeed: 0, boosting: false, kmh: 60, pose: car, ...over })
const kinds = (a) => { const out = []; for (let i = 0; i < ACCENT_CAP; i++) if (a.data[i * ACCENT_STRIDE + 12] > 0) out.push(a.data[i * ACCENT_STRIDE]); return out }

ok('driving straight makes no marks', () => {
  const a = accents()
  for (let i = 0; i < 120; i++) a.step(drive(), 1 / 60, 1, false)
  assert.equal(a.live, 0)
})

ok('a slide throws strokes off its outer rear wheel and a star as it catches', () => {
  const a = accents()
  // Sliding to the car's right (+lat): its right is front × up = (0, 0, 1) here.
  a.step(drive({ drifting: true, slip: 0.8, latSpeed: 40 }), 1 / 60, 1, false)
  assert.ok(kinds(a).includes(SPARK), 'a star as it catches')
  for (let i = 0; i < 30; i++) a.step(drive({ drifting: true, slip: 0.8, latSpeed: 40 }), 1 / 60, 1, false)
  const flicks = []
  for (let i = 0; i < ACCENT_CAP; i++) { const o = i * ACCENT_STRIDE; if (a.data[o + 12] > 0 && a.data[o] === FLICK) flicks.push(a.data.slice(o, o + ACCENT_STRIDE)) }
  assert.ok(flicks.length >= 5, `strokes: ${flicks.length}`)
  for (const f of flicks) {
    assert.ok(f[3] > car.at[2], 'on the right side, the outside of the slide')
    assert.ok(f[1] < car.at[0], 'behind the middle')
    assert.ok(f[6] > 0, 'thrown outward')
  }
  const b = accents()
  for (let i = 0; i < 30; i++) b.step(drive({ drifting: true, slip: 0.8, latSpeed: -40 }), 1 / 60, 1, false)
  for (let i = 0; i < ACCENT_CAP; i++) { const o = i * ACCENT_STRIDE; if (b.data[o + 12] > 0 && b.data[o] === FLICK) assert.ok(b.data[o + 3] < car.at[2], 'mirrored') }
})

ok('a boost lights a ring once and streaks while it holds', () => {
  const a = accents()
  a.step(drive({ boosting: true }), 1 / 60, 1, false)
  assert.equal(kinds(a).filter((k) => k === KICK).length, 1)
  for (let i = 0; i < 30; i++) a.step(drive({ boosting: true }), 1 / 60, 1, false)
  assert.equal(kinds(a).filter((k) => k === KICK).length, 0, 'the ring is brief')
  assert.ok(kinds(a).filter((k) => k === DASH).length >= 4)
})

ok('a stopped world neither spawns nor ages them; slow motion spawns fewer', () => {
  const a = accents()
  a.step(drive({ drifting: true, slip: 1, latSpeed: 30 }), 1 / 60, 1, false)
  const before = a.live, age = a.data[11]
  for (let i = 0; i < 60; i++) a.step(drive({ drifting: true, slip: 1, latSpeed: 30, boosting: true }), 1 / 60, 0, false)
  assert.equal(a.live, before)
  assert.equal(a.data[11], age)
  const full = accents(), slow = accents()
  for (let i = 0; i < 60; i++) { full.step(drive({ drifting: true, slip: 1, latSpeed: 30 }), 1 / 60, 1, false); slow.step(drive({ drifting: true, slip: 1, latSpeed: 30 }), 1 / 60, 0.25, false) }
  assert.ok(slow.live < full.live / 2, `${slow.live} vs ${full.live}`)
})

ok('the same at 30, 60 and 120 frames a second, and a hitch throws no burst', () => {
  const count = (hz) => { const a = accents(); let n = 0; for (let i = 0; i < hz * 0.25; i++) { a.step(drive({ drifting: true, slip: 1, latSpeed: 30 }), 1 / hz, 1, false) } n = a.live; return n }
  const c30 = count(30), c60 = count(60), c120 = count(120)
  assert.ok(Math.abs(c30 - c60) <= 2 && Math.abs(c60 - c120) <= 2, `${c30} ${c60} ${c120}`)
  const a = accents()
  a.step(drive({ drifting: true, slip: 1, latSpeed: 30, boosting: true }), 5, 1, false)
  assert.ok(a.live <= 1 + 3 + 1 + 3, `a 5 s frame spawned ${a.live}`)
})

ok('the pool never holds more than its cap, overwriting the oldest', () => {
  const a = accents()
  for (let i = 0; i < 2000; i++) a.step(drive({ drifting: true, slip: 1, latSpeed: 30, boosting: true }), 0.1, 1, false)
  assert.ok(a.live <= ACCENT_CAP)
  assert.equal(a.data.length, ACCENT_CAP * ACCENT_STRIDE)
})

ok('reduced motion: no ring, nothing thrown, fewer strokes', () => {
  const a = accents(), b = accents()
  for (let i = 0; i < 60; i++) {
    a.step(drive({ drifting: true, slip: 1, latSpeed: 30, boosting: true }), 1 / 60, 1, true)
    b.step(drive({ drifting: true, slip: 1, latSpeed: 30, boosting: true }), 1 / 60, 1, false)
  }
  assert.ok(!kinds(a).includes(KICK))
  for (let i = 0; i < ACCENT_CAP; i++) { const o = i * ACCENT_STRIDE; if (a.data[o + 12] > 0) assert.ok(Math.hypot(a.data[o + 4], a.data[o + 5], a.data[o + 6]) < 1e-6) }
  assert.ok(a.live < b.live)
})

ok('getting out or the seat view stops new marks; clear empties the pool', () => {
  const a = accents()
  for (let i = 0; i < 30; i++) a.step(drive({ driving: false, drifting: true, slip: 1, latSpeed: 30, boosting: true }), 1 / 60, 1, false)
  assert.equal(a.live, 0)
  for (let i = 0; i < 10; i++) a.step(drive({ drifting: true, slip: 1, latSpeed: 30 }), 1 / 60, 1, false)
  assert.ok(a.live > 0)
  a.clear()
  assert.equal(a.live, 0)
})

console.log('passed')

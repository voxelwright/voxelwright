// The sky of a shared world (#2447): page/world-sky.ts is what every page and the world itself work it out by, serve/sky.ts
// keeps its record, page/shared-sky.ts puts it on a page, and page/sun.ts has the shadows follow it.
//
//   node test/world-sky.mjs
//
// It fails unless, by the numbers alone: the hour goes on through midnight, a restart and an admin's change with no jump;
// the night takes a third of the day; the weather is mostly fair, never rains twice running and never jumps; two pages
// whose clocks agree have the same sky; no record a hostile server could send puts any of it out of bounds; and while the
// sun goes by itself the shadows in use stay whole until those of its new place are.
import assert from 'node:assert/strict'
import './sky-frame.ts'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skyKeeper } from '../serve/sky.ts'
import { airClock, bank, sharedSky } from '../page/shared-sky.ts'
import { SunMaps } from '../page/sun.ts'
import { skies } from '../page/weather.ts'
import { askedSky, COMES, DAY_LEAST, DAY_MOST, hourOf, newSky, readSky, readSkyAsk, resumedSky, shareOf, skyAt, SPELL, spell, TURNS } from '../page/world-sky.ts'

const T0 = Date.UTC(2026, 11, 22, 12), MIN = 60_000, DAY = 48 * MIN
const around = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d) }
/** The most the sky changes from one tenth of a second to the next, over a stretch. */
const most = (at, from, to) => {
  let hour = 0, weather = 0, was = at(from)
  for (let t = from + 100; t <= to; t += 100) {
    const is = at(t)
    hour = Math.max(hour, around(is.hour, was.hour))
    for (const k of ['rain', 'cloud', 'fog']) { weather = Math.max(weather, Math.abs(is[k] - was[k])); assert.ok(is[k] >= 0 && is[k] <= 1, `${k} is ${is[k]}`) }
    assert.ok(is.hour >= 0 && is.hour < 24, `the hour is ${is.hour}`)
    was = is
  }
  return { hour, weather }
}

// ── A day ──
for (let h = 0; h < 24; h += 0.01) assert.ok(around(hourOf(shareOf(h)), h) < 1e-9, `hour ${h} comes back as itself`)
const fresh = newSky(T0, 7)
assert.equal(skyAt(fresh, T0).hour, 8, 'a new world begins in the morning')
assert.ok(around(skyAt(fresh, T0 + DAY).hour, 8) < 1e-6, 'and is there again after 48 minutes')
let night = 0
for (let i = 0; i < 4800; i++) { const h = skyAt(fresh, T0 + (i / 4800) * DAY).hour; if (h < 5.6 || h > 18.4) night++ }
assert.ok(Math.abs(night / 4800 - 1 / 3) < 0.01, `night is a third of it: ${night / 4800}`)
const run = most((t) => skyAt(fresh, t), T0, T0 + 3 * DAY)
assert.ok(run.hour < 0.0016, `three days on end, midnight and all: the hour never goes further than ${run.hour} in a tenth of a second`)
assert.ok(run.weather < 0.0016, `nor the weather: ${run.weather}`)

// ── The weather's plan ──
const count = { clear: 0, overcast: 0, fog: 0, rain: 0 }
for (let seed = 0; seed < 40; seed++) {
  assert.equal(spell(seed, 0), 'clear')
  for (let n = 0; n < 500; n++) { count[spell(seed, n)]++; assert.ok(spell(seed, n) !== 'rain' || spell(seed, n + 1) !== 'rain', 'it never rains two spells running') }
}
assert.ok(count.clear > 11_000 && count.rain > 1000 && count.rain < 3000 && count.fog > 1500, `mostly fair, with rain and fog now and then: ${JSON.stringify(count)}`)
assert.ok(COMES >= 60_000 && COMES <= 120_000 && COMES < SPELL)

// ── A change by whoever keeps the server ──
for (const [what, ask] of [['noon', { hour: 12 }], ['midnight, the short way round', { hour: 23.9 }], ['rain', { weather: 'rain' }], ['an hour that stands still', { day: 0 }], ['all of it', { hour: 21, day: 10, weather: 'fog' }]]) {
  const at = T0 + 3 * MIN, r = askedSky(fresh, ask, at), before = skyAt(fresh, at)
  assert.deepEqual(readSky(JSON.parse(JSON.stringify(r)), at), r, `${what}: the record is one a page takes`)
  const then = skyAt(r, at)
  assert.ok(around(then.hour, before.hour) < 1e-6 && Math.abs(then.rain - before.rain) < 1e-6, `${what}: it goes on from what was shown`)
  const m = most((t) => skyAt(r, t), at, at + TURNS + 1000)
  assert.ok(m.hour < 0.2 && m.weather < 0.02, `${what}: it comes round, and never jumps: ${JSON.stringify(m)}`)
  const there = skyAt(r, at + TURNS)
  if (ask.hour !== undefined) assert.ok(around(there.hour, ask.hour) < 0.6, `${what}: it is there after ${TURNS / 1000} s: ${there.hour}`)
  if (ask.weather === 'rain') assert.equal(there.rain, 1)
  // Changed again while it is still coming round: from what is shown then.
  const again = askedSky(r, { hour: 5 }, at + 4000)
  assert.ok(around(skyAt(again, at + 4000).hour, skyAt(r, at + 4000).hour) < 1e-6, `${what}: and changed again on the way`)
}
assert.equal(skyAt(askedSky(fresh, { hour: 21 }, T0, true), T0).hour, 21, 'what a server is started with is so at once')
assert.equal(skyAt(askedSky(fresh, { day: 0, hour: 6 }, T0, true), T0 + 90 * DAY).hour, 6, 'an hour that stands still does')

// ── A server's record is a stranger's ──
for (const bad of [null, 1, 'x', [], {}, { ...fresh, hour: NaN }, { ...fresh, hour: 25 }, { ...fresh, hour: '8' }, { ...fresh, at: 1e300 }, { ...fresh, at: Infinity }, { ...fresh, since: -1 }, { ...fresh, day: 1e-9 }, { ...fresh, day: DAY_LEAST - 1 }, { ...fresh, day: DAY_MOST + 1 }, { ...fresh, day: -1 }, { ...fresh, seed: 1.5 }, { ...fresh, seed: -1 }, { ...fresh, weather: 'constructor' }, { ...fresh, weather: ['rain'] }]) {
  assert.equal(readSky(bad, T0), null, `${JSON.stringify(bad)} is no sky`)
}
for (const was of [1, {}, { at: T0, hour: 90, rain: 0, cloud: 0, fog: 0 }, { at: T0, hour: 9, rain: 7, cloud: 0, fog: 0 }]) assert.equal(readSky({ ...fresh, was }, T0).was, undefined)
assert.equal(readSky({ ...fresh, __proto__: { x: 1 }, more: 'x'.repeat(1000) }, T0).more, undefined, 'only what is known is kept')
for (const far of [T0 - 9e10, T0 + 9e10]) { const s = skyAt(readSky({ ...fresh, at: far, since: far }, T0), T0); assert.ok(s.hour >= 0 && s.hour < 24 && s.rain >= 0 && s.rain <= 1) }
for (const bad of [null, {}, { hour: -1 }, { hour: 'noon' }, { day: 2 }, { day: NaN }, { weather: 'snow' }, { hour: 8, weather: 3 }]) assert.equal(typeof readSkyAsk(bad), 'string', `${JSON.stringify(bad)} cannot be asked for`)
assert.deepEqual(readSkyAsk({ hour: 20, day: 0, weather: 'auto', op: 'sky' }), { hour: 20, day: 0, weather: 'auto' })

// ── Kept over a restart ──
const dir = mkdtempSync(join(tmpdir(), 'world-sky-'))
try {
  const file = join(dir, 'world.sky.json'), told = [], replace = (f, b) => writeFileSync(f, b)
  let clock = T0
  const keeper = (ask = null) => skyKeeper({ file, ask, replace, told: (r) => told.push(r), now: () => clock, random: () => 0.5 })
  const first = keeper()
  clock += 10 * MIN
  assert.equal(first.set({ hour: 'x' }), 'an hour is 0 to 24')
  assert.equal(told.length, 0)
  assert.equal(first.set({ weather: 'rain' }), null)
  assert.deepEqual(told, [first.record], 'everyone is told a change')
  clock += MIN
  const before = first.now()
  first.close()
  clock += 26 * 60 * MIN
  const second = keeper(), after = second.now()
  assert.ok(around(after.hour, before.hour) < 1e-6 && after.rain === 1, `a server away for a day goes on where it was: ${before.hour} and ${after.hour}`)
  second.close()
  const third = keeper({ hour: 22 })
  assert.equal(third.now().hour, 22, 'what it is started with goes before what was kept')
  assert.equal(third.record.weather, 'rain', 'and leaves the rest as it was')
  third.close()
  writeFileSync(file, '{"at":')
  const fourth = keeper()
  assert.equal(fourth.now().hour, 8, 'a file that is no sky makes a new one')
  fourth.close()
  assert.ok(readSky(JSON.parse(readFileSync(file, 'utf8')), clock))
  assert.ok(around(skyAt(resumedSky(first.record, T0, T0 + DAY), T0 + DAY).hour, skyAt(first.record, T0).hour) < 1e-6)
} finally { rmSync(dir, { recursive: true, force: true }) }

// ── On a page ──
// The sky a page opens under is the one asked for (#2504): a visit at `?rain=0.7` ended up under a storm's grey in six seconds.
{
  const march = { rain: 0.7, cloud: 0, fog: 0, front: 1e9 }, own = skies(march, () => 18.4, () => assert.fail('nobody asked for an hour'), () => 0)
  const run = () => { for (let i = 0; i < 200; i++) own.step(0.1) }
  assert.equal(own.moving, false)
  run()
  assert.deepEqual([march.rain, march.cloud, own.weather], [0.7, 0, 'rain'], 'a light rain stays light')
  own.set('rain'); run()
  assert.deepEqual([march.rain, march.cloud], [1, 1], 'rain that is chosen comes whole')
  own.set('clear'); run()
  assert.deepEqual([march.rain, march.cloud], [0, 0])
}
// A local bank takes twelve seconds to cross the eye's neighbourhood. Only an authored front takes over its path.
{
  const incoming = () => {
    const march = { rain: 0, cloud: 0, fog: 0, front: 1e9 }, sky = skies(march, () => null, () => {}, () => 0)
    const run = (seconds) => { for (let i = 0; i < seconds * 10; i++) sky.step(0.1) }
    sky.set('fog')
    run(3)
    assert.ok(Math.abs(march.front + 15_656.25) < 0.01 && march.fog === 1 && sky.moving,
      'at three seconds the bank is thick and still more than 1.5 km west')
    return { march, sky, run }
  }
  for (const change of [{}, { rain: 0.5 }, { cloud: 0.7 }, { fog: 0.4 }]) {
    const { march, sky, run } = incoming()
    Object.assign(march, change)
    run(3)
    assert.ok(Math.abs(march.front) < 0.01 && sky.moving, `the bank crosses the eye at six seconds after ${JSON.stringify(change)}`)
    run(6.1)
    assert.deepEqual([march.front, sky.moving], [1e9, false], 'the bank finishes its twelve-second roll')
    run(90.9)
    assert.deepEqual(march, { rain: 0, cloud: 0, fog: 1, front: 1e9, ...change })
    assert.equal(sky.moving, false)
  }
  for (const delay of [0, 1]) {
    const { march, sky, run } = incoming()
    march.fog = 0.005
    run(delay)
    sky.set('fog')
    run(3 - delay)
    assert.ok(Math.abs(march.front) < 0.01 && march.fog === 1, 'choosing fog again keeps the bank on course')
    run(7)
    assert.deepEqual([march.front, sky.moving], [1e9, false])
  }
  for (const change of [{ front: -1234 }, { front: 5678, fog: 0.4 }]) {
    const { march, sky, run } = incoming()
    Object.assign(march, change)
    run(13)
    assert.deepEqual([march.front, march.fog, sky.moving], [change.front, change.fog ?? 1, false])
  }
  for (const direct of [true, false]) {
    const { march, sky, run } = incoming()
    if (direct) march.fog = 0
    else sky.set('clear')
    run(direct ? 0.1 : 6.1)
    assert.deepEqual([march.fog, march.front, sky.moving], [0, 1e9, false], 'clearing ends the roll as soon as the fog is gone')
    sky.set('fog')
    assert.equal(march.front, -60_000, 'the next bank starts anew')
  }
}
{
  const page = (late) => {
    const march = { rain: 0, cloud: 0, fog: 0, front: 0 }, followed = []
    const atmos = { hour: null, airTime: null, follow(h) { this.hour = h; followed.push(h) } }
    const far = { realm: { look: { hour: 11, sky: fresh } }, clock: () => (world + late) / 1000 }
    const choice = skies(march, () => atmos.hour, () => assert.fail('a visitor set the hour of a shared sky'), () => 0)
    return { march, atmos, far, followed, choice, step: sharedSky({ far, march, atmos, middle: 0 }) }
  }
  let world = T0
  const a = page(0), b = page(12)
  a.step(); b.step()
  assert.equal(a.choice.shared, true)
  a.choice.set('rain'); a.choice.glide(3)
  for (let i = 0; i < 600; i++) { world += 16; a.step(); a.choice.step(0.016); b.step() }
  assert.ok(around(a.atmos.hour, b.atmos.hour) <= 1 / 599, 'two pages are at the same hour')
  assert.ok(a.followed.length < 60, `the light is moved a few times a second, not each frame: ${a.followed.length} in 10 s`)
  assert.equal(a.march.rain, 0, 'nothing a visitor chooses rains on them')
  a.march.rain = 1; a.atmos.hour = 3
  a.step()
  assert.ok(a.march.rain === 0 && around(a.atmos.hour, 8) < 0.2, 'what else writes the sky is put right')
  a.far.realm.look = { hour: 11, sky: askedSky(fresh, { weather: 'fog' }, world) }
  a.step(); world += TURNS / 2; a.step()
  const sharedFront = a.march.front
  a.choice.set('clear'); a.choice.step(0.1)
  assert.equal(a.march.front, sharedFront, 'local weather leaves a shared bank in place')
  assert.ok(a.march.front > -60_000 && a.march.front < 60_000 && a.march.fog > 0.9, `the fog is a bank coming in: ${a.march.front}`)
  assert.equal(a.choice.weather, skyAt(a.far.realm.look.sky, world).fog > 0.5 ? 'fog' : 'clear')
  world += TURNS; a.step()
  assert.deepEqual([a.march.fog, a.march.front], [1, 1e9])
  a.far.realm.look = { hour: 11 }
  a.step()
  assert.equal(a.choice.shared, false, 'a world that keeps no sky leaves it to the page')
  assert.equal(a.atmos.airTime, null)
  a.far.realm.look = { sky: { hour: 4 } }
  a.step()
  assert.equal(a.choice.shared, false, 'and so does one whose record is no sky')
}
for (let f = 0; f <= 1; f += 0.01) { const b = bank(f, 500); assert.ok(b.fog >= 0 && b.fog <= 1 && Number.isFinite(b.front)) }
assert.deepEqual(bank(0.25, 500), { fog: 1, front: -29_500 }, 'the shared bank still travels linearly with world weather')
{
  let mono = 1000, off = T0 / 1000
  const air = airClock(() => off + mono / 1000, () => mono)
  let was = air(mono)
  for (let i = 0; i < 2000; i++) {
    mono += 16
    if (i === 500) off += 0.4
    const is = air(mono), d = is - was
    assert.ok(d > 0 && d < 0.03 || d < -19_000, `the clouds go evenly: ${d}`)
    was = is
  }
  assert.ok(Math.abs(was - (off + mono / 1000) % 20_000) < 0.01, 'and come to the world\'s time')
}

// ── The shadows follow ──
{
  globalThis.GPUTextureUsage ??= new Proxy({}, { get: () => 1 })
  const copies = [], texture = () => ({ createView: () => ({}), destroy() {} }), device = { createTexture: texture }
  const at = (rad) => { const s = [Math.cos(rad), 0.6, Math.sin(rad)], l = Math.hypot(...s); return s.map((x) => x / l) }
  const maps = new SunMaps(device, 3, at(0)), eye = [0, 0, 0], encoder = { copyTextureToTexture: (a, b) => copies.push([a, b]) }
  do { maps.plan(eye, 64, true) } while (maps.undrawn > 0)
  assert.equal(maps.undrawn, 0)
  const s0 = [...maps.s]
  maps.follow(at(0.005), device)
  assert.equal(maps.following, false, 'a step too small to see draws nothing')
  maps.follow(at(0.04), device)
  assert.ok(maps.following && !maps.whole)
  assert.deepEqual([...maps.s], s0, 'the shadows in use are still of where the sun was')
  assert.equal(maps.undrawn, 0, 'and all there')
  let frames = 0
  while (!maps.whole && frames++ < 10_000) maps.followed(Math.min(maps.ahead.plan(eye, 8, true).length, maps.ahead.wanting))
  assert.ok(maps.whole && frames > 3, `the new ones are drawn a few tiles at a time: ${frames} frames`)
  maps.take(encoder)
  assert.equal(copies.length, 1)
  assert.ok(Math.hypot(maps.s[0] - at(0.04)[0], maps.s[2] - at(0.04)[2]) < 1e-6 && !maps.following, 'then they are the shadows')
  maps.plan(eye, 8, true)
  assert.equal(maps.undrawn, 0, 'and all of them')
  maps.follow(at(0.9), device)
  maps.plan(eye, 0, true)
  assert.ok(!maps.following && maps.undrawn > 0, 'an hour set far off is drawn anew, as it is alone')
}
console.log('world-sky: ok')

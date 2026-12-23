// Two people play in one shared San Francisco as anybody does, and the server never doubts where they are (#2460,
// rules/honest-place.mjs): they walk, sprint, fall from high up, drive, jump out at speed and travel by the map.
// Every telling the world did not take is counted by the page that made it (`engine.refused`). None may be.
//
//   node test/together-honest.mjs [--out <dir>] [--spot x,z] [--built]
import { together } from './lib/together.mjs'

const t = await together(['Ada', 'Bram'], { query: '&street=0&quality=med' })
const { ada, bram } = t
const until = (p, f, arg, ms = 25_000) => p.page.waitForFunction(`(${f})(globalThis.engine, ${JSON.stringify(arg ?? null)})`, null, { timeout: ms, polling: 50 }).then(() => true, () => false)
const flat = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
let total = 0
/** What was refused since the last time this was asked, and whether each has the other where the other is. */
const doubted = async (what) => {
  await t.wait(1500)
  const n = await Promise.all(t.players.map((p) => p.eval((e) => { const n = e.refused.times - (globalThis.refusedBefore ?? 0); globalThis.refusedBefore = e.refused.times; return n })))
  total += n[0] + n[1]
  t.check(n[0] + n[1] === 0, `${what}: ${n[0]} and ${n[1]} tellings refused`)
}
/** Whether `by` has `p` where they are, and how long that took: a page short of frames draws others late, but one whom the world holds elsewhere would stay there. */
const agree = async (p, by) => {
  const from = Date.now(), offs = []
  do {
    const is = await p.feet(), seen = await by.eval((e, who) => e.folkHere().find((o) => o.name === who)?.at, p.name)
    offs.push(is && seen ? flat(is.at, seen) / 10 : Infinity)
    if (offs.at(-1) < 1) break
    await t.wait(250)
  } while (Date.now() - from < 6000)
  t.check(offs.at(-1) < 1, `${by.name} has ${p.name} where they are (${offs.map((m) => m.toFixed(1)).join(', ')} m off, ${Date.now() - from} ms)`)
}
try {
  t.check(await until(ada, (e) => !!e.me.feet) && await until(bram, (e) => !!e.me.feet), 'both are on their feet')
  await doubted('coming in')
  await ada.hold('KeyW', 3000)
  await bram.page.keyboard.down('ShiftLeft')
  await bram.hold('KeyW', 4000)
  await bram.page.keyboard.up('ShiftLeft')
  await doubted('walking and sprinting')
  await agree(ada, bram)

  // Down from 650 m up: set down there (a leap of this check's own, so it is said as travel), then down as anything falls
  // for longer than the ten seconds between two travels, and up again at the hospital, which is the second.
  await t.wait(9000)
  const top = await ada.eval((e) => { const f = e.me.feet.at; e.me.walk(false); Object.assign(e.pose, { y: f[1] / 10 + 650 }); e.me.walk(true); return f[1] })
  await until(ada, (e) => !!e.me.feet)
  const high = (await ada.feet())?.at[1] ?? NaN
  await t.wait(16_000)
  t.check(high - top > 5000, `Ada fell from ${((high - top) / 10).toFixed(0)} m up`)
  t.check(await until(ada, (e) => !!e.me.feet && !e.me.isDown, null, 40_000), 'and is on her feet again')
  await doubted('falling, and getting up after it')

  const car = await bram.eval(async (e) => {
    const f = e.me.feet.at, m = await e.fleetCar('saloon'), low = [Math.round(f[0]) + 14, Math.round(e.ground(f[0] / 10 + 3, f[2] / 10) * 10) + 6, Math.round(f[2]) - (m.size[2] >> 1)]
    const thing = await e.alive.spawn({ ...m, low })
    await new Promise((r) => setTimeout(r, 1500))
    e.alive.mount(thing)
    return thing.ref
  })
  t.check(await until(bram, (e) => !!e.alive.riding), `Bram is in a car (${car})`)
  await bram.page.keyboard.down('KeyW')
  await until(bram, (e) => (e.alive.telemetry?.kmh ?? 0) > 45, null, 9000)
  const kmh = await bram.eval((e) => e.alive.telemetry?.kmh ?? 0)
  await bram.press('KeyF')
  await t.wait(300)
  await bram.page.keyboard.up('KeyW')
  t.check(await until(bram, (e) => !e.alive.riding && !!e.me.feet), `and gets out at ${kmh.toFixed(0)} km/h`)
  await t.wait(5000)
  await doubted('driving, and getting out at speed')

  // By the map, to a place some 900 m off, and to a friend.
  const from = (await ada.feet()).at
  await ada.eval((e, x, z) => { e.map.toggle(true); e.map.setDestination(x, z, 'a place on the map') }, from[0] / 10 - 500, from[2] / 10 + 700)
  await ada.page.locator('#world-map .wm-visit').click()
  t.check(await until(ada, (e, from) => Math.hypot(e.pose.x * 10 - from[0], e.pose.z * 10 - from[2]) > 3000, from, 60_000), 'Ada has gone by the map')
  // (Someone who came by a friend's link is left over the place, flying: B sets them on their feet.)
  await t.wait(3000)
  if (!await ada.feet()) await ada.eval((e) => e.me.walk(true))
  await until(ada, (e) => !!e.me.feet)
  await t.wait(5000)
  t.check(flat((await ada.feet()).at, from) > 3000, `${(flat((await ada.feet()).at, from) / 10).toFixed(0)} m from where she was`)
  await doubted('travelling by the map')
  await agree(ada, bram)
  await t.shots('honest')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)) }
console.log(`  ${total} tellings refused in all`)
await t.done()

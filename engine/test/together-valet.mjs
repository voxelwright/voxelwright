// Cars by valet in a shared city (#2447), as people have them: Ada presses the key and her car comes, in its paint, on
// both pages; she drives it down the street and Bram sees it where she is; he has one brought at the same time; her
// next takes the place of the first; asked for too often the valet says so on her screen; and when she goes, so does it.
//
//   node test/together-valet.mjs [--out <dir>] [--spot x,z] [--built]
import { together } from './lib/together.mjs'

const t = await together(['Ada', 'Bram'], { server: ['--valet-left', '4', '--valet-minute', '4'] })
/** What a page has of the valet's cars: whose, which, its paint, where it is, whether it is drawn by its mesh, and whether its person sits in it. */
const cars = (p) => p.eval((e) => e.alive.things.filter((c) => c.ref?.startsWith('valet-')).map((c) => ({ id: c.ref, by: e.made?.().all.get(c.ref)?.by ?? null, model: c.husk?.id, paint: c.husk?.paint?.color ?? null, rims: c.motor.wheels?.spokes ?? 0, wheels: !!c.wheelProfile, at: [...(e.alive.where(c)?.at ?? [])], up: e.alive.where(c)?.rot ?? null, riding: e.alive.riding === c, speed: c.state?.speed ?? 0 })))
const until = async (ask, ms = 20_000) => { for (const from = Date.now(); Date.now() - from < ms; await t.wait(150)) { const v = await ask(); if (v) return v } return null }
const off = (a, b) => (a?.length && b?.length ? Math.hypot(a[0] - b[0], a[2] - b[2]) : Infinity)
const notice = (p) => p.page.evaluate(() => document.body.innerText)
const mine = (p) => p.eval((e) => e.myCar())
/** Walks up to one's car, looks at it and gets in by the key, as a player does. */
const getsIn = async (p) => {
  const car = await mine(p)
  await p.eval((e, at) => { const f = e.me.feet.at, d = Math.hypot(f[0] - at[0], f[2] - at[2]); Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], -(at[2] - f[2])), pitch: -0.2 }); return d }, car.at)
  for (let i = 0; i < 40; i++) {
    const far = await p.eval((e, at) => { const f = e.me.feet?.at; if (!f) return 0; Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], -(at[2] - f[2])) }); return Math.hypot(f[0] - at[0], f[2] - at[2]) }, car.at)
    if (far < 24) break
    await p.hold('KeyW', Math.min(900, far * 14))
  }
  await p.press('KeyF')
  return until(() => p.eval((e) => !!e.alive.riding), 12_000)
}
try {
  const paint = { colour: '#1f9e6a', finish: 1 }
  await t.ada.eval((e, respray) => Object.assign(e.garageChoice ?? {}, { model: 'toro_furia_60', color: 'Blue', rims: 'bronze', respray }), paint)
  await t.bram.eval((e) => Object.assign(e.garageChoice ?? {}, { model: 'suv', color: 'White' }))
  t.check(await mine(t.ada) === null, 'Ada has no car yet')
  // Both press the key at once.
  await Promise.all([t.ada.press('KeyG'), t.bram.press('KeyG')])
  const both = await until(async () => { const [a, b] = await Promise.all([cars(t.ada), cars(t.bram)]); return a.length === 2 && b.length === 2 && [...a, ...b].every((c) => c.wheels) ? [a, b] : null }, 30_000)
  const [onAda, onBram] = both ?? [await cars(t.ada), await cars(t.bram)]
  t.check(!!both, `both press the key at once and both get a car, on both pages (${onAda.length}, ${onBram.length})`)
  const ada = await mine(t.ada), bram = await mine(t.bram), hers = onBram.find((c) => c.id === ada?.id), here = onAda.find((c) => c.id === ada?.id)
  t.check(!!ada && !!bram && ada.id !== bram.id, `each is told which is theirs (${ada?.id}, ${bram?.id})`)
  t.check(hers?.model === 'toro_furia_60' && JSON.stringify(hers.paint) === JSON.stringify(here?.paint) && !!hers.paint && hers.paint[1] > hers.paint[0], `Bram sees her model in her paint (${hers?.model}, ${hers?.paint?.map((v) => v.toFixed(2))})`)
  t.check(hers?.rims === 6 && here?.rims === 6, 'and on the bronze wheels she won')
  t.check(off(ada?.at, bram?.at) > 40, `the two stand apart (${(off(ada?.at, bram?.at) / 10).toFixed(1)} m)`)
  for (const p of [t.ada, t.bram]) await p.eval((e, at) => { const f = e.me.feet.at; Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], -(at[2] - f[2])), pitch: -0.15 }) }, ada.at)
  await t.wait(2500)
  await t.shots('brought')

  t.check(await getsIn(t.ada), 'Ada walks up to hers and gets in')
  await t.wait(1500)
  const from = (await mine(t.ada)).at
  await t.ada.page.keyboard.down('KeyW')
  const gaps = []
  for (let i = 0; i < 12; i++) {
    await t.wait(350)
    if (i === 1 || i === 4) await t.bram.eval((e, id) => { const c = e.alive.things.find((c) => c.ref === id), at = c && e.alive.where(c)?.at, f = e.me.feet?.at; if (at && f) Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], -(at[2] - f[2])), pitch: -0.05 }) }, ada.id)
    if (i === 2) await t.shots('driving')
    const [a, b] = await Promise.all([cars(t.ada), cars(t.bram)]), x = a.find((c) => c.id === ada.id), y = b.find((c) => c.id === ada.id)
    if (x && y) gaps.push({ gap: off(x.at, y.at) / 10, speed: Math.abs(x.speed) / 10 })
  }
  await t.ada.page.keyboard.up('KeyW')
  const went = off(from, (await mine(t.ada)).at) / 10, late = gaps.map((g) => (g.speed > 3 ? g.gap / g.speed : 0)).sort((a, b) => a - b)
  t.check(went > 15, `she drives down the street (${went.toFixed(0)} m, up to ${Math.max(...gaps.map((g) => g.speed)).toFixed(0)} m/s)`)
  t.check(gaps.length > 8 && late[Math.floor(late.length / 2)] < 0.5, `Bram sees it where she is, ${(late[Math.floor(late.length / 2)] * 1000).toFixed(0)} ms behind (worst ${(late.at(-1) * 1000).toFixed(0)} ms)`)
  await t.ada.hold('KeyS', 1200)
  await t.wait(1500)
  await t.ada.press('KeyF')
  t.check(await until(() => t.ada.eval((e) => !e.alive.riding), 12_000), 'she stops and gets out')
  await t.wait(2500)

  // Another, in the place of the first.
  await t.ada.eval((e) => { Object.assign(e.garageChoice ?? {}, { model: 'polygon', color: 'Red', rims: undefined, respray: undefined }) })
  await t.ada.press('KeyG')
  const next = await until(async () => { const [a, b] = await Promise.all([cars(t.ada), cars(t.bram)]); return [a, b].every((l) => l.length === 2 && l.some((c) => c.model === 'polygon') && !l.some((c) => c.id === ada.id)) ? a : null })
  t.check(!!next, 'her next comes, and the first is gone on both pages')
  await t.ada.eval((e, at) => { const f = e.me.feet.at; Object.assign(e.pose, { yaw: Math.atan2(at[0] - f[0], -(at[2] - f[2])), pitch: -0.15 }) }, (await mine(t.ada)).at)
  await t.wait(2000)
  await t.shots('second')
  // And again, until the valet has had enough of it.
  let said = false
  for (let i = 0; i < 5 && !said; i++) { await t.ada.press('KeyG'); said = !!await until(async () => /valet needs a break/i.test(await notice(t.ada)), 2500) }
  await t.shots('refused')
  t.check(said && (await cars(t.ada)).length === 2, 'asked for too often the valet says so on her screen, and she keeps the one she has')

  const hersNow = (await mine(t.ada)).id
  t.check((await cars(t.bram)).some((c) => c.id === hersNow), 'Bram has it in his world')
  await t.ada.page.close()
  t.check(await until(async () => !(await cars(t.bram)).some((c) => c.id === hersNow), 40_000), 'when Ada has gone her car is cleared')
  t.check((await cars(t.bram)).length === 1, 'and Bram\'s stays')
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 600)); await t.shots('failed').catch(() => {}) }
await t.done()

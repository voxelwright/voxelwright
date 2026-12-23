// Everyone in a shared city stands under one sky (#2447): two players side by side, and one who comes later, have the
// same hour and the same weather, moving; whoever has the admin's password changes it for all of them; what a visitor sets
// for themselves does not. The pictures (noon, dusk, night, rain, the fog coming in) are for looking at: the same light,
// clouds and wet ground on both sides.
//
//   node test/together-sky.mjs [--out <dir>] [--built] [--spot x,z] [--quality high] [--cost]
//
// `--cost` measures instead what the sun going by itself costs one player's frames, against an hour that stands still.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { arg, has } from './kit.mjs'
import { together } from './lib/together.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'together-sky-')), secret = join(scratch, 'admin'), PASSWORD = 'amber-lantern-42'
writeFileSync(secret, PASSWORD)
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))
// (One picture quality for all: a page that has to share the graphics card would turn its own down. `--quality ultra` has the
// clouds with depth.)
const t = await together(['Ada', 'Bram'], { query: `&quality=${arg('quality', 'high')}`, server: ['--hour', '11.5', '--day-minutes', '48', '--weather', 'clear', '--admin-password-file', secret] })
const around = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d) }

/** What each page's sky is at one moment, by its own lights and by its controls. */
const skies = () => Promise.all(t.players.map((p) => p.eval((e) => ({ hour: e.hour, rain: e.rain, cloud: e.march?.cloud, fog: e.march?.fog, says: e.realmControls?.sky.weather, shared: e.realmControls?.sky.shared, clock: e.realmControls?.sky.hour }))))
const same = async (what, want = {}) => {
  const all = await skies(), [a] = all, off = Math.max(...all.map((s) => around(s.hour, a.hour))), wet = Math.max(...all.map((s) => Math.abs(s.rain - a.rain)))
  t.check(all.every((s) => Number.isFinite(s.hour)) && off < 0.01 && wet < 0.02 && all.every((s) => s.says === a.says), `${what}: ${all.length} players are at ${a.hour.toFixed(3)} h (${(off * 3600).toFixed(0)} s of the day apart), rain ${a.rain.toFixed(2)} (${wet.toFixed(3)} apart), ${a.says}`)
  if (want.hour !== undefined) t.check(all.every((s) => around(s.hour, want.hour) < 0.35), `${what}: it is about ${want.hour} for all of them`)
  if (want.weather) t.check(all.every((s) => s.says === want.weather), `${what}: the weather is ${want.weather} for all of them`)
}
/** Whoever is there beside Ada. */
const other = () => t.players[1]
/** An admin's ask, done as the console does it, and how long until everyone else's page is on its way. */
const asks = async (ask) => {
  const [a, b] = await other().eval(async (e) => [e.hour, e.rain])
  const said = await t.ada.eval((e, ask) => e.lobby.sky(ask), ask), from = Date.now()
  t.check(said.ok === true, `the server does ${JSON.stringify(ask)}${said.ok ? '' : `: ${said.why}`}`)
  const heard = await other().page.waitForFunction(([h, r]) => { const e = globalThis.engine; return Math.abs(e.hour - h) > 0.05 || Math.abs(e.rain - r) > 0.02 || e.realmControls.sky.weather === 'fog' }, [a, b], { timeout: 8000, polling: 50 }).then(() => true, () => false)
  t.check(heard, `${other().name}'s sky is on its way ${Date.now() - from} ms after Ada asked`)
  return from
}
/** A picture of what all of them see, looking one way. */
const picture = async (what, yaw, pitch) => {
  for (let i = 0; i < 4; i++) { await Promise.all(t.players.map((p) => p.look(yaw, pitch))); await t.wait(500) }
  // (Off the graphics card: a browser's own screenshot of two busy pages is now and then seconds old.)
  await t.shots(what, t.players, 'picture')
}
/** While the sky comes round to a change the page goes on drawing: the longest it stood still, and how many frames it drew. */
const drawn = (p, ms) => p.page.evaluate((ms) => new Promise((ok) => {
  const e = globalThis.engine, from = performance.now(), first = e.frames
  let at = from, seen = first, longest = 0
  const step = () => {
    const now = performance.now()
    if (e.frames !== seen) { longest = Math.max(longest, now - at); seen = e.frames; at = now }
    if (now - from < ms) return void requestAnimationFrame(step)
    ok({ frames: e.frames - first, longest: Math.round(Math.max(longest, now - at)), hour: e.hour, yaw: e.pose.yaw })
  }
  requestAnimationFrame(step)
}), ms)

try {
  await t.ada.eval(async (e) => { if (!e.realmControls) await new Promise((r) => setTimeout(r, 3000)) })
  if (has('cost')) {
    t.check((await t.ada.eval((e, p) => e.lobby.admin(p), PASSWORD)).ok === true, 'Ada has the admin\'s password')
    await t.bram.eval((e) => { e.resting = true })
    const over = (ms) => t.ada.page.evaluate((ms) => new Promise((ok) => {
      const gaps = [], gpu = []
      let was = performance.now()
      const from = was, step = (now) => {
        gaps.push(now - was); was = now
        const g = globalThis.engine.totalGpuMs ?? globalThis.engine.gpuMs
        if (g > 0) gpu.push(g)
        if (now - from < ms) return void requestAnimationFrame(step)
        const at = (list, q) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * q)]
        ok({ frames: gaps.length, p50: at(gaps, 0.5), p95: at(gaps, 0.95), p99: at(gaps, 0.99), gpu: at(gpu, 0.5), gpu95: at(gpu, 0.95) })
      }
      requestAnimationFrame(step)
    }), ms)
    for (const day of [0, 48, 0, 48]) {
      await t.ada.eval((e, day) => e.lobby.sky({ hour: 10, day }), day)
      await t.wait(25_000)
      const m = await over(25_000)
      console.log(`  ${day ? 'the sun goes  ' : 'it stands still'}: ${m.frames} frames in 25 s, frame p50 ${m.p50.toFixed(1)} p95 ${m.p95.toFixed(1)} p99 ${m.p99.toFixed(1)} ms, GPU p50 ${m.gpu?.toFixed(2)} p95 ${m.gpu95?.toFixed(2)} ms`)
    }
  } else {
    await same('as they come', { weather: 'clear' })
    const [first] = await skies()
    await t.wait(6000)
    const [later] = await skies()
    t.check(later.hour > first.hour && around(later.hour, first.hour) < 0.2, `the day goes by itself (${first.hour.toFixed(3)} to ${later.hour.toFixed(3)} h in 6 s)`)

    await t.bram.eval((e) => { e.realmControls.sky.set('rain'); e.realmControls.sky.glide(3); e.hour = 3; e.rain = 1 })
    await t.wait(1500)
    await same('after Bram sets their own', { weather: 'clear' })
    const refused = await t.bram.eval((e) => e.lobby.sky({ hour: 3 }))
    t.check(refused.ok !== true, `the server changes nothing for Bram, who is no admin (${refused.why})`)
    await picture('noon', 0.9, 0.12)

    t.check((await t.ada.eval((e, p) => e.lobby.admin(p), PASSWORD)).ok === true, 'Ada has the admin\'s password')
    await asks({ hour: 17.6 })
    await t.wait(11_000)
    await same('dusk', { hour: 17.7 })
    await picture('dusk', -1.2, 0.1)
    // Someone who comes in now has the same evening as one who saw it fall, all of it. (Bram goes first: a third page of the
    // city is more than one browser has room for.)
    await t.bram.page.context().close()
    t.players.splice(t.players.indexOf(t.bram), 1)
    const cleo = await t.comes('Cleo')
    await cleo.eval(async (e) => { for (let i = 0; i < 40 && !e.realmControls; i++) await new Promise((r) => setTimeout(r, 250)) })
    await same('a third, who came later', { weather: 'clear' })
    await picture('late', -1.2, 0.1)
    await asks({ hour: 22 })
    const went = await drawn(t.ada, 11_000)
    t.check(went.frames > 100 && went.longest < 500, `Ada's city goes on being drawn as night falls (${went.frames} frames in 11 s, the longest ${went.longest} ms)`)
    await t.wait(2000)
    await same('night', { hour: 22.2 })
    await picture('night', 0.9, 0.02)
    await asks({ hour: 15, weather: 'fog' })
    await t.wait(4000)
    await picture('fog-coming', -1.2, 0.05)
    await t.wait(6000)
    await same('fog', { hour: 15.1, weather: 'fog' })
    await asks({ weather: 'rain' })
    await t.wait(16_000)
    await same('rain', { weather: 'rain' })
    await picture('rain', 0.9, -0.2)

    await asks({ weather: 'auto' })
    await other().press('Escape')
    await t.wait(1500)
    const pane = await other().page.evaluate(() => ({ note: document.querySelector('.sky-shared')?.checkVisibility() ? document.querySelector('.sky-shared').textContent : '', free: [...document.querySelectorAll('#esc-pane-world input[type=range], input[name=realm-weather], input[name=realm-mode]')].filter((i) => !i.disabled).length }))
    t.check(/server/.test(pane.note) && pane.free === 0, `Settings says "${pane.note}", and nothing there sets the sky (${pane.free} do)`)
    await t.shots('settings', [other()])
  }
} catch (e) { t.check(false, String(e?.stack ?? e).slice(0, 800)) }
await t.done()

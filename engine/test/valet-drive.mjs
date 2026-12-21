// Every vehicle the Valet lists, called, sat in and driven in San Francisco (#1861): it is delivered on the street, its
// full mesh draws it, it stands on its wheels, and it moves off and stays upright while the throttle is held. Frames
// are saved to look at: the vehicle from outside, and the view from its seat.
//
//   node test/valet-drive.mjs --dist <an SF build> [--only saloon,hoshi_wrt] [--phone] [--shots <dir>]
import { mirrorPage } from './lib/mirror.mjs'
import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { arg, has, here, launchChrome, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { streetSculptIds } from '../page/sculpted-car-release.ts'
import { meshFleet } from '../page/valet-models.ts'

const dist = arg('dist', join(here, 'dist-sf')), phone = has('phone')
const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'valet-drive'))
// Use the middle of a straight block on Valencia for the phone regression (#2267).
function valencia() {
  const json = path => JSON.parse(readFileSync(path, 'utf8'))
  const manifest = join(dist, 'sf', json(join(dist, 'sf/current.json')).manifest)
  let longest = 0, at
  for (const entry of Object.values(json(manifest).names)) {
    const { names, ways } = json(join(dirname(manifest), entry.path))
    for (const { name, line } of ways) {
      if (names[name] !== 'Valencia St') continue
      for (let i = 1; i < line.length; i++) {
        const [x, z] = line[i - 1], [u, v] = line[i], length = Math.hypot(u - x, v - z)
        if (length <= longest) continue
        longest = length
        at = [(x + u) / 20, (z + v) / 20, Math.atan2(u - x, z - v)]
      }
    }
  }
  if (!at) throw new Error('Valencia St missing from the release')
  return at
}
let ids = arg('only', null)?.split(',')
// Geary Boulevard, wide, straight and near level, and the way the player faces on it (metres, radians).
const AT = arg('at', null)?.split(',').map(Number) ?? (phone ? valencia() : [50050, 67860, 1.73])
mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await launchChrome()
const failed = []
try {
  const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 720 } })
  await mirrorPage(context)
  const page = await context.newPage()
  page.setDefaultTimeout(180_000)
  page.on('pageerror', (e) => { console.error(e.message); failed.push(`page error: ${e.message}`) })
  await page.goto(`${site.url}/sf/index.html?hour=13&intro=0&sound=0&seat=1${phone ? '&tier=phone&huskVariant=phone' : ''}`)
  await page.waitForFunction(() => globalThis.engine?.huskResidency && globalThis.engine?.carSummon && globalThis.engine?.recorder && globalThis.engine?.explore?.state === 'in')
  const shipped = await page.evaluate(() => JSON.parse(document.getElementById('realm').textContent).sculpted)
  const active = streetSculptIds(null, phone ? 'phone' : 'desktop', meshFleet, shipped)
  const offered = await page.evaluate(async () => {
    const e = globalThis.engine
    await e.ensurePlayFeatures()
    e.phone.openPhone('garage')
    const models = [...document.querySelectorAll('.garage-model option')].map(o => o.value)
    e.phone.closePhone()
    return models
  })
  if (offered.slice().sort().join() !== active.sort().join()) throw new Error(`Valet offers [${offered}], expected [${active}]`)
  ids ??= offered
  if (!ids.length) throw new Error('Valet has no drawable cars')
  console.log('valet-drive: entered San Francisco')
  await page.evaluate(([x, z, yaw]) => { const e = globalThis.engine; if (e.me.on) e.me.walk(false); Object.assign(e.pose, { x, z, y: e.ground(x, z) + 3, yaw, pitch: -0.1 }) }, AT)
  await page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 && s.ready > 0 })
  for (const id of ids) {
    const got = await page.evaluate(async ({ id, at, phone }) => {
      const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      if (e.alive.riding) e.alive.mount(null)
      await sleep(600)
      if (e.me.on) e.me.walk(false)
      Object.assign(e.pose, { x: at[0], z: at[1], y: e.ground(at[0], at[1]) + 3, yaw: at[2] })
      e.me.walk(true)
      e.phone.openPhone('garage')
      const menu = document.querySelector('.garage-model select')
      menu.value = id
      if (!menu.value) throw new Error(`${id} missing from Valet`)
      menu.dispatchEvent(new Event('change'))
      e.phone.closePhone()
      for (let i = 0; !e.me.feet && i < 100; i++) await sleep(50)
      const repeat = async () => {
        let thing
        for (let i = 0; i < 4; i++) {
          await sleep(550)
          if (!e.me.feet || e.alive.riding) throw new Error('expected player on foot')
          const last = e.recorder.events.findLast(event => event.kind === 'summon_result')
          const start = performance.now()
          thing = await e.summonCar()
          const ms = performance.now() - start
          const result = e.recorder.events.findLast(event => event.kind === 'summon_result')
          if (result === last || !result?.data?.reason) throw new Error(`${id} #${i + 1}: missing summon_result.reason`)
          const data = result.data
          if (!thing?.alive || thing !== e.carSummon.car || thing.husk?.id !== id || !data.ok || data.reason !== 'delivered'
            || !Number.isFinite(data.ms) || data.ms > 10_000 || ms > 10_000) {
            throw new Error(`${id} #${i + 1}: ${data.reason} after ${Math.round(ms)} ms`)
          }
        }
        return thing
      }
      let thing = await repeat()
      if (phone) {
        e.alive.mount(thing)
        e.input.hold('KeyW', true)
        try {
          for (let i = 0; i < 100 && Math.abs(thing.state?.speed ?? 0) < 60; i++) await sleep(100)
        } finally { e.input.hold('KeyW', false) }
        if (Math.abs(thing.state?.speed ?? 0) < 60) throw new Error(`${id}: did not get moving before dismount`)
        e.alive.mount(null)
        for (let i = 0; !e.me.feet && i < 100; i++) await sleep(50)
        thing = await repeat()
      }
      const t0 = performance.now()
      while (performance.now() - t0 < 45_000 && !e.huskLoad.models[id]?.readyAt) await sleep(200)
      const ready = e.huskLoad.models[id]?.readyAt ? Math.round(performance.now() - t0) : null
      e.alive.mount(thing)
      await sleep(1500)
      globalThis.__thing = thing
      const w = e.alive.where(thing)
      const drawn = (e.huskStreet().models[id]?.visible ?? 0) > 0
      const load = e.huskStreet().loads?.[id]
      const shipped = JSON.parse(document.getElementById('realm')?.textContent || '{}').sculpted?.find(s => s.id === id)
      const expected = shipped?.lods?.length === 4 ? new URL(shipped.hi.url, location.href).href : null
      return { expected, url: load?.url, tiers: load?.levelTriangles, drawn, wheels: e.wheels.state.get(thing.id)?.wheels.length ?? 0, name: thing.name, ready, y: w.at[1] - e.ground(w.at[0] / 10, w.at[2] / 10) * 10, tall: thing.size?.[1], error: e.huskLoad.error }
    }, { id, at: AT, phone }).catch(error => ({ why: error.message }))
    if (got.why) { failed.push(`${id}: ${got.why}`); console.log(`FAIL ${id}: ${got.why}`); continue }
    await page.evaluate(() => globalThis.__vwMirrorFlush())
    await page.screenshot({ path: join(shots, `${id}${phone ? '-phone' : ''}-out.png`) })
    const run = await page.evaluate(async () => {
      const e = globalThis.engine, t = globalThis.__thing, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const up = () => { const [x, , z] = e.alive.where(t).rot ?? t.rot ?? [0, 0, 0, 1]; return 1 - 2 * (x * x + z * z) }
      const a = [...e.alive.where(t).at]
      let least = up(), top = 0
      e.input.hold('KeyW', true)
      // Until it has gone 4 m: the game runs slower than the clock where frames are slow, so a fixed time says nothing.
      const gone = () => { const b = e.alive.where(t).at; return Math.hypot(b[0] - a[0], b[2] - a[2]) / 10 }
      for (let i = 0; i < 25 || (gone() < 4 && i < 200); i++) { await sleep(100); least = Math.min(least, up()); top = Math.max(top, e.alive.telemetry?.kmh ?? 0) }
      e.input.hold('KeyW', false)
      const metres = gone()
      e.input.hold('KeyS', true); await sleep(1200); e.input.hold('KeyS', false)
      e.alive.view(true)
      await sleep(900)
      return { metres, upright: least, kmh: top }
    })
    await page.evaluate(() => globalThis.__vwMirrorFlush())
    await page.screenshot({ path: join(shots, `${id}${phone ? '-phone' : ''}-seat.png`) })
    await page.evaluate(() => globalThis.engine.alive.view(false))
    const faults = []
    if (got.ready === null) faults.push(`its mesh never loaded${got.error ? ` (${got.error})` : ''}`)
    else if (!got.drawn) faults.push('it is not drawn from its full mesh')
    if (got.expected && !phone) {
      if (got.url !== got.expected || got.tiers?.length !== 5 || !got.tiers.every(n => n > 0)) {
        faults.push(`expected all five shipped tiers from ${got.expected}, got ${got.url} (${got.tiers})`)
      } else console.log(`  ${id} release triangles: ${got.tiers.join(', ')}`)
    }
    if (got.wheels < 2) faults.push(`it has ${got.wheels} wheels`)
    if (run.metres < 4) faults.push(`moved only ${run.metres.toFixed(1)} m in 20 s`)
    if (run.upright < 0.85) faults.push(`tipped over (up ${run.upright.toFixed(2)})`)
    console.log(`${faults.length ? 'FAIL' : 'ok  '} ${id} (${got.name}): mesh in ${got.ready} ms, ${run.metres.toFixed(1)} m, ${Math.round(run.kmh)} km/h, up ${run.upright.toFixed(2)}${faults.length ? `: ${faults.join('; ')}` : ''}`)
    for (const f of faults) failed.push(`${id}: ${f}`)
  }
} finally { await browser.close(); back(); site.stop() }
if (failed.length) { console.error(`valet-drive: ${failed.length} faults\n${failed.join('\n')}`); process.exit(1) }
console.log(`valet-drive: ${ids.length} vehicles delivered, drawn and driven`)
process.exit(0)

// The driven car's lamp lights start at its lamps (#1984): in a built San Francisco, at night, a mesh car is taken
// both ways a player gets one (summoned, and a parked street car woken on foot and entered), left standing, and every
// light its lamps emit is read from the lights module's own record (`march.localLights.vehicleEmitters()`, not from
// pixels). The expected places come from the pack's raw left and right centres through the matrix that draws the mesh
// (`huskModelMatrix`), not from the arithmetic lights.ts places beams by.
//   Medium and High: every pack lamp has its own head, tail or brake light, the left lamp's on the car's left, starting
//   within 50 mm of it, and there are no others.
//   Low: one head and one tail light, within 50 mm of the midpoint of the two lamps in height and fore-aft, and on the
//   car's centreline.
// Each model gets a frame from behind, braking, and one from the front.
//
//   node test/sf-car-lamp-lights.mjs --dist <an sf/build.mjs folder> [--shots DIR] [--models toro_furia_60,hoshi_wrt]
//                                    [--presets high,med,min] [--ways summoned,street]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, here, launchChrome, turn } from './kit.mjs'
import { huskModelMatrix, transformPoint } from '../page/husk-car.ts'
import { decodeHuskPack } from '../sf/husk-pack.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), shots = resolve(arg('shots', join(here, '..', '.check', 'car-lamp-lights')))
const models = arg('models', 'toro_furia_60,hoshi_wrt').split(',')
const presets = arg('presets', 'high,med,min').split(',')
/** World cells (10 cm): 50 mm. */
const TOLERANCE = 0.5
/** Where the car stands: the spot the #1970 play frames were taken at (metres, yaw). */
const AT = [50050, 67860, 1.73]
/** Where a parked street car is looked for (metres): Columbus and Broadway, as sf-mesh-cars.mjs does. */
const PARKED_NEAR = [52262.8, 66424.3]
const ways = arg('ways', 'summoned,street').split(',')
mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await launchChrome({ ...CHROME })
const errors = [], report = {}
try {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.setDefaultTimeout(180_000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) errors.push(m.text()) })
  await page.goto(`${site.url}/sf/index.html?hour=21.5&intro=0&sound=0&seat=1&weather=clear`)
  await page.waitForFunction(() => globalThis.engine?.huskResidency && globalThis.engine?.carSummon && globalThis.engine?.explore?.state === 'in')
  await page.evaluate(() => { const e = globalThis.engine; e.rests = false; e.scale = 0.85 })

  const hold = (key, on) => page.evaluate(([key, on]) => globalThis.engine.input.hold(key, on), [key, on])
  const settle = () => page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 }, null, { timeout: 30_000 }).catch(() => console.log('  (world not settled)'))
  /** The page's own canvas in the frame it was drawn in: a browser screenshot leaves the WebGPU picture blank. */
  const capture = async (file) => {
    const png = await page.evaluate(() => new Promise((done) => {
      const stop = globalThis.engine.watch(() => {
        stop()
        requestAnimationFrame(() => document.querySelector('canvas').toBlob((blob) => {
          const reader = new FileReader()
          reader.onload = () => done(reader.result.split(',')[1])
          reader.readAsDataURL(blob)
        }, 'image/png'))
      })
    }))
    writeFileSync(file, Buffer.from(png, 'base64'))
  }

  /** Summons `model` onto the spot, waits for its full pack and sits in it. */
  const seat = (model) => page.evaluate(async ({ model, at }) => {
    const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    if (e.alive.riding) { e.alive.mount(null); await sleep(600) }
    if (e.me.on) e.me.walk(false)
    Object.assign(e.pose, { x: at[0], z: at[1], y: e.ground(at[0], at[1]) + 3, yaw: at[2], pitch: -0.1 })
    await sleep(800)
    let thing = null
    for (let i = 0; i < 5 && !thing; i++) { thing = await e.carSummon.summon({ model, color: 'Red' }); if (!thing) await sleep(700) }
    if (!thing) return null
    const t = performance.now()
    while (performance.now() - t < 60_000 && !(e.huskLoad.models[model]?.readyAt && e.huskStreet()?.models[thing.husk?.id]?.url?.endsWith('.bin'))) await sleep(150)
    e.alive.mount(thing)
    await sleep(2500)
    return { husk: thing.husk?.id ?? null, url: e.huskStreet()?.models[thing.husk?.id]?.url ?? null }
  }, { model, at: AT })

  /** The emitters of one frame, with the driven car's pose as the mesh pass takes it, read in the same task. */
  const read = () => page.evaluate(async () => {
    const e = globalThis.engine, lights = e.march.localLights
    lights.recordVehicleEmitters = true
    await new Promise((done) => { let n = 3; const step = () => (n-- > 0 ? requestAnimationFrame(step) : done()); step() })
    // A summoned car is drawn from the living things, a woken street car from the street's list.
    const car = e.alive.riding
    // The game can put the player out of a street car when the preset changes: say so, do not crash.
    if (!car) return { lost: true, quality: lights.quality }
    const id = car.husk?.id ?? car.modelId
    const pose = [...e.alive.huskCars(id, []), ...e.street.huskCars(id, [])].find((c) => c.key === car.id)
    const eye = e.view().eye
    const out = {
      quality: lights.quality, eye: [...eye], emitters: lights.vehicleEmitters(),
      pose: pose && { pos: [...pose.pos], rot: [...pose.rot], off: [...pose.off], size: [...pose.size] },
      kmh: e.alive.telemetry?.kmh ?? 0,
    }
    lights.recordVehicleEmitters = false
    return out
  })

  /**
   * The player's other way to a car: a parked street car, a mesh model the release draws, is woken by walking up to it
   * and entered with the vehicle key. The living thing it becomes carries `modelId` and no `husk`.
   */
  const takeStreet = async () => {
    const car = await page.evaluate(async ({ at, models }) => {
      const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      if (e.alive.riding) { e.alive.mount(null); await sleep(600) }
      if (e.me.on) e.me.walk(false)
      Object.assign(e.pose, { x: at[0], z: at[1], y: e.ground(at[0], at[1]) + 30 })
      const t = performance.now()
      while (performance.now() - t < 120_000 && !e.street?.ready) await sleep(250)
      for (let i = 0; i < 60; i++) {
        const x = at[0] * 10, z = at[1] * 10
        const near = e.street.snapshot(x, z, 3000).filter((c) => c.kind === 'parked' && !c.living)
          .sort((a, b) => Number(models.includes(b.modelId)) - Number(models.includes(a.modelId)) || Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z))
        if (near.length) return { id: near[0].id, modelId: near[0].modelId, x: near[0].x, z: near[0].z, heading: near[0].heading }
        await sleep(1000)
      }
      const x = at[0] * 10, z = at[1] * 10
      return { none: e.street.snapshot(x, z, 3000).length }
    }, { at: PARKED_NEAR, models })
    if (!car || car.none) { console.log('  no parked car:', JSON.stringify(car)); return null }
    for (const side of [1, -1]) {
      await page.evaluate(async ({ car, side }) => {
        const e = globalThis.engine, a = car.heading + side * Math.PI / 2
        const x = (car.x + Math.cos(a) * 24) / 10, z = (car.z + Math.sin(a) * 24) / 10
        if (e.me.on) e.me.walk(false)
        Object.assign(e.pose, { x, z, y: e.ground(x, z) + 1.6, yaw: Math.atan2(-Math.cos(a), Math.sin(a)), pitch: -0.23 })
        e.me.walk(true)
        await new Promise((r) => setTimeout(r, 2500))
      }, { car, side })
      await settle()
      await page.keyboard.press('KeyF')
      const took = await page.waitForFunction((id) => globalThis.engine.alive.riding?.modelId === id, car.modelId, { timeout: 20_000 }).then(() => true, () => false)
      if (took) break
    }
    return page.evaluate(async (id) => {
      const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), thing = e.alive.riding
      if (!thing || thing.modelId !== id) return { model: id, husk: null, url: null }
      const t = performance.now()
      while (performance.now() - t < 60_000 && !(e.huskLoad.models[id]?.readyAt && e.huskStreet().models[id]?.url?.endsWith('.bin'))) await sleep(150)
      await sleep(2500)
      return { model: id, husk: thing.husk?.id ?? null, url: e.huskStreet().models[id]?.url ?? null }
    }, car.modelId)
  }

  const takes = [...(ways.includes('summoned') ? models.map((model) => ({ way: 'summoned', model })) : []), ...(ways.includes('street') ? [{ way: 'street', model: null }] : [])]
  for (const { way, model: asked } of takes) {
    console.log(`\n${way}${asked ? ` ${asked}` : ''}`)
    const car = way === 'summoned' ? await seat(asked) : await takeStreet()
    const model = `${way}-${asked ?? car?.model ?? 'none'}`
    if (way === 'summoned') {
      check(car?.husk && car.url, `summoned as a mesh car with its full pack (${car?.husk ?? 'none'})`)
      if (!car?.husk || !car.url) continue
    } else {
      // Without this the street case could pass on a car that was summoned after all.
      check(car?.url && car.husk === null, `a parked ${car?.model ?? 'mesh car'} woken and entered, carrying no husk of its own, with its full pack`)
      if (!car?.url) continue
    }
    await settle()
    const header = decodeHuskPack(new Uint8Array(readFileSync(join(dist, decodeURIComponent(new URL(car.url, site.url).pathname))))).header
    report[model] = { pack: car.url, lamps: header.lamps, readings: {} }

    // The frames, at the chase camera of the High preset: from behind with the brake held, then looking back from the front.
    await page.evaluate(() => { globalThis.engine.graphics.preset = 'high' })
    await sleep(4000)
    await settle()
    await hold('Space', true)
    await sleep(1500)
    await capture(join(shots, `${model}-rear-brake.png`))
    await hold('Space', false)
    await hold('KeyX', true)
    await sleep(1500)
    await capture(join(shots, `${model}-front.png`))
    await hold('KeyX', false)
    await sleep(800)

    for (const preset of presets) {
      await page.evaluate((preset) => { globalThis.engine.graphics.preset = preset }, preset)
      await sleep(3000)
      await settle()
      for (const braking of [false, true]) {
        await hold('Space', braking)
        await sleep(900)
        const got = await read()
        await hold('Space', false)
        const what = `${preset} (${got.quality}) ${braking ? 'braking' : 'tail'}`
        check(!got.lost, `${what}: the player is still in the car`)
        if (got.lost) continue
        check(Math.abs(got.kmh) < 2, `${what}: the car stands (${got.kmh.toFixed(1)} km/h)`)
        check(!!got.pose, `${what}: the mesh pass draws the driven car`)
        if (!got.pose) continue
        const matrix = huskModelMatrix(new Float64Array(16), got.pose)
        const lamps = []
        for (const role of ['head', 'tail']) {
          (header.lamps[role] ?? []).forEach((p, i) => { if (p) lamps.push({ role, side: i === 0 ? 'left' : 'right', at: transformPoint(matrix, p) }) })
        }
        // The pack's origin is the bottom middle of the car's box, which the lights module knows the car by.
        const floor = transformPoint(matrix, [0, 0, 0])
        const ofCar = (e) => Math.hypot(e.base[0] - floor[0], e.base[1] - floor[1], e.base[2] - floor[2]) < 1
        const mine = got.emitters.filter((e) => (e.role === 'head' || e.role === 'tail') && ofCar(e))
        const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
        const mm = (cells) => `${Math.round(cells * 100)} mm`
        check(mine.some((e) => e.role === 'head') && mine.some((e) => e.role === 'tail'), `${what}: head and tail lights emitted (${mine.length})`)
        // The car's own axes, in world cells from the bottom middle of its box: forward, up, right.
        const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((v) => {
          const d = transformPoint(matrix, v).map((c, i) => c - floor[i]), n = Math.hypot(...d)
          return d.map((c) => c / n)
        })
        const local = (p) => axes.map((a) => a.reduce((sum, c, i) => sum + c * (p[i] - floor[i]), 0))
        for (const role of ['head', 'tail']) {
          const emitted = mine.filter((e) => e.role === role), same = lamps.filter((l) => l.role === role)
          if (got.quality === 'low') {
            check(emitted.length === 1, `${what}: one ${role} light (${emitted.length})`)
            const mid = [0, 1, 2].map((i) => same.reduce((sum, l) => sum + local(l.at)[i], 0) / same.length)
            for (const e of emitted) {
              const [ahead, up, right] = local(e.at)
              // One tail light for the pair stands 120 mm behind the lamps' midpoint, clear of the body between them.
              const want = mid[0] - (role === 'tail' ? 1.2 : 0)
              check(Math.abs(ahead - want) <= TOLERANCE && Math.abs(up - mid[1]) <= TOLERANCE,
                `${what}: ${role} light is ${mm(Math.abs(ahead - want))} fore-aft and ${mm(Math.abs(up - mid[1]))} in height from its place at the lamps' midpoint (limit 50 mm)`)
              check(Math.abs(right) <= TOLERANCE, `${what}: ${role} light is ${mm(Math.abs(right))} off the centreline (limit 50 mm)`)
            }
            continue
          }
          // By side, not by nearest: the lamp mask puts out the light marked left when the left lamp breaks, so that
          // light must be the one at the pack's left centre, and that centre on the car's left.
          for (const l of same) {
            const side = l.side === 'left' ? -1 : 1
            check(Math.sign(local(l.at)[2]) === side, `${what}: the pack's ${l.side} ${role} centre is on the car's ${l.side}`)
            const own = emitted.filter((e) => e.side === side)
            check(own.length === 1, `${what}: one ${l.side} ${role} light (${own.length})`)
            for (const e of own) check(gap(e.at, l.at) <= TOLERANCE, `${what}: ${l.side} ${role} light starts ${mm(gap(e.at, l.at))} from the ${l.side} lamp (limit 50 mm)`)
          }
          check(emitted.length === same.length, `${what}: no ${role} light beyond the lamps' own (${emitted.length} for ${same.length})`)
        }
        // Every car's lamp lights, by car: the driven one first, then the others at their distance from the eye.
        const cars = new Map()
        for (const e of got.emitters) {
          const key = e.base.map((v) => Math.round(v)).join()
          const c = cars.get(key) ?? { driven: ofCar(e), metres: Math.round(gap(e.base, got.eye) / 10), head: 0, tail: 0, reverse: 0, hazard: 0, boost: 0 }
          c[e.role]++
          cars.set(key, c)
        }
        report[model].readings[what] = { emitters: mine, cars: [...cars.values()].sort((a, b) => b.driven - a.driven || a.metres - b.metres) }
        const driven = report[model].readings[what].cars[0], others = report[model].readings[what].cars.filter((c) => !c.driven)
        console.log(`  lamp lights, driven car: ${driven?.head ?? 0} head + ${driven?.tail ?? 0} tail; other cars: ${others.map((c) => `${c.head}+${c.tail} at ${c.metres} m`).join(', ') || 'none near'}`)
      }
    }
  }
  check(!errors.length, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} finally {
  await browser.close().catch(() => {})
  back()
  site.close?.()
}
writeFileSync(join(shots, 'result.json'), JSON.stringify({ failures, report }, null, 1))
console.log(failures.length ? `\n${failures.length} failed (frames and result.json in ${shots})` : `\nall passed (frames and result.json in ${shots})`)
process.exit(failures.length ? 1 : 0)

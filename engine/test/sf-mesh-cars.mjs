// Mesh cars on San Francisco's streets (#584), in Chrome with WebGPU from a built page: a parked mesh car seen from
// the eye in flight (still a street piece) and once it is woken beside someone on foot (a living thing with its hero
// mesh). Each must stand on four wheels: the wheel pass's own instances for it (`engine.wheels.state`), none
// detached, and the frame at each arch not the road seen through it.
//
//   node test/sf-mesh-cars.mjs --dist <an sf/build.mjs folder> [--out DIR] [--model suv] [--phone]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, here, quiet } from './kit.mjs'
import { HERO_INSTANCE_BYTES } from '../page/hero-mesh/format.ts'
import { PHONE_CONTEXT } from './phone-memory.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf')), out = resolve(arg('out', join(here, '..', '.check', 'mesh-cars')))
const phone = process.argv.includes('--phone')
const model = arg('model', 'suv') // rename: suv -> richter-k3
mkdirSync(out, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const site = await plain(dist, '127.0.0.1', 0)
const back = await quiet()
const browser = await chromium.launch({ ...CHROME, headless: true })
const errors = []
try {
  const page = await (await browser.newContext(phone ? PHONE_CONTEXT : { viewport: { width: 1280, height: 720 } })).newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) errors.push(m.text()) })
  await page.goto(`${site.url}/sf/index.html?hour=12.5&sound=0&intro=0&first=0&arrival=0`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 &&
    typeof globalThis.engine.ground === 'function' && globalThis.engine.bootGate?.dismissed, null, { timeout: 180_000 })
  // The local realm can start paused in Settings. Resume before positioning the camera or testing wake.
  if (await page.evaluate(() => globalThis.engine.menuPaused)) await page.keyboard.press('Escape')
  await page.waitForFunction(() => !globalThis.engine.menuPaused)
  const spot = [522628, 664243]
  await page.evaluate(([x, z]) => { const e = globalThis.engine; e.first?.engage(); Object.assign(e.pose, { x: x / 10, z: z / 10, y: e.ground(x / 10, z / 10) + 30 }) }, spot)
  await page.waitForFunction(() => globalThis.engine.street?.ready, null, { timeout: 180_000 })
  // The nearest parked car of the model, none other parked within 8 m of it.
  const find = () => page.evaluate(({ x, z, model }) => {
    const e = globalThis.engine, all = e.street.snapshot(x, z, 3000).filter((c) => c.kind === 'parked')
    return all.filter((c) => c.modelId === model && !c.living).sort((a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z))[0] ?? null
  }, { x: spot[0], z: spot[1], model })
  let car = null
  for (let i = 0; i < 60 && !car; i++) { car = await find(); if (!car) await page.waitForTimeout(1000) }
  check(!!car, `a parked ${model} near Columbus and Broadway`)
  if (!car) throw new Error('no car')
  const counts = await page.evaluate(() => { const e = globalThis.engine, v = e.view(); return e.street.snapshot(v.eye[0], v.eye[2], 3000).reduce((n, c) => (n[c.modelId] = (n[c.modelId] ?? 0) + 1, n), {}) })
  console.log('  vehicles within 300 m by model:', JSON.stringify(counts))
  /** The eye off one side of the car at a person's height, looking at it: 4.5 m out in the street, 2.6 m on the kerb. */
  const beside = (side, walk) => page.evaluate(({ c, side, walk }) => {
    const e = globalThis.engine, a = c.heading + side * Math.PI / 2, r = side > 0 ? 45 : 26, x = (c.x + Math.cos(a) * r) / 10, z = (c.z + Math.sin(a) * r) / 10
    if (e.me.on) e.me.walk(false)
    Object.assign(e.pose, { x, z, y: e.ground(x, z) + 1.6, yaw: Math.atan2(-Math.cos(a), Math.sin(a)), pitch: -0.23 })
    if (walk) e.me.walk(true)
  }, { c: car, side, walk })
  const settle = () => page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 }, null, { timeout: 60_000, polling: 250 }).catch(() => null)

  if (phone) {
    // Observe poses consumed by the real frame loop. Do not force loads by calling meshCars ourselves.
    await page.evaluate(() => {
      const street = globalThis.engine.street
      const meshCars = street.meshCars
      street.meshCars = function (v) {
        const poses = meshCars.call(this, v)
        const ids = new Set(poses.map(p => p.key))
        const cars = street.snapshot(v.eye[0], v.eye[2], 1200)
        globalThis.drawnStreetModels = [...new Set(cars.filter(c => ids.has(c.id)).map(c => c.modelId))]
        return poses
      }
    })
  }

  // In flight beside it: the street's piece, not woken.
  await beside(phone ? -1 : 1, false); await settle(); await page.waitForTimeout(1500)
  if (phone) {
    await page.waitForFunction(() => globalThis.drawnStreetModels?.length > 2, null, { timeout: 30_000 })
    const held = await page.evaluate(() => globalThis.drawnStreetModels)
    check(held.length > 2, `simultaneous detailed street exteriors on phone (${held.join(', ')})`)
  }
  await page.screenshot({ path: join(out, 'parked-piece.png') })
  // On foot beside it: it wakes, and its hero mesh and wheels are drawn.
  const t0 = Date.now()
  await beside(phone ? -1 : 1, true)
  // Wake and the asynchronous mesh upload finish on different frames. Follow the same
  // living thing once it has a worn skin, even if traffic enters the search radius.
  const id = await page.waitForFunction((c) => {
    const e = globalThis.engine
    const car = e.alive.things.find((t) => {
      const w = t.alive && t.hero && e.alive.where(t)
      return w && Math.hypot(w.at[0] - c.x, w.at[2] - c.z) < 30 && e.alive.pieces(t).worn[0]?.hero?.skin
    })
    return car && e.wheels.state.get(car.id)?.wheels.length === 4 && { id: car.id }
  }, car, { timeout: 60_000 }).then(async h => (await h.jsonValue()).id, () => undefined)
  check(id !== undefined, 'on foot beside it, the living car has loaded its hero mesh')
  console.log(`  woken and loaded after ${Date.now() - t0} ms`)
  const state = await page.evaluate(async ({ id, bytes }) => {
    const e = globalThis.engine
    const t = e.alive.things.find(t => t.id === id)
    const w = t && e.wheels.state.get(t.id)
    // The template has a string id. The skin worn by a living thing must use its numeric wheel key.
    const skinId = t && e.alive.pieces(t).worn[0]?.hero?.skin.id
    let uploaded = false
    if (w?.surface && skinId === t.id) {
      const { heat, grime } = w.surface
      const { queue, limits } = e.gpu.device
      const align = limits.minUniformBufferOffsetAlignment
      const stride = Math.ceil(bytes / align) * align / 4
      const write = queue.writeBuffer
      try {
        // Mark just this car and follow the sample through frame assembly to the actual instance upload.
        w.surface.heat = .83
        w.surface.grime = .41735
        queue.writeBuffer = function (buffer, offset, data, start, count) {
          if (buffer.label === 'hero-instance-uniforms') {
            for (let i = start + bytes / 4 - 4; i + 3 < start + count; i += stride) {
              if (data[i] > .7 && Math.abs(data[i + 2] - .41735) < .0001) uploaded = true
            }
          }
          return write.apply(this, arguments)
        }
        for (let i = 0; i < 10 && !uploaded; i++) await new Promise(requestAnimationFrame)
      } finally {
        delete queue.writeBuffer
        Object.assign(w.surface, { heat, grime })
      }
    }
    return { id: t?.id, name: t?.name, hero: !!t?.hero, skinId, uploaded, wheels: w ? w.wheels.length : 0, detached: w ? w.wheels.filter((x) => x.detached).length : 0, drawn: e.wheels.count }
  }, { id, bytes: HERO_INSTANCE_BYTES })
  console.log('  living:', JSON.stringify(state))
  check(state.hero && state.skinId === state.id && state.uploaded, 'live heat and grime reach the worn hero uniform')
  check(state.wheels === 4 && state.detached === 0, `its four wheels are in the wheel pass (${state.wheels}, ${state.detached} detached)`)
  await page.screenshot({ path: join(out, 'woken-street-side.png') })
  await beside(-1, true); await page.waitForTimeout(2500)
  await page.screenshot({ path: join(out, 'woken-kerb-side.png') })
  check(!errors.length, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} finally {
  await browser.close(); back(); site.close?.()
}
writeFileSync(join(out, 'result.json'), JSON.stringify({ failures }, null, 1))
console.log(failures.length ? `${failures.length} failed` : 'all passed')
process.exit(failures.length ? 1 : 0)

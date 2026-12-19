// Drive through a resident and read the pose the renderer draws. Use --sf after building dist-sf for a Taylor Street drive.
import { plain } from '../player/serve.mjs'
import { join } from 'node:path'
import { start, still, has, here } from './kit.mjs'
import { RAGDOLL_MODE } from '../page/ragdoll-bridge.ts'

const { city, page: openPage, check, finish } = await start()
const sf = has('sf') ? await plain(join(here, 'dist-sf'), '127.0.0.1', 0) : null
try {
  const options = { size: [800, 450], dpr: 1 }
  const page = sf ? await openPage(options) : await city('hour=11&radio=0', options)
  if (sf) {
    await page.goto(sf.url + '/sf/index.html?hour=11&rest=0&radio=0')
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0)
    await page.evaluate(() => {
      const e = globalThis.engine
      Object.assign(e.pose, { x: 51590, y: e.ground(51590, 66300) + 2, z: 66300 })
    })
    await page.waitForFunction(() => {
      const e = globalThis.engine
      return e.street?.folk(e.view()).some(p => !p.inCar)
    })
  } else {
    await still(page)
    // Nobody is drawn, or can be hit, before the first picture: a car sent off sooner got there first on some runs.
    await page.waitForFunction(() => globalThis.engine?.seen?.first > 0, null, { timeout: 60_000 })
  }
  const target = await page.evaluate(async sf => {
    const e = globalThis.engine
    // Hold the resident's walking route at a repeatable point. The car and ragdoll keep normal physics time.
    const clock = sf ? e.folkClock.now() : 4200
    e.folkClock.now = () => clock
    const v = e.view()
    const people = sf ? e.street.folk(v) : e.folk.from.flatMap(src => src(v, 0))
    const residents = people.filter(p => !p.inCar && !p.own && (sf || p.walking !== undefined))
    residents.sort((a, b) => Math.hypot(a.at[0] - v.eye[0], a.at[2] - v.eye[2]) - Math.hypot(b.at[0] - v.eye[0], b.at[2] - v.eye[2]))
    const target = residents.find(p => {
      const [x, y, z] = p.at
      for (let dx = -145; dx <= 15; dx += 5) for (let dz = -10; dz <= 10; dz += 5) {
        if (Math.abs(e.feet(Math.round(x + dx), Math.round(z + dz)) - y) > 3) return false
      }
      return true
    })
    if (!target) throw new Error('no resident beside a clear stretch of pavement')
    const { seed, at: [x, y, z] } = target
    const car = await e.alive.spawn(e.car([Math.round(x) - 140, Math.round(y) + 2, Math.round(z) - 9]))
    e.alive.mount(car)
    return { seed, x, y, z }
  }, !!sf)
  await page.keyboard.down('KeyW')
  // Wait for contact separately so a car that never reached the resident cannot pass or explain a baseline failure.
  await page.waitForFunction(x => {
    const e = globalThis.engine, car = e.alive.riding
    return car && e.alive.where(car)?.at[0] >= x - 22
  }, target.x, { timeout: 30_000 }).catch(async err => {
    const car = await page.evaluate(() => {
      const e = globalThis.engine, car = e.alive.riding
      return car && { at: e.alive.where(car)?.at, speed: car.state?.speed, go: car.state?.go }
    })
    throw new Error(`car failed to reach ${JSON.stringify(target)}: ${JSON.stringify(car)}`, { cause: err })
  })
  check(true, 'the driven car reached the resident')
  const result = await page.waitForFunction(({ seed, mode }) => {
    const e = globalThis.engine, car = e.alive.riding
    if (!car) return false
    const pose = e.ragdolls.poseFor(seed)
    if (pose?.mode === mode) {
      const drawn = e.folk.from.flatMap(src => src(e.view(), performance.now() / 1000)).find(p => p.seed === seed)
      return { bones: drawn?.ragdollPose?.limbs.length, missing: pose.missingLimbs }
    }
    return false
  }, { ...target, mode: RAGDOLL_MODE.FullRagdoll }, { timeout: 6000 }).catch(() => null)
  await page.keyboard.up('KeyW')
  const hit = await result?.jsonValue()
  check(hit?.bones === 13 && hit.missing === 0, 'driving into the resident draws their intact 13-bone ragdoll')
} catch (err) {
  check(false, String(err.stack ?? err))
} finally {
  sf?.stop()
  await finish('vehicle-pedestrian')
}

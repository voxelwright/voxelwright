// Drive the coupe through a town resident and read the same skeletal pose the people renderer draws.
import { start, still } from './kit.mjs'
import { RAGDOLL_MODE } from '../page/ragdoll-bridge.ts'

const { city, check, finish } = await start()
try {
  const page = await city('hour=11&radio=0', { size: [800, 450], dpr: 1 })
  await still(page)
  const target = await page.evaluate(async () => {
    const e = globalThis.engine
    // Hold the resident's walking route at a repeatable point. The car and ragdoll keep normal physics time.
    e.folkClock.now = () => 4200
    const v = e.view(), residents = e.folk.from.flatMap(src => src(v, 0)).filter(p => p.walking !== undefined && !p.own)
    residents.sort((a, b) => Math.hypot(a.at[0] - v.eye[0], a.at[2] - v.eye[2]) - Math.hypot(b.at[0] - v.eye[0], b.at[2] - v.eye[2]))
    const target = residents.find(p => {
      const [x, y, z] = p.at
      for (let dx = -105; dx <= 15; dx += 5) for (let dz = -10; dz <= 10; dz += 5) {
        if (Math.abs(e.feet(Math.round(x + dx), Math.round(z + dz)) - y) > 3) return false
      }
      return true
    })
    if (!target) throw new Error('no resident beside a clear stretch of pavement')
    const { seed, at: [x, y, z] } = target
    const car = await e.alive.spawn(e.car([Math.round(x) - 100, Math.round(y) + 2, Math.round(z) - 9]))
    e.alive.mount(car)
    return { seed, x, y, z }
  })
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
  await finish('vehicle-pedestrian')
}

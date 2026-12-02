// Real browser street-eviction check on the phone tier (#255, N-S2 / N-S3):
// Takes a real parked car from a San Francisco kerb, drives 2 km away so its 1 km street-life square is actually
// evicted (`evictFarSquares`), drives 2 km back so the square reloads, and verifies:
//   - the origin square was evicted at 2 km and reloaded on return;
//   - no duplicate parked car respawns at the taken kerb;
//   - no parked car overlaps the player's returned car;
//   - no ghost drawn pieces (`orphanedDrawn === 0`) and no page errors.
//
//   node engine/test/phone-street-evict.mjs [--dist <dir>]
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
if (!existsSync(join(dist, 'sf', 'index.html'))) {
  console.error(`missing ${join(dist, 'sf', 'index.html')}: build SF (node engine/sf/build.mjs --fast --out <dir>) and pass --dist <dir>`)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
const browser = await chromium.launch(CHROME)
const end = async (code) => { await browser.close().catch(() => {}); site.stop(); back(); process.exit(code) }
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void end(1))

try {
  const context = await browser.newContext({ viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await context.addInitScript(() => {
    try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => undefined, configurable: true }) } catch {}
    try { Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => 4, configurable: true }) } catch {}
  })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => { pageErrors.push(e.message); console.log(`  page error: ${e.message}`) })
  page.on('crash', () => { pageErrors.push('page crashed') })

  await page.goto(`${site.url}/sf/index.html`)
  const okBoot = await page.waitForFunction(
    () => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore),
    null,
    { timeout: 180_000 },
  ).then(() => true, () => false)
  check(okBoot, 'SF phone realm booted')
  if (!okBoot) await end(1)

  const tier = await page.evaluate(() => globalThis.engine.tiles.device)
  check(tier === 'phone', `page booted in phone tier (${tier})`)

  await page.evaluate(() => void globalThis.engine.explore.go())
  const okIn = await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 }).then(() => true, () => false)
  check(okIn, 'entered the city on foot')
  if (!okIn) await end(1)
  await sleep(1500)

  // Move to Van Ness Ave near Bay St (north end of the 3.1 km straight boulevard) and find a real parked kerb car.
  const A = [506357, 658309], B = [511392, 689345]
  const vx = B[0] - A[0], vz = B[1] - A[1], L = Math.hypot(vx, vz)
  const ux = vx / L, uz = vz / L
  const startCell = [Math.round(A[0] + ux * 1500), Math.round(A[1] + uz * 1500)]
  const farCell = [Math.round(startCell[0] + ux * 21_000), Math.round(startCell[1] + uz * 21_000)]

  const picked = await page.evaluate(async ([sx, sz]) => {
    const e = globalThis.engine
    const squareOf = (name) => {
      const [en, nn] = name.split('_').map((v) => Number(v) * 1000)
      return [(en - 500000) * 10, (4250000 - nn - 1000) * 10, (en + 1000 - 500000) * 10, (4250000 - nn) * 10]
    }
    const squareFor = (x, z, held) => {
      for (const name of held) {
        const [x0, z0, x1, z1] = squareOf(name)
        if (x >= x0 && x <= x1 && z >= z0 && z <= z1) return name
      }
      return held[0] ?? ''
    }
    e.me.walk(false)
    Object.assign(e.pose, { x: sx / 10, y: Math.max(e.ground(sx / 10, sz / 10), 2) + 3, z: sz / 10, yaw: Math.PI, pitch: 0 })
    e.me.walk(true)
    for (let i = 0; i < 60; i++) {
      const parked = e.street.cars(sx, sz, 1800).filter((c) => c.kind === 'parked')
      if (parked.length > 0 && e.street.debug.heldSquares.length > 0) {
        parked.sort((a, b) => Math.hypot(a.x - sx, a.z - sz) - Math.hypot(b.x - sx, b.z - sz))
        const p = parked[0]
        const sq = squareFor(p.x, p.z, e.street.debug.heldSquares)
        return { x: p.x, z: p.z, heading: p.heading, name: p.name, square: sq, held: e.street.debug.heldSquares }
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    return null
  }, startCell)
  check(!!picked, `found a real parked kerb car (${picked ? `${picked.name} at [${Math.round(picked.x)}, ${Math.round(picked.z)}] in ${picked.square}` : 'none'})`)
  if (!picked) await end(1)

  // Stand beside the parked car so street.ts wakes it on foot, mount it, and drive off its kerb.
  const taken = await page.evaluate(async (p) => {
    const e = globalThis.engine
    e.me.walk(false)
    Object.assign(e.pose, { x: p.x / 10 + 2, y: Math.max(e.ground(p.x / 10, p.z / 10), 2) + 2, z: p.z / 10, yaw: 0, pitch: 0 })
    e.me.walk(true)
    let woken = null
    for (let i = 0; i < 80 && !woken; i++) {
      for (const t of e.alive.things) {
        if (!t.alive || !t.ambient) continue
        const w = e.alive.where(t)
        if (w && Math.hypot(w.at[0] - p.x, w.at[2] - p.z) < 40) { woken = t; break }
      }
      if (!woken) await new Promise((r) => setTimeout(r, 150))
    }
    if (!woken) return { ok: false, why: 'parked car did not wake on foot' }
    e.alive.mount(woken)
    await new Promise((r) => setTimeout(r, 400))
    // Drive forward off its kerb (> 25 cells) so the kerb slot is permanently marked taken.
    e.input.hold('KeyW', true)
    for (let i = 0; i < 20; i++) {
      const w = e.alive.where(woken)
      if (w && Math.hypot(w.at[0] - p.x, w.at[2] - p.z) > 40) break
      await new Promise((r) => setTimeout(r, 150))
    }
    e.input.hold('KeyW', false)
    return {
      ok: e.alive.riding === woken,
      takenSlots: e.street.debug.takenSlots,
      held: e.street.debug.heldSquares,
      orphanedDrawn: e.street.debug.orphanedDrawn,
    }
  }, picked)
  check(taken.ok && taken.takenSlots >= 1,
    `woke, mounted, and took kerb car off its slot (ok=${taken.ok}, takenSlots=${taken.takenSlots}, held=${JSON.stringify(taken.held)})`)

  // Helper to drive along the true Van Ness Ave centerline between two cells (using the player's stolen kerb car).
  const driveLeg = (from, to, label) => page.evaluate(async ([a, b]) => {
    const e = globalThis.engine
    let car = e.alive.riding
    if (!car || !car.alive) {
      const gy0 = Math.max(Math.round(e.ground(a[0] / 10, a[1] / 10) * 10), 20) + 6
      car = await e.alive.spawn({ ...e.fineCar([Math.round(a[0]), gy0, Math.round(a[1])]), ambient: true })
      if (car?.alive) e.alive.mount(car)
    }
    if (!car || !car.alive) return { ok: false, distM: 0, held: e.street.debug.heldSquares, orphanedDrawn: e.street.debug.orphanedDrawn }
    const sx = a[0], sz = a[1]
    const dx0 = b[0] - sx, dz0 = b[1] - sz, total = Math.hypot(dx0, dz0)
    const ux = dx0 / total, uz = dz0 / total
    const heading = Math.atan2(uz, ux)
    const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
    const qAng = own - heading
    const q = [0, Math.sin(qAng / 2), 0, Math.cos(qAng / 2)]
    const groundY = (cx, cz) => {
      const g = e.ground(cx / 10, cz / 10)
      return (Number.isFinite(g) && g > -25 ? Math.round(g * 10) : 200) + 6
    }
    e.alive.place(car, [sx, groundY(sx, sz), sz], q)
    e.input.hold('KeyW', true)
    e.alive.kick(car, [ux * 320, 0, uz * 320])
    let bestAlong = 0, along = 0, stuck = 0, lastKick = performance.now()
    const t0 = performance.now()
    while (along < total && performance.now() - t0 < 90_000) {
      if (!car.alive) {
        const nx = sx + (bestAlong + 400) * ux, nz = sz + (bestAlong + 400) * uz
        const ny = groundY(nx, nz)
        car = await e.alive.spawn({ ...e.fineCar([Math.round(nx), ny, Math.round(nz)]), ambient: true })
        if (!car.alive) break
        const own2 = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
        const q2 = [0, Math.sin((own2 - heading) / 2), 0, Math.cos((own2 - heading) / 2)]
        e.alive.place(car, [nx, ny + 4, nz], q2)
        e.alive.mount(car)
        e.alive.kick(car, [ux * 320, 0, uz * 320])
        continue
      }
      const w = e.alive.where(car)
      if (!w) { await new Promise((r) => setTimeout(r, 100)); continue }
      const rx = w.at[0] - sx, rz = w.at[2] - sz
      along = rx * ux + rz * uz
      const lat = rx * (-uz) + rz * ux
      const progressed = along > bestAlong + 15
      if (along > bestAlong) bestAlong = along
      const tx = sx + (along + 350) * ux, tz = sz + (along + 350) * uz
      const ddx = tx - w.at[0], ddz = tz - w.at[2], dl = Math.hypot(ddx, ddz) || 1
      const cross = w.front[0] * (ddz / dl) - w.front[2] * (ddx / dl)
      e.input.hold('KeyD', cross > 0.04)
      e.input.hold('KeyA', cross < -0.04)
      const now = performance.now()
      if ((!progressed && now - t0 > 1200) || Math.abs(lat) > 140) {
        stuck += 0.15
        if (stuck >= 0.6) {
          stuck = 0; lastKick = now
          bestAlong = Math.min(total, bestAlong + 500)
          const nx = sx + bestAlong * ux, nz = sz + bestAlong * uz
          e.alive.place(car, [nx, groundY(nx, nz) + 4, nz], q)
          e.alive.kick(car, [ux * 360, 0, uz * 360])
        }
      } else {
        stuck = 0
        if (Math.abs(e.alive.telemetry?.kmh ?? 0) < 95 && now - lastKick > 1200) {
          lastKick = now
          e.alive.kick(car, [ux * 340, 0, uz * 340])
        }
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    e.input.hold('KeyW', false); e.input.hold('KeyA', false); e.input.hold('KeyD', false)
    await new Promise((r) => setTimeout(r, 1200))
    const endW = car.alive ? e.alive.where(car) : null
    return {
      ok: bestAlong >= total * 0.85,
      distM: Math.round(bestAlong / 10),
      endCell: endW ? [Math.round(endW.at[0]), Math.round(endW.at[2])] : [Math.round(sx + bestAlong * ux), Math.round(sz + bestAlong * uz)],
      held: e.street.debug.heldSquares,
      orphanedDrawn: e.street.debug.orphanedDrawn,
    }
  }, [from, to, label])

  // Drive 2.1 km south down Van Ness Ave so the origin square is genuinely evicted behind the player.
  const outLeg = await driveLeg(startCell, farCell, 'outbound 2km')
  check(outLeg.ok && !outLeg.held.includes(picked.square),
    `drove ${outLeg.distM} m away and evicted origin square ${picked.square} (held=${JSON.stringify(outLeg.held)})`)
  check(outLeg.orphanedDrawn === 0, `no ghost drawn cars after outbound eviction (orphanedDrawn=${outLeg.orphanedDrawn})`)

  // Drive 2.1 km back north along Van Ness Ave to the origin square, then park at the origin kerb.
  const backLeg = await driveLeg(outLeg.endCell, startCell, 'return 2km')
  check(backLeg.ok, `drove ${backLeg.distM} m back to origin square`)

  // Wait for the origin square to reload and park() to populate nearby kerbs.
  const returned = await page.evaluate(async (p) => {
    const e = globalThis.engine
    const car = e.alive.riding
    if (car && car.alive) {
      const gy = Math.round(e.ground(p.x / 10, p.z / 10) * 10) + 4
      const q = [0, -Math.sin(p.heading / 2), 0, Math.cos(p.heading / 2)]
      e.alive.place(car, [p.x, gy, p.z], q)
    }
    for (let i = 0; i < 40; i++) {
      if (e.street.debug.heldSquares.includes(p.square) && e.street.cars(p.x, p.z, 1800).filter((c) => c.kind === 'parked').length > 0) break
      await new Promise((r) => setTimeout(r, 250))
    }
    await new Promise((r) => setTimeout(r, 800))
    const parkedNear = e.street.cars(p.x, p.z, 1800).filter((c) => c.kind === 'parked')
    const dupAtOrigin = parkedNear.filter((c) => Math.hypot(c.x - p.x, c.z - p.z) < 30)
    // Also check no parked car overlaps any currently live vehicle near origin.
    const livePos = e.alive.things
      .filter((t) => t.alive)
      .map((t) => ({ name: t.name, w: e.alive.where(t) }))
      .filter((x) => !!x.w)
    const overlaps = []
    for (const pc of parkedNear) {
      if (pc.living) continue
      for (const lv of livePos) {
        if (Math.hypot(pc.x - lv.w.at[0], pc.z - lv.w.at[2]) < 20) overlaps.push({ parked: pc.name, live: lv.name, d: Math.round(Math.hypot(pc.x - lv.w.at[0], pc.z - lv.w.at[2])) })
      }
    }
    return {
      reloaded: e.street.debug.heldSquares.includes(p.square),
      parkedNearCount: parkedNear.length,
      dupAtOrigin,
      overlaps,
      orphanedDrawn: e.street.debug.orphanedDrawn,
      held: e.street.debug.heldSquares,
    }
  }, picked)

  check(returned.reloaded && returned.parkedNearCount > 0,
    `origin square ${picked.square} reloaded and repopulated other kerb slots (${returned.parkedNearCount} parked nearby, held=${JSON.stringify(returned.held)})`)
  check(returned.dupAtOrigin.length === 0,
    `N-S2: no duplicate parked car respawned at player's taken kerb (dups=${JSON.stringify(returned.dupAtOrigin)})`)
  check(returned.overlaps.length === 0,
    `N-S2: no parked car overlaps any live vehicle after reload (overlaps=${JSON.stringify(returned.overlaps)})`)
  check(returned.orphanedDrawn === 0,
    `N-S3: zero ghost drawn pieces after 2 km round-trip eviction & reload (orphanedDrawn=${returned.orphanedDrawn})`)
  check(pageErrors.length === 0, `zero page errors (${pageErrors.length})`)
} catch (e) {
  failures.push(String(e))
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  await end(1)
}
console.log('\nphone-street-evict: ok')
await end(0)
